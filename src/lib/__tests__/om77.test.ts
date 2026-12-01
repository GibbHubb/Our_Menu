// OM77 — a durable cap on per-recipe re-embeds (migration 029 + src/lib/reembed.ts).
//
// Before OM77 a household member could loop DELETE recipe_embeddings + POST /api/recipes/[id]/embed and
// force a Gemini call per round, bounded only by an in-memory limiter. Now each version of a recipe's
// embedded text (recipes.updated_at) is claimed once (recipes.last_embedded_at) before Gemini, and the
// admin Sync stamps what it embeds. Supabase is faked (the stamp write through ./stampFake, which models
// 029's trigger rule) and Gemini is a stubbed fetch: no network. The trigger itself is checked statically
// here; no database is reachable from the unit suite or from CI.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { NextRequest } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';
import { rejectWrong } from './control';
import { stampUpdate, version, type Stamped } from './stampFake';
import { EMBEDDING_DIMENSIONS, recipeEmbeddingText } from '@/lib/embeddings';
import { RateLimiter, reembedRecipe, stampEmbedded } from '@/lib/reembed';

// ── Supabase fake: one recipe, at most one vector ────────────────────────────
type Row = Stamped & { title: string; ingredients: string; instructions: string; household_id: string | null };
let row: Row;
let vec: { recipe_id: string; embedded_at: string } | null;
let k: number;
let stampFails: boolean;
const stampWrites: Record<string, unknown>[] = [];

function fakeClient() {
    return {
        from: (table: string) => {
            if (table === 'recipes') {
                return {
                    select: () => ({
                        // A copy, like a real read: the stamp write must not change what a caller already read.
                        eq: () => ({ maybeSingle: async () => ({ data: { ...row }, error: null }) }),
                        order: () => ({ range: async () => ({ data: [{ ...row }], error: null }) }),
                    }),
                    update: (values: Record<string, unknown>) => {
                        stampWrites.push(values);
                        if (stampFails) {
                            const failing = {
                                eq: () => failing,
                                or: () => failing,
                                select: async () => ({ data: null, error: { message: 'rls' } }),
                            };
                            return failing;
                        }
                        return stampUpdate((id) => (row.id === id ? row : null), values);
                    },
                };
            }
            if (table === 'recipe_embeddings') {
                return {
                    select: () => ({
                        eq: () => ({ maybeSingle: async () => ({ data: vec ? { recipe_id: vec.recipe_id } : null, error: null }) }),
                        order: () => ({ range: async () => ({ data: vec ? [{ ...vec }] : [], error: null }) }),
                    }),
                    upsert: async (v: { recipe_id: string; embedded_at: string }) => {
                        vec = { recipe_id: v.recipe_id, embedded_at: v.embedded_at };
                        return { error: null };
                    },
                    delete: () => ({ eq: () => ({ eq: async () => { vec = null; return { error: null }; } }) }),
                };
            }
            // household_members: the caller belongs to h-mine.
            return { select: () => ({ eq: async () => ({ data: [{ household_id: 'h-mine' }], error: null }) }) };
        },
        rpc: async (_fn: string, args: { hid: string }) => ({ data: args.hid === 'h-mine', error: null }),
    };
}
const client = () => fakeClient() as unknown as SupabaseClient;

vi.mock('@/lib/supabaseServer', () => ({
    createRequestClient: () => fakeClient(),
    getRequestUser: async () => ({ id: 'admin-1' }),
}));

import { POST as sync } from '@/app/api/recipes/embed/route';

/** What 025's delete policy lets a household member do straight through PostgREST. */
const deleteVector = () => { vec = null; };
/** A save that changes the embedded text: 029's trigger moves updated_at; OM75 drops the vector. */
const edit = (ingredients: string) => { row = { ...row, ingredients, updated_at: version(++k) }; vec = null; };
/** Every call gets a brand-new limiter: a cold start, or a different warm instance. */
const coldPost = (userId = 'u1') => reembedRecipe(client(), userId, 'r1', new RateLimiter([{ windowMs: 60_000, max: 10 }]));

// ── Gemini stub ──────────────────────────────────────────────────────────────
const realFetch = globalThis.fetch;
const realKey = process.env.GEMINI_API_KEY;
const realDisable = process.env.AI_DISABLE;
const realAdmins = process.env.AI_ADMIN_USER_IDS;
let gemini: ReturnType<typeof vi.fn>;
const geminiOk = () => vi.fn(async () =>
    new Response(JSON.stringify({ embedding: { values: Array(EMBEDDING_DIMENSIONS).fill(0.1) } }), { status: 200 }));

beforeEach(() => {
    k = 1;
    row = {
        id: 'r1', title: 'Pasta', ingredients: 'pasta', instructions: 'Boil.', household_id: 'h-mine',
        updated_at: version(1), last_embedded_at: null,
    };
    vec = null;
    stampFails = false;
    stampWrites.length = 0;
    process.env.GEMINI_API_KEY = 'test-key';
    process.env.AI_ADMIN_USER_IDS = 'admin-1';
    delete process.env.AI_DISABLE;
    gemini = geminiOk();
    globalThis.fetch = gemini as unknown as typeof fetch;
});

afterEach(() => {
    globalThis.fetch = realFetch;
    for (const [name, value] of [['GEMINI_API_KEY', realKey], ['AI_DISABLE', realDisable], ['AI_ADMIN_USER_IDS', realAdmins]]) {
        if (value === undefined) delete process.env[name!];
        else process.env[name!] = value;
    }
    vi.restoreAllMocks();
});

/** Five rounds of DELETE + POST with no edit, each on a fresh limiter. Returns the Gemini call count. */
async function deletePostLoop(rounds = 5) {
    const answers = [];
    for (let i = 0; i < rounds; i++) {
        deleteVector();
        answers.push((await coldPost(`u${i % 2}`)).body);
    }
    return answers;
}

describe('OM77 per-recipe re-embed: one Gemini call per version of the text', () => {
    it('a DELETE + POST loop with no edit makes ONE Gemini call, across cold starts and users', async () => {
        const answers = await deletePostLoop(5);
        expect(answers[0]).toEqual({ embedded: true });
        expect(answers.slice(1)).toEqual(Array(4).fill({ embedded: false, reason: 'unchanged' }));
        expect(gemini).toHaveBeenCalledTimes(1);
        expect(row.last_embedded_at).toBe(row.updated_at);
    });

    it('an edit of the embedded text re-allows exactly one embed, of the new text', async () => {
        await deletePostLoop(3);
        edit('rice');
        expect((await coldPost()).body).toEqual({ embedded: true });
        await deletePostLoop(3);
        expect(gemini).toHaveBeenCalledTimes(2);
        const sent = JSON.parse(String((gemini.mock.calls[1] as unknown as [string, RequestInit])[1].body));
        expect(sent.content.parts[0].text).toBe('Pasta\nrice\nBoil.');
    });

    it('the claim is taken before Gemini: a failed call does not reopen the version (Sync catches up)', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        globalThis.fetch = vi.fn(async () => new Response('{}', { status: 500 })) as unknown as typeof fetch;
        expect((await coldPost()).status).toBe(502);
        globalThis.fetch = gemini as unknown as typeof fetch;
        expect((await coldPost()).body).toEqual({ embedded: false, reason: 'unchanged' });
        expect(gemini).not.toHaveBeenCalled();
    });

    it('two concurrent POSTs for one version make one Gemini call', async () => {
        const [a, b] = await Promise.all([coldPost('u1'), coldPost('u2')]);
        expect([a.body, b.body]).toContainEqual({ embedded: true });
        expect([a.body, b.body]).toContainEqual({ embedded: false, reason: 'unchanged' });
        expect(gemini).toHaveBeenCalledTimes(1);
    });

    it('a 429 from the limiter does not use up the version', async () => {
        const full = new RateLimiter([{ windowMs: 60_000, max: 0 }]);
        expect((await reembedRecipe(client(), 'u1', 'r1', full)).status).toBe(429);
        expect(row.last_embedded_at).toBeNull();
        expect((await coldPost()).body).toEqual({ embedded: true });
    });

    it('a stamp write that errors answers 500 with no Gemini call', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        stampFails = true;
        expect((await coldPost()).status).toBe(500);
        expect(gemini).not.toHaveBeenCalled();
    });
});

describe('OM77 stampEmbedded (the compare-and-set)', () => {
    it('stamps once per version, never an outdated version, and sends the exact filters', async () => {
        expect(await stampEmbedded(client(), 'r1', version(1))).toBe('stamped');
        expect(await stampEmbedded(client(), 'r1', version(1))).toBe('not stamped');
        edit('rice');
        expect(await stampEmbedded(client(), 'r1', version(1))).toBe('not stamped');  // the text moved on
        expect(row.last_embedded_at).toBe(version(1));
        expect(await stampEmbedded(client(), 'r1', version(2))).toBe('stamped');
        expect(stampWrites).toEqual([1, 1, 1, 2].map((v) => ({ last_embedded_at: version(v) })));
    });

    it('refuses a value that is not a timestamp before any write (it goes into a filter string)', async () => {
        expect(await stampEmbedded(client(), 'r1', 'x",id.neq.0')).toBe('error');
        expect(stampWrites).toEqual([]);
    });
});

describe('OM77 admin Sync stamps what it embeds', () => {
    const post = () => sync(new NextRequest('http://localhost/api/recipes/embed', { method: 'POST' }));

    it('Sync sets last_embedded_at, so a DELETE + POST loop afterwards makes no Gemini call', async () => {
        expect(await (await post()).json()).toEqual({ embedded: 1, skipped: 0, failed: 0, remaining: 0 });
        expect(gemini).toHaveBeenCalledTimes(1);
        expect(row.last_embedded_at).toBe(row.updated_at);
        const answers = await deletePostLoop(3);
        expect(answers).toEqual(Array(3).fill({ embedded: false, reason: 'unchanged' }));
        expect(gemini).toHaveBeenCalledTimes(1);
    });

    it('Sync still embeds a recipe whose version was already claimed (it is the catch-up path)', async () => {
        await coldPost();          // claimed and embedded
        deleteVector();            // the member deletes the vector
        expect(await (await post()).json()).toEqual({ embedded: 1, skipped: 0, failed: 0, remaining: 0 });
        expect(vec).not.toBeNull();
    });

    it('does not try to stamp a NULL-household recipe (recipes_update WITH CHECK would refuse it)', async () => {
        row = { ...row, household_id: null };
        expect(await (await post()).json()).toEqual({ embedded: 1, skipped: 0, failed: 0, remaining: 0 });
        expect(stampWrites).toEqual([]);
    });

    it('a stamp failure is logged and does not change the counts', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        stampFails = true;
        expect(await (await post()).json()).toEqual({ embedded: 1, skipped: 0, failed: 0, remaining: 0 });
    });
});

// ── Migration 029, statically ────────────────────────────────────────────────
const DIR = path.resolve(__dirname, '../../../supabase/migrations');
const file029 = readdirSync(DIR).find((f) => f.startsWith('029_')) ?? '029_missing.sql';
const code = readFileSync(path.join(DIR, file029), 'utf8').replace(/--.*$/gm, '');
const at = (re: RegExp) => code.search(re);

describe('migration 029 — the client cannot reset the stamp', () => {
    it('adds both columns to recipes (not recipe_embeddings, which 025 lets a member delete), guarded', () => {
        expect(file029).toBe('029_om77_recipe_embed_stamp.sql');
        expect(code).toMatch(/ALTER TABLE public\.recipes ADD COLUMN IF NOT EXISTS updated_at timestamptz;/);
        expect(code).toMatch(/ALTER TABLE public\.recipes ADD COLUMN IF NOT EXISTS last_embedded_at timestamptz;/);
        expect(code).not.toMatch(/recipe_embeddings/);
        expect(code).toMatch(/RAISE EXCEPTION 'OM77: public\.recipes\.updated_at already exists/);
    });

    it('backfills updated_at from created_at with the trigger absent, then makes it NOT NULL', () => {
        const drop = at(/DROP TRIGGER IF EXISTS trg_recipes_embed_stamp ON public\.recipes;/);
        const fill = at(/UPDATE public\.recipes SET updated_at = created_at WHERE updated_at IS NULL;/);
        const notNull = at(/ALTER COLUMN updated_at SET NOT NULL;/);
        const create = at(/CREATE TRIGGER trg_recipes_embed_stamp\s+BEFORE INSERT OR UPDATE ON public\.recipes\s+FOR EACH ROW/);
        expect(drop).toBeGreaterThan(0);
        expect(fill).toBeGreaterThan(drop);
        expect(notNull).toBeGreaterThan(fill);
        expect(create).toBeGreaterThan(notNull);
    });

    it('INSERT: both columns are the trigger\'s, whatever the client sends', () => {
        const insert = code.slice(at(/IF TG_OP = 'INSERT' THEN/), at(/RETURN NEW;/) + 11);
        expect(insert).toMatch(/NEW\.updated_at := clock_timestamp\(\);/);
        expect(insert).toMatch(/NEW\.last_embedded_at := NULL;/);
    });

    it('UPDATE: updated_at moves only when exactly the embedded fields change, else it is put back', () => {
        // The fields recipeEmbeddingText reads, found by reading them through a Proxy.
        const read = new Set<string>();
        recipeEmbeddingText(new Proxy({}, { get: (_t, key) => { read.add(String(key)); return 'x'; } }));
        const m = /\(NEW\.(\w+), NEW\.(\w+), NEW\.(\w+)\)\s+IS DISTINCT FROM \(OLD\.(\w+), OLD\.(\w+), OLD\.(\w+)\)/.exec(code);
        expect(m).not.toBeNull();
        expect(m!.slice(1, 4).sort()).toEqual([...read].sort());
        expect(m!.slice(4, 7)).toEqual(m!.slice(1, 4));
        expect(code).toMatch(/NEW\.updated_at := greatest\(clock_timestamp\(\), OLD\.updated_at \+ interval '1 microsecond'\);/);
        expect(code).toMatch(/ELSE\s+NEW\.updated_at := OLD\.updated_at;/);
    });

    it('UPDATE: last_embedded_at keeps its old value unless it moves forward to exactly updated_at', () => {
        const rule = /IF NEW\.last_embedded_at IS DISTINCT FROM OLD\.last_embedded_at\s+AND NOT \(NEW\.last_embedded_at IS NOT NULL\s+AND NEW\.last_embedded_at = NEW\.updated_at\s+AND \(OLD\.last_embedded_at IS NULL OR NEW\.last_embedded_at > OLD\.last_embedded_at\)\) THEN\s+NEW\.last_embedded_at := OLD\.last_embedded_at;/;
        expect(code).toMatch(rule);
        // The rule runs after updated_at is settled, so a stamp sent with a text edit is refused.
        expect(at(rule)).toBeGreaterThan(at(/ELSE\s+NEW\.updated_at := OLD\.updated_at;/));
    });

    it('opens nothing: no SECURITY DEFINER, grant, policy or RLS change; pinned search_path; one transaction', () => {
        expect(code).not.toMatch(/SECURITY DEFINER|\bGRANT\b|\bPOLICY\b|ROW LEVEL SECURITY|\bCASCADE\b/i);
        expect(code).toMatch(/SET search_path = ''/);
        expect(code.trimStart().startsWith('BEGIN;')).toBe(true);
        expect(code.trimEnd().endsWith('COMMIT;')).toBe(true);
        expect([...code.matchAll(/\bDROP\s+(?!TRIGGER IF EXISTS)/g)]).toEqual([]);
    });
});

describe('controls', () => {
    it('CONTROL: a DELETE + POST loop does not get a Gemini call per round', async () => {
        // Goes red under OM54_INVERT_CONTROLS=1. The known-wrong answer is OM76's behaviour: five rounds,
        // five Gemini calls (only the in-memory limiter bounded it, and a fresh instance resets that).
        await deletePostLoop(5);
        rejectWrong(gemini.mock.calls.length, 5);
    });
});
