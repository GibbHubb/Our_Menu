"use client";

import React, { useEffect, useRef, useState, use } from "react";
import { supabase } from "@/lib/supabaseClient";
import { apiFetch } from "@/lib/apiFetch";
import { saveThenDropStale, dropStaleEmbedding, dropThenReembed } from "@/lib/staleEmbedding";  // OM75, OM76
import { requestReembed } from "@/lib/reembedClient";  // OM76
import { useAiFeature } from "@/lib/useAiFeature";  // OM76
import { Recipe } from "@/lib/types";
import { CATEGORIES } from "@/lib/constants";
import { ArrowLeft, ExternalLink, ClipboardList, StickyNote, Pencil, Sparkles, Loader2, AlertTriangle, AlertCircle, X, ChefHat } from "lucide-react";
import { logCook, formatLastCooked } from "@/lib/cookLog";
import Link from "next/link";
import { useRouter, notFound } from "next/navigation";
import EditRecipeModal from "@/components/EditRecipeModal";
import DemoRecipeView from "@/components/DemoRecipeView";  // OM70
import { getDemoRecipe, isDemoId } from "@/lib/demo";  // OM70
import ShoppingListComp from "@/components/ShoppingList";
import IngredientList from "@/components/IngredientList";
import { ReceiptScanner } from "@/components/ReceiptScanner";
import { SEASON_COLOR, SEASON_LABEL, type Season } from "@/lib/seasons";

// OM70 — demo ids (`demo-…`) render a read-only view built from code, so the
// real page below, with its Supabase reads and every write action, never runs
// for a demo recipe. Any other id goes to the real page exactly as before.
export default function RecipePage({ params }: { params: Promise<{ id: string }> }) {
    const { id } = use(params);
    if (isDemoId(id)) {
        const demo = getDemoRecipe(id);
        if (!demo) notFound();
        return <DemoRecipeView recipe={demo} />;
    }
    return <RecipeDetail id={id} />;
}

function RecipeDetail({ id }: { id: string }) {
    const router = useRouter();

    const [recipe, setRecipe] = useState<Recipe | null>(null);
    // OM75 — the last version known to be in the database (moves only on a successful save).
    const persistedRef = useRef<Recipe | null>(null);
    // OM76 — embeddings follow the search flag; re-embed after an edit only while search is on.
    const searchOn = useAiFeature("search");
    const [loading, setLoading] = useState(true);
    // OM59 — was two browser alert boxes: "Failed to save! Error: ${error.message}…
    // Tip: Run 'repair_database.sql'" (now supabase/legacy/, never run it) and a permission-denied variant with the
    // same instruction. Neither is actionable by anyone using this app, and a
    // failed save is a data-loss risk, so it is a persistent banner (not a
    // timed toast) that stays until dismissed or the next successful save.
    const [saveError, setSaveError] = useState<string | null>(null);

    // Editing States
    const [isEditModalOpen, setIsEditModalOpen] = useState(false);
    const [isEditingNotes, setIsEditingNotes] = useState(false);
    const [notes, setNotes] = useState("");
    const [shoppingList, setShoppingList] = useState("");
    const [isEditingShoppingList, setIsEditingShoppingList] = useState(false);
    const [scale, setScale] = useState(1);

    // Extract Recipe state (M1)
    const [extracting, setExtracting] = useState(false);
    const [extractError, setExtractError] = useState<string | null>(null);
    const [extractInfo, setExtractInfo] = useState<string | null>(null);
    const [showPasteFallback, setShowPasteFallback] = useState(false);
    const [pasteText, setPasteText] = useState("");
    const [savingPaste, setSavingPaste] = useState(false);

    // OM7 — cook log state
    const [lastCookedAt, setLastCookedAt] = useState<string | null>(null);
    const [loggingCook, setLoggingCook] = useState(false);

    useEffect(() => {
        if (!id) return;
        // Fetch the most recent cook date for this recipe
        supabase
            .from('cook_log')
            .select('cooked_at')
            .eq('recipe_id', id)
            .order('cooked_at', { ascending: false })
            .limit(1)
            .then(({ data }) => {
                if (data && data[0]) setLastCookedAt(data[0].cooked_at);
            });
    }, [id]);

    const handleMadeIt = async () => {
        if (!recipe || loggingCook) return;
        setLoggingCook(true);
        const entry = await logCook(recipe.id);
        if (entry) setLastCookedAt(entry.cooked_at);
        setLoggingCook(false);
    };

    useEffect(() => {
        const fetchRecipe = async () => {
            const { data, error } = await supabase
                .from("recipes")
                .select("*")
                .eq("id", id)
                .single();

            if (error) {
                // The "Recipe Not Found" view below renders off `!recipe`.
                console.error(error);
            } else {
                setRecipe(data as Recipe);
                persistedRef.current = data as Recipe;  // OM75
                setNotes(data.notes || "");
                setShoppingList(data.shopping_list || "");
            }
            setLoading(false);
        };

        if (id) fetchRecipe();
    }, [id]);

    const handleUpdateRecipe = async (updated: Recipe) => {
        // Optimistic update
        setRecipe(updated);
        setNotes(updated.notes || "");
        setShoppingList(updated.shopping_list || "");
        setSaveError(null);

        // OM75 — diff against what is STORED, not the optimistic `recipe` state: after a failed save
        // `recipe` already holds the edit, and the retry would see "no change" and keep the stale vector.
        // saveThenDropStale drops the vector only after the update succeeds, and only if the title,
        // ingredients or method changed (a notes-only save leaves it alone).
        // OM76 — once the stale vector is dropped, ask for a fresh one (fire and forget, search flag on).
        await saveThenDropStale(
            persistedRef, updated, () => saveRecipeRow(updated),
            dropThenReembed((rid) => dropStaleEmbedding(supabase, rid), requestReembed, searchOn === true),
        );
    };

    const saveRecipeRow = async (updated: Recipe) => {
        // Exclude UI-only fields if any (though Recipe type maps to DB 1:1)
        const { data, error } = await supabase
            .from("recipes")
            .update({
                title: updated.title,
                category: updated.category,
                link: updated.link,
                image_url: updated.image_url,
                ingredients: updated.ingredients,
                instructions: updated.instructions,
                notes: updated.notes,
                shopping_list: updated.shopping_list,
                seasons: updated.seasons ?? [],  // OM13
            })
            .eq("id", updated.id)
            .select('id');

        if (error) {
            // OM59 — the raw Postgres error stays in the console for
            // debugging; the user gets a generic, actionable line instead.
            // OM63 checked the old "run repair_database.sql" advice against
            // production RLS: every recipe sits in a household with members,
            // so a member's update passes recipes_update. That script now
            // lives in supabase/legacy/ and must never be run (it reopens
            // recipes to the anon key). A real permission failure is an RLS
            // fix, not a message.
            console.error("Update Error:", error);
            setSaveError("Couldn't save that change. Try again in a moment.");
            throw error;
        } else if (!data || data.length === 0) {
            console.error("Update Error: 0 rows updated (likely RLS/permission)");
            setSaveError("Couldn't save — you may not have permission to edit this recipe.");
            throw new Error("0 rows updated");
        }
    };

    const handleSaveNotes = async () => {
        if (!recipe) return;
        const updated = { ...recipe, notes };
        try {
            await handleUpdateRecipe(updated);
            setIsEditingNotes(false);
        } catch {
            // Stay in edit mode — handleUpdateRecipe already set saveError
            // and the typed notes are still in the textarea, not lost.
        }
    };

    const handleExtractRecipe = async () => {
        if (!recipe) return;
        setExtracting(true);
        setExtractError(null);
        setExtractInfo(null);
        setShowPasteFallback(false);
        try {
            // OM35(b): apiFetch forwards the session — this route writes to
            // `recipes`, so it must arrive as the signed-in user, not anonymously.
            const res = await apiFetch(`/api/recipes/${recipe.id}/extract`, { method: "POST" });
            const data = await res.json();
            if (!res.ok || !data.ok) {
                // 422 = extractor returned nothing (JSON-LD missing) → offer paste fallback
                if (res.status === 422) {
                    setShowPasteFallback(true);
                    return;
                }
                const warn = Array.isArray(data.warnings) ? data.warnings.join(" ") : "";
                setExtractError(
                    [data.error || `HTTP ${res.status}`, warn].filter(Boolean).join(" — ")
                );
                return;
            }
            const updatedRecipe = data.recipe as Recipe;
            setRecipe(updatedRecipe);
            persistedRef.current = updatedRecipe;  // OM75 — the route wrote this (and dropped the vector)
            setShoppingList(updatedRecipe.shopping_list || "");
            const fields: string[] = data.updated || [];
            const path: string = data.sourcePath || "";
            if (fields.length === 0) {
                setExtractInfo("Recipe already had content — nothing was overwritten.");
            } else {
                const partial = ["ingredients", "instructions", "shopping_list"].filter(
                    (f) => !fields.includes(f),
                );
                const tail = partial.length ? ` (still missing: ${partial.join(", ")})` : "";
                setExtractInfo(`Filled ${fields.join(", ")} via ${path}${tail}.`);
            }
        } catch (e: unknown) {
            setExtractError(e instanceof Error ? e.message : String(e));
        } finally {
            setExtracting(false);
        }
    };

    const handleSavePaste = async () => {
        if (!recipe || !pasteText.trim()) return;
        setSavingPaste(true);
        const updated = { ...recipe, ingredients: pasteText.trim() };
        try {
            await handleUpdateRecipe(updated);
            setShowPasteFallback(false);
            setPasteText("");
            setExtractInfo("Saved pasted text to ingredients.");
        } catch {
            // handleUpdateRecipe already set saveError; keep the pasted text
            // on screen so nothing typed is lost.
        } finally {
            setSavingPaste(false);
        }
    };

    const handleSaveShoppingList = async () => {
        if (!recipe) return;
        const updated = { ...recipe, shopping_list: shoppingList };
        try {
            await handleUpdateRecipe(updated);
            setIsEditingShoppingList(false);
        } catch {
            // Stay in edit mode — handleUpdateRecipe already set saveError.
        }
    };

    if (loading) {
        return (
            <div className="min-h-screen flex items-center justify-center bg-stone-50">
                <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-stone-900"></div>
            </div>
        );
    }

    if (!recipe) {
        return (
            <div className="min-h-screen flex flex-col items-center justify-center bg-stone-50 gap-4">
                <h1 className="text-2xl font-serif text-stone-900">Recipe Not Found</h1>
                <Link href="/" className="text-amber-600 hover:underline">Return Home</Link>
            </div>
        );
    }

    const hasExternalLink = !!recipe.link;
    // Show full recipe logic if we have explicit ingredients text that isn't just the "See full recipe" placeholder
    // OR if we don't have an external link (then we surely must show whatever we have)
    const isPlaceholderIngredient = recipe.ingredients && (
        recipe.ingredients.includes("See full recipe at")
    );
    const showFullContent = !isPlaceholderIngredient || !hasExternalLink;

    return (
        <div className="min-h-screen bg-stone-50 font-sans pb-20">
            <a href="#main" className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-[100] focus:px-3 focus:py-2 focus:rounded-lg focus:bg-stone-900 focus:text-white focus:text-sm">Skip to content</a>
            {/* Minimal Header */}
            <div className="bg-white sticky top-0 z-40 border-b border-stone-100 px-4 py-3 flex items-center justify-between shadow-sm">
                <button onClick={() => router.back()} aria-label="Back" className="p-2 -ml-2 text-stone-600 hover:bg-stone-100 rounded-full transition-colors">
                    <ArrowLeft className="w-6 h-6" />
                </button>
                <span className="font-serif font-bold text-stone-900 truncate max-w-[60%]">
                    {recipe.title}
                </span>
                <button
                    onClick={() => setIsEditModalOpen(true)}
                    className="p-2 text-stone-600 hover:bg-stone-100 rounded-full transition-colors"
                    title="Edit Recipe"
                    aria-label="Edit recipe"
                >
                    <Pencil className="w-5 h-5" />
                </button>
            </div>

            {/* OM58 — the page had no main landmark. */}
            <main id="main" tabIndex={-1} className="outline-none">
            {saveError && (
                <div className="max-w-4xl mx-auto px-4 pt-4">
                    <div className="flex items-start gap-3 bg-amber-50 border border-amber-200 rounded-2xl px-4 py-3">
                        <AlertCircle className="w-5 h-5 text-amber-600 mt-0.5 flex-shrink-0" />
                        <p className="flex-1 text-sm text-amber-900">{saveError}</p>
                        <button
                            onClick={() => setSaveError(null)}
                            className="p-1 text-amber-600/60 hover:text-amber-900" aria-label="Dismiss"
                        >
                            <X className="w-4 h-4" />
                        </button>
                    </div>
                </div>
            )}

            <div className="max-w-4xl mx-auto">
                {/* Hero Image */}
                <div className="aspect-video w-full bg-stone-200 relative">
                    {recipe.image_url ? (
                        // OM57 — raw <img>, not next/image: same third-party-host rationale as
                        // RecipeCard.tsx (see OM57.md §7 step 2). This is the true above-the-fold
                        // hero, so fetchPriority="high" instead of lazy loading; width/height
                        // mirror the aspect-video box.
                        // eslint-disable-next-line @next/next/no-img-element -- OM57: raw <img> by decision, rationale above
                        <img
                            src={recipe.image_url}
                            alt={recipe.title}
                            className="w-full h-full object-cover"
                            decoding="async"
                            fetchPriority="high"
                            width={1280}
                            height={720}
                        />
                    ) : (
                        <div className="w-full h-full flex items-center justify-center text-stone-600">
                            No Image
                        </div>
                    )}
                    <div className="absolute bottom-4 left-4 flex flex-wrap gap-2">
                        {Array.isArray(recipe.category) ? (
                            recipe.category.map((cat, idx) => (
                                <span key={idx} className="bg-white/90 backdrop-blur-md px-3 py-1 rounded-lg text-sm font-bold text-stone-900 shadow-sm border border-stone-200">
                                    {cat}
                                </span>
                            ))
                        ) : (
                            <span className="bg-white/90 backdrop-blur-md px-3 py-1 rounded-lg text-sm font-bold text-stone-900 shadow-sm border border-stone-200">
                                {recipe.category}
                            </span>
                        )}
                        {/* OM13 — season chips */}
                        {(recipe.seasons ?? []).map((s) => (
                            <span
                                key={s}
                                className={`px-2 py-1 rounded-lg text-xs font-semibold border ${SEASON_COLOR[s as Season] ?? "bg-stone-100 text-stone-700 border-stone-200"}`}
                            >
                                {SEASON_LABEL[s as Season] ?? s}
                            </span>
                        ))}
                    </div>
                </div>

                {/* Main Content */}
                <div className="p-6 space-y-8">

                    {/* OM42 — cooking history is a footnote, not a headline. It
                        had a full-width card on every recipe; Max: "we don't
                        need the made today on all of them". */}
                    <div className="flex items-center gap-3 text-xs text-stone-500">
                        <ChefHat className="w-3.5 h-3.5" />
                        <span>{formatLastCooked(lastCookedAt ?? undefined) ?? 'Never cooked'}</span>
                        <button
                            onClick={handleMadeIt}
                            disabled={loggingCook}
                            className="underline underline-offset-2 hover:text-stone-900 disabled:opacity-50"
                        >
                            {loggingCook ? 'saving…' : 'made it today'}
                        </button>
                    </div>

                    {/* Extract Recipe — only when all three content fields are empty AND we have a link */}
                    {hasExternalLink &&
                     !recipe.ingredients?.trim() &&
                     !recipe.instructions?.trim() &&
                     !recipe.shopping_list?.trim() && (
                        <div className="rounded-2xl border border-amber-200 bg-amber-50/70 p-5 space-y-3">
                            <div className="flex items-start justify-between gap-3">
                                <div>
                                    <h3 className="font-serif text-lg font-bold text-amber-900 flex items-center gap-2">
                                        <Sparkles className="w-5 h-5 text-amber-600" />
                                        Extract Recipe
                                    </h3>
                                    <p className="text-sm text-amber-900/80 mt-1">
                                        This recipe doesn&apos;t have ingredients, instructions or a shopping list yet.
                                        Pull them automatically from the source page.
                                    </p>
                                </div>
                                <button
                                    onClick={handleExtractRecipe}
                                    disabled={extracting}
                                    className="shrink-0 inline-flex items-center gap-2 bg-amber-600 text-white font-bold px-4 py-2 rounded-xl shadow-sm hover:bg-amber-700 disabled:opacity-60 disabled:cursor-not-allowed transition-colors"
                                >
                                    {extracting ? (
                                        <>
                                            <Loader2 className="w-4 h-4 animate-spin" />
                                            Extracting…
                                        </>
                                    ) : (
                                        <>
                                            <Sparkles className="w-4 h-4" />
                                            Extract
                                        </>
                                    )}
                                </button>
                            </div>
                            {extractError && (
                                <div className="flex items-start gap-2 rounded-lg bg-red-50 border border-red-200 px-3 py-2 text-sm text-red-800">
                                    <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
                                    <span>{extractError}</span>
                                    <button
                                        onClick={handleExtractRecipe}
                                        className="ml-auto text-red-700 underline hover:no-underline"
                                    >
                                        Try again
                                    </button>
                                </div>
                            )}
                            {/* Paste fallback — shown when page has no JSON-LD */}
                            {showPasteFallback && (
                                <div className="rounded-xl border border-stone-200 bg-white p-4 space-y-3">
                                    <p className="text-sm text-stone-600">
                                        No structured data found on this page. Paste the recipe text below and we&apos;ll save it as ingredients.
                                    </p>
                                    <textarea
                                        value={pasteText}
                                        onChange={(e) => setPasteText(e.target.value)}
                                        placeholder={"- 200g pasta\n- 2 cloves garlic\n..."}
                                        rows={6}
                                        className="w-full p-3 text-sm bg-stone-50 border border-stone-200 rounded-lg resize-none focus:outline-none focus:ring-2 focus:ring-amber-400"
                                        autoFocus
                                    />
                                    <div className="flex gap-2 justify-end">
                                        <button
                                            onClick={() => setShowPasteFallback(false)}
                                            className="text-sm px-3 py-1.5 text-stone-500 hover:text-stone-800"
                                        >
                                            Cancel
                                        </button>
                                        <button
                                            onClick={handleSavePaste}
                                            disabled={savingPaste || !pasteText.trim()}
                                            className="text-sm px-4 py-1.5 bg-amber-600 text-white font-bold rounded-lg hover:bg-amber-700 disabled:opacity-50 disabled:cursor-not-allowed"
                                        >
                                            {savingPaste ? "Saving…" : "Save"}
                                        </button>
                                    </div>
                                </div>
                            )}
                            {extractInfo && !extractError && (
                                <div className="rounded-lg bg-white/80 border border-amber-200 px-3 py-2 text-sm text-stone-700">
                                    {extractInfo}
                                </div>
                            )}
                        </div>
                    )}

                    {/* External Link CTA */}
                    {hasExternalLink && (
                        <a
                            href={recipe.link}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="flex items-center justify-center gap-2 w-full p-4 bg-stone-900 text-white rounded-xl font-bold shadow-lg hover:bg-stone-800 transition-transform active:scale-95"
                        >
                            <ExternalLink className="w-5 h-5" />
                            View Original Recipe
                        </a>
                    )}

                    {/* Shopping List */}
                    <div className="bg-white rounded-2xl p-6 shadow-sm border border-stone-100">
                        <div className="flex items-center justify-between mb-4">
                            <h3 className="text-xl font-serif font-bold text-stone-900 flex items-center gap-2">
                                <ClipboardList className="w-5 h-5 text-emerald-600" />
                                Shopping List
                            </h3>
                            {!isEditingShoppingList ? (
                                <button
                                    onClick={() => setIsEditingShoppingList(true)}
                                    className="text-sm text-stone-500 hover:text-stone-900 font-medium px-3 py-1 hover:bg-stone-100 rounded-lg transition-colors"
                                >
                                    Edit
                                </button>
                            ) : (
                                <div className="flex gap-2">
                                    <button
                                        onClick={() => setIsEditingShoppingList(false)}
                                        className="text-sm text-stone-500 hover:text-stone-800 px-3 py-1"
                                    >
                                        Cancel
                                    </button>
                                    <button
                                        onClick={handleSaveShoppingList}
                                        className="text-sm bg-emerald-100 text-emerald-700 px-3 py-1 rounded-lg font-bold hover:bg-emerald-200"
                                    >
                                        Save
                                    </button>
                                </div>
                            )}
                        </div>

                        {isEditingShoppingList ? (
                            <textarea
                                value={shoppingList}
                                onChange={(e) => setShoppingList(e.target.value)}
                                placeholder="- Milk&#10;- Eggs..."
                                className="w-full h-40 p-4 bg-stone-50 rounded-xl border-none resize-none focus:ring-2 focus:ring-emerald-500"
                                autoFocus
                            />
                        ) : (
                            <div className="mt-2">
                                {shoppingList ? (
                                    <ShoppingListComp initialList={shoppingList} scale={scale} setScale={setScale} recipeId={recipe?.id} recipeName={recipe?.title} recipeIngredients={recipe?.ingredients} baseServings={recipe?.servings} />
                                ) : (
                                    <p className="text-stone-400 italic">No items in shopping list.</p>
                                )}
                                <ReceiptScanner
                                    onAddItems={(newItems) => {
                                        const updated = [shoppingList, ...newItems]
                                            .filter(Boolean)
                                            .join('\n');
                                        setShoppingList(updated);
                                        if (recipe) {
                                            const updatedRecipe = { ...recipe, shopping_list: updated };
                                            // Fire-and-forget: handleUpdateRecipe already
                                            // surfaces saveError on failure; this just stops
                                            // the rejection going to the console unhandled.
                                            void handleUpdateRecipe(updatedRecipe).catch(() => {});
                                        }
                                    }}
                                />
                            </div>
                        )}
                    </div>

                    {/* Ingredients & Instructions (If available locally) */}
                    {showFullContent && (
                        <div className="grid md:grid-cols-2 gap-6">
                            <div className="bg-white rounded-2xl p-6 shadow-sm border border-stone-100">
                                <IngredientList ingredients={recipe.ingredients || ""} scale={scale} setScale={setScale} />
                            </div>
                            <div className="bg-white rounded-2xl p-6 shadow-sm border border-stone-100">
                                <h3 className="text-xl font-serif font-bold text-stone-900 mb-4 border-b border-stone-100 pb-2">Instructions</h3>
                                <div className="whitespace-pre-wrap text-stone-700 leading-relaxed">
                                    {recipe.instructions || "No instructions listed."}
                                </div>
                            </div>
                        </div>
                    )}

                    {/* Notes */}
                    <div className="bg-amber-50/50 rounded-2xl p-6 border border-amber-100">
                        <div className="flex items-center justify-between mb-4">
                            <h3 className="text-xl font-serif font-bold text-amber-900 flex items-center gap-2">
                                <StickyNote className="w-5 h-5 text-amber-600" />
                                Chef&apos;s Notes
                            </h3>
                            {!isEditingNotes ? (
                                <button
                                    onClick={() => setIsEditingNotes(true)}
                                    className="text-sm text-amber-700 hover:text-amber-900 font-medium px-3 py-1 hover:bg-amber-100 rounded-lg transition-colors"
                                >
                                    Edit
                                </button>
                            ) : (
                                <div className="flex gap-2">
                                    <button
                                        onClick={() => setIsEditingNotes(false)}
                                        className="text-sm text-stone-500 hover:text-stone-800 px-3 py-1"
                                    >
                                        Cancel
                                    </button>
                                    <button
                                        onClick={handleSaveNotes}
                                        className="text-sm bg-amber-200 text-amber-800 px-3 py-1 rounded-lg font-bold hover:bg-amber-300"
                                    >
                                        Save
                                    </button>
                                </div>
                            )}
                        </div>

                        {isEditingNotes ? (
                            <textarea
                                value={notes}
                                onChange={(e) => setNotes(e.target.value)}
                                placeholder="Family loved this! Use less salt next time..."
                                className="w-full h-32 p-4 bg-white rounded-xl border border-amber-200 resize-none focus:ring-2 focus:ring-amber-500"
                                autoFocus
                            />
                        ) : (
                            <div className={`prose prose-stone ${!notes && 'italic text-stone-500'}`}>
                                {notes ? (
                                    <div className="whitespace-pre-wrap text-stone-800">{notes}</div>
                                ) : (
                                    "Add your personal notes here..."
                                )}
                            </div>
                        )}
                    </div>

                </div>
            </div>

            </main>

            <EditRecipeModal
                isOpen={isEditModalOpen}
                onClose={() => setIsEditModalOpen(false)}
                onUpdate={handleUpdateRecipe}
                recipe={recipe}
                categories={CATEGORIES}
            />
        </div>
    );
}
