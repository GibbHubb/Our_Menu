// OM77 — a fake of the one PostgREST write `stampEmbedded` (src/lib/reembed.ts) makes:
//   update recipes set last_embedded_at = v where id = ? and updated_at = v
//     and (last_embedded_at is null or last_embedded_at < v)
// It checks the exact filters sent, and applies migration 029's trigger rule for last_embedded_at
// (forward only, to exactly updated_at). Not a test file: shared by om76.test.ts and om77.test.ts.

export type Stamped = { id: string; updated_at: string; last_embedded_at: string | null };

/** A distinct, ordered timestamptz as PostgREST renders one. */
export const version = (k: number) => `2026-11-30T00:00:${String(k).padStart(2, '0')}.000000+00:00`;

const OR = /^last_embedded_at\.is\.null,last_embedded_at\.lt\."([^"]+)"$/;

type Result = { data: { id: string }[] | null; error: { message: string } | null };

export function stampUpdate(find: (id: string) => Stamped | null | undefined, values: Record<string, unknown>) {
    const eqs: Record<string, string> = {};
    let or: string | null = null;
    const chain = {
        eq(col: string, v: string) { eqs[col] = v; return chain; },
        or(expr: string) { or = expr; return chain; },
        async select(): Promise<Result> {
            const m = or === null ? null : OR.exec(or);
            if (!m || Object.keys(values).join() !== 'last_embedded_at' || Object.keys(eqs).sort().join() !== 'id,updated_at') {
                return { data: null, error: { message: `unexpected stamp write: ${JSON.stringify({ values, eqs, or })}` } };
            }
            const row = find(eqs.id);
            if (!row || row.updated_at !== eqs.updated_at) return { data: [], error: null };
            if (!(row.last_embedded_at === null || row.last_embedded_at < m[1])) return { data: [], error: null };
            // Migration 029's trigger: a change is kept only when it is forward, to exactly updated_at.
            const v = values.last_embedded_at;
            if (typeof v === 'string' && v === row.updated_at
                && (row.last_embedded_at === null || v > row.last_embedded_at)) {
                row.last_embedded_at = v;
            }
            return { data: [{ id: row.id }], error: null };
        },
    };
    return chain;
}
