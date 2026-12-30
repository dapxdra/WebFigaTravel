# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Repository layout

This repo contains a single project, `figatravel-react/`, a React + TypeScript + Vite SPA (a marketing/booking site for a Costa Rica transfer company) with a Supabase backend. All commands below are run from `figatravel-react/`.

## Commands

```bash
npm install       # install deps
npm run dev       # start Vite dev server
npm run lint      # eslint .
npm run build     # tsc -b && vite build (type-check + production build)
npm run preview   # preview the production build
```

There is no test runner configured in this project. After any code change, run `npm run lint` and `npm run build` — both must pass before considering a change done.

Windows note: in PowerShell, prefer `npm.cmd` over `npm` to avoid execution policy issues.

## Architecture

The app follows a hexagonal/clean-architecture layering under `src/`:

- `domain/` — entities, repository interfaces (ports), and use-cases (business rules). Framework-agnostic, no React or Supabase imports.
- `application/bootstrap/container.ts` — the single place where use-cases are wired to concrete infrastructure repositories (manual DI, no framework). Add new use-case/repository pairs here.
- `infrastructure/supabase/` — concrete adapters implementing the domain repository interfaces via Supabase. `supabaseClient.ts` centralizes client creation; all other files in this folder must reuse it rather than creating ad hoc clients.
- `presentation/` — React: `pages/` (route-level), `components/` (reusable UI, including `components/payment/` for the Tilopay checkout flow), `hooks/` (view-model hooks that orchestrate use-cases for a page), and `auth/` (Supabase-backed auth context/provider and route guards).
- `shared/config/env.ts` — typed access to `import.meta.env` (`VITE_`-prefixed vars) and `hasSupabaseConfig` guard.

Keep layer boundaries intact: UI logic in presentation hooks/components, business rules in domain use-cases, and IO in infrastructure repositories. Don't move business logic into presentation files.

Routing is composed in `src/App.tsx` (`react-router-dom`, `BrowserRouter`). Shared nav/footer is `SiteLayout.tsx`, wrapping most routes; `/admin` is wrapped in `AdminGuard`. Routes:

- `/` Home, `/destinations`, `/destinations/:slug`, `/book-online` (reservation + Tilopay payment), `/pago/respuesta` (payment result, verified server-side), `/faq`, `/about-us`, `/contact`, `/admin` (guarded), `/auth/reset-password` (outside `SiteLayout`).

### Supabase

- Env vars must be `VITE_`-prefixed to be exposed to the browser build: `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY` (see `.env.example`).
- Repositories map Supabase rows to domain entities and throw user-facing errors. Several repositories fall back to mock data / no-op when Supabase env vars are absent (demo mode) — preserve that fallback unless a task explicitly requires real-only behavior.
- SQL schema/policies live inline in `README.md`; migrations under `supabase/migrations/` are additive (Tilopay payment fields, RLS policy tweaks). Edge Functions live under `supabase/functions/` (`get-tilopay-token`, `verify-tilopay-payment`) — these run on Deno, not the Vite/browser toolchain, and are excluded from ESLint (`eslint.config.js` ignores `supabase/functions`).
- Admin panel behavior depends on Supabase RLS policies; without auth or correct policies expect authorization errors.

### Auth

- Auth state is centralized in `presentation/auth/AuthProvider.tsx`; route protection in `presentation/auth/AdminGuard.tsx`. Don't duplicate auth state elsewhere.
- Supports email/password login and optional Google OAuth for `/admin`, plus password recovery via `/auth/reset-password`. OAuth redirects are origin-based (`window.location.origin`), so Supabase provider redirect settings must include every deployed origin.

### Payments (Tilopay)

- Payment flow uses the Tilopay embeddable SDK client-side only — never the server-to-server API directly, and Tilopay credentials (`TILOPAY_API_USER/PASSWORD/KEY`) live only as Supabase Edge Function secrets, never in the frontend or `VITE_` vars.
- `CreatePendingReservation`, `GetTilopaySdkToken`, `VerifyTilopayPayment` use-cases + `SupabaseReservationRepository` implement the flow; SDK loading lives in `presentation/lib/tilopaySdk.ts`, checkout UI in `presentation/components/payment/`.
- The redirect URL passed to `Tilopay.InitTokenize` is built at runtime as `window.location.origin + '/pago/respuesta'`, so it works unmodified on localhost, Vercel previews, and production.
- Only the service role (used by Edge Functions) can mark a reservation `paid`/`failed`; the anon/authenticated insert policy only allows `status = 'pending'`.
- The `/pago/respuesta` check only ever writes `paid`; a declined or in-process payment is reported (`failed`/`pending` response) but the row stays `pending`. A `pg_cron` job (migration `20261229000000_schedule_tilopay_reconcile.sql`) calls `verify-tilopay-payment` with `{ action: 'reconcile' }` and the `x-reconcile-secret` header (Edge secret `TILOPAY_RECONCILE_SECRET`, mirrored in Vault) every 30 min: it marks `paid` once Tilopay approves (bank authorizations can take days) and `failed` only after 7 days. Tilopay errors, an empty `/consult` list or an empty `code` are "unknown", never a decline.
- Package bookings: the `amount`/`currency` the browser sends are ignored — a `before insert` trigger on `lead_requests` (migration `20261109000000_enforce_package_reservation_amount.sql`) overwrites them from `travel_packages`.
- Frontend needs a non-secret `VITE_TILOPAY_SDK_URL` env var. jQuery (required by the Tilopay SDK) is loaded from a pinned CDN URL hardcoded in `presentation/lib/tilopaySdk.ts`, not an env var.
- `lead_requests` also carries `pickup_time`, `pickup_location`, `dropoff_location` (added by `supabase/migrations/20260825000000_add_pickup_dropoff_time_fields.sql`); `dropoff_location` is auto-filled from the selected package's `destination`, `pickup_time` from the booking form's time-grid slot, and `pickup_location` is a free-text field the customer fills in (hotel/address).

### FIGA reservas sync (Firestore)

- Right after `verify-tilopay-payment` marks a reservation `paid` (never on `failed`/`pending`), it POSTs the reservation to `reservasFIGA`'s external integration endpoint (`app/api/integrations/reservas`, see that repo's README) via `syncReservationToFiga` in the same edge function. This is server-to-server and best-effort: a FIGA outage is logged but never blocks the paid response to the customer.
- Requires Supabase Edge Function secrets `FIGA_RESERVAS_WEBHOOK_URL` and `FIGA_RESERVAS_WEBHOOK_SECRET` (and optionally `FIGA_RESERVAS_WEBHOOK_HMAC_SECRET` to sign requests), set via `supabase secrets set` — never as `VITE_` vars. If unset, the sync silently no-ops (warns in logs).
- `source` is always `"figa-web"` and `externalReservationId` is the Tilopay `order_number`, so FIGA's idempotency keeps retries/replays safe. `proveedor` is the constant `"Figa Web"`. `travelers` is the total head count; `NI` comes from `lead_requests.children` (only custom routes collect it, package bookings leave it `0`) and `AD = travelers - children`.

### Custom routes (km pricing, Google Maps)

- `RouteSearchCard` ("Where are you headed?", on Home and `/book-online`) uses Google Places Autocomplete (Places API New, data API, Costa Rica only) via `presentation/lib/googleMaps.ts` with the browser key `VITE_GOOGLE_MAPS_API_KEY` (restrict by HTTP referrer). Home hands the search to `/book-online` through router state.
- Price is computed **only** in the `custom-route-booking` Edge Function (actions `quote` / `reserve`) from the Google Routes API driving distance, using the server secret `GOOGLE_MAPS_SERVER_API_KEY`. Max 18 passengers.
- The km charged are vehicle base → pickup → drop-off. The base is private and lives only in the Edge secret `VEHICLE_BASE_COORDINATES` (`lat,lng`; quotes fail if it is missing): never commit it, store it or return it (or the total billed km) to the browser. `distanceKm`/`distance_km` and the duration are only the customer's trip (pickup → drop-off).
- Pricing rules live in the single-row table `custom_route_pricing` (migration `20261016000000_add_custom_route_pricing.sql`), edited from `/admin` (`CustomRoutePricingEditor`). Model: 3 km tiers with a USD/km rate for the 5-passenger vehicle (default $1.80 up to 120 km); after the last tier the price stays flat; 6–8 and 9–18 pax = 5-pax price × multiplier (no per-seat discounts: every passenger count in a group pays the same); optional minimum fare; total rounded to whole USD. The edge function reads the row with the service role (60 s cache, fails closed on DB errors). The formula exists twice — `src/domain/entities/CustomRoutePricing.ts` (admin preview + validation) and the edge function — keep them in sync. The browser never sends a price.
- `reserve` recomputes the price and inserts the row with the service role (`package_id` null, `children`, `distance_km`; migration `20261005000000_add_custom_route_fields.sql`). The browser insert policy only allows package bookings. `verify-tilopay-payment` refuses to mark `paid` when Tilopay's charged amount is below the stored amount.

## Conventions

- TypeScript strict mode is enabled; keep type-only imports where applicable.
- Public UI copy is translated (see "Languages (i18n)" below): never hardcode visible text in public pages/components; add it to `presentation/i18n/messages/en.ts` and to every other language file. The admin panel, `/auth/reset-password` and errors thrown by repositories/use-cases stay English-only.

### Languages (i18n)

- Languages: en (source), es, fr, pt, it, de, ru — listed in `presentation/i18n/locales.ts`. No i18n library: `I18nProvider` (wraps the app in `App.tsx`) + `useI18n()` returns `m` (the typed message catalog), `locale` and `setLocale`. The selector is `components/LanguageSwitcher.tsx` in the nav.
- `messages/en.ts` defines the `Messages` type; every other file is typed `Messages`, so a missing key fails `tsc`. Strings needing values/plurals are functions (Russian uses `Intl.PluralRules`). Non-English files are lazy-loaded chunks; the choice is stored in `localStorage` (`figa-locale`), else the browser language is used.
- Content from `data/siteContent.ts` (destinations, fleet, priorities, FAQ) is translated via `messages.content` and merged by `useSiteContent()` (`i18n/localizeContent.ts`). Keep translated `attractions`/`travelTips` in the same order as English. Reviews stay in their original language; package titles/descriptions come from Supabase untranslated.
- SEO stays English: the prerender always renders English, and `usePageMeta`/`useJsonLd` keep using the English data. The first client render is English too; the saved language is applied after mount.
- Adding a language: add it to `SUPPORTED_LOCALES`, create `messages/<code>.ts` typed `Messages`, and register its loader in `I18nProvider.tsx`.
- Reuse existing CSS classes/patterns in `src/index.css` before adding new ones; avoid CSS-in-JS or new styling systems. Preserve existing breakpoints.
- Prefer small, local, minimal-diff edits over broad rewrites or unrelated refactors.
- Never hardcode secrets or service-role keys in source.

### SEO / AI search (prerender)

- `npm run build` also runs `vite build --ssr src/entry-server.tsx` + `scripts/prerender.mjs`, which renders every route in `prerenderRoutes` (`entry-server.tsx`) to static HTML (`dist/faq.html`, `dist/destinations/<slug>.html`, …) so crawlers that don't run JS (GPTBot, ClaudeBot, PerplexityBot) read the content. It also generates `sitemap.xml`, `llms.txt` and `llms-full.txt` from `siteContent.ts` — don't add those to `public/`.
- `usePageMeta`/`useJsonLd` record tags into `HeadCollectorContext` during prerender; keep using them (not direct `document.head` edits) so tags land in the static HTML. Browser APIs (`window`, `document`) must stay inside effects/handlers, never in render.
- New public routes must be added to `prerenderRoutes`. `vercel.json` uses `cleanUrls` and falls back to `spa.html` (noindex shell) for client-only routes.
- FAQ answers in `faqItems` are "answer first" and self-contained (they name Figa Travel and include concrete facts) so AI assistants can quote them.

## Deployment

Deploys to Vercel as a static Vite build (build command `npm run build`, output dir `dist`). Vercel project env vars must include `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` (and the Tilopay `VITE_` vars above). Supabase Edge Function secrets are configured separately via `supabase secrets set ...` / `supabase functions deploy <name>` and are not part of the Vercel build.

## Rules

- Keep the code simple to undestand
- Always create data-cy for the html
- Comment the most complex code
- Write efficient code
- When writing the code, doit in the most secure way