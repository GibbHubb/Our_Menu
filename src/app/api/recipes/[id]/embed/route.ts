// OM76 — POST /api/recipes/[id]/embed: re-embed ONE recipe the caller may edit.
//
// Fired (not awaited) by both browser save paths after OM75's `saveThenDropStale` drops the recipe's
// stale vector, so the edited recipe is back in semantic search a second later without an admin Sync.
// Signed in only; every other guard (search flag, per-user rate limit, household membership, skip when
// a vector already exists, OM77's per-version claim) lives in `src/lib/reembed.ts`, shared with the
// extract route.
//
//   200 { embedded: true }                               vector written
//   200 { embedded: false, reason: "already embedded" }  nothing to do, no Gemini call
//   200 { embedded: false, reason: "unchanged" }         OM77: this text already had its embed (vector
//                                                        deleted or not); only an edit or a Sync re-opens it
//   401 not signed in · 403 not a member of the recipe's household · 404 not readable
//   429 per-user rate limit · 503 search switched off or Gemini busy · 502/500 failure
// Any failure leaves the recipe vector-less until the next admin Sync (the OM75 behaviour).

import { NextRequest, NextResponse } from 'next/server';
import { createRequestClient, getRequestUser } from '@/lib/supabaseServer';
import { reembedRecipe } from '@/lib/reembed';

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
    const { id } = await params;
    const user = await getRequestUser(req);
    if (!user) {
        return NextResponse.json({ error: 'Sign in to use this.' }, { status: 401 });
    }
    if (!id) return NextResponse.json({ error: 'missing id' }, { status: 400 });

    const { status, body } = await reembedRecipe(createRequestClient(req), user.id, id);
    return NextResponse.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } });
}
