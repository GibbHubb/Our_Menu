// OM76 — an edited recipe re-embeds itself: POST /api/recipes/[id]/embed (core in src/lib/reembed.ts)
// and the save-path wrapper `dropThenReembed`. Supabase is faked and Gemini is a stubbed fetch: no network.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { rejectWrong } from './control';
import { EMBEDDING_DIMENSIONS } from '@/lib/embeddings';
import { RateLimiter, REEMBED_PER_MINUTE } from '@/lib/reembed';
import { dropThenReembed, saveThenDropStale, type DropResult } from '@/lib/staleEmbedding';
import { stampUpdate, version } from './stampFake';

// ── Supabase fake ────────────────────────────────────────────────────────────
type Row = {
    id: string; title: string; ingredients: string; instructions: string; household_id: string | null;
    updated_at: string; last_embedded_at: string | null;  // OM77, migration 029
};
let recipe: Row | null;
/** The recipe_embeddings row for r1, or null. */
let stored: { recipe_id: string; embedded_at: string; embedding?: number[] } | null;
let myHouseholds: Set<string>;
let upsertError: { message: string } | null;
const upserts: { recipe_id: string; embedding: number[]; embedded_at: string }[] = [];
const rpcCalls: unknown[] = [];
/** Recipe reads so far, and a hook that runs before each one (simulates a save landing mid-call). */
let recipeReads = 0;
let beforeRecipeRead: (n: number) => void = () => {};

function fakeClient() {
    return {
        from: (table: string) => ({
            select: () => ({
                eq: () => ({
                    maybeSingle: async () => {
                        if (table === 'recipes') {
                            beforeRecipeRead(++recipeReads);
                            return { data: recipe, error: null };
                        }
                        return { data: stored ? { recipe_id: stored.recipe_id } : null, error: null };
                    },
                }),
            }),
            // OM77: the per-version claim (stampEmbedded), with migration 029's trigger rule.
            update: (values: Record<string, unknown>) => stampUpdate((id) => (recipe?.id === id ? recipe : null), values),
            upsert: async (values: { recipe_id: string; embedding: number[]; embedded_at: string }) => {
                upserts.push(values);
                if (!upsertError) stored = { ...values };
                return { error: upsertError };
            },
            delete: () => ({
                eq: (_c: 'recipe_id', id: string) => ({
                    eq: async (_c2: 'embedded_at', at: string) => {
                        if (stored && stored.recipe_id === id && stored.embedded_at === at) stored = null;
                        return { error: null };
                    },
                }),
            }),
        }),
        rpc: async (fn: string, args: { hid: string }) => {
            rpcCalls.push({ fn, args });
            return { data: fn === 'is_household_member' && myHouseholds.has(args.hid), error: null };
        },
    };
}

let user: { id: string } | null;
vi.mock('@/lib/supabaseServer', () => ({
    createRequestClient: () => fakeClient(),
    getRequestUser: async () => user,
}));

import { POST } from '@/app/api/recipes/[id]/embed/route';

// ── Gemini stub ──────────────────────────────────────────────────────────────
const realFetch = globalThis.fetch;
const realKey = process.env.GEMINI_API_KEY;
const realDisable = process.env.AI_DISABLE;
let gemini: ReturnType<typeof vi.fn>;

let n = 0;
beforeEach(() => {
    // A fresh user id per test: the route's rate limiter is module state.
    user = { id: `user-${++n}` };
    recipe = {
        id: 'r1', title: 'Pasta', ingredients: 'pasta\nbasil', instructions: 'Boil.', household_id: 'h-mine',
        updated_at: version(1), last_embedded_at: null,
    };
    stored = null;
    recipeReads = 0;
    beforeRecipeRead = () => {};
    myHouseholds = new Set(['h-mine']);
    upsertError = null;
    upserts.length = 0;
    rpcCalls.length = 0;
    process.env.GEMINI_API_KEY = 'test-key';
    delete process.env.AI_DISABLE;
    gemini = vi.fn(async () =>
        new Response(JSON.stringify({ embedding: { values: Array(EMBEDDING_DIMENSIONS).fill(0.1) } }), { status: 200 }));
    globalThis.fetch = gemini as unknown as typeof fetch;
});

afterEach(() => {
    globalThis.fetch = realFetch;
    if (realKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = realKey;
    if (realDisable === undefined) delete process.env.AI_DISABLE;
    else process.env.AI_DISABLE = realDisable;
    vi.restoreAllMocks();
});

const call = (id = 'r1') =>
    POST(new NextRequest(`http://localhost/api/recipes/${id}/embed`, { method: 'POST' }), {
        params: Promise.resolve({ id }),
    });

describe('OM76 POST /api/recipes/[id]/embed', () => {
    it('a household member re-embeds a vector-less recipe: one Gemini call, one upsert', async () => {
        const res = await call();
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ embedded: true });
        expect(gemini).toHaveBeenCalledTimes(1);
        const sent = JSON.parse(String((gemini.mock.calls[0] as unknown as [string, RequestInit])[1].body));
        expect(sent.taskType).toBe('RETRIEVAL_DOCUMENT');
        expect(sent.content.parts[0].text).toBe('Pasta\npasta\nbasil\nBoil.');
        expect(upserts).toHaveLength(1);
        expect(upserts[0].recipe_id).toBe('r1');
        expect(upserts[0].embedding).toHaveLength(EMBEDDING_DIMENSIONS);
        expect(rpcCalls).toEqual([{ fn: 'is_household_member', args: { hid: 'h-mine' } }]);
    });

    it('refuses an anonymous caller (401) with no Gemini call', async () => {
        user = null;
        const res = await call();
        expect(res.status).toBe(401);
        expect(gemini).not.toHaveBeenCalled();
    });

    it('refuses a stranger (not in the recipe household) with 403: no Gemini call, no upsert', async () => {
        recipe = { ...recipe!, household_id: 'h-someone-else' };
        const res = await call();
        expect(res.status).toBe(403);
        expect(gemini).not.toHaveBeenCalled();
        expect(upserts).toEqual([]);
    });

    it('refuses a NULL-household recipe (no user edit can leave one, per recipes_update WITH CHECK)', async () => {
        recipe = { ...recipe!, household_id: null };
        const res = await call();
        expect(res.status).toBe(403);
        expect(gemini).not.toHaveBeenCalled();
        expect(upserts).toEqual([]);
    });

    it('a recipe RLS hides answers 404 with no Gemini call', async () => {
        recipe = null;
        const res = await call();
        expect(res.status).toBe(404);
        expect(gemini).not.toHaveBeenCalled();
    });

    it('skips a recipe that already has a vector: no Gemini call', async () => {
        stored = { recipe_id: 'r1', embedded_at: '2026-11-01T00:00:00.000Z' };
        const res = await call();
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ embedded: false, reason: 'already embedded' });
        expect(gemini).not.toHaveBeenCalled();
        expect(upserts).toEqual([]);
    });

    it(`rate-limits one user after ${REEMBED_PER_MINUTE} calls a minute: 429, no further Gemini call`, async () => {
        // Each round is an edit (new text, new updated_at, vector dropped), so OM77's per-version claim
        // allows it and only the limiter is under test. (A DELETE + POST loop with no edit: om77.test.ts.)
        let k = 10;
        const edit = () => { recipe = { ...recipe!, title: `Pasta ${k}`, updated_at: version(k++) }; stored = null; };
        for (let i = 0; i < REEMBED_PER_MINUTE; i++) {
            edit();
            expect(await (await call()).json()).toEqual({ embedded: true });
        }
        expect(gemini).toHaveBeenCalledTimes(REEMBED_PER_MINUTE);
        edit();
        const res = await call();
        expect(res.status).toBe(429);
        expect(gemini).toHaveBeenCalledTimes(REEMBED_PER_MINUTE);
        // Another user is not affected (the 429 did not claim the version).
        user = { id: `user-${++n}` };
        expect(await (await call()).json()).toEqual({ embedded: true });
    });

    it('search switched off (AI_DISABLE=search): 503, no Gemini call', async () => {
        process.env.AI_DISABLE = 'search';
        const res = await call();
        expect(res.status).toBe(503);
        expect(gemini).not.toHaveBeenCalled();
        expect(upserts).toEqual([]);
    });

    it('no GEMINI_API_KEY: 503, no Gemini call', async () => {
        delete process.env.GEMINI_API_KEY;
        const res = await call();
        expect(res.status).toBe(503);
        expect(gemini).not.toHaveBeenCalled();
    });

    it('a Gemini failure answers 502 and writes nothing (recipe waits for the next Sync)', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        globalThis.fetch = vi.fn(async () => new Response('{}', { status: 500 })) as unknown as typeof fetch;
        const res = await call();
        expect(res.status).toBe(502);
        expect(upserts).toEqual([]);
    });

    it('a Gemini 429 answers 503 busy', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        globalThis.fetch = vi.fn(async () => new Response('{}', { status: 429 })) as unknown as typeof fetch;
        expect((await call()).status).toBe(503);
    });

    it('403s, 404s and already-embedded skips do not use rate-limit slots', async () => {
        recipe = { ...recipe!, household_id: 'h-someone-else' };
        for (let i = 0; i < REEMBED_PER_MINUTE + 2; i++) expect((await call()).status).toBe(403);
        recipe = { ...recipe!, household_id: 'h-mine' };
        stored = { recipe_id: 'r1', embedded_at: '2026-11-01T00:00:00.000Z' };
        for (let i = 0; i < REEMBED_PER_MINUTE + 2; i++) expect((await call()).status).toBe(200);
        stored = null;
        expect(await (await call()).json()).toEqual({ embedded: true });
    });

    it('race: the text changes while Gemini runs (before the write) - nothing is written', async () => {
        // Read 1 is the initial read; read 2 is check a, after Gemini. Save 2 lands in between.
        beforeRecipeRead = (n) => { if (n === 2) recipe = { ...recipe!, ingredients: 'rice', updated_at: version(9) }; };
        const res = await call();
        expect(await res.json()).toEqual({ embedded: false, reason: 'changed' });
        expect(gemini).toHaveBeenCalledTimes(1);
        expect(upserts).toEqual([]);
        expect(stored).toBeNull();
    });

    it('race: the text changes between the check and the write - the stale vector is removed again', async () => {
        // Read 3 is check b, after the upsert: save 2 landed between check a and the upsert, so its drop
        // found no row. This call must take its own (old-text) vector back out.
        beforeRecipeRead = (n) => { if (n === 3) recipe = { ...recipe!, ingredients: 'rice', updated_at: version(9) }; };
        const res = await call();
        expect(await res.json()).toEqual({ embedded: false, reason: 'changed' });
        expect(upserts).toHaveLength(1);
        expect(stored).toBeNull();
        // Save 2's own re-embed now finds no vector and embeds the new text.
        beforeRecipeRead = () => {};
        user = { id: `user-${++n}` };
        expect(await (await call()).json()).toEqual({ embedded: true });
        const sent = JSON.parse(String((gemini.mock.calls[1] as unknown as [string, RequestInit])[1].body));
        expect(sent.content.parts[0].text).toBe('Pasta\nrice\nBoil.');
    });

    it('race: the undo never removes a newer vector another call wrote', async () => {
        const newer = { recipe_id: 'r1', embedded_at: '2099-01-01T00:00:00.000Z' };
        beforeRecipeRead = (n) => {
            if (n === 3) { recipe = { ...recipe!, ingredients: 'rice', updated_at: version(9) }; stored = { ...newer }; }
        };
        await call();
        expect(stored).toEqual(newer);
    });

    it('CONTROL: an interleaved save is not left with a vector of its old text', async () => {
        // Goes red under OM54_INVERT_CONTROLS=1. The known-wrong answer is the first OM76 commit's
        // behaviour: the old-text vector stays stored after save 2 changed the text.
        beforeRecipeRead = (n) => { if (n === 3) recipe = { ...recipe!, ingredients: 'rice', updated_at: version(9) }; };
        await call();
        rejectWrong(stored !== null, true);
    });

    it('CONTROL: a stranger is not allowed to spend a Gemini call', async () => {
        // Goes red under OM54_INVERT_CONTROLS=1. The known-wrong answer: the stranger's call embeds (200).
        recipe = { ...recipe!, household_id: 'h-someone-else' };
        const res = await call();
        rejectWrong(res.status, 200);
    });
});

describe('OM76 RateLimiter', () => {
    it('frees a minute slot after the minute and holds the day cap across minutes', () => {
        let t = 0;
        const limiter = new RateLimiter([{ windowMs: 60_000, max: 2 }, { windowMs: 86_400_000, max: 3 }], () => t);
        expect([limiter.take('u'), limiter.take('u'), limiter.take('u')]).toEqual([true, true, false]);
        t = 61_000;
        expect(limiter.take('u')).toBe(true);
        expect(limiter.take('u')).toBe(false); // day cap of 3 reached
        t = 86_400_000 + 1;
        expect(limiter.take('u')).toBe(true);
    });
});

describe('OM76 dropThenReembed (both browser save paths)', () => {
    const run = async (opts: { saveOk?: boolean; before?: string; drop?: DropResult; enabled?: boolean }) => {
        const log: string[] = [];
        const persisted = { current: { title: opts.before ?? 'Old', ingredients: 'a', instructions: 'b' } };
        const updated = { id: 'r1', title: 'New', ingredients: 'a', instructions: 'b' };
        const drop = dropThenReembed(
            async (id) => { log.push(`drop:${id}`); return opts.drop ?? 'deleted'; },
            (id) => { log.push(`reembed:${id}`); },
            opts.enabled ?? true,
        );
        const out = await saveThenDropStale(
            persisted,
            updated,
            async () => {
                log.push('save');
                if (opts.saveOk === false) throw new Error('rls');
            },
            drop,
        ).catch(() => 'threw');
        return { log, out };
    };

    it('a successful save that changed the text drops, then requests a re-embed', async () => {
        expect(await run({})).toEqual({ log: ['save', 'drop:r1', 'reembed:r1'], out: 'deleted' });
    });

    it('a drop that found no vector (none) still requests a re-embed', async () => {
        expect((await run({ drop: 'none' })).log).toEqual(['save', 'drop:r1', 'reembed:r1']);
    });

    it('a failed save neither drops nor re-embeds', async () => {
        expect(await run({ saveOk: false })).toEqual({ log: ['save'], out: 'threw' });
    });

    it('an unchanged text neither drops nor re-embeds', async () => {
        expect(await run({ before: 'New' })).toEqual({ log: ['save'], out: 'kept' });
    });

    it('a failed drop does not re-embed', async () => {
        expect((await run({ drop: 'failed' })).log).toEqual(['save', 'drop:r1']);
    });

    it('search off (enabled false) drops but does not re-embed', async () => {
        expect((await run({ enabled: false })).log).toEqual(['save', 'drop:r1']);
    });

    it('the save does not wait on the re-embed, and a throwing re-embed does not fail the save', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        const drop = dropThenReembed(async () => 'deleted', () => { throw new Error('boom'); }, true);
        await expect(drop('r1')).resolves.toBe('deleted');
    });

    it('CONTROL: an edit is not left without a re-embed request', async () => {
        // Goes red under OM54_INVERT_CONTROLS=1. The known-wrong answer is OM75's behaviour: drop only.
        rejectWrong((await run({})).log, ['save', 'drop:r1']);
    });
});
