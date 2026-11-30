// OM76 — ask the server to re-embed one recipe, fire and forget.
//
// Called after OM75's `saveThenDropStale` has dropped the recipe's stale vector. Not awaited and never
// throws: if it fails, the recipe stays without a vector until the next admin Sync (the OM75 behaviour).

import { apiFetch } from './apiFetch';

export function requestReembed(recipeId: string): void {
    void apiFetch(`/api/recipes/${encodeURIComponent(recipeId)}/embed`, { method: 'POST' })
        .then((res) => {
            if (!res.ok) console.warn(`OM76: re-embed of ${recipeId} answered HTTP ${res.status}; the next Sync will catch it.`);
        })
        .catch((e) => console.warn(`OM76: re-embed of ${recipeId} failed; the next Sync will catch it.`, e));
}
