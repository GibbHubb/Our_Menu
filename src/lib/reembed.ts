// OM76 — re-embed ONE recipe right after its owner edits it, so it does not drop out of semantic search
// until an admin presses Sync.
//
// OM75 deletes a recipe's `recipe_embeddings` row whenever its title, ingredients or method change. Only
// the admin Sync (`/api/recipes/embed`) re-embedded it. This is the per-recipe path: called by
// `POST /api/recipes/[id]/embed` (fired from both browser save paths) and by the extract route via
// `after()`. A failure is never surfaced to the user; the recipe just stays without a vector until the
// next Sync, which is the OM75 behaviour.
//
// Why a per-recipe call and not a daily Vercel cron over vector-less recipes: a cron would need the
// service-role client (to see every household) and a mandatory CRON_SECRET, which is unset on Vercel
// today, and an edit would stay unsearchable for up to a day. This runs as the caller under RLS.
//
// Guards, in order (each one answers before any Gemini call):
// 1. The `search` AI flag (`aiFeatureOffError`, the same source `/api/ai-status` reads): 503 when off.
// 2. The recipe must be readable under the caller's RLS (404 otherwise).
// 3. The caller must be a member of the recipe's household, checked with `is_household_member`, the
//    function the `recipes_update` policy uses (migration 016). That policy's WITH CHECK is
//    `is_household_member(household_id)`, so any recipe the caller could just have saved passes, and a
//    NULL-household recipe never does (the looser embeddings insert policy in 025 would admit NULL for
//    any signed-in user of the shared Supabase project; this route does not). Public recipes of other
//    households are readable (012) but refused here: 403.
// 4. A recipe that already has a vector is skipped (no Gemini call).
// 5. OM77: a recipe whose `last_embedded_at` equals its `updated_at` already had its embed for this
//    text: `{ embedded: false, reason: 'unchanged' }`, no Gemini call, whether or not a vector exists.
// 6. A per-user rate limit, taken after the skips so a 404/403/skip never uses a slot: 429.
// 7. OM77: claim the version (`stampEmbedded`, a compare-and-set) before Gemini. Losing it is the same
//    'unchanged' no-op: another call claimed this version, or a newer save will re-embed itself.
//
// The durable cost bound (OM77, migration 029). `recipe_embeddings_delete` (025) lets a household member
// delete their own recipe's vector, so before OM77 a DELETE + POST loop forced a Gemini call per round,
// bounded only by the in-memory limiter in 6 (per user, per warm instance, reset on a cold start).
// Migration 029 adds two columns to `recipes`, where the 025 delete cannot reach them:
//   updated_at        moves (by trigger, never by a client) only when title/ingredients/instructions change;
//   last_embedded_at  the updated_at version last claimed. The trigger lets it move only forward, to
//                     exactly the current updated_at, so a client cannot reset it.
// So without an edit of the embedded text a recipe gets one Gemini call per version here, across cold
// starts and deletes. The limiter in 6 stays as the per-user burst cap. A Gemini failure after the claim
// leaves the recipe vector-less until its next edit or the next admin Sync (Sync ignores the stamp and
// re-stamps after it embeds).
//
// The stale-vector race (OM76 review). Call 1 reads the text and calls Gemini; meanwhile save 2 writes
// new text and its drop finds no row; call 1 then writes a vector of the OLD text, and save 2's own
// re-embed sees "already embedded" and skips. Two checks close it:
// a. Before writing, re-read the recipe; if its embedded text changed since the read, write nothing
//    (`{ embedded: false, reason: 'changed' }`).
// b. After writing, re-read again; if the text changed in between, delete the vector this call wrote,
//    matched on its `embedded_at` stamp so a newer vector from another call is never removed.
// A save whose update lands after check b drops the vector itself (OM75 drops after the update), so no
// interleaving leaves a vector made from older text than the recipe holds. The worst case is no vector
// until the next Sync, the OM75 behaviour. (PostgREST cannot do a compare-and-write without a new RPC,
// i.e. a migration; a + b give the same guarantee with what exists.)

import type { SupabaseClient } from '@supabase/supabase-js';
import { EmbeddingsHttpError, embedText, recipeEmbeddingText } from '@/lib/embeddings';
import { aiFeatureOffError } from '@/lib/aiFeatures';

/** Per user: at most this many re-embed calls a minute, and a day. */
export const REEMBED_PER_MINUTE = 10;
export const REEMBED_PER_DAY = 100;

type Window = { windowMs: number; max: number };

/** Sliding-window counter per key. In memory: per warm serverless instance, reset on a cold start. */
export class RateLimiter {
    private hits = new Map<string, number[]>();
    private readonly longest: number;

    constructor(private readonly windows: Window[], private readonly now: () => number = Date.now) {
        this.longest = Math.max(...windows.map((w) => w.windowMs));
    }

    /** Count a call for `key`; false (and not counted) when any window is already full. */
    take(key: string): boolean {
        const t = this.now();
        for (const [k, times] of this.hits) {
            if (times.every((x) => t - x >= this.longest)) this.hits.delete(k);
        }
        const recent = (this.hits.get(key) ?? []).filter((x) => t - x < this.longest);
        const full = this.windows.some(({ windowMs, max }) => recent.filter((x) => t - x < windowMs).length >= max);
        if (!full) recent.push(t);
        if (recent.length) this.hits.set(key, recent);
        return !full;
    }
}

const defaultLimiter = new RateLimiter([
    { windowMs: 60_000, max: REEMBED_PER_MINUTE },
    { windowMs: 24 * 60 * 60_000, max: REEMBED_PER_DAY },
]);

export type ReembedResult = { status: number; body: Record<string, unknown> };

type RecipeRow = {
    id: string; title: string | null; ingredients: string | string[] | null; instructions: string | null;
    household_id: string | null; updated_at: string; last_embedded_at: string | null;
};

/** A timestamp as PostgREST renders timestamptz; anything else is refused before it reaches a filter. */
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(\.\d+)?([+-]\d{2}(:\d{2})?|Z)$/;

export type StampResult = 'stamped' | 'not stamped' | 'error';

/**
 * OM77 — record that recipe `recipeId`'s text at version `version` (its `updated_at`) is embedded.
 *
 * A compare-and-set through PostgREST, as the caller under RLS (recipes_update, 016): it writes only
 * while the recipe is still at `version` and its stamp is older, so it answers `stamped` at most once per
 * version across every caller and instance. Migration 029's trigger also refuses any other value. Never
 * throws: `error` on a database error or an unusable `version`.
 */
export async function stampEmbedded(supabase: SupabaseClient, recipeId: string, version: string): Promise<StampResult> {
    try {
        if (!TIMESTAMP.test(version)) return 'error';
        const { data, error } = await supabase
            .from('recipes')
            .update({ last_embedded_at: version })
            .eq('id', recipeId)
            .eq('updated_at', version)
            .or(`last_embedded_at.is.null,last_embedded_at.lt."${version}"`)
            .select('id');
        if (error) {
            console.error(`OM77: could not stamp ${recipeId}:`, error.message);
            return 'error';
        }
        return data && data.length > 0 ? 'stamped' : 'not stamped';
    } catch (e) {
        console.error(`OM77: could not stamp ${recipeId}:`, e);
        return 'error';
    }
}

/** Re-embed one recipe as `userId`, through that user's RLS-scoped client. Never throws. */
export async function reembedRecipe(
    supabase: SupabaseClient,
    userId: string,
    recipeId: string,
    limiter: RateLimiter = defaultLimiter,
): Promise<ReembedResult> {
    try {
        const off = aiFeatureOffError('search', 'Semantic search is');
        if (off) return { status: 503, body: { error: off } };

        const readRecipe = () => supabase
            .from('recipes')
            .select('id, title, ingredients, instructions, household_id, updated_at, last_embedded_at')
            .eq('id', recipeId)
            .maybeSingle<RecipeRow>();

        const { data: recipe, error: readErr } = await readRecipe();
        if (readErr) return { status: 500, body: { error: readErr.message } };
        if (!recipe) return { status: 404, body: { error: 'Recipe not found.' } };

        if (!recipe.household_id) {
            return { status: 403, body: { error: 'Only a household member can re-embed this recipe.' } };
        }
        const { data: member, error: memberErr } = await supabase
            .rpc('is_household_member', { hid: recipe.household_id });
        if (memberErr) return { status: 500, body: { error: memberErr.message } };
        if (member !== true) {
            return { status: 403, body: { error: 'Only a household member can re-embed this recipe.' } };
        }

        const { data: existing, error: existingErr } = await supabase
            .from('recipe_embeddings')
            .select('recipe_id')
            .eq('recipe_id', recipeId)
            .maybeSingle();
        if (existingErr) return { status: 500, body: { error: existingErr.message } };
        if (existing) return { status: 200, body: { embedded: false, reason: 'already embedded' } };

        // OM77: this text already had its embed (the stamp never passes updated_at, see migration 029).
        const unchanged = { status: 200, body: { embedded: false, reason: 'unchanged' } };
        if (recipe.last_embedded_at !== null && recipe.last_embedded_at === recipe.updated_at) return unchanged;

        // After the skips, so a 404/403/skip never uses a slot.
        if (!limiter.take(userId)) {
            return { status: 429, body: { error: 'Too many re-embeds; the next Sync will catch up.' } };
        }

        // OM77: the durable guard. Claim this version before Gemini; at most one caller ever wins it.
        const claim = await stampEmbedded(supabase, recipeId, recipe.updated_at);
        if (claim === 'error') return { status: 500, body: { error: 'Could not record the re-embed.' } };
        if (claim === 'not stamped') return unchanged;

        const text = recipeEmbeddingText(recipe);
        let embedding: number[];
        try {
            embedding = await embedText(text, 'RETRIEVAL_DOCUMENT');
        } catch (e) {
            console.error(`OM76: re-embed failed for ${recipeId}:`, e);
            const busy = e instanceof EmbeddingsHttpError && e.status === 429;
            return { status: busy ? 503 : 502, body: { error: busy ? 'Gemini is busy.' : 'Embedding failed.' } };
        }

        // Race check a: the text may have changed while Gemini ran.
        const stillSame = async () => {
            const { data, error } = await readRecipe();
            return !error && !!data && recipeEmbeddingText(data) === text;
        };
        if (!(await stillSame())) return { status: 200, body: { embedded: false, reason: 'changed' } };

        const stamp = new Date().toISOString();
        const { error: upsertErr } = await supabase
            .from('recipe_embeddings')
            .upsert({ recipe_id: recipeId, embedding, embedded_at: stamp }, { onConflict: 'recipe_id' });
        if (upsertErr) {
            console.error(`OM76: re-embed upsert failed for ${recipeId}:`, upsertErr.message);
            return { status: 500, body: { error: upsertErr.message } };
        }

        // Race check b: a save between check a and the upsert would have dropped nothing; undo our write.
        if (!(await stillSame())) {
            const { error: undoErr } = await supabase
                .from('recipe_embeddings')
                .delete()
                .eq('recipe_id', recipeId)
                .eq('embedded_at', stamp);
            if (undoErr) console.error(`OM76: could not undo a stale re-embed of ${recipeId}:`, undoErr.message);
            return { status: 200, body: { embedded: false, reason: 'changed' } };
        }
        return { status: 200, body: { embedded: true } };
    } catch (e) {
        console.error(`OM76: re-embed failed for ${recipeId}:`, e);
        return { status: 500, body: { error: 'Re-embed failed.' } };
    }
}
