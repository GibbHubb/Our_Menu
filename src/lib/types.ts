export type Category = 'Want to Cook' | 'Mains' | 'Soup' | 'Snacks' | 'Breakfast' | 'Sweets' | 'Midweek' | 'Cheap and Healthy' | 'Salad' | 'Pasta' | 'Winter Warmer';

export interface Recipe {
    id: string;
    created_at: string;
    title: string;
    category: Category[]; // Now an array
    link?: string;
    image_url: string;
    ingredients?: string;
    instructions?: string;
    notes?: string;
    shopping_list?: string;
    rating?: number;                                // OM5: 1-5 star rating
    shopping_list_checked?: Record<string, boolean>; // OM6: per-item checked state
    // OM11 — per-serving nutrition (Gemini estimate, cached on row)
    kcal_per_serving?: number;
    protein_g?: number;
    carbs_g?: number;
    fat_g?: number;
    ingredients_hash?: string;
    nutrition_generated_at?: string;
    // OM13 — season tags ('spring' | 'summer' | 'autumn' | 'winter'); empty = year-round
    seasons?: string[];
    // OM30 — diet tags ('vegetarian' | 'vegan' | 'gluten-free' | 'dairy-free'); empty = untagged
    diet?: string[];
    // OM40 — the diet tags above were inferred from the ingredients, not set by
    // a human. The UI must say so: a wrong 'gluten-free' matters.
    diet_auto?: boolean;
    // OM40 — base yield from the source page; null = unknown, quantities scale ×1.
    servings?: number | null;
    // OM29 — owner has opted this recipe into the public /r/[id] share + reviews page.
    is_public?: boolean;
    // OM14 Phase A — owner (null for legacy pre-auth rows). OM32 keys moderation on this.
    user_id?: string | null;
    // OM14 Phase B — owning household; stamped by a DB trigger, never by the
    // client. Null for anonymous/API-route rows, which stay visible to all.
    household_id?: string | null;
    // OM77 (migration 029) — both kept by a DB trigger, never by the client. updated_at moves only when
    // title/ingredients/instructions change; last_embedded_at is the version last embedded.
    updated_at?: string;
    last_embedded_at?: string | null;
}

// OM9 — Collection re-export for convenience
export type { Collection } from './collections';
