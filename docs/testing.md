# Testing

Rules and conventions for writing tests in this codebase.

## 1. Colocated `__tests__` directories

Tests live next to the code they test, inside a `__tests__` directory created within that module's
own folder — never in a top-level test folder and never mixed into the source directory itself.

- Testing something in `src/utils/` → `src/utils/__tests__/`
- Testing something in `src/db/` → `src/db/__tests__/`
- Testing something in `src/services/` → `src/services/__tests__/`
- Testing something in `src/v1/api/routes/` → `src/v1/api/routes/__tests__/`
- Testing something in `src/middlewares/` → `src/middlewares/__tests__/`

Test files use the `*.test.ts` suffix so `bun test` discovers them automatically. Shared helpers
(DB harness, factories) live in `src/db/__tests__/helpers/` next to the module that owns them.

## 2. Test behavior, not current configuration

Tests assert what a function does — given a role that has a permission it returns `true`, given one
that doesn't it returns `false` — not the current contents of configuration data. Do not lock in
in-progress state (empty grant lists, WIP permission sets, values that are expected to change as
features are built); tests that mirror configuration become churn on every iteration. When a
function operates on configuration data, derive its test inputs from that data itself, so the tests
survive configuration changes.

## 3. Few, meaningful tests

Test only behavior that could plausibly break; do not write volumes of redundant or dummy
assertions. One or two assertions per behavior is enough. What the TypeScript compiler already
guarantees (e.g. a `diff` allowlist referencing real fields via `keyof TEntity`) needs no runtime
test. When several modules share one contract (e.g. the error classes), derive the test cases from
a single data table instead of duplicating blocks.

## 4. Test handlers in-process with `app.request()`

Hono apps are callable without opening a port: build the request, pass it to the app
(`await app.request(path, ...)`), inspect the response. Use this for route/handler tests, including
multipart bodies for file uploads — never Supertest and never a live server. This exercises
middleware, routing, validation, and handlers exactly as production runs them.

Tooling: `bun:test` only. Run with `bun run test`, watch with `bun test --watch`, coverage with
`bun test --coverage` (exclude generated artifacts such as `drizzle/**` and `auth-schema.ts`).

## 5. DB-backed tests use the dedicated test database

Tests that touch the database never run against the development database. `bun run test:setup`
(`bun src/db/__tests__/setupDb.ts`, runs automatically as part of `bun run test`):

1. Creates `restaurant_manager_app_test` — the development database name from `DATABASE_URL` plus
   `_test` — via the `postgres` admin database if missing.
2. Applies all migrations to it with drizzle-kit.
3. Truncates every application table (drizzle bookkeeping excluded) so the suite starts clean.

The harness in `src/db/__tests__/helpers/db.ts` exports the ready-to-use drizzle executor (`testDb`,
pool max 5) plus `truncateAllTables()` / `closeTestDb()`. Test data factories (`createTestUser`,
`createTestOrganization`, `createTestWorkspace`, `addOrganizationMember`, `addWorkspaceMember`)
live in `src/db/__tests__/helpers/factories.ts`, along with the one-call tenancy bundles:
`createTenant` (DB rows only, for service tests) and `createTenantWithSession` (signs the owner up
through the api, creates organization + default workspace via `POST /organizations/account`, and
returns the persisted rows plus the session cookie — use it to arrange an authenticated
workspace-scoped request).

Code that uses the shared `db` instance (route handlers, Better Auth, middlewares) is pointed at
the test database by `src/db/__tests__/helpers/envPreload.ts`, which `bun test` loads via
`--preload` before any module reads `DATABASE_URL`.

Because of this, always run tests through `bun run test` — running `bun test <file>` directly skips
the preload and would hit the development database.

## 6. DB tests are isolated by unique data, not by truncation

`bun test` runs all files in one process with shared module state. Two consequences:

- Never close the shared harness client in a test file (`afterAll(closeTestDb)` in one file breaks
  every file after it). Connections are process-scoped and die with the test run.
- Never truncate in `beforeEach`/`beforeAll` of a test file — it wipes rows other files are still
  using. Isolation comes from factories generating unique data (nanoid emails, usernames, slugs),
  with every test asserting only the rows it created. The suite-wide truncate happens once, in
  `test:setup`.

## 7. Test services directly, with real rows

Services are constructed against `testDb` (`new SomeService(testDb)`), seeded with the factories,
and asserted against the rows they return or the tables they write — including the `activity_logs`
rows mutations must produce. Prefer asserting the persisted state over re-deriving it from return
values. Do not duplicate coverage: when an orchestration service already exercises a dependency's
path (e.g. `AccountsService` covers `createOrganization`), test the remaining paths of that
dependency instead of repeating the same test.

## 8. Scenario tests: persona journeys across the whole api

`src/v1/api/__tests__/scenarios/` holds the journey suite: persona-driven end-to-end stories
(onboarding, staffing, menu build, inventory ops, events & webhooks) driven through the real
`apiV1Routes` with `app.request()`, one file per journey (`*.scenario.test.ts`) plus a shared
`helpers.ts` for personas, uploads, polling, the local webhook receiver, and SSE stream reading.

What they are for — the seams the per-route tests cannot see:

- **Mount-zone order.** The router's middleware position is load-bearing; only a request walking
  the real router catches a mis-ordered mount.
- **The permission matrix across personas.** Owner → org admin → workspace admin → member
  transitions, including the 403s on the way, only show up with multiple signed-in actors hitting
  the same tenant.
- **Cross-aggregate integration.** Session cookies across calls, real multipart uploads, the
  composite reads (POS menu, stock projection), and post-commit events (SSE fan-out, signed
  webhook delivery against a local receiver).

Rules that keep them stable:

- Assertions stay light: status codes plus a few key fields. Contract coverage belongs to the
  colocated route tests; the scenario's job is the flow, not the payload.
- Every journey mints its own tenant through the api (unique data, per §6) — no shared fixtures.
- Branch/lifecycle routes (PO cancel, invitation revoke/decline, member removal, ingredient
  archive, …) are woven in as short beats inside the journeys where they fit the story.
- Journey 5 registers the channel subscribers (`registerChannelSubscribers()`) and always cleans
  up in `finally` (`unregisterChannelSubscribers()`, `resetSseRegistry()`, `receiver.stop()`); it
  quarantines foreign pending webhook rows before mutating so the global delivery-worker claim
  stays deterministic (same pattern as the `webhookDeliveryWorker` tests).
- Upload assets are tracked and removed in `afterEach`; every wait is a deadline-bounded poll.

Each new phase **extends the scenario suite**: add this phase's routes as beats in the matching
journey (or a new journey file) as part of the phase's testing plan — see `docs/plan.md`.
