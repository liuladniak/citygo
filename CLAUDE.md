# CityGo

Production tour-booking platform for Istanbul city tours. It is also the owner's main portfolio project, so code quality and a clear commit history matter.

## Apps
- `client/` – public site. React + Vite, SCSS, Redux Toolkit, Stripe.
- `dashboard/` – staff dashboard. React + TypeScript + Vite, shadcn/ui.
- `server/` – Express API (ES modules, Drizzle, Knex is gone). Feature code is TypeScript in `server/modules/`; `index.js`, `modules/ai/ai.routes.js` and the `services/` email and AI helpers are still JS. Postgres on Supabase, auth via Supabase.
- `ai-service/` – FastAPI service behind the Milo chat widget (Gemini).
- `notifications/` – BullMQ worker (TypeScript) that sends emails via Brevo SMTP.
- `scripts/seeder/` – Python seeder for dashboard demo data.

## Branches and deploys
- Work on a feature branch off `develop`, then open a PR into `develop`.
- Push to `develop` deploys **staging** (`/var/www/citygo-staging`, `docker-compose.staging.yml`).
- Merging `develop` into `main` deploys **production** (`/var/www/citygo`).
- Deploys run through GitHub Actions on a self-hosted runner on the VPS.
- Never push directly to `main`.

## Working rules
- **Push only when the owner says so.** Show the diff first.
- Staging first. Production only after the owner has checked staging.
- One step at a time. Do not bundle unrelated changes in one commit.
- The owner commits with single quotes: `git commit -m 'fix(cart): ...'`.
- Never put secrets in the repo. Env var names are fine, values are not.
- When a change makes a statement in this file untrue, propose the edit to this file in the same PR.

## Testing
Keep tests few and high-value. Do not aim for coverage numbers.
- Always test: money and price calculation, payment-intent rules, date handling, role and permission checks, and anything that can lose or corrupt data.
- Test pure logic that is easy to get wrong (for example keyword matching, rate limits, status flows).
- Skip: styling, thin wrappers around libraries, and one-off scripts.
- Add the tests in the same PR as the feature and run them before opening the PR.
- Tools: `vitest` in `client/` (`npm run test:run`), `vitest` in `server/` (`npm test`). The dashboard has no test runner yet.
- Server database tests: `cd server && npm run test:db` runs `*.db.test.ts` against a throwaway local Postgres built from `db/drizzle/schema.ts` (no Supabase needed). Use them for routes that read or write money, bookings or other data; helpers are in `server/test/`.

## Run locally
- client: `cd client && npm run dev`
- dashboard: `cd dashboard && npm run dev`
- server: `cd server && npm run dev` (tsx watch; port comes from the `PORT` env var, default 8080). `npm run build` compiles to `dist/`, which is what the Docker image runs (`node dist/index.js`); `npm run typecheck` checks types only.
- dashboard lint: `cd dashboard && npm run lint` (ESLint 10 flat config in `eslint.config.js`). Errors must be zero. The remaining warnings are older `any` types and hook dependency notes: fix them when touching that file.
- Env files: `.env` per app, and `.env.staging` on the VPS.

## Gotchas
- Staging client intentionally uses the production API, so production `ALLOWED_ORIGINS` must include the staging URL.
- `prometheus.yml` is a mounted file. A deploy does not always update it, so edit it on the VPS.
- The shared Docker network is `citygo-shared-network`. Recreating it can drop Nginx Proxy Manager's port bindings.
- The API trusts exactly one proxy hop (`trust proxy` = 1, Nginx Proxy Manager). If another proxy or CDN (for example Cloudflare) is ever put in front, update that number or rate limits and `req.ip` will be wrong.
- Nginx Proxy Manager needs Websockets Support turned on for any socket host.
- Milo conversations (what visitors type or tap, and Milo's replies) are saved, redacted, with 90-day retention, in `milo_messages` (one row per message; order by `id`, `role` is visitor, milo or agent). The table SQL is `server/db/sql/001_*`, `002_*` and `003_milo_conversations.sql`, applied in order by hand in the Supabase SQL editor. Replies come from the browser, so treat the data as untrusted when displaying it.
- Milo's AI fallback (`POST /api/ai/chat` to `ai-service` to Gemini) is OFF unless `AI_ENABLED=true` in the VPS `.env` (one `.env` serves `main-api` and `ai-service`). Daily caps: `AI_DAILY_LIMIT_PER_IP` (default 5) and `AI_DAILY_LIMIT_GLOBAL` (default 150), counted in Redis. Model comes from `GEMINI_MODEL`. Optional `AI_OWNER_KEY` (long random secret in the VPS `.env`) lets the owner skip the per-IP cap by setting `localStorage.milo_owner` in their own browser; the site-wide cap still applies. Keep billing OFF on the Google project (free tier cannot charge), and send nothing personal: free-tier content may be used by Google. Apply the `002` SQL before AI answers are logged.
- Milo human handoff: visitors ask for a person via `POST /api/milo/handoff` (3 per IP per hour, 30 per day) and chat over Socket.IO on the API host (`/socket.io`, so the API proxy host needs Websockets Support in Nginx Proxy Manager). Only a Supabase user whose `user_roles.role` is `admin` can connect as the agent. Requests nobody answers within 5 minutes become `missed`. Telegram only notifies (`TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, optional `MILO_AGENT_NAME`, `MILO_CONSOLE_URL`) and does nothing when unset. Tables: apply `server/db/sql/004_milo_handoff.sql` (visitor name and email are optional, kept 90 days). On the visitor side the widget (`client/src/components/MiloChat/useHumanChat.js`) keeps the chat pass in `sessionStorage` (`milo_handoff_token`) so a reload resumes the chat; the "Talk to a person" chip opens the request form, and "No thanks" shows the old contact answer.
- Milo console: the dashboard page `/milo` (sidebar item "Milo", admin only). The owner flips "Available" on to connect over Socket.IO with their Supabase token; visitors then see "Liu is online". It defaults to away, and the choice is remembered per browser. Sound is on by default (toggle on the page). Point `MILO_CONSOLE_URL` at `https://<dashboard-domain>/milo`. Visitor text is untrusted, so render it as plain text only.
- Milo review: the dashboard page `/milo/review` (admin only, linked from the Milo page) reads `GET /api/milo/review?days=` and `GET /api/milo/review/:sessionId`, which require the `admin` role inside the router itself. Visits are classed as person, waiting, missed, unanswered (Milo had no match) or bot by `server/lib/miloReview.ts`. "Questions Milo couldn't answer" lists visitor messages with source `none`, most asked first: use it to decide what to add to `faq.js`.
- Schema changes: edit `server/db/drizzle/schema.ts`, write the SQL by hand in `server/db/sql/` and apply it in the Supabase SQL editor (`005_performance_indexes.sql` is the latest). `db/drizzle/0000_baseline.sql` is a snapshot of the whole schema made by `drizzle-kit generate`; never run it on the live database. Tests build their own database from `schema.ts`.
- FAQ content lives in `client/src/data/faq.js`. It feeds both the Help & Contact page and Milo's typed-question matching (`miloMatch.js`). Edit answers and keywords there only.
- Dashboard design: `dashboard/DESIGN.md` is the source of truth (type scale and roles, colour and status tones, page widths, radius, components, checklist). Read it before any dashboard UI work and update it in the same PR when a rule changes. Booking status colours come only from `dashboard/src/lib/status.ts` (tokens `success`, `warning`, `info`, `danger` in `App.css`). Typography: Inter (self-hosted via `@fontsource-variable/inter`), fluid type scale and tokens in `dashboard/src/App.css`. Page titles use `page-title`, subtitles `page-description`, section headings `section-title`; do not hand-pick `text-2xl font-bold` on new pages. Keep body text at `text-sm` or larger. Detail pages are built from `Panel`, `DetailList`/`DetailRow` (`components/DetailPanel.tsx`) and `StatusBadge`; start from `pages/BookingDetails.tsx`.
- Roles come from the `user_roles` table (`requireRole` in `server/middleware/auth.js`). Never decide roles in the client.
- Dates are `YYYY-MM-DD` strings. Compare them as strings, not with `setHours`, because the VPS runs in UTC.
- Public site design: `client/DESIGN.md` is the source of truth (type scale, colour tokens, spacing, breakpoints, radius and shadow, components, checklist). Read it before any client UI work and update it in the same PR when a rule changes. The client and dashboard are meant to look different; each follows its own guide.

## Never
- No destructive seeder runs against real data. The seeder only touches rows with the seed email domain.
- No unauthenticated endpoints that issue sessions.
- No real customer data in logs, tests or screenshots.

## Roadmap
- Milo chat: guided FAQ chips first, then a rate-limited AI fallback, then a human handoff (Socket.IO + Telegram) with recorded transcripts.
- Server layout (migration of the main routes is done): one folder per feature in `server/modules/<name>/` (`*.routes.ts` wires `validate()` and a controller, `*.controller.ts` stays thin, `*.service.ts` holds the logic and Drizzle queries, `*.schemas.ts` holds the zod schemas). Errors are thrown as `HttpError` (`lib/errors.ts`) and answered by `middleware/errorHandler.ts`. `modules/payment/` is a good example. The Milo routes (`modules/milo/`) and AI route (`modules/ai/`) were moved as they were and are not yet split into controller, service and schemas. `create-payment-intent` takes the guest from the sign-in token (`requireClientAuth`); guests read their own bookings at `/api/client/bookings`, and `/api/bookings` is staff only.
