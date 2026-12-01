/**
 * POST /api/recipes/[id]/extract
 *
 * Fetches the recipe's external `link`, runs JSON-LD-then-LLM extraction
 * via `src/lib/recipeExtractor.ts`, and writes any *missing* fields back
 * to Supabase. Never overwrites existing content.
 *
 * Response shape:
 *   200 { ok: true, updated: ["ingredients","instructions","shopping_list"], recipe }
 *   400 { ok: false, error: "no link" }            // recipe has no link to extract from
 *   404 { ok: false, error: "not found" }           // recipe id missing
 *   422 { ok: false, error: "extractor returned nothing", warnings }
 *   500 { ok: false, error: "<message>" }
 */

import { NextResponse, after } from "next/server";
import { createRequestClient, getRequestUser } from "@/lib/supabaseServer";
import {
    extractJsonLdOnly,
    ingredientsToShoppingList,
    instructionsToText,
} from "@/lib/recipeExtractor";
import { dropStaleEmbedding } from "@/lib/staleEmbedding";  // OM75
import { reembedRecipe } from "@/lib/reembed";  // OM76

export const runtime = "nodejs"; // we need fetch + JSON parsing on the server, not edge
// OM77 (3) — room for the page fetch plus the after() re-embed (OM76), same as the other AI routes.
export const maxDuration = 60;

export async function POST(
    req: Request,
    { params }: { params: Promise<{ id: string }> },
) {
    const { id } = await params;
    if (!id) {
        return NextResponse.json({ ok: false, error: "missing id" }, { status: 400 });
    }

    // OM35(b): was a SERVICE-ROLE client, which bypasses RLS — so this route
    // would read and rewrite ANY recipe by id, for anyone who could guess a
    // UUID. Harmless while one household existed; not once there are several.
    // The caller's session now arrives via apiFetch and RLS decides what they
    // may touch. An anonymous caller simply sees no row (404), which is right.
    const supabase = createRequestClient(req);

    // OM40 — `force` replaces existing ingredient/instruction text instead of
    // only filling blanks. Off by default and never set by the UI: it exists
    // for the backfill of the 72 recipes whose "ingredients" were a four-line
    // hand-typed summary ("• Chicken | • Chorizo | • Cream"), which the
    // fill-blanks-only rule below would skip forever. Max's explicit call,
    // 2026-08-25, on measured numbers.
    let force = false;
    try {
        const body = await req.json();
        force = body?.force === true;
    } catch {
        /* no body — the UI button sends none */
    }

    const { data: recipe, error: fetchErr } = await supabase
        .from("recipes")
        .select("id, title, link, ingredients, instructions, shopping_list, servings")
        .eq("id", id)
        .single();

    if (fetchErr || !recipe) {
        return NextResponse.json(
            { ok: false, error: "not found", detail: fetchErr?.message },
            { status: 404 },
        );
    }
    if (!recipe.link) {
        return NextResponse.json(
            { ok: false, error: "recipe has no source link" },
            { status: 400 },
        );
    }

    let extracted;
    try {
        // Use JSON-LD-only path — safe for Vercel (no LAN LLM dependency).
        extracted = await extractJsonLdOnly(recipe.link);
    } catch (e: unknown) {
        return NextResponse.json(
            { ok: false, error: e instanceof Error ? e.message : String(e) },
            { status: 500 },
        );
    }

    if (!extracted.ingredients.length && !extracted.instructions.length) {
        return NextResponse.json(
            {
                ok: false,
                error: "extractor returned nothing",
                warnings: extracted.warnings,
                sourcePath: extracted.sourcePath,
            },
            { status: 422 },
        );
    }

    // Only fill empty fields — never overwrite existing user content, unless
    // the caller explicitly asked for a replacement (see `force` above).
    const updates: Record<string, string | number> = {};
    const updated: string[] = [];
    const blank = (v: string | null | undefined) => !v?.trim();

    if ((force || blank(recipe.ingredients)) && extracted.ingredients.length) {
        updates.ingredients = extracted.ingredients.join("\n");
        updated.push("ingredients");
    }
    if ((force || blank(recipe.instructions)) && extracted.instructions.length) {
        updates.instructions = instructionsToText(extracted.instructions);
        updated.push("instructions");
    }
    if ((force || blank(recipe.shopping_list)) && extracted.ingredients.length) {
        updates.shopping_list = ingredientsToShoppingList(extracted.ingredients);
        updated.push("shopping_list");
    }
    // OM40 — the base yield. Never overwritten even under force: if someone
    // has said "this serves 6 in our house", that beats the source page.
    if (recipe.servings == null && extracted.servings != null) {
        updates.servings = extracted.servings;
        updated.push("servings");
    }

    if (!updated.length) {
        return NextResponse.json({
            ok: true,
            updated: [],
            note: "Recipe already has content — nothing overwritten.",
            sourcePath: extracted.sourcePath,
            warnings: extracted.warnings,
            recipe,
        });
    }

    const { data: written, error: writeErr } = await supabase
        .from("recipes")
        .update(updates)
        .eq("id", id)
        .select("*")
        .single();

    if (writeErr) {
        return NextResponse.json(
            { ok: false, error: "supabase update failed", detail: writeErr.message },
            { status: 500 },
        );
    }

    // OM75 — new ingredients/method: drop the old vector (as the caller, under RLS) so the next
    // Sync re-embeds the recipe from the text it has now.
    if (updates.ingredients !== undefined || updates.instructions !== undefined) {
        const dropped = await dropStaleEmbedding(supabase, id);
        // OM76 — then re-embed it from the new text, after the response is sent (never delays it).
        // Same guards as POST /api/recipes/[id]/embed (search flag, rate limit, household member);
        // a failure leaves the recipe vector-less until the next Sync.
        if (dropped !== "failed") {
            after(async () => {
                const user = await getRequestUser(req);
                if (!user) return;
                const { status, body } = await reembedRecipe(supabase, user.id, id);
                if (status !== 200) console.warn(`OM76: extract re-embed of ${id} answered ${status}:`, body.error);
            });
        }
    }

    return NextResponse.json({
        ok: true,
        updated,
        sourcePath: extracted.sourcePath,
        warnings: extracted.warnings,
        recipe: written,
    });
}
