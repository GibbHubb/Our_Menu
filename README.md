# Our Menu

[![CI](https://github.com/GibbHubb/Our_Menu/actions/workflows/ci.yml/badge.svg)](https://github.com/GibbHubb/Our_Menu/actions/workflows/ci.yml)

A shared recipe box, shopping list and pantry for one household, with AI helpers on Gemini's free tier. Built for
Max and Bron's kitchen, where both of them use it.

**Live:** https://our-menu-omega.vercel.app (no account needed: signed-out visitors get a read-only demo kitchen)

![The signed-out demo kitchen](docs/media/demo-kitchen.png)

**Stack:** Next.js 16 (App Router) · React 19 · TypeScript · Supabase (Postgres, Auth, row-level security, pgvector) ·
Gemini free tier · Tailwind v4 · Vercel

**Tests:** 348 Vitest tests; CI runs typecheck, lint, test and build on every push.

## What's interesting here

- **A demo kitchen that can't leak or be vandalised.** Signed-out visitors browse sample recipes built from data that
  already ships in this repo, so a guest never queries Supabase ([`src/lib/demo.ts`](src/lib/demo.ts),
  [`demo.test.ts`](src/lib/__tests__/demo.test.ts)).
- **Households on row-level security.** Reads are scoped to the caller's household by RLS, and joining or leaving goes
  through `SECURITY DEFINER` functions, so the client never writes the membership tables directly
  ([`src/lib/households.ts`](src/lib/households.ts), [`supabase/migrations/`](supabase/migrations)).
- **One flag per AI feature.** Ask Chef chat, semantic search, meal-plan generation, nutrition estimates, receipt
  scanning and substitutions each follow their own flag, read at request time. A disabled feature answers 503 and its
  button disappears ([`src/lib/aiFeatures.ts`](src/lib/aiFeatures.ts)). The AI features are for signed-in households;
  the demo kitchen doesn't show them.
- **Semantic search on Gemini embeddings** stored in pgvector, and a recipe is re-embedded when it is edited
  ([`src/lib/embeddings.ts`](src/lib/embeddings.ts), [`src/lib/reembed.ts`](src/lib/reembed.ts)).
- **Recipe import from a URL**: JSON-LD first, the LLM as a fallback, behind an SSRF guard
  ([`src/lib/recipeImport.ts`](src/lib/recipeImport.ts), [`src/app/api/import-url/route.ts`](src/app/api/import-url/route.ts)).
- **A shopping list that works with no signal.** Reads are cached and ticks are queued and replayed later, with no
  service worker ([`src/lib/offline.ts`](src/lib/offline.ts), [`offline.test.ts`](src/lib/__tests__/offline.test.ts)).
- **Metric and US units**, including cups to grams for known ingredients via a density table
  ([`src/lib/unitConversion.ts`](src/lib/unitConversion.ts)).
- **The unit suite can't touch the network**: any `fetch` from code under test throws and fails that test
  ([`setup.noNetwork.ts`](src/lib/__tests__/setup.noNetwork.ts)).

## Features

- **Recipe library**: card grid with category, season and diet filters, and a per-recipe detail view
- **Add, edit and import recipes**: by hand or from a recipe URL
- **Cooking notes**: per-recipe notes saved to the database
- **Shopping list and pantry**: tick ingredients from a recipe or the pantry onto one list
- **Meal plan**: plan the week's meals
- **Households**: invite someone by link and share one kitchen
- **Decision maker**: can't decide what to cook? Tap the wand and let the app pick
- **Installs on a phone**: Add to Home Screen gives a full-screen app

## Tech Stack

| Layer | Technology |
|-------|-----------|
| Framework | Next.js 16 (App Router), React 19 |
| Language | TypeScript |
| Database | Supabase (PostgreSQL, row-level security, pgvector) |
| Auth | Supabase Auth |
| Styling | Tailwind CSS v4 · clsx · tailwind-merge |
| Animation | Framer Motion |
| Icons | Lucide React |
| AI | Gemini free tier: chat through the OpenAI-compatible endpoint ([`src/lib/llm.ts`](src/lib/llm.ts)), embeddings in [`src/lib/embeddings.ts`](src/lib/embeddings.ts) |
| Hosting | Vercel |

## Getting Started

### 1. Clone & install
```bash
git clone https://github.com/GibbHubb/Our_Menu.git
cd Our_Menu
npm install
```

### 2. Set up environment variables
Create `.env.local` with your Supabase project URL and anon key:
```env
NEXT_PUBLIC_SUPABASE_URL=your_supabase_url
NEXT_PUBLIC_SUPABASE_ANON_KEY=your_supabase_anon_key
# Optional: turns the AI features on (Gemini free tier). Without it they stay hidden.
GEMINI_API_KEY=your_gemini_key
# Optional: switch single AI features off, for example AI_DISABLE=search,nutrition
AI_DISABLE=
```

### 3. Set up the database
The schema is the numbered sequence in `supabase/migrations/`, applied in order. What each table means, how
migrations are applied, and the one gap in rebuilding from scratch (the `recipes` base table predates the sequence)
are in [`docs/technical/data-model.md`](docs/technical/data-model.md). Do not run anything in `supabase/legacy/`.

### 4. Run the dev server
```bash
npm run dev
```
Open [http://localhost:3000](http://localhost:3000).

## Project Structure

```
src/
├── app/
│   ├── api/            # Route handlers: chat, substitutions, nutrition, meal-plan, receipts,
│   │                   # import-url, recipes (embed, search), ai-status, health, keepalive
│   ├── recipe/         # Recipe detail pages
│   ├── pantry/         # Pantry
│   ├── shopping/       # Shopping list
│   ├── meal-plan/      # Meal planner
│   ├── households/     # Household members and invites (joined via /join/[code])
│   ├── r/              # Public share link for one recipe
│   ├── layout.tsx
│   └── page.tsx        # Main recipe grid
├── components/
│   ├── AppShell.tsx        # Shared header and tabs for every page
│   ├── PrimaryNav.tsx      # Recipes / Pantry / Shopping list tabs
│   ├── MenuContainer.tsx   # Main container + state (the demo kitchen when signed out)
│   ├── DemoRecipeView.tsx  # Read-only recipe view for the demo kitchen
│   ├── ChatAgent.tsx       # Ask Chef chat panel
│   ├── ReceiptScanner.tsx  # Reads items off a receipt photo
│   ├── DecisionMaker.tsx   # Random meal picker
│   ├── AddRecipeModal.tsx  # Add new recipe form
│   ├── EditRecipeModal.tsx # Edit existing recipe
│   ├── IngredientList.tsx  # Ingredient display
│   ├── MasonryGrid.tsx     # Responsive card grid
│   ├── RecipeCard.tsx      # Individual recipe card
│   └── ShoppingList.tsx    # Shopping list editor
└── lib/
    ├── types.ts            # Recipe & Category types
    ├── supabaseClient.ts   # Supabase instance
    ├── aiFeatures.ts       # Per-feature AI flags
    ├── llm.ts              # Gemini chat client
    ├── embeddings.ts       # Gemini embeddings for semantic search
    ├── demo.ts             # The signed-out demo kitchen
    ├── offline.ts          # Shopping list cache and write queue
    ├── recipeUtils.ts      # Shared recipe helpers
    ├── constants.ts
    ├── initialData.ts
    └── __tests__/          # Vitest suite
scripts/
├── extract_ingredients.ts  # Bulk ingredient extractor
└── probe_add_recipe.ts
```

## Recipe Categories

`Want to Cook` · `Mains` · `Soup` · `Snacks` · `Breakfast` · `Sweets` · `Midweek` · `Cheap and Healthy` · `Salad` · `Pasta` · `Winter Warmer`

## Scripts

```bash
npm run extract-list   # Extract and consolidate ingredients from all recipes
npm run dev            # Start development server
npm run build          # Production build
npm run lint           # ESLint, warnings fail
npm run typecheck      # tsc --noEmit
npm test               # unit suite (offline, vitest)
```

### Checks that run on every push

`.github/workflows/ci.yml` runs `npm ci`, `typecheck`, `lint`, `test` and `build`, in that order, on every push and
PR, cheapest first. Run the same four locally before pushing; CI uses the identical commands.
It needs no secrets and does not deploy: Vercel still builds `main` itself.

## Git Workflow

Branches: `feature/*` / `fix/*`, merged into `main`

Commit convention (Conventional Commits):
```
feat(recipes): add multi-category support
fix(shopping-list): persist list on modal close
chore(deps): bump next to 16.1.6
```
