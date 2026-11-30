"use client";

import { useEffect, useRef, useState, Suspense } from "react";
import { Category, Recipe } from "@/lib/types";
import { supabase } from "@/lib/supabaseClient";
import { apiFetch } from "@/lib/apiFetch";
import AppShell from "./AppShell";  // OM43
import { Search } from "lucide-react";
import MasonryGrid from "./MasonryGrid";
import AddRecipeModal, { type AddRecipePayload } from "./AddRecipeModal";
import EditRecipeModal from "./EditRecipeModal";
import DecisionMaker from "./DecisionMaker";
import CollectionBar from "./CollectionBar";
import { Plus, Wand2, Sparkles, X } from "lucide-react";
import { INITIAL_RECIPES } from "@/lib/initialData";
import { DEMO_RECIPES } from "@/lib/demo";  // OM70
import { useRouter, useSearchParams } from "next/navigation";
import Link from "next/link";
import { currentSeason, isInSeason, SEASON_LABEL, type Season } from "@/lib/seasons";
import { DIETS, DIET_LABEL, dietMatches, type Diet } from "@/lib/diet";  // OM30
import { useAiFeature } from "@/lib/useAiFeature";  // OM35(c), OM72
import { readJsonSafe, errorText } from "@/lib/readJsonSafe";  // OM74
import { embedSyncSummary, type EmbedSyncResult } from "@/lib/embedSync";  // OM72
import { saveThenDropStale, dropStaleEmbedding, dropThenReembed } from "@/lib/staleEmbedding";  // OM75, OM76
import { requestReembed } from "@/lib/reembedClient";  // OM76
import { useAuth } from "@/lib/AuthContext";
import { useToast } from "./Toast";  // OM59

import { CATEGORIES } from "@/lib/constants";
import {
    getCollections,
    createCollection,
    renameCollection as renameCollectionApi,
    deleteCollection as deleteCollectionApi,
    getCollectionMemberships,
    type Collection,
} from "@/lib/collections";
import { buildCookbookPDF } from "@/lib/exportPDF";  // OM26

function MenuContent() {
    const router = useRouter();
    const searchParams = useSearchParams();
    const { toast } = useToast();  // OM59

    const [recipes, setRecipes] = useState<Recipe[]>([]);
    const [loading, setLoading] = useState(true);
    // OM59 — was `string | null` holding the raw `error.message` (rendered
    // straight into MasonryGrid). Now just "did the last fetch fail" — the
    // real error stays in console.error inside fetchRecipes.
    const [error, setError] = useState<boolean>(false);

    // OM9 — collections
    const [collections, setCollections] = useState<Collection[]>([]);
    const [selectedCollectionId, setSelectedCollectionId] = useState<string | null>(null);
    const [membershipMap, setMembershipMap] = useState<Record<string, Set<string>>>({});

    // OM70 — bumped every time the signed-in identity changes. A fetch that
    // started under an older identity must not land: otherwise signing out
    // while the real recipes are still loading would paint the household's
    // private menu over the demo kitchen.
    const loadSeqRef = useRef(0);

    const refreshCollections = async () => {
        const seq = loadSeqRef.current;
        const [cols, mems] = await Promise.all([getCollections(), getCollectionMemberships()]);
        if (seq !== loadSeqRef.current) return;  // OM70: identity changed mid-flight
        setCollections(cols);
        setMembershipMap(mems);
    };

    // OM70 — collections and recipes now load once auth has resolved (see the
    // effect after fetchRecipes): a signed-out visitor gets the demo kitchen and
    // never queries Supabase at all.

    const handleCreateCollection = async (name: string) => {
        await createCollection(name);
        await refreshCollections();
    };
    const handleRenameCollection = async (id: string, name: string) => {
        await renameCollectionApi(id, name);
        await refreshCollections();
    };
    const handleDeleteCollection = async (id: string) => {
        await deleteCollectionApi(id);
        if (selectedCollectionId === id) setSelectedCollectionId(null);
        await refreshCollections();
    };

    // Semantic search state (OM1)
    const [semanticQuery, setSemanticQuery] = useState('');
    const [semanticResults, setSemanticResults] = useState<Recipe[] | null>(null);
    const [semanticLoading, setSemanticLoading] = useState(false);
    const [semanticError, setSemanticError] = useState('');

    const initialCategory = (searchParams.get("category") as Category) || "All";
    const initialSearch = searchParams.get("search") || "";

    const [selectedCategory, setSelectedCategory] = useState<Category | "All">(initialCategory);
    const [searchTerm, setSearchTerm] = useState(initialSearch);
    // OM14 Phase A — current user (used to stamp user_id on inserts)
    // OM38 — `authLoading` keeps the signed-out empty state from flashing while
    // getSession() is still in flight.
    const { user, loading: authLoading } = useAuth();
    // OM70 — a signed-out visitor sees the demo kitchen: sample recipes served
    // from code, read-only, no Supabase reads or writes.
    const isGuest = !authLoading && !user;
    // Also true for the one render between auth resolving and the effect
    // swapping the list, so demo cards never flash an edit pencil or the chat.
    const showingDemo = isGuest || recipes === DEMO_RECIPES;

    // OM49 — the "Cookable now" filter is gone. It answered "what can I cook
    // with what is in the cupboard", which needs the pantry to be a record of
    // what you HAVE. It is now a list of things to consider buying, so the
    // question has no answer, and a chip that silently filters on a list nobody
    // maintains any more is worse than no chip.
    // OM13 — in-season filter
    const [inSeasonOnly, setInSeasonOnly] = useState(false);
    const activeSeason = currentSeason() as Season;
    // OM30 — diet filter (single-select; null = no diet constraint)
    const [dietFilter, setDietFilter] = useState<Diet | null>(null);

    // OM35(c) — null until known, so nothing flashes for a key that is fine.
    // OM72 — per feature: the search bar (and the admin Sync, which only feeds search) and the
    // post-save nutrition refresh each follow their own flag. OM74 — both false when signed out.
    const searchOn = useAiFeature("search");
    const nutritionOn = useAiFeature("nutrition");
    const [syncing, setSyncing] = useState(false);
    const [syncResult, setSyncResult] = useState<EmbedSyncResult | null>(null);
    const [syncError, setSyncError] = useState("");

    // OM72 — the embed route does a capped batch per press and reports what is left.
    const handleSyncEmbeddings = async () => {
        setSyncing(true);
        setSyncError("");
        try {
            const res = await apiFetch('/api/recipes/embed', { method: 'POST' });
            const data = await readJsonSafe(res);
            if (!res.ok) throw new Error(errorText(res, data));
            const result = data as unknown as EmbedSyncResult;
            setSyncResult(result);
            if (result.remaining === 0 && result.failed === 0) toast('Embeddings up to date.', { variant: "success" });
        } catch (e: unknown) {
            setSyncError(e instanceof Error ? e.message : String(e));
        } finally {
            setSyncing(false);
        }
    };

    // OM39 — one way out of a filter combination that matches nothing.
    const clearFilters = () => {
        setInSeasonOnly(false);
        setDietFilter(null);
        setSelectedCollectionId(null);
        setSelectedCategory("All");
        setSearchTerm("");
    };

    // OM72 — read once: the URL sync below rewrote the query string on mount and dropped
    // `?admin=1`, so the admin Sync button vanished before it could be pressed.
    const [adminMode] = useState(() => searchParams.get("admin") === "1");
    // OM72 review — the Sync button shows only when the server says this user is an admin
    // (AI_ADMIN_USER_IDS); `?admin=1` just asks the question.
    const [isEmbedAdmin, setIsEmbedAdmin] = useState(false);
    useEffect(() => {
        if (!adminMode || !user) return;
        let alive = true;
        apiFetch('/api/recipes/embed')
            .then((r) => readJsonSafe(r))
            .then((j) => { if (alive) setIsEmbedAdmin(j.admin === true); })
            .catch(() => { /* not an admin as far as this page knows */ });
        return () => { alive = false; };
    }, [adminMode, user]);

    // Sync state to URL
    useEffect(() => {
        const params = new URLSearchParams();
        if (selectedCategory !== "All") params.set("category", selectedCategory);
        if (searchTerm) params.set("search", searchTerm);
        if (adminMode) params.set("admin", "1");
        router.replace(`?${params.toString()}`, { scroll: false });
    }, [selectedCategory, searchTerm, adminMode, router]);

    // Modals
    const [isAddOpen, setIsAddOpen] = useState(false);
    const [isDecisionOpen, setIsDecisionOpen] = useState(false);

    // Editing
    const [isEditOpen, setIsEditOpen] = useState(false);
    const [editingRecipe, setEditingRecipe] = useState<Recipe | null>(null);

    // Semantic search handler (OM1)
    const handleSemanticSearch = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!semanticQuery.trim()) { setSemanticResults(null); return; }
        setSemanticLoading(true);
        setSemanticError('');
        try {
            const res = await apiFetch('/api/recipes/search', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ query: semanticQuery }),
            });
            const data = await readJsonSafe(res);  // OM74: a non-JSON error no longer throws a parse error
            if (!res.ok) throw new Error(errorText(res, data));
            setSemanticResults((data.results as Recipe[] | undefined) ?? []);
        } catch (e: unknown) {
            setSemanticError(e instanceof Error ? e.message : String(e));
            setSemanticResults(null);
        } finally {
            setSemanticLoading(false);
        }
    };

    // Fetch Recipes
    const fetchRecipes = async () => {
        const seq = loadSeqRef.current;
        setLoading(true);
        setError(false);
        const { data, error } = await supabase
            .from("recipes")
            .select("*")
            .order("created_at", { ascending: false });
        // OM70: the user signed out (or switched) while this was in flight.
        if (seq !== loadSeqRef.current) return;

        if (error) {
            // OM59 — the raw Postgres error stays in the console; MasonryGrid
            // only gets told whether it failed, not what the message said.
            console.error("Error fetching recipes:", error);
            setError(true);
        } else {
            setRecipes(data as Recipe[]);
        }
        setLoading(false);
    };

    // OM70 — wait for auth before touching data. Signed in: the household's
    // real recipes and collections, as before. Signed out: the demo kitchen,
    // with no request to Supabase. Keyed on the user id so signing in or out
    // swaps between the two without a reload.
    useEffect(() => {
        if (authLoading) return;
        loadSeqRef.current += 1;  // any fetch still in flight is now stale
        setSelectedCollectionId(null);
        if (user) {
            // Clear first, so demo recipes (or another account's) never sit
            // under a signed-in user, e.g. if this fetch fails.
            setRecipes([]);
            setCollections([]);
            setMembershipMap({});
            fetchRecipes();
            refreshCollections();
        } else {
            setRecipes(DEMO_RECIPES);
            setCollections([]);
            setMembershipMap({});
            setError(false);
            setLoading(false);
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [authLoading, user?.id]);

    // Filter Logic
    const filteredRecipes = recipes.filter((recipe) => {
        const normalizedSearch = searchTerm.toLowerCase();
        const matchesSearch = recipe.title.toLowerCase().includes(normalizedSearch) ||
            (recipe.ingredients && recipe.ingredients.toLowerCase().includes(normalizedSearch));

        // If there is a search term, we search ALL categories (user request).
        // Otherwise, we filter by the selected category.
        const matchesCategory = searchTerm
            ? true
            : (selectedCategory === "All" || recipe.category.includes(selectedCategory));

        // Explicitly hide any legacy recipes in "Back Burner" category unless we searched for something
        const isBackBurner = recipe.category.some(c => c.toLowerCase().includes("back burner"));
        const hideBackBurner = isBackBurner && !searchTerm && selectedCategory === "All";

        // OM9 — collection filter (applies alongside category/search)
        const matchesCollection = selectedCollectionId === null
            ? true
            : membershipMap[selectedCollectionId]?.has(recipe.id) ?? false;

        // OM13 — in-season filter (year-round recipes always pass)
        const matchesSeason = !inSeasonOnly || isInSeason(recipe.seasons);

        // OM30 — diet filter (untagged recipes excluded when a diet is active)
        const matchesDiet = !dietFilter || dietMatches(recipe.diet, [dietFilter]);

        return matchesCategory && matchesSearch && !hideBackBurner && matchesCollection && matchesSeason && matchesDiet;
    });

    // OM11 — fire-and-forget nutrition refresh after a recipe save. Runs only
    // when ingredients are present, never blocks the UX, and patches the local
    // row when the estimator returns so the pill appears within a few seconds.
    const refreshNutrition = (recipe: Recipe) => {
        if (!recipe.ingredients || !recipe.ingredients.trim()) return;
        if (nutritionOn !== true) return;  // OM72 — switched off, or signed out
        // OM35(b): this route writes to `recipes`, so it must arrive as the
        // signed-in user rather than leaning on the service-role key.
        apiFetch(`/api/nutrition/${recipe.id}`, { method: "POST" })
            .then((r) => r.ok ? r.json() : null)
            .then((body) => {
                if (!body || body.cached) return;
                setRecipes((prev) => prev.map((r) => r.id === recipe.id ? {
                    ...r,
                    kcal_per_serving: body.kcal_per_serving,
                    protein_g: body.protein_g,
                    carbs_g: body.carbs_g,
                    fat_g: body.fat_g,
                    ingredients_hash: body.ingredients_hash,
                    nutrition_generated_at: new Date().toISOString(),
                } : r));
            })
            .catch(() => { /* nutrition is best-effort — silent failure */ });
    };

    // Add Recipe Handler
    const handleAddRecipe = async (newRecipe: AddRecipePayload) => {
        // OM14 Phase A — stamp user_id when authenticated; RLS still allows
        // NULL inserts for the legacy anonymous flow.
        const payload = user ? { ...newRecipe, user_id: user.id } : newRecipe;
        const { data, error } = await supabase.from("recipes").insert([payload]).select();
        if (error) {
            // OM59 — was a browser alert box: "Error adding recipe! " + error.message.
            // AddRecipeModal's handleSubmit catches this throw and shows a
            // persistent inline error next to Save Dish; the form is left
            // open with what was typed, so nothing is lost.
            console.error("Error adding recipe:", error);
            throw error;
        }
        if (data) {
            const created = data[0] as Recipe;
            setRecipes((prev) => [created, ...prev]);
            refreshNutrition(created);
        }
    };

    // Update Recipe Handler
    const handleUpdateRecipe = async (updated: Recipe) => {
        // OM75 — `recipes` changes only after a successful save, so it is the stored version. The vector
        // is dropped only after the update succeeds, and only if title/ingredients/method changed.
        const persisted = { current: recipes.find((r) => r.id === updated.id) };
        // OM76 — once the stale vector is dropped, ask for a fresh one (fire and forget, search flag on).
        await saveThenDropStale(
            persisted, updated, () => saveRecipeRow(updated),
            dropThenReembed((rid) => dropStaleEmbedding(supabase, rid), requestReembed, searchOn === true),
        );
    };

    const saveRecipeRow = async (updated: Recipe) => {
        const { error } = await supabase.from("recipes").update(updated).eq("id", updated.id);
        if (error) {
            // OM59 — was a browser alert box: "Error updating recipe! " + error.message
            // and a silent `return` — which let EditRecipeModal call
            // onClose() right after, closing on a failed save. Throwing
            // instead lets the modal catch it, stay open, and show a
            // persistent inline error (matches handleAddRecipe above).
            console.error("Error updating recipe:", error);
            throw error;
        }

        setRecipes((prev) => prev.map(r => r.id === updated.id ? updated : r));
        refreshNutrition(updated);
    };

    const handleOpenEdit = (recipe: Recipe) => {
        setEditingRecipe(recipe);
        setIsEditOpen(true);
    };

    // Seed Data Handler (Dev/Setup usage)
    const handleSeedData = async () => {
        // OM38 — the duplicate check below reads through RLS, so a signed-out
        // caller sees zero existing titles and would insert the whole initial
        // menu again as orphan rows. Refuse rather than seed blind.
        if (!user) {
            // OM59 — was a browser alert box. Nothing was attempted yet (this guard
            // runs before any write), so a timed toast is enough — there is
            // no state to lose track of.
            toast("Please sign in first — your menu is private to your household.", { variant: "warning" });
            return;
        }
        if (!confirm("This will upload all initial recipes. Duplicates will be skipped. Continue?")) return;

        setLoading(true);
        let count = 0;
        let skipCount = 0;

        // Get existing titles to prevent duplicates
        const { data: existing } = await supabase.from("recipes").select("title");
        const existingTitles = new Set(existing?.map(r => r.title.toLowerCase()) || []);

        for (const r of INITIAL_RECIPES) {
            if (r.title && existingTitles.has(r.title.toLowerCase())) {
                skipCount++;
                continue;
            }

            // OM14 Phase A — stamp user_id on seed inserts when authenticated.
            const payload = user ? { ...r, user_id: user.id } : r;
            const { error } = await supabase.from("recipes").insert([payload]);
            if (!error) {
                count++;
            } else {
                console.error("Seed error:", error);
            }
        }

        // OM59 — was a browser alert box. Non-destructive summary of a completed
        // background action — a timed toast is enough.
        toast(`Finished! Added ${count} new recipe${count === 1 ? "" : "s"}. Skipped ${skipCount} already in menu.`, { variant: "success" });
        fetchRecipes();
    };

    return (
        <AppShell
            toolbar={
                <div className="relative">
                    <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-stone-400" />
                    <input
                        type="text"
                        placeholder="What are we craving?"
                        value={searchTerm}
                        onChange={(e) => setSearchTerm(e.target.value)}
                        className="w-full pl-10 pr-4 py-2 bg-white border border-stone-200 rounded-full text-sm focus:outline-none focus:ring-2 focus:ring-stone-400 transition-shadow shadow-sm"
                    />
                </div>
            }
            subnav={
                /* OM43 — category chips belong to Recipes, so they live in the
                   shell's one changeable row rather than in a header of their own. */
                <div className="flex gap-2 overflow-x-auto pb-1 no-scrollbar mask-gradient">
                    <button
                        onClick={() => setSelectedCategory("All")}
                        className={`px-4 py-1.5 rounded-full text-sm font-medium whitespace-nowrap transition-colors ${selectedCategory === "All"
                            ? "bg-stone-900 text-stone-50"
                            : "bg-white border border-stone-200 text-stone-600 hover:bg-stone-100"}`}
                    >
                        All Dishes
                    </button>
                    {CATEGORIES.map((cat) => (
                        <button
                            key={cat}
                            onClick={() => setSelectedCategory(cat)}
                            className={`px-4 py-1.5 rounded-full text-sm font-medium whitespace-nowrap transition-colors ${selectedCategory === cat
                                ? "bg-stone-900 text-stone-50"
                                : "bg-white border border-stone-200 text-stone-600 hover:bg-stone-100"}`}
                        >
                            {cat}
                        </button>
                    ))}
                </div>
            }
        >

            {/* Semantic Search Bar (OM1) — OM35(c): hidden while there is no
                LLM key, because every query it accepted returned a 503. The
                plain title/ingredient search in the header still works and is
                what people were actually using. */}
            {/* OM70 — the demo-kitchen banner: says what a guest is looking
                at and how to get to their own menu. */}
            {isGuest && (
                <div className="max-w-7xl mx-auto px-4 pt-4">
                    <div
                        role="status"
                        className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3"
                    >
                        <p className="text-sm text-stone-700">
                            <span className="font-semibold text-stone-900">You&apos;re looking at a demo kitchen.</span>{" "}
                            Browse the sample recipes, or tap the wand and let us pick dinner. Log in to see and
                            save your own household&apos;s menu.
                        </p>
                        <Link
                            href="/login"
                            className="shrink-0 self-start sm:self-auto px-5 py-2 bg-stone-900 text-white rounded-full text-sm font-medium hover:bg-stone-800"
                        >
                            Log in
                        </Link>
                    </div>
                </div>
            )}

            {searchOn === true && !isGuest && (
            <div className="max-w-7xl mx-auto px-4 pt-4">
                <form onSubmit={handleSemanticSearch} className="flex gap-2">
                    <div className="relative flex-1">
                        <Sparkles className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-indigo-400" />
                        <input
                            type="text"
                            placeholder="Search recipes semantically…"
                            value={semanticQuery}
                            onChange={e => { setSemanticQuery(e.target.value); if (!e.target.value) setSemanticResults(null); }}
                            className="w-full pl-10 pr-4 py-2 bg-white border border-indigo-200 rounded-full text-sm focus:outline-none focus:ring-2 focus:ring-indigo-400 shadow-sm"
                        />
                    </div>
                    <button
                        type="submit"
                        disabled={semanticLoading}
                        className="px-4 py-2 bg-indigo-600 text-white rounded-full text-sm font-medium hover:bg-indigo-700 disabled:opacity-60 transition-colors"
                    >
                        {semanticLoading ? '…' : 'Search'}
                    </button>
                    {semanticResults !== null && (
                        <button
                            type="button"
                            onClick={() => { setSemanticResults(null); setSemanticQuery(''); setSemanticError(''); }}
                            className="px-3 py-2 bg-stone-200 text-stone-700 rounded-full text-sm hover:bg-stone-300 transition-colors"
                            title="Clear semantic search"
                        >
                            <X className="w-4 h-4" />
                        </button>
                    )}
                </form>
                {semanticError && (
                    <p className="text-red-600 text-xs mt-1 pl-2">{semanticError}</p>
                )}
                {semanticResults !== null && (
                    <p className="text-xs text-stone-500 mt-1 pl-2">
                        {semanticResults.length
                            ? `${semanticResults.length} semantic match${semanticResults.length !== 1 ? 'es' : ''}`
                            : 'No semantic matches found — showing all recipes below.'}
                    </p>
                )}
                {/* Admin-only: sync embeddings — visible at ?admin=1 */}
                {/* OM72 — each press embeds a capped batch of recipes with no vector yet and says how
                    many remain; press again until 0. Was a blind 'Embeddings synced!' toast. */}
                {adminMode && isEmbedAdmin && (
                    <div className="mt-2 flex items-center gap-2 flex-wrap">
                        <button
                            onClick={handleSyncEmbeddings}
                            disabled={syncing}
                            className="text-xs px-3 py-1 border border-stone-300 rounded-full text-stone-500 hover:bg-stone-100 disabled:opacity-60"
                        >
                            {syncing ? 'Syncing…' : syncResult && syncResult.remaining > 0 ? 'Sync next batch' : 'Sync embeddings'}
                        </button>
                        {syncResult && (
                            <span className="text-xs text-stone-500" role="status">{embedSyncSummary(syncResult)}</span>
                        )}
                        {syncError && <span className="text-xs text-red-600" role="alert">{syncError}</span>}
                    </div>
                )}
            </div>
            )}

            {/* OM49 — the Cookable-now chip was here. The Pantry link stays: it
                is the "then the house" half of the shop. */}
            <div className="max-w-7xl mx-auto px-4 pt-3 flex items-center gap-2 flex-wrap">
                {!isGuest && (
                    <Link
                        href="/pantry"
                        className="text-xs text-stone-500 hover:text-stone-900 underline underline-offset-2"
                    >
                        Manage pantry →
                    </Link>
                )}

                {/* OM13 — In-season-now filter */}
                <button
                    onClick={() => setInSeasonOnly((v) => !v)}
                    className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold border transition-colors ${
                        inSeasonOnly
                            ? "bg-stone-900 text-white border-stone-900"
                            : "bg-white text-stone-700 border-stone-200 hover:bg-stone-50"
                    }`}
                    title={`Show only recipes tagged for ${SEASON_LABEL[activeSeason]} (or year-round)`}
                >
                    In season: {SEASON_LABEL[activeSeason]}
                </button>

                {/* OM30 — diet filter chips (single-select; click active to clear) */}
                {DIETS.map((d) => {
                    const on = dietFilter === d;
                    return (
                        <button
                            key={d}
                            onClick={() => setDietFilter((prev) => prev === d ? null : d)}
                            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold border transition-colors ${
                                on
                                    ? "bg-emerald-600 text-white border-emerald-600"
                                    : "bg-white text-stone-700 border-stone-200 hover:bg-stone-50"
                            }`}
                            title={`Show only recipes tagged ${DIET_LABEL[d]} — auto-detected from the ingredient list, so check before trusting it for an allergy`}
                        >
                            {DIET_LABEL[d]}
                        </button>
                    );
                })}
            </div>

            {/* OM40 — these tags were written by a keyword pass over the
                ingredients, not by a person. Hidden gluten in a stock cube is
                exactly what it cannot see, so say so rather than imply a check
                that never happened. */}
            {dietFilter && (
                <p className="text-[11px] text-stone-400 mt-2">
                    Diet tags are auto-detected from each recipe&apos;s ingredients — a filter aid,
                    not an allergy check. Open a recipe to correct one.
                </p>
            )}

            {/* OM9 — Collections filter bar. OM70: household data, so not for guests. */}
            {!isGuest && (
            <CollectionBar
                collections={collections}
                selectedId={selectedCollectionId}
                onSelect={setSelectedCollectionId}
                onCreate={handleCreateCollection}
                onRename={handleRenameCollection}
                onDelete={handleDeleteCollection}
                /* OM26 — Download this collection as a PDF cookbook */
                onExportPdf={async (collectionId) => {
                    const memberships = await getCollectionMemberships();
                    const ids = memberships[collectionId] || new Set<string>();
                    const scoped = recipes.filter((r) => ids.has(r.id));
                    const name = collections.find((c) => c.id === collectionId)?.name || "Cookbook";
                    if (scoped.length === 0) {
                        // OM59 — was a browser alert box. Nothing was attempted; timed toast.
                        toast("This collection has no recipes yet.", { variant: "info" });
                        return;
                    }
                    await buildCookbookPDF(name, scoped);
                }}
            />
            )}

            <div>
                {loading ? (
                    <div className="flex justify-center pt-20">
                        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-stone-900"></div>
                    </div>
                ) : (
                    <MasonryGrid
                        recipes={semanticResults !== null && semanticResults.length > 0
                            ? semanticResults
                            : filteredRecipes}
                        /* OM70 — no seed button and no edit pencil for guests. */
                        onSeed={showingDemo ? undefined : handleSeedData}
                        onEdit={showingDemo ? undefined : handleOpenEdit}
                        error={error}
                        onRetryError={fetchRecipes}
                        signedOut={!authLoading && !user}
                        totalCount={recipes.length}
                        onClearFilters={clearFilters}
                    />
                )}
            </div>

            {/* Floating Action Buttons */}
            <div className="fixed bottom-6 right-6 flex flex-col gap-3 z-40">
                <button
                    onClick={() => setIsDecisionOpen(true)}
                    className="p-4 bg-white text-amber-600 rounded-full shadow-lg hover:bg-amber-50 transition-transform hover:scale-105 border border-amber-100"
                    title="Pick for us!"
                    aria-label="Pick a recipe for us"
                >
                    <Wand2 className="w-6 h-6" />
                </button>

                <button
                    onClick={() => {
                        // OM70 — a guest can't save, so say so instead of opening
                        // a form that would fail on submit.
                        if (isGuest) {
                            toast("This is a demo kitchen. Log in to add your own recipes.", { variant: "info" });
                            return;
                        }
                        setIsAddOpen(true);
                    }}
                    className="p-4 bg-stone-900 text-white rounded-full shadow-lg hover:bg-stone-800 transition-transform hover:scale-105"
                    title="Add Recipe"
                    aria-label="Add recipe"
                >
                    <Plus className="w-6 h-6" />
                </button>
            </div>

            <AddRecipeModal
                isOpen={isAddOpen}
                onClose={() => setIsAddOpen(false)}
                onAdd={handleAddRecipe}
                categories={CATEGORIES}
            />

            <EditRecipeModal
                isOpen={isEditOpen}
                onClose={() => setIsEditOpen(false)}
                onUpdate={handleUpdateRecipe}
                recipe={editingRecipe}
                categories={CATEGORIES}
            />

            <DecisionMaker
                isOpen={isDecisionOpen}
                onClose={() => setIsDecisionOpen(false)}
                recipes={filteredRecipes}
            />
            {/* OM75 — the chat (ChatAgent) is mounted once, in the root layout, so it is on every page
                and never doubled here. It hides itself signed out via useAiFeature("chat"), which is
                what the OM70 `!showingDemo` guard here was for. */}
        </AppShell>
    );
}

export default function MenuContainer() {
    return (
        <Suspense fallback={<div className="min-h-screen bg-stone-50" />}>
            <MenuContent />
        </Suspense>
    );
}
