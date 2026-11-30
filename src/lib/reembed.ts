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
// 2. A per-user rate limit (in memory, per warm instance, like `client-error`): 429.
// 3. The recipe must be readable under the caller's RLS (404 otherwise).
// 4. The caller must be a member of the recipe's household, checked with `is_household_member`, the
//    function the `recipes_update` policy uses (migration 016). That policy's WITH CHECK is
//    `is_household_member(household_id)`, so any recipe the caller could just have saved passes, and a
//    NULL-household recipe never does (the looser embeddings insert policy in 025 would admit NULL for
//    any signed-in user of the shared Supabase project; this route does not). Public recipes of other
//    households are readable (012) but refused here: 403.
// 5. A recipe that already has a vector is skipped: every Gemini call needs a real edit (a DB write RLS
//    allowed) to have dropped the vector first. That bounds the spend even across cold starts, where the
//    in-memory limit resets.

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
    household_id: string | null;
};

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

        if (!limiter.take(userId)) {
            return { status: 429, body: { error: 'Too many re-embeds; the next Sync will catch up.' } };
        }

        const { data: recipe, error: readErr } = await supabase
            .from('recipes')
            .select('id, title, ingredients, instructions, household_id')
            .eq('id', recipeId)
            .maybeSingle<RecipeRow>();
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

        let embedding: number[];
        try {
            embedding = await embedText(recipeEmbeddingText(recipe), 'RETRIEVAL_DOCUMENT');
        } catch (e) {
            console.error(`OM76: re-embed failed for ${recipeId}:`, e);
            const busy = e instanceof EmbeddingsHttpError && e.status === 429;
            return { status: busy ? 503 : 502, body: { error: busy ? 'Gemini is busy.' : 'Embedding failed.' } };
        }

        const { error: upsertErr } = await supabase
            .from('recipe_embeddings')
            .upsert(
                { recipe_id: recipeId, embedding, embedded_at: new Date().toISOString() },
                { onConflict: 'recipe_id' },
            );
        if (upsertErr) {
            console.error(`OM76: re-embed upsert failed for ${recipeId}:`, upsertErr.message);
            return { status: 500, body: { error: upsertErr.message } };
        }
        return { status: 200, body: { embedded: true } };
    } catch (e) {
        console.error(`OM76: re-embed failed for ${recipeId}:`, e);
        return { status: 500, body: { error: 'Re-embed failed.' } };
    }
}
