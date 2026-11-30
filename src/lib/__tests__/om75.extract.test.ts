// OM75 — POST /api/recipes/[id]/extract drops the recipe's stale vector after it writes new
// ingredients or method, and only then. Supabase and the extractor are mocked: no network.
// OM76 — and then schedules a re-embed with after() (run after the response), only when the drop did not fail.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { rejectWrong } from './control';

const log: string[] = [];
let stored: Record<string, unknown> = {};
let updateError: { message: string } | null = null;
let dropError: { message: string } | null = null;
const pending: (() => Promise<void>)[] = [];

function client() {
    return {
        from: (table: string) => {
            if (table === 'recipe_embeddings') {
                return {
                    delete: () => ({
                        eq: (_c: string, id: string) => ({
                            select: async () => {
                                log.push(dropError ? `drop-failed:${id}` : `drop:${id}`);
                                return dropError
                                    ? { data: null, error: dropError }
                                    : { data: [{ recipe_id: id }], error: null };
                            },
                        }),
                    }),
                };
            }
            return {
                select: () => ({ eq: () => ({ single: async () => ({ data: stored, error: null }) }) }),
                update: (values: Record<string, unknown>) => ({
                    eq: () => ({
                        select: () => ({
                            single: async () => {
                                log.push(updateError ? 'update-failed' : 'updated');
                                return updateError
                                    ? { data: null, error: updateError }
                                    : { data: { ...stored, ...values }, error: null };
                            },
                        }),
                    }),
                }),
            };
        },
    };
}

vi.mock('@/lib/supabaseServer', () => ({
    createRequestClient: () => client(),
    getRequestUser: async () => ({ id: 'user-1' }),
}));
vi.mock('next/server', async (orig) => ({
    ...(await orig<typeof import('next/server')>()),
    after: (fn: () => Promise<void>) => { pending.push(fn); },
}));
vi.mock('@/lib/reembed', () => ({
    reembedRecipe: async (_s: unknown, uid: string, id: string) => {
        log.push(`reembed:${uid}:${id}`);
        return { status: 200, body: { embedded: true } };
    },
}));
const runAfter = async () => { for (const fn of pending.splice(0)) await fn(); };
vi.mock('@/lib/recipeExtractor', () => ({
    extractJsonLdOnly: async () => ({
        ingredients: ['pasta', 'basil'],
        instructions: ['Boil.'],
        servings: null,
        warnings: [],
        sourcePath: 'jsonld',
    }),
    instructionsToText: (s: string[]) => s.join('\n'),
    ingredientsToShoppingList: (s: string[]) => s.join('\n'),
}));

import { POST } from '@/app/api/recipes/[id]/extract/route';

const call = (body?: unknown) =>
    POST(
        new Request('http://localhost/api/recipes/r1/extract', {
            method: 'POST',
            body: body === undefined ? undefined : JSON.stringify(body),
        }),
        { params: Promise.resolve({ id: 'r1' }) },
    );

beforeEach(() => {
    log.length = 0;
    pending.length = 0;
    vi.restoreAllMocks();
    updateError = null;
    dropError = null;
    stored = { id: 'r1', title: 'Pasta', link: 'https://x', ingredients: '', instructions: '', shopping_list: '', servings: 2 };
});

describe('OM75 extract route', () => {
    it('filling blank ingredients/method updates the recipe, then drops its vector', async () => {
        const res = await call();
        expect(res.status).toBe(200);
        expect(log).toEqual(['updated', 'drop:r1']);
    });

    it('OM76: after the response, the re-embed runs as the caller, after the drop', async () => {
        const res = await call();
        expect(res.status).toBe(200);
        expect(log).toEqual(['updated', 'drop:r1']); // not yet: after() runs once the response is sent
        expect(pending).toHaveLength(1);
        await runAfter();
        expect(log).toEqual(['updated', 'drop:r1', 'reembed:user-1:r1']);
    });

    it('OM76: a failed drop schedules no re-embed', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        dropError = { message: 'boom' };
        await call();
        await runAfter();
        expect(log).toEqual(['updated', 'drop-failed:r1']);
    });

    it('a failed update never drops the vector', async () => {
        updateError = { message: 'rls' };
        const res = await call();
        expect(res.status).toBe(500);
        await runAfter();
        expect(log).toEqual(['update-failed']);
    });

    it('nothing written (recipe already has content) leaves the vector alone', async () => {
        stored = { ...stored, ingredients: 'x', instructions: 'y', shopping_list: 'z' };
        const res = await call();
        expect(res.status).toBe(200);
        await runAfter();
        expect(log).toEqual([]);
    });

    it('CONTROL: a successful ingredients write is not left with its old vector', async () => {
        // Goes red under OM54_INVERT_CONTROLS=1. The known-wrong answer is the pre-OM75 behaviour:
        // the recipe updated and no drop.
        await call();
        rejectWrong(log, ['updated']);
    });
});
