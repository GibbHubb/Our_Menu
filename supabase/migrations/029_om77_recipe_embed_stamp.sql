-- 029 — OM77: a durable cap on per-recipe re-embeds (POST /api/recipes/[id]/embed, OM76).
--
-- The hole: `recipe_embeddings_delete` (025) lets a household member delete their own recipe's vector,
-- and the re-embed route only skipped recipes that HAD a vector. So a DELETE + POST loop forced a
-- Gemini call per round, bounded only by an in-memory limiter (per user, per warm instance, reset on a
-- cold start). `recipe_embeddings.embedded_at` cannot remember the last embed: it dies with the row.
--
-- The fix, two columns on `recipes` (not on `recipe_embeddings`, so the 025 delete cannot reach them):
--
--   updated_at        when the EMBEDDED text (title, ingredients, instructions: the fields
--                     recipeEmbeddingText in src/lib/embeddings.ts joins) last changed. Kept by the
--                     trigger below and never by a client: on INSERT it is set to the clock, on UPDATE it
--                     moves forward only when one of those three columns changes, and any value a client
--                     sends is overwritten. A notes/rating/photo save leaves it alone.
--   last_embedded_at  the `updated_at` version the server last claimed an embed for. The re-embed route
--                     claims it with a compare-and-set BEFORE calling Gemini (set it to updated_at where
--                     updated_at still equals the version it read and the stamp is older), and the admin
--                     Sync records it after a successful upsert. A recipe whose stamp equals its
--                     updated_at has had its one embed for that text: the route answers a no-op, with or
--                     without a vector. Only an edit of the embedded text, or an admin Sync, re-opens it.
--
-- Why a client cannot reset the stamp. Household members can UPDATE `recipes` (recipes_update, 016),
-- so the trigger owns the column: on INSERT it is forced to NULL; on UPDATE any change is thrown away
-- (the old value kept) unless the new value is exactly the row's (post-trigger) updated_at AND later
-- than the old stamp. So it can only ever move forward, to the current version. The one write a client
-- can make itself is that same forward move, which only blocks its own household's next re-embed until
-- the next edit (no Gemini call, no harm). It cannot move it back, null it, or put it in the future,
-- and it cannot push updated_at forward without really changing the text (which costs a save and is the
-- intended "an edit re-allows the embed").
-- The values are silently kept rather than raising an error because MenuContainer saves a whole fetched
-- row (`update(updated)`), which will now carry both columns as they were when the page loaded.
--
-- Backfill: updated_at = created_at for existing rows. last_embedded_at stays NULL (prod has 0 vectors
-- on 2026-11-30), so each existing recipe gets one claim before its first edit.
--
-- Idempotent: columns are ADD ... IF NOT EXISTS, the backfill only touches NULLs, the function is
-- CREATE OR REPLACE and the trigger is dropped (IF EXISTS) and re-created. Guarded: it stops if either
-- column already exists with another type. One transaction.
--
-- Apply this BEFORE deploying the OM77 code: the new code selects and writes both columns.

BEGIN;

DO $$
DECLARE
    t text;
BEGIN
    SELECT data_type INTO t FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'recipes' AND column_name = 'updated_at';
    IF t IS NOT NULL AND t <> 'timestamp with time zone' THEN
        RAISE EXCEPTION 'OM77: public.recipes.updated_at already exists as %, expected timestamptz', t;
    END IF;
    SELECT data_type INTO t FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'recipes' AND column_name = 'last_embedded_at';
    IF t IS NOT NULL AND t <> 'timestamp with time zone' THEN
        RAISE EXCEPTION 'OM77: public.recipes.last_embedded_at already exists as %, expected timestamptz', t;
    END IF;
END $$;

ALTER TABLE public.recipes ADD COLUMN IF NOT EXISTS updated_at timestamptz;
ALTER TABLE public.recipes ADD COLUMN IF NOT EXISTS last_embedded_at timestamptz;

-- The backfill runs with the trigger absent (on a re-run it is dropped here and re-created below).
DROP TRIGGER IF EXISTS trg_recipes_embed_stamp ON public.recipes;
UPDATE public.recipes SET updated_at = created_at WHERE updated_at IS NULL;

ALTER TABLE public.recipes ALTER COLUMN updated_at SET DEFAULT now();
ALTER TABLE public.recipes ALTER COLUMN updated_at SET NOT NULL;

CREATE OR REPLACE FUNCTION public.om77_recipes_embed_stamp()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        NEW.updated_at := clock_timestamp();
        NEW.last_embedded_at := NULL;
        RETURN NEW;
    END IF;

    -- UPDATE. updated_at moves only when the embedded text changes, strictly forward per row (updates
    -- of one row are serialised by its row lock, so clock_timestamp() here is taken in commit order).
    IF (NEW.title, NEW.ingredients, NEW.instructions)
       IS DISTINCT FROM (OLD.title, OLD.ingredients, OLD.instructions) THEN
        NEW.updated_at := greatest(clock_timestamp(), OLD.updated_at + interval '1 microsecond');
    ELSE
        NEW.updated_at := OLD.updated_at;
    END IF;

    -- last_embedded_at may only move forward, to exactly the current version.
    IF NEW.last_embedded_at IS DISTINCT FROM OLD.last_embedded_at
       AND NOT (NEW.last_embedded_at IS NOT NULL
                AND NEW.last_embedded_at = NEW.updated_at
                AND (OLD.last_embedded_at IS NULL OR NEW.last_embedded_at > OLD.last_embedded_at)) THEN
        NEW.last_embedded_at := OLD.last_embedded_at;
    END IF;

    RETURN NEW;
END $$;

CREATE TRIGGER trg_recipes_embed_stamp
    BEFORE INSERT OR UPDATE ON public.recipes
    FOR EACH ROW EXECUTE FUNCTION public.om77_recipes_embed_stamp();

COMMIT;
