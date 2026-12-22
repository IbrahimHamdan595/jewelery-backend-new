# Node Rebuild: Phase 14 (PDFs, Production Setup, Retiring Python) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Who does what.** Every task title says who runs it:
- **[subagent]**: built and tested by an implementer subagent.
- **[controller]**: run by the controller session.
- **[OWNER]**: run by the owner from the written notes in Task 14.

No subagent and no controller step touches Neon, Render or Vercel. The only remote action in Tasks 1–13 is a `git push` of this branch to GitHub, so CI can build the Docker image (Task 9).

**Goal:** Ship the last phase in three parts.
- **PDFs.** The AR statement, the AR invoice, the vendor bill and the three financial statements are rendered as PDFs by headless Chromium from the same HTML Python used. Rendering happens off the request thread, which fixes P7.
- **Production setup.** Build the Docker image Render runs and make the process production-ready: compiled start, graceful shutdown, a startup schema check. Move CI off the Node 20 actions. Write the owner's step-by-step launch notes.
- **Retiring Python.** Sort every carry into build or leave, then remove the Python-only tooling once the owner deletes `jewelry_backend/`.

**Architecture:**

PDF rendering lives in `src/core/`, in three pure-or-thin layers:
- **`pdf-html.ts`, pure.** Python's `core/pdf.py` shell, ported line for line: the CSS, the branded `dir`-aware document, and the escaped table. It adds a CSP `<meta>` that blocks every fetch and script.
- **`pdf-documents.ts`, pure.** The six document builders and their bilingual label packs, copied from `ar.py`, `expenses.py` and `statements.py`, plus the Phase 9/11 decision 3a opening row.
- **`pdf-renderer.ts`, the only file that touches Chromium.**
  - One `playwright-core` Chromium headless shell per process. It is launched at boot in production, so no request waits on a launch, and relaunched after a crash.
  - Each document gets a fresh browser context with JavaScript off and every network request aborted.
  - At most 2 documents render at once; the rest wait in order.
  - A 20 s cap per request answers 503.
  - Node only awaits Chromium over a pipe, so the event loop and every till stay free (P7).

Routes and wiring:
- `src/routes/pdf/` holds the invoice and bill PDF routes; the statement and financial-statement PDFs are the existing `format=pdf` branches.
- The renderer is a Fastify decoration (`app.pdf`, like Phase 4's `app.goldRates`). Route plugins need no new options, and tests swap in a fake.

Production pieces:
- A multi-stage `Dockerfile` on `node:26-bookworm-slim`: `npm ci --omit=dev`, the Chromium headless shell with its system libraries, `fonts-noto-core` (which ships Noto Naskh Arabic, as Python's image did), and the non-root `node` user running `node dist/server.js`.
- `src/server.ts` runs a schema check before listening and closes cleanly on SIGTERM.
- CI gains an `image` job that builds the image, runs it against Postgres and smoke-tests a real Arabic PDF.

Launch is owner-run from the notes in Task 14, with a dress rehearsal on the emptied Neon database that is wiped again before real data goes in.

Choices made for scale rather than copied from Python are marked **[SCALE]**.

**Tech Stack:**
- Fastify 5.12.8, TypeScript 6 strict ESM with `.js` suffixes, Drizzle 0.45.4 on Postgres 17, Zod 4.6.7, decimal.js 10.6.0, Vitest 5.1.2, StrykerJS 10.1.1.
- **One new dependency: `playwright-core`.**
  - Checked with Context7 on 2026-12-09: the latest release line is 1.65 (main is 1.66.0-next), bundling Chromium 158.0.8127.18.
  - The implementer pins the newest 1.65.x exactly (`npm view playwright-core@1.65 version`), as every other dependency is pinned.
  - APIs used, all present in 1.65: `chromium.launch({ args, handleSIGINT, handleSIGTERM, handleSIGHUP })`, `browser.on('disconnected')`, `browser.newContext({ javaScriptEnabled })`, `context.route('**/*', r => r.abort())`, `page.setContent(html, { waitUntil: 'load' })`, `page.pdf({ preferCSSPageSize, printBackground })` (returns a Buffer), `context.close()`, `browser.close()`.
  - CLI: `npx playwright-core install --with-deps --only-shell chromium`. `--only-shell` installs only `chromium-headless-shell`, which headless launches use. `PLAYWRIGHT_BROWSERS_PATH` sets the folder.
- **No migration.**
- **CI actions** (Context7, 2026-12-09): `actions/checkout@v7` and `actions/setup-node@v7` (both on node24), `actions/cache/restore@v6` and `actions/cache/save@v6`. None of their breaking changes touch this repo: setup-node v6 dropped `always-auth` and auto-caches only with a `packageManager` field (this repo keeps `cache: npm`); v7 dropped the dummy `NODE_AUTH_TOKEN`; cache v5/v6 moved to node24 and ESM.
- **Hosting facts** used by the notes (Context7, 2026-12-09):
  - **Render:** `PORT` defaults to 10000 and the server must bind `0.0.0.0`; health check path `/health`; a deploy keeps the old instance serving until the new one is healthy, then sends SIGTERM and SIGKILLs after 30 s; the pre-deploy command and SSH are paid-plan only; free instances sleep after 15 idle minutes.
  - **Neon:** Postgres 14–19 are supported, 18 is the default for new projects, and a major version is fixed per project; databases are deleted under Branch → Databases; use the direct (non-`-pooler`) string for migrations; the history window is 6 h on Free, 7 days on Launch, 30 days on Scale.
  - **Vercel:** environment variable changes apply only to new deployments.
  - **Node:** with `--env-file`, a variable already in the environment wins over the file.
  - **node-postgres:** `sslmode=require` is treated as `verify-full` with a one-time warning, `sslmode=verify-full` gives no warning, and `channel_binding` in the URL is ignored.
  - **Not verified:** Render and Neon monthly prices, and the Homebrew cask name `font-noto-naskh-arabic`.

**Spec:**
- `backend-new/docs/design.md`:
  - §9 Phase 14
  - §5: the end state (Vercel → Render (Node, Docker) → Neon, emptied, then built by Node's migrations and seed)
  - §6: the PDF choice, `playwright-core` with the existing HTML and Noto Naskh Arabic
  - §2: non-goal, no data moved out of the Python database
  - §11: the owner empties Neon; `jewelry_backend/` is deleted at the end
  - §11a: assumption 2 (one long-running process on Render) and assumption 4 (launch data, open point 1)
- `backend-new/docs/audit-2026-11-29.md`:
  - **P7** (`core/pdf.py:79-89`, rendering blocks every till) is the one finding this phase fixes.
  - **D5** becomes moot, because Neon is emptied.
  - "Not checked: how Render and Vercel forward client IP addresses" is covered by the TRUST_PROXY step in Task 14.
- `backend-new/docs/feature-guide.md`: "Phase 14 — PDFs and switch-off".
- `backend-new/docs/plans/phase-0-1-followups.md`, "Phase 14 (going live)": the setval note, compiled start, runtime role, chain-head export, SIGTERM, schema check, prev_hash and enum checks, stopping Python first, the frontend JWT key, TRUST_PROXY, Secure cookies, the staff unlock route, SameSite, and the gold override after 0005. All are sorted in "Carries and follow-ups" below.
- Carries: `docs/plans/carries/phase-14-carries.md` (16 items, plus the two Phase 12 adds at close-out) and `accountant-revisit.md` (7 questions, plus Phase 12's two and open point 1's), plus Phase 10 plan Adjustment 13 (the ORD counter on an import day). All are sorted below.
- **Python reference** (read-only), in `jewelry_backend/`:
  - `app/core/pdf.py`: `_BASE_CSS`, `document`, `table`, `pdf_response`.
  - `app/api/ar.py`: `_STMT_L`, `_INV_L`, `_statement_html`, `_invoice_html`; the statement's `format == "pdf"` branch; `invoice_pdf`.
  - `app/api/expenses.py`: `_BILL_L`, `_bill_html`, `bill_pdf`.
  - `app/api/statements.py`: `_PNL_L`, `_BS_L`, `_CF_L`, `_two_col`, `_pnl_pdf`, `_bs_pdf`, `_cf_pdf`, and the three routes' `format == "pdf"` branches.
  - `tests/test_exports.py`: the five PDF tests and the header test, ported in Task 1.
  - `Dockerfile`: `fonts-noto-core`, a non-root user, `PORT` from the environment.
- **Frontend** callers (`jewelry_frontend`, branch `node-backend`), all through `downloadFile`, which names the file itself and shows a JSON `detail` on refusal:
  - `app/admin/accounting/receivables/page.tsx`: the statement, `?from=&until=&format=pdf&lang=`.
  - `app/admin/accounting/statements/page.tsx`: the three statements, `format=pdf&lang=`.
  - `app/admin/accounting/expenses/page.tsx`: `/accounting/expenses/bills/${id}/pdf?lang=`.
  - Nothing calls the invoice PDF (open point 5) or `/accounting/opening-balances` (open point 1).

**Prerequisite:** this branch is stacked on Phase 13: `feat/phase-13-reports`, which sits on Phase 12, which sits on Phase 11's tip `49d6d5f`. Merge order: 8 → 9 → 10 → 11 → 12 → 13 → 14. Phase 14 merges last.

---

## Adjustments for parallel phases

These override the tasks below where they differ.

1. **Order of work.** When the owner says "start", cut `feat/phase-14-launch` in the worktree `backend-new-phase-14` from the newest of `feat/phase-13-reports`, Phase 12's branch, or `feat/phase-11-payables` (`49d6d5f`).
   - Tasks 1 and 6–9 need only built code. Tasks 3 and 4 read only built tables (Phase 9's AR, and `vendor_bills`, in the schema since the baseline), but send through `sendPdf`, so they follow Task 2.
   - **Task 2's `sendPdf` step waits** for Phase 13's Task 1 (`src/routes/download.ts` with `safeFilename` and `attachment`); the renderer, the app wiring and their tests do not.
   - **Task 5 waits** for Phase 13's statement routes and core. An implementer who finds them missing reports NEEDS_CONTEXT and does not invent them.
   - **Task 12 waits** for Phase 13's Task 10 (`RecordedResponse.contentDisposition`).
   - Task 4 registers the bill PDF route; Phase 12 registers none (reconciled, Adjustment 12).
   - Rebase onto each newer tip as it lands; rebase onto `main` once Phases 12 and 13 have merged.
2. **No migration.** If a rebase brings new migrations, Task 7's schema-guard tests read the journal, so they need no edit.
3. **Files other phases also edit:** `src/app.ts`, `package.json`, `package-lock.json`, `test/helpers/app.ts`, `test/helpers/contract.ts`, `tools/record/contract-types.ts`, `tools/record/record.ts`, `tools/ref/README.md`, `.github/workflows/ci.yml`, `README.md`, `test/helpers/gl.ts`, and Phase 13's `src/routes/download.ts` and `src/routes/accounting/statements.ts`. Phase 13 adds `exceljs`, `src/routes/download.ts`, `RecordedResponse.contentDisposition` and Excel answers recorded as cells. A rebase conflict in any of these is a union: keep both sides.
4. **Shared fields:** `lang` and every path parameter use `textField` (a NUL is a 422, not a 500). `lang` defaults to `'en'`.
5. **Contract registers:** a narrow `planned` list plus a `NOT_IN_THE_RECORDING` register whose `pinnedBy` tests exist (`expectPinned`). The recording runs the Python reference on port 8000 against `jewelry_ref` only, serialised by the controller with other phases' recordings.
6. **Frontend:** Tasks 10 and 11 edit `jewelry_frontend` on `node-backend`, serialised by the controller with other phases' frontend edits. That branch merges into the frontend's `main` only in Task 14 (owner), after this backend is live.
7. **Leaner close-out:** Task 13 is the lean close-out; the controller may make small review fixes directly.
8. **CPU:** while another phase's mutation run is going, run only single test files.
9. **Equivalent mutants:** after every rebase, re-check the line numbers of each `reports/equivalent-mutants.json` entry in a file this phase touched: `app.ts`, `ar/routes.ts`, `zakat.ts`, `buybacks/routes.ts`, and Phase 13's `src/routes/accounting/statements.ts` and `src/routes/download.ts`.
10. **Chromium on the machines that run tests.** Tests that launch Chromium need the headless shell and Noto Naskh Arabic. Setup installs both on the Mac; Task 9 installs both in CI. Docker is not installed locally (design §3), so the image is built and smoke-tested only in CI: the controller pushes the branch (GitHub only) and reads the `image` job.
11. **Phase 9's 501 placeholder.** `test/integration/routes/ar-reads.test.ts` has `'format=pdf → 501, format=xlsx → JSON'`, and `test/contract/phase-09/ar.contract.test.ts` pins that name in its register. Task 3 renames the test to `'format=pdf → a PDF download, format=xlsx → JSON'` and changes the register's `why` and `tests` entries to match.
12. **Reconciled with Phases 12 and 13 (2026-12-09).** These override the tasks below:
    - **The bill PDF is this phase's**, route and data (design §9: Phase 12 serves "all routes except the bill PDF"; Phase 9 left the invoice PDF route unregistered the same way). Phase 12 registers no 501 placeholder, records no bill-PDF step and has no `billPdfData`; Task 4 is as written, minus the placeholder clause.
    - **Downloads:** Phase 13 owns `src/routes/download.ts` (`safeFilename`, `attachment`, `sendXlsx`). This phase adds only `sendPdf(reply, body, name)` = `attachment(reply, \`${name}.pdf\`, 'application/pdf').send(body)`. There is no `sendDownload`, and `pdf-html.ts` has no `safeFilename`. Phase 13's `safeFilename` turns every other code point into `-`, not `_`, so the Arabic bill number's file is `bill---------.pdf`.
    - **Statements:** Phase 13's routes are in `src/routes/accounting/statements.ts`, with `lang: textField.default('en')` already; its core functions take `q: DbOrTx`. Task 5 renders from the route's data. Task 5 also renames Phase 13's `"format=pdf → 501 'PDF export is not available yet.' on the three statements; on the account statement → JSON"` (`statements.test.ts`) to `"format=pdf → a PDF download on the three statements; on the account statement → JSON"` and rewrites the Phase 13 `NOT_IN_THE_RECORDING` row that pins it.
    - **Recording format:** Phase 13 adds `RecordedResponse.contentDisposition` (and its two tests); Task 12 adds only the `'<pdf>'` marker.
    - **Recording seed:** `seed-reports.sql` holds system accounts, bank rows and Q1 periods, not journal entries (Phase 13 posts those through requests). Task 12 does not run it: the PDF steps are compared as `'<pdf>'`, and the figures are pinned by `statements-pdf.test.ts`.
    - **Harness:** Phase 12's and 13's route tests use `accountingHarness(env)` (`test/helpers/gl.ts`), which takes no options today; Task 2 lets it pass `{ pdf }` through to `harness`.
    - **Carries from Phases 12 and 13:** Phase 12's close-out adds two carries (rows 17 and 18 of the sorting table) and two accountant questions; Phase 13 hands over the KPI and VAT pages' Excel buttons (Task 10). The launch notes adopt the seeded bank accounts (Task 14 K.1), which Phase 13's cash flow and dashboard read.
    - **Open points** are numbered 9–14 in `docs/plans/2026-12-09-phases-12-14-open-points.md`; the reconciliation screen is combined point 5 (Phase 12's).

## Shared names with earlier phases (built or planned)

If a name is on the base when the task starts, use it. If a **planned** name is missing, the task waits (Adjustment 1).

| Name | File | Status | Used here for |
|---|---|---|---|
| `customerStatement(db, customerId, from, until, currency: string \| null): Promise<StatementOut>`; `StatementOut = { customer_id; from; until; currency; opening_balance; events: { date; kind: 'invoice' \| 'receipt'; ref; debit; credit; balance }[]; closing_balance }` | `src/core/ar.ts` | built (Phase 9, `dda8413`) | statement PDF |
| `arRoutes`, `statementQuery` (`from`, `until`, `format`, `lang`, `currency`), `statementParams` | `src/routes/ar/routes.ts`, `schemas.ts` | built (Phase 9) | the `format=pdf` branch |
| `customers`, `arInvoices`, `arInvoiceLines` (`quantity` integer; `unit_price`, `line_total` numeric(18,2); no line number), `vendorBills`, `vendorBillLines`, `walkinBuybacks`, `zakatSnapshots`, `authAuditChainHead`, `inventoryLedgerChainHead`, `glJournalChainHead` | `src/db/schema.ts` | built | reads |
| `HttpError`; `textField`, `dateField`, `parseChoice`; `Dec`, `fixedHalfEven` | `src/core/http-errors.ts`, `fields.ts`, `money.ts` | built | errors, fields, the balance due |
| `readSnapshot`, `createDb`, `Db`, `DbOrTx`; `migrateDatabase` (folder `new URL('../../drizzle', import.meta.url)`, which resolves to `<root>/drizzle` from both `src/db` and `dist/db`) | `src/db/client.ts`, `src/db/migrate.ts` | built | reads; the schema guard's journal path |
| `buildApp({ config, logStream? })`, the `declare module 'fastify'` block (`goldRates`), the `onReady`/`preClose`/`onClose` hooks; `healthRoutes` (`GET /health` → `{status: 'ok'}`) | `src/app.ts`, `src/routes/health.ts` | built | `app.pdf`; P7 test |
| `loadConfig`, `Config` (`isProduction`, `port` from `PORT`, `host` from `HOST`, default `127.0.0.1`, `trustProxy`, `jwt`, `discord`) | `src/config.ts` | built | server, image env |
| `createNotifier`, `Notify = { alert(message, opts?); flush() }` | `src/core/notify.ts` | built | chain-head export (open point 3) |
| `zakatSummary`, `holdingRows`, `POST /api/zakat/snapshots` | `src/core/zakat.ts`, `src/routes/zakat/routes.ts` | built (Phase 7) | the 22003 guard |
| `listQuery`, `filters(q)`, `buybackPage` | `src/routes/buybacks/schemas.ts`, `routes.ts` | built (Phase 8) | `status=pending` |
| `postOpeningBalances` at `POST /api/accounting/opening-balances` (admin; `{as_of, cash_lines: [{system_key, amount}], gold_rate_24k?}` → `entryOut` with `entry_no`; 409 while one stands) | `src/core/opening-balances.ts`, `src/routes/accounting/opening.ts` | built (Phase 6) | Task 11's screen |
| `POST /api/suppliers/{id}/purchases` (accepts `items: []`; modes `CASH`, `GOLD`, `MIXED`) | `src/routes/suppliers/` | built (Phase 11) | Task 11's supplier debts |
| `harness(env)`, `testConfig`, `adminCookie`, `roleCookie`, `cashierCookie`, `createTestDatabase`; `addCustomer`, `addArInvoice`, `addArReceipt` | `test/helpers/app.ts`, `db.ts`, `ar.ts` | built | every test |
| `replayRecording`, `PlannedDifferences`, `expectPinned`, `runSqlFile`, `seedReferenceUsers`, `node422`; `readBody`, `RecordedResponse` | `test/helpers/contract.ts`, `tools/record/contract-types.ts` | built | Task 12 |
| `tools/ref/run-ref.sh`, `ref-env.sh`, `reset-ref.sql`, `seed-accounting.sql` (`ref_acct_rent`, …), `seed-ar.sql` (`ref_cust_a`, `ref_inv_a_old` `AR-20260801-001`, …) | `tools/ref/` | built | Task 12 |
| `tools/seed.ts` (refuses a non-local database without `ALLOW_REMOTE_SEED=1`; `SEED_ADMIN_PASSWORD` ≥ 12 characters; calls `loadConfig`, so it needs production JWT settings when `ENVIRONMENT` is unset) | `tools/` | built | Task 14 notes |
| `accountingHarness(env)` | `test/helpers/gl.ts` | built (Phase 6) | Task 2 adds `opts` passed through to `harness` |
| `safeFilename(name)`, `attachment(reply, filename, mediaType)`, `sendXlsx` | `src/routes/download.ts` | **planned (Phase 13, Task 1)**: Task 2's `sendPdf` waits | `sendPdf` |
| `statementRoutes` (`/income-statement`, `/balance-sheet`, `/cash-flow`; `format` and `lang` parsed, `format=pdf` → 501); `incomeStatement`, `balanceSheet`, `cashFlow` (`q: DbOrTx`) | `src/routes/accounting/statements.ts`, `src/core/statements.ts` | **planned (Phase 13, Tasks 3–4)**: Task 5 waits | the three statement PDFs |
| `RecordedResponse.contentDisposition?`, `readXlsx` | `tools/record/contract-types.ts` | **planned (Phase 13, Task 10)**: Task 12 waits | the PDF steps' file names |
| `POST /api/accounting/bank/adopt-seeded` and the bank screen's adopt button | `src/routes/bank/routes.ts`; `jewelry_frontend` bank page | **planned (Phase 12, Task 1)** | Task 14 K.1 |

## Interfaces with Phases 12–14

**What Phase 14 provides** (all *planned (Phase 14)*; nothing in Phases 12–13 needs it):

| Name and signature | File | For |
|---|---|---|
| `type PdfRenderer = { render(html: string): Promise<Buffer>; warm(): Promise<void>; close(): Promise<void> }`; `app.pdf: PdfRenderer` | `src/core/pdf-renderer.ts`, `src/app.ts` | any route that answers a PDF |
| `sendPdf(reply: FastifyReply, body: Buffer, name: string): FastifyReply`: `attachment(reply, \`${name}.pdf\`, 'application/pdf').send(body)`, so `attachment; filename="{safeFilename(name + '.pdf')}"` | `src/routes/download.ts` (Phase 13's file) | the six PDF answers |
| `pdfDocument`, `pdfTable`, `twoColumnTable`, `summaryBlock`, `escapeHtml` | `src/core/pdf-html.ts` | the builders |
| `billPdfData(db: Db, id: string): Promise<BillPdfData \| undefined>`, `BillPdfData`; `GET /api/accounting/expenses/bills/:bill_id/pdf` | `src/core/pdf-data.ts`, `src/core/pdf-documents.ts`, `src/routes/pdf/routes.ts` | the bill PDF (Phase 12 has neither: Adjustment 12) |

**What Phase 14 assumes from Phase 12** (the bill):
- **Data:** `vendor_bills` with `bill_no`, `vendor_name`, `bill_date`, `currency`, `subtotal`, `vat_amount`, `total`, `amount_paid`, `status` (`OPEN | PARTIAL | PAID | VOID`), and `vendor_bill_lines` with `description` and `amount`. These are the baseline columns in `schema.ts` today; Phase 12 adds no column the PDF must print.
- **Line order:** bill lines are never rewritten in place, so `ORDER BY ctid` gives insertion order. Python read them with no ORDER BY.
- **No route clash** (reconciled): Phase 12 does **not** register `GET /api/accounting/expenses/bills/:bill_id/pdf` and has no `billPdfData`. Task 4 registers the route in Phase 14's own `pdfRoutes` (prefix `/api/accounting`); Fastify refuses a duplicate route at boot, so a clash cannot go unnoticed.
- **Recording:** Phase 12's recording has no bill-PDF step (reconciled).
- **Carries:** Phase 12's close-out adds two carries to `phase-14-carries.md` (the reconciliation screen; Python-era bank and expense data) and two questions to `accountant-revisit.md` (its open points 2 and 3). Rows 17 and 18 of the sorting table below sort the carries.
- **Bank accounts:** `bank_accounts` rows exist only after `POST /api/accounting/bank/adopt-seeded` (or a created account); Node's `db:seed` creates none. Task 14 K.1 adopts them.

**What Phase 14 assumes from Phase 13** (the statements; **Task 5 waits** for these):
- **Core functions:** `incomeStatement(q: DbOrTx, start: string, end: string)`, `balanceSheet(q: DbOrTx, asOf: string)` and `cashFlow(q: DbOrTx, start: string, end: string)` in `src/core/statements.ts`, called by Phase 13's routes inside `readSnapshot`; Task 5 renders from the route's data and calls none of them itself. Each returns Python's JSON keys, with amounts as strings at 2 places:
  - **Income statement:** `start, end, revenue_lines[{code, name, system_key, amount}], cogs_lines, opex_lines, other_lines, revenue, cogs, gross_profit, operating_expenses, operating_profit, other_income_expense, net_profit`.
  - **Balance sheet:** `as_of, asset_lines[{code, name, amount}], liability_lines, equity_lines, total_assets, total_liabilities, total_equity` (plus Python's other keys).
  - **Cash flow:** `start, end, opening_cash, closing_cash, categories[{key, label, amount}], net_change, reconciles`.

  The PDF builders take only the structural subset named in Task 1 (`IncomeStatementPdf`, `BalanceSheetPdf`, `CashFlowPdf`), so Phase 13's fuller types are assignable to them.
- **Routes:** `src/routes/accounting/statements.ts` (`statementRoutes`, registered by `accountingRoutes` with prefix `/statements`) at `/api/accounting/statements`, with `/income-statement`, `/balance-sheet` and `/cash-flow`.
  - Their querystrings carry `format` (`textField.optional()`, as Phase 6's reports) and `lang` (`textField.default('en')`); Task 5 adds nothing to the schemas.
  - `format=pdf` answers 501 `PDF export is not available yet.` after the data is built, until Task 5 replaces it. Phase 13 pins that 501 with `statements.test.ts` in its `NOT_IN_THE_RECORDING` register (Adjustment 12).
- **Download helper:** `safeFilename(name)` (every character outside `[A-Za-z0-9._-]` becomes `-`, per code point), `attachment(reply, filename, mediaType)` and `sendXlsx(reply, sheets, baseName)` in `src/routes/download.ts` (Phase 13's Task 1). Task 2 adds `sendPdf` there. One helper.
- **Recording format:** Phase 13 adds `RecordedResponse.contentDisposition?: string` (recorded when present, compared only when recorded) and records Excel answers as cells. Task 12 adds only the `'<pdf>'` body marker.
- **Recording seed:** Phase 13's `seed-reports.sql` holds system accounts, three bank rows and Q1 periods; its journal entries are posted through requests in Phase 13's recording. Task 12 does not run it (Adjustment 12). Phase 13 records no `format=pdf` step.
- **Account names** are English only (`gl_accounts` has no Arabic name), so the Arabic statement PDFs print English account names, as Python's do.

---

## Change list (read this first)

**backend-new**, branch `feat/phase-14-launch` (Adjustment 1):

| File | New / changed | What goes in it |
|---|---|---|
| `docs/plans/2026-12-09-node-phase-14-launch.md` | new | A copy of this plan |
| `package.json`, `package-lock.json` | changed | `playwright-core` pinned to 1.65.x; `start` becomes `UV_THREADPOOL_SIZE=16 node --env-file-if-exists=.env dist/server.js` |
| `src/core/pdf-html.ts` | new | `escapeHtml`, `BASE_CSS` (Python's), `pdfDocument`, `pdfTable`, `twoColumnTable`, `summaryBlock` |
| `src/core/pdf-documents.ts` | new | Python's six label packs; `statementHtml`, `invoiceHtml`, `billHtml`, `incomeStatementHtml`, `balanceSheetHtml`, `cashFlowHtml`; their input types |
| `src/core/pdf-renderer.ts` | new | `createPdfRenderer`, `PdfRenderer`, `LaunchBrowser`, `PDF_UNAVAILABLE` |
| `src/core/pdf-data.ts` | new | `customerName`, `invoicePdfData`, `billPdfData` (reads) |
| `src/routes/download.ts` | changed (Phase 13's) | `sendPdf`, over Phase 13's `attachment` |
| `src/routes/pdf/schemas.ts`, `routes.ts` | new | `pdfRoutes` at `/api/accounting`: `GET /ar/invoices/:invoice_id/pdf`, `GET /expenses/bills/:bill_id/pdf` |
| `src/routes/ar/routes.ts` | changed | The statement's `format=pdf` branch renders, after the currency check |
| `src/routes/accounting/statements.ts` (Phase 13's) | changed | The three `format=pdf` branches render |
| `test/integration/routes/statements.test.ts`, `test/contract/phase-13/reports.contract.test.ts` | changed (Phase 13's) | The `format=pdf` 501 test renamed and its register row rewritten (Adjustment 12) |
| `src/core/zakat.ts`, `src/routes/zakat/routes.ts` | changed | `assertSnapshotFits` before the snapshot insert (carry 11) |
| `src/routes/buybacks/schemas.ts`, `routes.ts` | changed | `status` query: `''` or `pending` (carry 10) |
| `src/db/schema-guard.ts` | new | `checkSchema` |
| `src/server.ts` | changed | Schema check before listening; SIGTERM/SIGINT → `app.close()` → exit 0, with a 25 s hard stop |
| `src/jobs/chain-heads.ts` | new (open point 3 (a) or (b)) | `chainHeadReport`, `startChainHeadExport` |
| `src/app.ts` | changed | `opts.pdf`; `app.decorate('pdf', …)`; warm on ready in production; close on `preClose`; register `pdfRoutes`; the chain-head job when open point 3 says so |
| `Dockerfile`, `.dockerignore` | new | The image (Task 9) |
| `tools/ci/image-smoke.sh` | new | The CI image smoke test |
| `.github/workflows/ci.yml` | changed | checkout@v7, setup-node@v7, cache restore/save@v6; Chromium and `fonts-noto-core` in `quality`; new `image` job |
| `README.md` | changed | A "Production" section: how a deploy runs, migrations before a deploy, the schema check, Chromium |
| `tools/record/contract-types.ts`, `test/unit/helpers/contract.test.ts` | changed | `'<pdf>'` body marker (Phase 13 adds `contentDisposition`) |
| `tools/ref/ref-env.sh` | changed | `export DYLD_FALLBACK_LIBRARY_PATH=/opt/homebrew/lib`. WeasyPrint 63.1 in the reference venv finds Homebrew's pango only this way (checked by running) |
| `tools/ref/seed-pdf.sql`, `tools/ref/README.md` | new / changed | The PDF fixtures; the Phase 14 recording steps |
| `test/helpers/app.ts`, `test/helpers/gl.ts`, `test/helpers/pdf.ts` | changed / new | `harness(env, { pdf })` and `accountingHarness(env, { pdf })`; `fakePdf()` |
| `test/unit/core/pdf-html.test.ts`, `pdf-documents.test.ts` | new | Task 1 |
| `test/integration/core/pdf-renderer.test.ts` | new | Task 2, real Chromium and fakes |
| `test/integration/routes/ar-pdf.test.ts`, `bill-pdf.test.ts`, `statements-pdf.test.ts`, `launch-hardening.test.ts` | new | Tasks 3–6 |
| `test/integration/db/schema-guard.test.ts`, `test/tools/server.test.ts`, `test/integration/jobs/chain-heads.test.ts` | new | Tasks 7–8 |
| `test/integration/routes/ar-reads.test.ts`, `test/contract/phase-09/ar.contract.test.ts` | changed | Adjustment 11 |
| `test/contract/phase-14/requests.json`, `recording.json`, `pdf.contract.test.ts` | new | Task 12 |
| `reports/phase-14.md`, `reports/equivalent-mutants.json` | new / changed | Phase metrics |
| Task 15, after the owner deletes `jewelry_backend/` | deleted / changed | The Python-running scripts in `tools/ref/`, `tools/record/record.ts` and the `record` script; the `tools/ref/README.md` note that the recordings are frozen |

**jewelry_frontend**, on branch `node-backend`:

| File | New / changed | What goes in it |
|---|---|---|
| `.github/workflows/ci.yml` | changed | `actions/checkout@v7`, `actions/setup-node@v7`, `node-version: 24` |
| `src/app/admin/accounting/periods/page.tsx` | changed | Readiness lines by `key` in en/ar (carry 4); clear every cached readiness on close and reopen (carry 5); close and reopen buttons for admins only (carry 8) |
| `src/app/admin/accounting/journal/page.tsx` | changed | Amount columns name the line's currency; amounts < 0 refused in the form (carry 6) |
| `src/app/admin/layout.tsx` | changed | The sidebar on the right in Arabic (carry 7) |
| `src/app/admin/inventory/buybacks/page.tsx` | changed | "Pending only" asks the server (`status=pending`) (carry 10) |
| `src/app/admin/ledger/page.tsx` | changed | The stock-take events and refs in the filter presets (carry 12) |
| `src/app/admin/stock-take/[id]/page.tsx` | changed | Coin and bar names instead of truncated ids (carry 13) |
| `src/app/admin/accounting/receivables/page.tsx` | changed | A cash-account choice (carry 14); a PDF button per invoice (open point 5 (a)) |
| `src/app/admin/accounting/kpis/page.tsx`, `src/app/admin/accounting/tax/page.tsx` | changed | The Excel buttons show a refusal instead of failing silently (handed over by Phase 13) |
| `src/app/admin/accounting/opening/page.tsx`, `src/app/admin/accounting/page.tsx`, `src/lib/access.ts`, `src/lib/accounting.ts` | new / changed | The opening-balances screen (open point 1 (a)) |
| `src/i18n/en.ts`, `src/i18n/ar.ts` | changed | Every new string |
| `package.json`, `package-lock.json` | changed | `next` to the newest 14.2.x patch (open point 6 (a)) |
| Tests beside each page | new / changed | Tasks 10–11 |

**Not changed, and why:**
- **No import of Python data** (design §2). Carries 1, 2, 3 and 16, the setval note, and the ORD counter carry all describe an import of Python's rows, which never happens.
- **No new index or migration.** The buyback filter runs over a table a shop fills by the hundreds, and the PDFs read by primary key.
- **The account statement and KPIs have no PDF**, as in Python.
- **The receipt** stays JSON that the frontend prints (Phases 8, 10, 11).
- **The journal memo length** (carry 9): see the sorting table.
- **`CSP_MODE` on the frontend** stays as it is; enforcing it is a frontend decision outside this phase.
- **Fingerprint (hash) formats:** unchanged.

## Scalability decisions [SCALE]

1. **One browser per process, warm at boot.** Production launches Chromium on `onReady`. Each document gets a fresh browser context (milliseconds) instead of a browser launch (about half a second and about 100 MB). A crash is noticed through `disconnected`, and the next render relaunches.
2. **At most 2 documents render at once**, first come first served.
   - The 20 s cap covers the wait and the render together, so a stuck browser turns into 503s, not a pile-up. It stays under the frontend proxy's timeout.
   - `// shortcut: 2 at once suits a 2 GB instance; lower to 1 on 512 MB (open point 2)`.
3. **P7.** Rendering is Chromium's work in its own process. Node only awaits it, so the tills, the gold poller and `/health` keep answering. A test pins this.
4. **Reads per PDF:**
   - Statement: Phase 9's four queries in one snapshot, plus one name read.
   - Invoice: two reads in one snapshot (the invoice joined to its customer's name, then the lines).
   - Bill: two reads in one snapshot.
   - Financial statements: Phase 13's reads, unchanged.
5. **No PDF cache.** Documents change with every posting, and a render costs well under a second.
6. **The image carries only the headless shell** (`--only-shell`), not full Chromium.
7. **The buyback "pending" filter runs in SQL** on the count and the page (carry 10). The screen used to filter 50 rows in the browser and missed older pending ones.

## Global Constraints

Everything in the Global Constraints of the Phase 1–11 plans still holds.
- **Stack:** as in the header. No float touches money. The balance due is `fixedHalfEven(Dec(total).minus(amount_paid), 2)`, as Python's `quantize`. Every other figure prints exactly as the data string gives it.
- **Layout:** `src/` holds code only, `test/` tests only, `tools/` tooling. Core never imports from `src/routes/`.
- **Code rules:** complexity ≤ 10 per function; no explicit `any`; one transaction per request; reads through `readSnapshot`.
- **One new dependency:** `playwright-core` (header). Nothing else is installed.
- **Owner's pipeline:** inside each task, write the code, then the tests, run them, then commit. The close-out is Task 13 (Phase 11's Task 11 steps).
- **Fields:**
  - `lang` is `textField.default('en')`. Only `'ar'` selects Arabic; anything else prints English with `lang="en"`.
  - `:invoice_id` and `:bill_id` are `textField`.
  - `status` on `/api/buybacks` is `textField.default('')`, then `parseChoice(['pending'], …)`.
- **PDF HTML safety:**
  - Every value is escaped with `escapeHtml`: `&`, `<`, `>`, `"` and `'`, as Python's `html.escape`.
  - The document carries `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">`.
  - The renderer also aborts every request and turns JavaScript off. If `page.setContent` cannot run with JavaScript off on this Playwright version, JavaScript stays on: the CSP and the aborted requests still stop every script and fetch, and the test "nothing is fetched" must pass either way.
- **File names:** Phase 13's `safeFilename` keeps `[A-Za-z0-9._-]` and turns every other code point into `-` (Adjustment 12). The frontend names its own downloads, so only direct links see this.
- **Auth:** every PDF route uses `requireAccounting`: 403 "Accounting access required", and 401 "Not authenticated" with no session.
- **Renderer errors:** a launch failure, a render past 20 s, or a render after shutdown each answer 503 `PDF export is not available on this server.` and log the cause at `error`. The rest of the app keeps serving.
- **Production process:**
  - The image runs `node dist/server.js` as user `node` with `HOST=0.0.0.0`, `PORT=10000`, `UV_THREADPOOL_SIZE=16` and `PLAYWRIGHT_BROWSERS_PATH=/ms-playwright`.
  - Chromium is launched with `handleSIGINT/SIGTERM/SIGHUP: false`, so `server.ts` alone owns shutdown, and with `args: ['--disable-dev-shm-usage']`, because Render cannot enlarge `/dev/shm`.
- **Never touch production:** no step in Tasks 1–13 or 15 reads or writes Neon, Render or Vercel; no `.env` is read or printed. Task 14 is the owner's.
- **Contract:** record only against the local `jewelry_ref`. `seed-pdf.sql` is one DO block that refuses any database but `jewelry_ref` or `jewelry_test_%`. Recordings carry no token (`grep -c eyJ` → 0).
- **Tests must be able to fail:**
  - No test starts from the state it asserts.
  - Label tests hold Python's packs as literals, copied into the test file, never read back from the module under test.
  - The P7 test asserts the render was still running when `/health` answered.

### Contract with the frontend (copied from Python)

- **Statement PDF:** `GET /api/accounting/ar/customers/{id}/statement?from=&until=&format=pdf&lang=[&currency=]` → 200 `application/pdf`, `Content-Disposition: attachment; filename="statement-{id}-{from}-{until}.pdf"`. An unknown customer still gets a PDF, with the id printed as the name (Python). Any other `format` answers JSON, as before.
- **Invoice PDF:** `GET /api/accounting/ar/invoices/{id}/pdf?lang=` → 200, `filename="invoice-{invoice_no}.pdf"`; 404 `{"detail": "Invoice not found"}`.
- **Bill PDF:** `GET /api/accounting/expenses/bills/{id}/pdf?lang=` → 200, `filename="bill-{bill_no}.pdf"`; 404 `{"detail": "Bill not found"}`.
- **Financial statements:** `GET /api/accounting/statements/income-statement?start=&end=&format=pdf&lang=` → `income-statement-{start}-{end}.pdf`; `/balance-sheet?as_of=` → `balance-sheet-{as_of}.pdf`; `/cash-flow?start=&end=` → `cash-flow-{start}-{end}.pdf`.
- **Document content (Python's, labels copied character for character):**
  - **Brand block:** "Fawaz El Namel" / "Gold Jewellery", or "فواز النمل" / "مجوهرات ذهبية" when `lang=ar`, with the title and a muted subtitle beside it.
  - **Statement:** meta lines "Customer: {name}" and "Period: {from} → {until}". Columns Date, Type, Reference, Debit, Credit, Balance; types "Invoice" / "Receipt". Closing balance in the grand summary row; "No activity in this period." when there are no events.
  - **Invoice:** meta "Invoice No.", "Customer", "Date". Columns Description, Qty, Unit price, Amount. Summary rows Subtotal, VAT, Total, Paid, then the grand row "Balance due".
  - **Bill:** meta "Bill No.", "Vendor", "Date". Columns Description, Amount. The same summary as the invoice.
  - **Income statement:** a two-column table. A Revenue section, its lines, a Revenue total; COGS section and lines; Gross profit; Operating expenses section and lines; Operating profit (the gross profit when absent); the "Other income/(expense)" section only when there are other lines; Net profit. Subtitle `{start} → {end}`.
  - **Balance sheet:** Assets, Liabilities and Equity, each a section, its lines and its total. Subtitle `{as_of}`.
  - **Cash flow:** Opening cash, one row per category `label`, Net change (total), Closing cash (total). Subtitle `{start} → {end}`.
  - Numeric cells are `class="num"` (`direction: ltr`), so figures never reorder in Arabic.
- **New for the frontend:**
  - `GET /api/buybacks?status=pending`: Python ignored `status`.
  - The opening screen (Task 11) and the receivables cash-account choice (Task 10) use routes that already exist.

### Side effects

The PDF routes, `status=pending` and the schema check write nothing. A refused zakat snapshot writes nothing. The chain-head export (open point 3) sends one Discord message and logs one line; it writes nothing to the database. The opening screen writes only through Phase 11's purchase route and Phase 6's opening route, with their built side effects: a `supplier_purchases` row, `SUPPLIER_BALANCE_CHANGED` and `SUPPLIER_PURCHASE` ledger rows, and one `OPENING` journal entry.

### Planned differences from Python

Each is recorded or tested.
- **P7:** rendering runs off the request thread. Python's WeasyPrint call held the event loop for 1–2 s per PDF. Pinned by the P7 test (Task 3).
- **Renderer:** Chromium, not WeasyPrint, so the PDF bytes differ. The replay compares the status, the content type, the file name and a `%PDF-` start (`'<pdf>'`).
- **The statement PDF opens with an "Opening balance" row** (S3; Phase 9/11 decision 3a; carry 15). The row is `{from}`, "Opening balance" / "الرصيد الافتتاحي", blank type columns, and `opening_balance` in Balance. Python had no such row and started at zero.
- **Statement money columns name the statement's currency:** "(LBP)" / "(ليرة)" on an LBP statement. Python always printed "(USD)". Phase 9 made statements per currency.
- **Invoice and bill PDFs print their currency** ("Currency: LBP" / "العملة: LBP") **and, when VOID, a status line** ("Status: VOID" / "الحالة: ملغاة"). This follows P6's principle that a printed document shows its status. Python printed neither.
- **ASCII-safe file names:** an Arabic bill number gives `bill---------.pdf`. Python's latin-1 header encoding answered 500. Recorded as `bill-pdf-arabic-number`.
- **503** `PDF export is not available on this server.` when Chromium cannot start or a render passes 20 s. Python answered 500 or hung the process.
- **`lang` attribute:** Python wrote any `lang` text into `<html lang>`. Node writes `ar` or `en`, which is invisible in the PDF.
- **`GET /api/buybacks?status=pending`** filters on the server (carry 10). Python ignored the parameter.
- **`POST /api/zakat/snapshots` with holdings past their columns** → 422 `Zakat snapshot is too large: {field} {value} is above {max}.` and nothing written (carry 11). Python answered 500 (22003).
- **Process:** the schema check refuses to start on a database whose migrations are behind or missing. Python's guard warned when missing (C3).

## Review Focus

1. **An Arabic statement for a customer named "محمد العامل" prints joined letters, right to left, in Noto Naskh Arabic, not boxes or a fallback face.** The PDF embeds the font. Tests in Tasks 2 and 3; the image smoke test in Task 9; eyes in Tasks 13 and 14.
2. **A cashier checks out while the accountant prints a 10,000-line statement.** `/health` answers in under 500 ms while the render is still running (P7). Test in Task 3.
3. **Chromium missing, crashed or stuck.**
   - Missing: PDFs answer 503 with a readable sentence and every other route keeps working.
   - Crashed: the next PDF relaunches it.
   - Stuck: a 20 s cap frees the slot.

   Tests in Task 2.
4. **Hostile text in a name, a line or a bill number** (`</style><script>…`, `<img src=http://127.0.0.1:…>`, quotes, Arabic in a file name). It is escaped, nothing is fetched, and the file name is safe. Tests in Tasks 1, 2 and 4.
5. **Deploy-order mistakes.** New code on an un-migrated Neon refuses to start, and Render keeps the old instance serving. SIGTERM finishes in-flight requests and exits 0. Tests in Task 7; the image job in Task 9.

---

## Setup (controller and owner, before Task 1)

- [ ] **[controller]** When the owner says "start", cut `feat/phase-14-launch` in the worktree `backend-new-phase-14` (Adjustment 1). Copy this file to `backend-new/docs/plans/`. Note which Phase 12 and 13 names are on the base (Interfaces).
- [ ] **[controller]** Add open point 1's question to `docs/plans/carries/accountant-revisit.md`: how to enter customers who owe in Lebanese pounds at launch.
- [ ] **[controller]** Install the Chromium headless shell on the Mac: run `npx playwright-core@<the pinned 1.65.x> install --only-shell chromium` from the worktree after Task 2 adds the dependency. It goes to `~/Library/Caches/ms-playwright`.
- [ ] **[OWNER]** Install the Noto Naskh Arabic font on the Mac, which is a download from a third party: `brew install --cask font-noto-naskh-arabic` (cask name not verified), or the family from Google Fonts into `~/Library/Fonts`. Check with `system_profiler SPFontsDataType | grep -i "Noto Naskh Arabic"`; it should print the family. Tasks 2–3's font test fails until this is done.
- [ ] **[controller]** Run `npm ci && npm run lint && npm run typecheck`, then single test files (CPU rule). Expected: green. Then `git commit -m "docs: Phase 14 plan"`.

### Task 1: The PDF HTML builders [subagent]

**Files:**
- Create: `src/core/pdf-html.ts`, `src/core/pdf-documents.ts`
- Test: `test/unit/core/pdf-html.test.ts`, `test/unit/core/pdf-documents.test.ts`

**Interfaces:**
- Consumes: `StatementOut` (Phase 9), `Dec`, `fixedHalfEven`.
- Produces:
  - `escapeHtml(s: string): string`
  - `BASE_CSS: string`: Python's `_BASE_CSS` verbatim
  - `pdfDocument(d: { title: string; lang: string; body: string; subtitle?: string }): string`
  - `pdfTable(headers: readonly (readonly [label: string, numeric: boolean])[], rows: readonly (readonly string[])[], totalRow?: readonly string[]): string`
  - `twoColumnTable(rows: readonly (readonly [label: string, amount: string | null, cls: '' | 'section' | 'total'])[]): string`
  - `summaryBlock(rows: readonly (readonly [label: string, amount: string])[], grand: readonly [label: string, amount: string]): string`
  - `type PdfLine = { name: string; amount: string }`
  - `type InvoicePdfData = { invoiceNo: string; invoiceDate: string; currency: string; status: string; customerName: string; subtotal: string; vatAmount: string; total: string; amountPaid: string; lines: { description: string; quantity: number; unitPrice: string; lineTotal: string }[] }`
  - `type BillPdfData = { billNo: string; vendorName: string; billDate: string; currency: string; status: string; subtotal: string; vatAmount: string; total: string; amountPaid: string; lines: { description: string; amount: string }[] }`
  - `type IncomeStatementPdf = { start: string; end: string; revenue_lines: PdfLine[]; cogs_lines: PdfLine[]; opex_lines: PdfLine[]; other_lines?: PdfLine[]; revenue: string; gross_profit: string; operating_profit?: string; net_profit: string }`
  - `type BalanceSheetPdf = { as_of: string; asset_lines: PdfLine[]; liability_lines: PdfLine[]; equity_lines: PdfLine[]; total_assets: string; total_liabilities: string; total_equity: string }`
  - `type CashFlowPdf = { start: string; end: string; opening_cash: string; categories: { label: string; amount: string }[]; net_change: string; closing_cash: string }`
  - `statementHtml(s: StatementOut, customerName: string, lang: string): string`, `invoiceHtml(d: InvoicePdfData, lang: string): string`, `billHtml(d: BillPdfData, lang: string): string`, `incomeStatementHtml(d: IncomeStatementPdf, lang: string): string`, `balanceSheetHtml(d: BalanceSheetPdf, lang: string): string`, `cashFlowHtml(d: CashFlowPdf, lang: string): string`

- [ ] **Step 1: Write the code.** Port `core/pdf.py` and the six builders in Python's order and markup. Only these differ:
  - **`pdfDocument`:** `lang === 'ar'` selects `dir="rtl" lang="ar"`, else `dir="ltr" lang="en"`. Add the CSP `<meta>` from Global Constraints right after `<meta charset="utf-8">`.
  - **`pdfTable`:** `class="num"` on numeric headers and cells; the total row gets `class="total"`; every header and cell is escaped. `twoColumnTable` is Python's `_two_col`: an empty amount for a section header. `summaryBlock` is the `<div class="summary">` rows with `class="amt"` amounts and the `row grand` last row.
  - **`statementHtml`:**
    - Python's `_STMT_L`, with the money labels built from `s.currency`: `Debit ({c})`, `Credit ({c})`, `Balance ({c})`, where `c` is the code in English. In Arabic: `مدين ({c})`, `دائن ({c})`, `الرصيد ({c})`, with `c` = `دولار` for USD, `ليرة` for LBP, else the code.
    - The table's first row is `[from, L.opening, '', '', '', opening_balance]` (en "Opening balance", ar "الرصيد الافتتاحي"), followed by the events.
    - With no events, the table is just the opening row and `<p class="muted">{L.empty}</p>` follows it.
  - **`invoiceHtml` / `billHtml`:**
    - Python's meta block plus `<div>{L.currency}: {currency}</div>` (en "Currency", ar "العملة").
    - When `status === 'VOID'`, add `<div><strong>{L.status}: {L.void}</strong></div>` (en "Status" / "VOID", ar "الحالة" / "ملغاة").
    - Due = `fixedHalfEven(Dec(total).minus(amountPaid), 2)`. `quantity` prints as `String(n)`.
  - **`incomeStatementHtml`:** Python's `_pnl_pdf` row order. `operating_profit ?? gross_profit`. The "other" section only when `other_lines` is non-empty.
  - **No `safeFilename` here:** file names go through Phase 13's (Adjustment 12).
- [ ] **Step 2: Write the tests.** The Python fixtures are copied from `tests/test_exports.py`. Each label pack is copied into the test as literals.
  - `pdf-html.test.ts`:
    - `"escapeHtml escapes & < > \" ' as Python's html.escape"`: `escapeHtml('<a href="x">\'&\'</a>')` → `'&lt;a href=&quot;x&quot;&gt;&#x27;&amp;&#x27;&lt;/a&gt;'`.
    - `"pdfDocument('ar') is dir=rtl lang=ar with فواز النمل and مجوهرات ذهبية; 'fr' is dir=ltr lang=en with Fawaz El Namel and Gold Jewellery"`.
    - `"the document carries Python's CSS and the CSP meta, and escapes the title and subtitle"`.
    - `"pdfTable marks numeric columns num, escapes every cell, and gives the total row class total"`.
    - `"twoColumnTable leaves a section row's amount cell empty"`.
    - (No `safeFilename` test here: Phase 13's `download.test.ts` covers it, and Task 4 tests the Arabic bill name; Adjustment 12.)
  - `pdf-documents.test.ts`:
    - `"statement, English: dir=ltr, Account Statement, Acme Trading, 2026-06-01 → 2026-06-30, INV-1 1000.00, RC-1 400.00, closing 600.00"` (`test_ar_statement_pdf_english`, with `opening_balance '0.00'`).
    - `"statement, Arabic: dir=rtl, كشف حساب, محمد العامل, types فاتورة and سند قبض"` (`test_ar_statement_pdf_arabic_rtl`, the HTML half).
    - `"statement opening row: the first body row is 2026-06-01 | Opening balance | | | | 250.00"`, plus its Arabic twin with `الرصيد الافتتاحي`.
    - `"statement with no events: the opening row, then No activity in this period."`.
    - `"an LBP statement labels Debit (LBP), Credit (LBP), Balance (LBP), and مدين (ليرة) in Arabic; USD keeps (USD) and (دولار)"`.
    - `"invoice, Arabic: INV-100, محمد العامل, خاتم ذهب, 1, 1000.00; subtotal 1000.00, VAT 110.00, total 1110.00, paid 500.00, balance due 610.00"` (`test_invoice_pdf_arabic`).
    - `"invoice: Currency: USD; a VOID invoice prints Status: VOID, and الحالة: ملغاة in Arabic"`.
    - `"bill, English: BILL-9, Gold Supplier, 2026-06-05, Rent 800.00, total 800.00, balance due 800.00"` (`test_bill_pdf_english`).
    - `"income statement rows in order: Revenue, Sales 1000.00, Revenue 1000.00, COGS, Metal 600.00, Gross profit 400.00, Operating expenses, Rent 100.00, Operating profit 300.00, Other income/(expense), FX gain 27.17, Net profit 327.17"` (`test_three_statements_pdf`, P&L).
    - `"income statement with no other lines has no Other income/(expense) section; a missing operating_profit prints the gross profit"`.
    - `"balance sheet: Assets, Cash 5000.00, Total assets 5000.00, Liabilities, AP 1000.00, Total liabilities 1000.00, Equity, Capital 4000.00, Total equity 4000.00; subtitle 2026-06-30"`.
    - `"cash flow: Opening cash 5000.00, Sales 1000.00, Net change 1350.00, Closing cash 6350.00; subtitle 2026-06-01 → 2026-06-30"`.
    - `it.each` over the six builders × `['en', 'ar']`: `"every label of Python's pack appears in the output"`.
    - `"hostile text is escaped: a customer named </style><script>x</script> and a line <img src=x> appear only as entities"`.
- [ ] **Step 3: Run:** `npm run lint && npm run typecheck && npx vitest run test/unit/core/pdf-html.test.ts test/unit/core/pdf-documents.test.ts`
- [ ] **Step 4: Commit:** `git commit -m "feat(pdf): Python's PDF HTML ported, with the opening-balance row, currency labels and a VOID line"`

### Task 2: The Chromium renderer and the download reply [subagent]

**Files:**
- Create: `src/core/pdf-renderer.ts`, `test/helpers/pdf.ts`
- Modify: `src/routes/download.ts` (Phase 13's; this step waits for Phase 13's Task 1), `src/app.ts`, `test/helpers/app.ts`, `test/helpers/gl.ts`, `package.json`, `package-lock.json`
- Test: `test/integration/core/pdf-renderer.test.ts`

**Interfaces:**
- Consumes: `HttpError`, Phase 13's `attachment`, `pdfDocument`.
- Produces:
  - `type LaunchBrowser = () => Promise<Browser>`, with `Browser` from `playwright-core`
  - `PDF_UNAVAILABLE = 'PDF export is not available on this server.'`
  - `createPdfRenderer(o: { log: FastifyBaseLogger; launch?: LaunchBrowser; maxConcurrent?: number; timeoutMs?: number }): PdfRenderer`. Defaults: 2 and 20 000. The default `launch` is `chromium.launch({ args: ['--disable-dev-shm-usage'], handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false })`.
  - `sendPdf(reply, body, name)` (Interfaces block)
  - `buildApp(opts: { config: Config; logStream?: Writable; pdf?: PdfRenderer })`; `app.pdf`
  - `harness(env?, opts?: { pdf?: PdfRenderer })` and `accountingHarness(env?, opts?: { pdf?: PdfRenderer })`
  - `fakePdf(): PdfRenderer & { calls: string[]; warmed: number; closed: number }`. Its `render` records the HTML and returns `Buffer.from('%PDF-1.7\n%fake\n')`.

- [ ] **Step 1: Add the dependency:** `npm install --save-exact playwright-core@<newest 1.65.x>`. Then the Setup step installs the headless shell.
- [ ] **Step 2: Write the code**
  - **`render(html)`, in this order:**
    1. If `closed`, throw 503 at once.
    2. Wait for a slot (a counter and a FIFO of waiters).
    3. Get the browser. The launch promise is cached; a launch failure clears the cache and logs `error`, so the next render retries; `disconnected` clears the cache too.
    4. `newContext({ javaScriptEnabled: false })`, `route('**/*', r => r.abort())`, `newPage()`, `setContent(html, { waitUntil: 'load' })`, `pdf({ preferCSSPageSize: true, printBackground: true })`.
    5. `context.close()` and release the slot in `finally`.

    The `timeoutMs` deadline races steps 2–4. On expiry, throw `HttpError(503, PDF_UNAVAILABLE)` and log `error`; the context still closes when its work settles, and the slot is released then. Any Playwright error also becomes the 503, logged.
  - **`warm()`** launches and never throws (it logs). **`close()`** sets `closed` and closes a launched browser.
  - **`src/app.ts`:**
    - `const pdf = opts.pdf ?? createPdfRenderer({ log: app.log })`, then `app.decorate('pdf', pdf)`, declared in the existing `declare module 'fastify'` block.
    - `onReady`: `if (config.isProduction) await pdf.warm()`.
    - `preClose`: `await pdf.close()`. It runs before the drain, so a render in flight answers 503 at once instead of holding shutdown for up to 20 s (a ruling; the first plan said `onClose`).
  - **`sendPdf`** is `` attachment(reply, `${name}.pdf`, 'application/pdf').send(body) ``: Phase 13's `attachment` sets both headers and runs the name through `safeFilename`.
  - **`harness(env, opts)`** passes `opts.pdf` to `buildApp`; **`accountingHarness(env, opts)`** passes `opts` to `harness`.
- [ ] **Step 3: Write the tests** (`pdf-renderer.test.ts`)
  - **Real Chromium:**
    - `"renders a PDF: the buffer starts with %PDF- and is over 1500 bytes"` (Python's check).
    - `"Arabic text is drawn with Noto Naskh Arabic: the PDF names NotoNaskhArabic"`: render `statementHtml` for "محمد العامل" in Arabic, then `buf.includes('NotoNaskhArabic')`.
    - `"nothing is fetched: an img, a stylesheet and a script pointing at a local HTTP server leave its hit count at 0, and the PDF still renders"`.
    - `"one browser serves many renders: three renders, one launch"` (a counting `launch` that calls the real one).
    - `"warm() launches before the first render; the render does not launch again"`.
  - **Fakes** (a `launch` returning a fake browser whose `pdf()` resolves on demand):
    - `"at most two documents render at once; the third waits, then renders"`.
    - `"a render past timeoutMs (50) → 503 PDF export is not available on this server., the slot is freed, the context is closed"`.
    - `"a launch failure → 503 and one error log; the next render launches again"`.
    - `"a browser that disconnects is relaunched on the next render"`.
    - `"after close(), render → 503 and nothing launches"`.
    - `"warm() resolves even when the launch fails"`.
  - **App wiring:**
    - `"buildApp warms the renderer when ready in production, not in development"`: `fakePdf().warmed` is 1, then 0. The production config uses a 32-byte `JWT_SECRET` and `COOKIE_SECURE` unset.
    - `"app.close() closes the renderer once"`.
- [ ] **Step 4: Run:** `npm run lint && npm run typecheck && npx vitest run test/integration/core/pdf-renderer.test.ts`
- [ ] **Step 5: Commit:** `git commit -m "feat(pdf): one warm Chromium per process, two documents at a time, 503 on failure"`

### Task 3: AR statement and invoice PDFs (Phase 9's data; P7) [subagent]

**Files:**
- Create: `src/core/pdf-data.ts`, `src/routes/pdf/schemas.ts`, `src/routes/pdf/routes.ts`
- Modify: `src/routes/ar/routes.ts`, `src/app.ts` (register `pdfRoutes` at `/api/accounting`), `test/integration/routes/ar-reads.test.ts`, `test/contract/phase-09/ar.contract.test.ts` (Adjustment 11)
- Test: `test/integration/routes/ar-pdf.test.ts`

**Interfaces:**
- Consumes: `customerStatement`, `statementHtml`, `invoiceHtml`, `sendPdf`, `app.pdf`, `readSnapshot`, `fakePdf`.
- Produces:
  - `customerName(q: DbOrTx, id: string): Promise<string | null>`
  - `invoicePdfData(db: Db, id: string): Promise<InvoicePdfData | undefined>`: one snapshot holding two reads, the invoice left-joined to its customer's name (falling back to `customer_id`) and the lines `ORDER BY ctid` (`// shortcut: lines are never updated, so ctid is insertion order; add a line number if they ever are`)
  - `invoicePdfParams = { invoice_id: textField }`, `langQuery = { lang: textField.default('en') }`
  - `pdfRoutes: FastifyPluginAsyncZod<{ db: Db; auth: AuthHooks }>`

- [ ] **Step 1: Write the code**
  - **Statement route:**
    1. `if (currency !== '') parseChoice(…)`, as now.
    2. `const data = await customerStatement(…)`.
    3. When `format === 'pdf'`: `const name = (await customerName(db, id)) ?? id`, then return `sendPdf(reply, await app.pdf.render(statementHtml(data, name, lang)), `statement-${id}-${from}-${until}`)`.
    4. Otherwise the JSON, as now.

    The 501 line goes.
  - **`GET /ar/invoices/:invoice_id/pdf`** in `pdfRoutes` (`requireAccounting`): `invoicePdfData` → 404 `Invoice not found` → render → `sendPdf(…, `invoice-${invoiceNo}`)`.
  - **Adjustment 11:** in `ar-reads.test.ts`, rename the test to `'format=pdf → a PDF download, format=xlsx → JSON'`. It uses `harness({}, { pdf: fakePdf() })` and asserts 200 `application/pdf`. In the Phase 9 register, set `why` to `'… format=pdf → a PDF and any other format JSON'` and update its `tests` entry.
- [ ] **Step 2: Write the tests** (`ar-pdf.test.ts`; a fake renderer unless marked real)
  - `"statement format=pdf → 200 application/pdf, attachment filename statement-{id}-2026-11-01-2026-11-30.pdf; the HTML holds the customer's name and the opening row 2026-11-01 … 70.00"` (an invoice of 70.00 dated in October).
  - `"statement PDF for an unknown customer prints the id as the name"`.
  - `"statement format=pdf&currency=LBP labels the columns (LBP)"`.
  - `"format=pdf&currency=EUR → 422 Invalid currency 'EUR' and nothing is rendered"` (`calls.length === 0`).
  - `"invoice PDF: 200, filename invoice-AR-20261105-001.pdf; lines in the order inserted; balance due 610.00 for total 1110.00 paid 500.00"`.
  - `"invoice PDF lang=ar: the HTML is dir=rtl"`; `"lang=fr prints English"`.
  - `"invoice PDF, unknown id → 404 {detail: 'Invoice not found'}"`.
  - `"cashier → 403 Accounting access required; no session → 401"`, on both routes.
  - `"NUL in :invoice_id → 422; 101 characters → 414"`.
  - `"renderer down → 503 {detail: 'PDF export is not available on this server.'}"` (a fake whose `render` throws the 503).
  - **Real:** `"P7: /health answers in under 500 ms while a 10,000-event statement renders"`.
    - Insert 10,000 invoices for one customer with one `generate_series` statement.
    - Start the PDF request without awaiting it; wait 300 ms; time `GET /health`.
    - Assert `/health` is 200 in under 500 ms **and** the PDF request has not settled yet.
    - Then await it: `%PDF-`.
    - In the report, show that the test fails when the route renders synchronously (for example a busy-wait of 2 s in the route).
  - **Real:** `"the Arabic statement PDF from the route names NotoNaskhArabic"`.
- [ ] **Step 3: Run:** `npm run lint && npm run typecheck && npx vitest run test/integration/routes/ar-pdf.test.ts test/integration/routes/ar-reads.test.ts test/contract/phase-09/ar.contract.test.ts`
- [ ] **Step 4: Commit:** `git commit -m "feat(ar): statement and invoice PDFs rendered off the request thread (P7)"`

### Task 4: The bill PDF (Phase 12's data) [subagent]

**Files:**
- Modify: `src/core/pdf-data.ts`, `src/routes/pdf/schemas.ts`, `src/routes/pdf/routes.ts`. Phase 12 registers nothing on this path (Adjustment 12).
- Test: `test/integration/routes/bill-pdf.test.ts`

**Interfaces:**
- Consumes: `vendorBills`, `vendorBillLines`, `billHtml`, `sendPdf`, `app.pdf`.
- Produces: `billPdfData(db: Db, id: string): Promise<BillPdfData | undefined>`, two reads in one snapshot with lines `ORDER BY ctid` (same shortcut comment); `billPdfParams = { bill_id: textField }`.

- [ ] **Step 1: Write the code.** `GET /expenses/bills/:bill_id/pdf` in `pdfRoutes` (`requireAccounting`, `langQuery`): `billPdfData` → 404 `Bill not found` → render → `sendPdf(…, `bill-${billNo}`)`.
- [ ] **Step 2: Write the tests**
  - `"bill PDF: 200, filename bill-BILL-9.pdf; HTML holds Gold Supplier, Rent 800.00, balance due 800.00"`.
  - `"an Arabic bill number gives filename bill---------.pdf"` (Phase 13's `safeFilename`, Adjustment 12).
  - `"a VOID LBP bill prints Currency: LBP and Status: VOID"`.
  - `"unknown id → 404 {detail: 'Bill not found'}"`; `"cashier → 403; no session → 401"`; `"NUL in :bill_id → 422"`.
  - `"one route only: buildApp boots with Phase 12's expense routes and this route registered"` (a duplicate would throw at `app.ready()`).
- [ ] **Step 3: Run:** `npm run lint && npm run typecheck && npx vitest run test/integration/routes/bill-pdf.test.ts`
- [ ] **Step 4: Commit:** `git commit -m "feat(expenses): vendor bill PDF"`

### Task 5: The financial statement PDFs (Phase 13's data; waits for Phase 13) [subagent]

**Files:**
- Modify: `src/routes/accounting/statements.ts` (Phase 13's; its schemas already carry `lang`), `test/integration/routes/statements.test.ts` and `test/contract/phase-13/reports.contract.test.ts` (Phase 13's)
- Test: `test/integration/routes/statements-pdf.test.ts`

**Interfaces:**
- Consumes: Phase 13's statement routes and the data they build (Interfaces); `incomeStatementHtml`, `balanceSheetHtml`, `cashFlowHtml`, `sendPdf`, `app.pdf`.
- Produces: none.

- [ ] **Step 1: Write the code.** Replace each `format === 'pdf'` 501 with a render of the route's data and `sendPdf`, named `income-statement-{start}-{end}`, `balance-sheet-{as_of}` and `cash-flow-{start}-{end}`. Phase 13's data read and xlsx branch stay as they are. Rename Phase 13's `"format=pdf → 501 'PDF export is not available yet.' on the three statements; on the account statement → JSON"` to `"format=pdf → a PDF download on the three statements; on the account statement → JSON"`, assert the PDF, and rewrite the `NOT_IN_THE_RECORDING` row that pins it (Adjustment 12, as Adjustment 11).
- [ ] **Step 2: Write the tests** (accounting harness with posted entries, fake renderer)
  - `"income statement format=pdf&lang=ar → 200, filename income-statement-2026-06-01-2026-06-30.pdf; the HTML is dir=rtl with قائمة الدخل and the net profit of the JSON answer"`. The figures come from the same request without `format`, so the PDF and the JSON agree.
  - `"balance sheet format=pdf → balance-sheet-2026-06-30.pdf with the JSON's total assets"`.
  - `"cash flow format=pdf → cash-flow-2026-06-01-2026-06-30.pdf with the JSON's closing cash"`.
  - `"format=xlsx still answers the workbook; format='' JSON"`.
  - `"missing start → Phase 13's 422, nothing rendered"`; `"cashier → 403"`.
- [ ] **Step 3: Run:** `npm run lint && npm run typecheck && npx vitest run test/integration/routes/statements-pdf.test.ts`, plus Phase 13's statements test file.
- [ ] **Step 4: Commit:** `git commit -m "feat(statements): income statement, balance sheet and cash flow PDFs"`

### Task 6: Launch hardening: zakat overflow and the buyback "pending" filter (carries 10, 11) [subagent]

**Files:**
- Modify: `src/core/zakat.ts`, `src/routes/zakat/routes.ts`, `src/routes/buybacks/schemas.ts`, `src/routes/buybacks/routes.ts`
- Test: `test/integration/routes/launch-hardening.test.ts`

**Interfaces:**
- Produces:
  - `assertSnapshotFits(v: { totalAuGrams: string; totalAuValueUsd: string; zakatAuGrams: string; zakatValueUsd: string }): void`. It throws `HttpError(422, 'Zakat snapshot is too large: {field} {value} is above {max}.')`, with `{field}` the column name and the limits 99999999999.999 for the grams columns and 999999999999.99 for the USD columns (numeric(14,3) and numeric(14,2)).
  - `listQuery.status`.

- [ ] **Step 1: Write the code**
  - **Zakat:** call `assertSnapshotFits` in `POST /snapshots` before the insert. Check in column order: `total_au_grams`, `total_au_value_usd`, `zakat_au_grams`, `zakat_value_usd`.
  - **Buybacks:** `status` is `textField.default('')`. When not empty, `parseChoice(['pending'], status, `Invalid status '${status}'`)`. `filters(q)` gains `kind = 'USED_PRODUCT' AND product_id IS NULL AND result_lot_id IS NULL` for `pending`, so the count and the page agree.
- [ ] **Step 2: Write the tests**
  - `"a snapshot whose total grams pass numeric(14,3) → 422 naming total_au_grams and 99999999999.999; no snapshot row, no ledger row"`: a coin type of 1000.000 g with 2,000,000,000 on hand, the carry's example.
  - `"a snapshot whose value passes numeric(14,2) → 422 naming total_au_value_usd"` (a rate override that puts the grams in range and the value past it).
  - `"a normal snapshot is still 201"`.
  - `"status=pending lists only USED_PRODUCT buybacks with no product and no result lot; total counts the same rows"`.
  - `"60 pending, page_size 50 → total 60 and 50 items"`.
  - `"status='' lists all; status=done → 422 Invalid status 'done'"`.
- [ ] **Step 3: Run:** `npm run lint && npm run typecheck && npx vitest run test/integration/routes/launch-hardening.test.ts`, plus the existing zakat and buyback test files.
- [ ] **Step 4: Commit:** `git commit -m "fix: zakat snapshot overflow is a 422; buybacks filter pending on the server"`

### Task 7: Production start: compiled JavaScript, graceful shutdown, schema check [subagent]

**Files:**
- Create: `src/db/schema-guard.ts`
- Modify: `src/server.ts`, `package.json` (`start`)
- Test: `test/integration/db/schema-guard.test.ts`, `test/tools/server.test.ts`

**Interfaces:**
- Consumes: `loadConfig`, `buildApp`, `createTestDatabase`, `migrateDatabase`.
- Produces:
  - `type SchemaCheck = { state: 'current' | 'behind' | 'ahead' | 'missing' | 'unreachable'; refuse: boolean; message: string }`
  - `checkSchema(url: string, journalUrl?: URL): Promise<SchemaCheck>`. `journalUrl` defaults to `new URL('../../drizzle/meta/_journal.json', import.meta.url)`.

- [ ] **Step 1: Write the code**
  - **`checkSchema`:**
    1. Read the journal's last entry (`tag`, `when`).
    2. Using one `pg.Client` with a 5 s connect timeout, run `SELECT max(created_at)::text AS last FROM drizzle.__drizzle_migrations`. These are the drizzle migrator's own schema, table and column.
    3. Compare the database's `last` with `when`:
       - **equal → `current`:** `Database schema is current ({tag}).`
       - **lower → `behind`, refuse:** `Database schema is behind this build: the database's last migration is {dbTag or its number}, this build expects {tag}. Run npm run db:migrate against this database first.`
       - **error 42P01 → `missing`, refuse:** `Database has no migrations table; run npm run db:migrate against this database first.`
       - **higher → `ahead`, warn:** `Database schema is ahead of this build ({db} > {tag}); starting anyway (an older build during a deploy).`
       - **a connection error → `unreachable`, warn:** `Could not check the database schema ({error message}); starting anyway.`

    `{dbTag}` is the journal tag whose `when` equals the database value, when there is one.
  - **`server.ts`:**
    1. `loadConfig`, then `checkSchema(config.databaseUrl)`. Print the message: `console.error` when refusing (then `process.exitCode = 1` and return before `buildApp`), `console.warn` on a warning, `console.log` when current.
    2. `buildApp`, then `listen`.
    3. `process.once('SIGTERM' | 'SIGINT')` → `app.close()` → `process.exit(0)`, with `setTimeout(() => process.exit(1), 25_000).unref()` armed when the signal arrives. 25 s is under Render's 30 s before SIGKILL.
  - **`start`:** `UV_THREADPOOL_SIZE=16 node --env-file-if-exists=.env dist/server.js`. `dev` stays on tsx.
- [ ] **Step 2: Write the tests**
  - `schema-guard.test.ts`, on throwaway databases:
    - `"a migrated database → current"`.
    - `"the newest migration row deleted → behind, refuse, naming the journal's last two tags"`. The tags are read from the journal, so new migrations need no edit.
    - `"a row newer than the journal → ahead, no refusal"`.
    - `"an empty database → missing, refuse"`.
    - `"a closed port → unreachable, no refusal"`.
  - `test/tools/server.test.ts`: spawn `node_modules/.bin/tsx src/server.ts`, as `seed.test.ts` spawns its tool, with an explicit environment: the URL, `ENVIRONMENT=development`, a free `PORT`, `GOLD_POLLER_ENABLED=false`, `JWT_SECRET`.
    - `"SIGTERM: the server answers /health, then exits 0 within 10 s"`.
    - `"a database behind the build: exits 1 and prints Run npm run db:migrate"`.
  - Run `npm run build` once in the step's run: `dist/server.js` must exist. The CI image job runs it for real.
- [ ] **Step 3: Run:** `npm run lint && npm run typecheck && npm run build && npx vitest run test/integration/db/schema-guard.test.ts test/tools/server.test.ts`
- [ ] **Step 4: Commit:** `git commit -m "feat(server): compiled start, schema check before listening, graceful SIGTERM"`

### Task 8: Daily chain-head export (open point 3 (a) or (b) only) [subagent]

Skip this task if the owner picks open point 3 (c).

**Files:**
- Create: `src/jobs/chain-heads.ts`
- Modify: `src/app.ts`
- Test: `test/integration/jobs/chain-heads.test.ts`

**Interfaces:**
- Consumes: `Notify`, the three chain-head tables, `readSnapshot`.
- Produces:
  - `chainHeadReport(db: Db): Promise<string>`, one line: `Chain heads {ISO now}: inventory {row_count} {latest_entry_hash}; journal {…}; logins {…}`
  - `startChainHeadExport(o: { db: Db; notify: Notify; log: FastifyBaseLogger; everyMs?: number }): { stop(): void }`, with `everyMs` defaulting to 24 h. It reports once at start, then on each interval; it logs the line at `info` and calls `notify.alert(line)`. A failure is logged and never thrown.

- [ ] **Step 1: Write the code.** In `buildApp`, when `config.isProduction`, start the job on `onReady` and `stop()` it on `preClose`, as the gold poller does.
- [ ] **Step 2: Write the tests**
  - `"one line with the three chains' row counts and full latest hashes, read in one snapshot"`.
  - `"reports at start and every 24 h"` (fake timers).
  - `"a database error is logged, not thrown, and the next tick reports again"`.
  - `"stop() clears the timer"`.
  - `"buildApp starts it only in production"`.
- [ ] **Step 3: Run:** `npm run lint && npm run typecheck && npx vitest run test/integration/jobs/chain-heads.test.ts`
- [ ] **Step 4: Commit:** `git commit -m "feat(jobs): daily chain-head export to Discord and the log"`

### Task 9: Docker image, CI and the README [subagent; verified in CI after a controller push]

**Files:**
- Create: `Dockerfile`, `.dockerignore`, `tools/ci/image-smoke.sh`
- Modify: `.github/workflows/ci.yml`, `README.md`

**Interfaces:**
- Consumes: `npm run build`, `db:migrate`, `db:seed`, `start`; `POST /api/auth/login`; the statement PDF route.
- Produces: the image Render builds (Task 14).

- [ ] **Step 1: Write the `Dockerfile`**
  - **`build` stage:** `FROM node:26-bookworm-slim AS build`; `WORKDIR /app`; copy `package.json`, `package-lock.json`; `npm ci`; copy `tsconfig.json`, `tsconfig.build.json`, `src/`; `npm run build`.
  - **Runtime stage:** `FROM node:26-bookworm-slim`.
    - `ENV HOST=0.0.0.0 PORT=10000 UV_THREADPOOL_SIZE=16 PLAYWRIGHT_BROWSERS_PATH=/ms-playwright`; `WORKDIR /app`.
    - Copy the package files, then in one `RUN`: `npm ci --omit=dev`, `npx playwright-core install --with-deps --only-shell chromium`, `apt-get update && apt-get install -y --no-install-recommends fonts-noto-core`, `rm -rf /var/lib/apt/lists/*`, `npm cache clean --force`.
    - `COPY --from=build /app/dist dist`, `COPY drizzle drizzle` (the schema check reads the journal); `USER node`; `EXPOSE 10000`; `CMD ["node", "dist/server.js"]`.
    - No Docker `HEALTHCHECK`: Render uses its own `/health` check.
  - **If `npm ci` needs a compiler** for `bcrypt` on slim, or `--with-deps` fails on slim (the image job shows it), add `python3 make g++` to the build stage and copy `node_modules` from it, or move to `node:26-bookworm`, the base Playwright documents.
- [ ] **Step 2: Write `.dockerignore`:** `node_modules`, `dist`, `coverage`, `reports`, `.stryker-tmp`, `.env`, `.env.*`, `test`, `tools`, `docs`, `.git`, `.github`.
- [ ] **Step 3: Write `tools/ci/image-smoke.sh`** (`set -euo pipefail`). These are the same commands the owner's notes use:
  1. Make an RSA key pair with `openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048` and `openssl pkey -pubout`.
  2. `npm run db:migrate`, then `npm run db:seed`, against the CI Postgres, with `JWT_ALGORITHM=RS256`, `JWT_PRIVATE_KEY`, `JWT_ACCEPT_HS256=false` and the test admin `ci-admin@example.test` / `ci-admin-password-1`. These are test values; `ENVIRONMENT` stays unset, so production rules apply.
  3. `docker run -d --network host` the image with the same JWT variables, `PORT=8080`, `GOLD_POLLER_ENABLED=false` and `TRUST_PROXY=1`. Wait up to 60 s for `/health` 200.
  4. Log in with `curl -si`; take `mz_token` from `Set-Cookie`. The cookie is `Secure`, so send it as a `Cookie:` header.
  5. Fetch `/api/accounting/ar/customers/smoke/statement?from=2026-01-01&until=2026-01-31&format=pdf&lang=ar`. Check 200, `head -c 5` is `%PDF-`, and `grep -c NotoNaskhArabic` ≥ 1.
  6. `docker exec <c> fc-list | grep -q "Noto Naskh Arabic"`; `docker exec <c> id -u` is not 0.
  7. `docker stop -t 20 <c>`; `docker inspect -f '{{.State.ExitCode}}'` is 0.
  8. `createdb empty`, then run the image against it. It exits 1 within 30 s, and its log holds `no migrations table`.
- [ ] **Step 4: Change `.github/workflows/ci.yml`**
  - In `quality`:
    - `actions/checkout@v7`, `actions/setup-node@v7` (node 26, `cache: npm`).
    - After `npm ci`: `npx playwright-core install --with-deps --only-shell chromium` and `sudo apt-get install -y fonts-noto-core`.
    - `actions/cache/restore@v6` and `actions/cache/save@v6`, keeping today's keys and conditions.
  - A new job **`image`**: same `postgres:17` service; checkout@v7; setup-node@v7; `npm ci`; `docker build -t jewelry-backend .`; `bash tools/ci/image-smoke.sh`. It runs alongside `quality`.
- [ ] **Step 5: README "Production" section:**
  - Render builds this `Dockerfile` on every push to `main`, keeps the old instance until `/health` answers, then sends SIGTERM.
  - **Migrations run before a deploy, from a laptop.** Old code on a newer schema warns and keeps working; new code on an older schema refuses to start.
  - PDFs need the Chromium headless shell and Noto Naskh Arabic (both in the image; locally, Setup of the Phase 14 plan).
  - `npm start` runs `dist/`, so build first.
- [ ] **Step 6: Check locally:** `bash -n tools/ci/image-smoke.sh && npm run lint && npm run typecheck`. Commit: `git commit -m "build: Docker image with Chromium and Noto Naskh Arabic; CI on node24 actions with an image smoke job"`.
- [ ] **Step 7 [controller]:** `git push -u origin feat/phase-14-launch` (GitHub only), then `gh run watch`. Expected: `quality` and `image` both green, with the image job's log showing each smoke check. Fix and push until green; check CI after every push.

### Task 10: Frontend: launch fixes and the CI bump [subagent, `jewelry_frontend` on `node-backend`]

**Files** (`jewelry_frontend`):
- Modify:
  - `.github/workflows/ci.yml`
  - `src/app/admin/accounting/periods/page.tsx`
  - `src/app/admin/accounting/journal/page.tsx`
  - `src/app/admin/layout.tsx`
  - `src/app/admin/inventory/buybacks/page.tsx`
  - `src/app/admin/ledger/page.tsx`
  - `src/app/admin/stock-take/[id]/page.tsx`
  - `src/app/admin/accounting/receivables/page.tsx`
  - `src/app/admin/accounting/kpis/page.tsx`, `src/app/admin/accounting/tax/page.tsx` (handed over by Phase 13, Adjustment 12)
  - `src/i18n/en.ts`, `src/i18n/ar.ts`
  - `package.json`, `package-lock.json` (open point 6 (a))
- Test: the `page.test.tsx` beside each page (new or changed)

**Interfaces:**
- Consumes: `GET /api/buybacks?status=pending` (Task 6); `GET /api/accounting/ar/invoices/{id}/pdf` (Task 3); `getStoredUser()` (`src/lib/auth.ts`); `downloadFile`.
- Produces: none.

- [ ] **Step 1: Write the code.** One change per carry:
  - **CI:** `actions/checkout@v7`, `actions/setup-node@v7`, `node-version: 24`. Node 20 reached end of life in April 2026; Task 14 sets Vercel to 24.x to match.
  - **Carry 4:** readiness lines are written from `key`. Unknown keys fall back to `detail`. The texts:
    - `prior_periods_closed`: ok "All earlier periods are closed" / "كل الفترات السابقة مغلقة"; not ok "Earlier periods are still open" / "توجد فترات سابقة ما زالت مفتوحة".
    - `chain_intact`: ok "Ledger fingerprint chain intact" / "سلسلة بصمات الدفتر سليمة"; not ok "Ledger fingerprint chain BROKEN" / "سلسلة بصمات الدفتر مكسورة".
    - `unreconciled_bank_lines`: "{n} unreconciled bank line(s) this month" / "{n} سطر كشف بنكي غير مطابق هذا الشهر".
    - `open_vendor_bills`: "{n} open vendor bill(s) dated this month" / "{n} فاتورة مورّد مفتوحة بتاريخ هذا الشهر".
    - `unclosed_earlier_years`: "{n} earlier fiscal year(s) not closed" / "{n} سنة مالية سابقة غير مقفلة".
  - **Carry 5:** `setChecking({})` after a close or a reopen, not only for the closed period.
  - **Carry 8:** the check, close and reopen buttons render only when `getStoredUser()?.role === 'ADMIN'`.
  - **Carry 6:** the debit and credit headers drop "(USD)". Each amount input shows its line's account currency beside it. An amount below 0 shows an inline error, and the form sends nothing.
  - **Carry 7:** remove `isRTL && "flex-row-reverse"` (`layout.tsx:115`). `dir="rtl"` already lays the row out right to left, so the reverse put the sidebar back on the left.
  - **Carry 10:** "Pending only" sets `status=pending` on the request and drops the client-side filter.
  - **Carry 12:** add `STOCK_TAKE_STARTED`, `STOCK_TAKE_SUBMITTED`, `STOCK_TAKE_LINE_APPROVED`, `STOCK_TAKE_LINE_REJECTED`, `STOCK_TAKE_CLOSED` to the event presets, and `stock_take`, `stock_take_line` to the ref presets.
  - **Carry 13:** `nameForLine` and the two `ref_id.slice(0, 8)` cells (`[id]/page.tsx:629, 712, 798-800`) print the coin or bar `name_en` from the unit list the page already loads, falling back to the short id.
  - **Carry 14:** a "Paid into" select of Cash (USD) `CASH`, Cash (LBP) `CASH_LBP` and Bank `BANK`. It defaults from the customer's currency (USD → `CASH`, LBP → `CASH_LBP`), and the choice is sent as `payment_system_key`.
  - **Open point 5 (a):** a "PDF" button on each invoice row, `downloadFile('/accounting/ar/invoices/${id}/pdf?lang=${lang}', 'invoice-${invoice_no}.pdf')`.
  - **Excel buttons (from Phase 13):** the KPI page's and the VAT page's `downloadFile` calls get a `catch`, as the receivables page does (`setFailure` on the VAT page, `setError(errorMessage(…))` on the KPI page), so a refused download shows its error instead of failing silently.
  - **Open point 6 (a):** `npm install --save-exact next@<newest 14.2.x>` (`npm view next@14.2 version`). Run the build and every test.
- [ ] **Step 2: Write the tests**
  - Periods:
    - `"in Arabic the readiness lines read from their key: كل الفترات السابقة مغلقة"`.
    - `"after closing a month the next month's readiness is cleared"`.
    - `"an accountant sees no check, close or reopen buttons"`.
  - Journal:
    - `"an LBP line shows LBP beside its amounts"`.
    - `"a negative amount shows an error and sends nothing"`.
  - Layout: `"in Arabic the layout row is not reversed"`.
  - Buybacks: `"Pending only requests /buybacks?…status=pending"`.
  - Ledger: `"the event filter offers the five stock-take events; the ref filter offers stock_take and stock_take_line"`.
  - Stock take: `"review lines name the coin, not ref_coin…"`.
  - Receivables:
    - `"an LBP customer's payment defaults to Cash (LBP) and sends CASH_LBP"`.
    - `"Bank can be chosen and is sent"`.
    - `"each invoice row's PDF button downloads invoices/{id}/pdf?lang=ar in Arabic"` (5 (a)).
  - KPIs and VAT: `"a refused Excel download shows the server's error"` (one in each page's test file).
- [ ] **Step 3: Run:** `npm run lint && npx tsc --noEmit && npm test && npm run build`. Lint stays within its warning limit, with zero new warnings.
- [ ] **Step 4: Commit** (on `node-backend`): `git commit -m "fix: launch fixes (readiness texts, RTL sidebar, journal currency, pending filter, stock-take names, receipt cash account); CI on node24 actions"`

### Task 11: Frontend: the opening-balances screen (open point 1 (a) only) [subagent, `jewelry_frontend` on `node-backend`]

If the owner picks open point 1 (b) or (c), this task is replaced by an import task, which the controller writes from the owner's answer.

**Files** (`jewelry_frontend`):
- Create: `src/app/admin/accounting/opening/page.tsx`, `page.test.tsx`
- Modify: `src/app/admin/accounting/page.tsx` (a link), `src/lib/access.ts` (admin only), `src/lib/accounting.ts` (`opening(body)`), `src/i18n/en.ts`, `src/i18n/ar.ts`

**Interfaces:**
- Consumes:
  - `GET /api/settings` (`accounting_auto_post_enabled`)
  - `GET /api/suppliers?is_active=true&page_size=200`
  - `POST /api/suppliers/{id}/purchases` with `items: []`
  - `POST /api/accounting/opening-balances`
- Produces: none.

- [ ] **Step 1: Write the code.** `/admin/accounting/opening`, for admins only:
  - **While `accounting_auto_post_enabled` is true:** a notice ("Turn off auto-posting in Settings before entering opening balances; turn it on again after posting.") and both forms disabled.
  - **"Supplier debts at launch":** pick a supplier, then type cash owed (USD) and grams owed for K18, K21, K22 and K24. "Record debt" posts `{payment_mode, items: [], total_cash_due, total_grams_due_by_karat, cash_paid_at_creation: '0', gold_payments_at_creation: [], notes: 'Opening debt'}`:
    - `payment_mode` is `CASH` (cash only), `GOLD` (grams only) or `MIXED` (both).
    - Grams that are empty or 0 are left out.
    - Nothing typed → the button is disabled.
    - Recorded rows list below the form, each with a link to the supplier page.
  - **"Opening entry":**
    - Inputs: date (default today), Cash (USD) `CASH`, Bank `BANK`, Petty cash `CASH_PETTY`, "Customers owe (USD)" `AR`, and Gold 24K rate.
    - A note: "LBP cash: after posting, add it on the journal screen as Cash (LBP) against Opening Balance Equity at the day's rate."
    - "Post opening balances" opens a confirm dialog ("This posts once. To redo it, reverse the entry in the journal first.") and then sends `{as_of, cash_lines: <only non-zero lines>, gold_rate_24k: <when filled>}`.
    - Success shows "Posted as {entry_no}" with a journal link. A 409 or 422 shows the backend's `detail`.
- [ ] **Step 2: Write the tests**
  - `"auto-posting on: the notice shows and both forms are disabled"`.
  - `"a cash-only debt posts payment_mode CASH, items [], total_cash_due '500.00', total_grams_due_by_karat {}"`.
  - `"cash and K21 grams post MIXED with total_grams_due_by_karat {K21: '10.000'}"`.
  - `"the opening sends only non-zero cash lines and the gold rate"`.
  - `"a 409 shows Opening balances have already been posted (…)"`.
  - `"an accountant cannot open the page"` (the access map).
- [ ] **Step 3: Run:** `npm run lint && npx tsc --noEmit && npx vitest run src/app/admin/accounting/opening/page.test.tsx && npm run build`
- [ ] **Step 4: Commit** (on `node-backend`): `git commit -m "feat(accounting): opening-balances screen for launch day"`

### Task 12: Phase-14 recording and replay [subagent; the controller serialises the recording]

**Files:**
- Create: `tools/ref/seed-pdf.sql`, `test/contract/phase-14/requests.json`, `test/contract/phase-14/pdf.contract.test.ts`
- Generate: `test/contract/phase-14/recording.json`
- Modify: `tools/record/contract-types.ts`, `test/unit/helpers/contract.test.ts`, `tools/ref/ref-env.sh`, `tools/ref/README.md` (and `tools/record/record.ts`, `test/helpers/contract.ts` only if they read a PDF body other than through `readBody`)

**Interfaces:**
- Consumes: `replayRecording`, `PlannedDifferences`, `expectPinned`, `runSqlFile`, `seedReferenceUsers`, `node422`, `buildApp` with the real renderer; Phase 13's `RecordedResponse.contentDisposition` (**waits**: Adjustment 1).
- Produces:
  - `readBody` returns `'<pdf>'` for an `application/pdf` body starting with `%PDF-`, and `'<not a pdf>'` for any other `application/pdf` body.

- [ ] **Step 1: Change the record format.** Write the unit test in the existing `test/unit/helpers/contract.test.ts` (Phase 13 adds the two `contentDisposition` tests there; Adjustment 12):
  - `"readBody marks a PDF '<pdf>' and a non-PDF under application/pdf '<not a pdf>'"`.
- [ ] **Step 2: Write `seed-pdf.sql`**, one DO block run after `seed-accounting.sql` and `seed-ar.sql` (not Phase 13's `seed-reports.sql`: Adjustment 12). It refuses any database but `jewelry_ref` or `jewelry_test_%`, and every NOT NULL column is filled from `schema.ts`.

  | Rows | Values |
  |---|---|
  | Customer | `ref_pdf_cust` "محمد العامل", USD |
  | Invoices | `ref_pdf_inv`: `AR-20260805-009`, `ref_pdf_cust`, 2026-08-05, USD, subtotal 1000.00, VAT 110.00, total 1110.00, paid 500.00, PARTIAL, one line `ref_pdf_inv_l1` "خاتم ذهب" 1 × 1000.00 = 1000.00. `ref_pdf_inv_void`: `AR-20260806-009`, VOID, 1 line "Ring" 1 × 50.00 |
  | Bills | `ref_pdf_bill`: `BILL-9`, "Gold Supplier", 2026-08-05, USD, subtotal 800.00, VAT 0.00, total 800.00, paid 0.00, OPEN, line "Rent" 800.00 on `ref_acct_rent`. `ref_pdf_bill_ar`: `فاتورة-١`, "مورّد الذهب", 2026-08-06, USD, 100.00, OPEN, line "إيجار" 100.00 |

- [ ] **Step 3: Write `requests.json`** in this order:
  - **A, access:** `pdf-without-session` (invoice PDF, 401), `login-cashier`, `invoice-pdf-as-cashier` (403), `login-admin`.
  - **B, AR:**
    - `statement-pdf-en` (`ref_cust_a`, 2026-08-01 to 2026-08-31), `statement-pdf-ar`
    - `statement-pdf-unknown-customer` (ar), `statement-pdf-bad-date` (`from=2026-02-30`)
    - `invoice-pdf-en` (`ref_inv_a_old`), `invoice-pdf-ar` (`ref_pdf_inv`), `invoice-pdf-void`, `invoice-pdf-lang-fr`, `invoice-pdf-unknown`
  - **C, bills:** `bill-pdf-en`, `bill-pdf-ar`, `bill-pdf-unknown`, `bill-pdf-arabic-number`.
  - **D, statements:** `income-statement-pdf-en` and `-ar` (2026-08-01 to 2026-08-31), `balance-sheet-pdf-ar` (as of 2026-08-31), `cash-flow-pdf-en`, `income-statement-pdf-missing-start`.
- [ ] **Step 4: Write `pdf.contract.test.ts`**
  - **`planned`**, exactly this; drop the row if the recording already shows Node's answer:

    | Step | Finding | Node's answer |
    |---|---|---|
    | `bill-pdf-arabic-number` | ASCII-safe file names | 200 `application/pdf`, `attachment; filename="bill---------.pdf"`, `'<pdf>'` (Python 500) |

  - **`NOT_IN_THE_RECORDING`**, each with an existing `pinnedBy`:

    | Difference | Pinned by |
    |---|---|
    | P7, the Arabic font from the route, the 503 when the renderer is down, the currency check before rendering | `test/integration/routes/ar-pdf.test.ts` |
    | The opening row, LBP labels, the currency and VOID lines, escaping, `lang` fallback | `test/unit/core/pdf-documents.test.ts`, `pdf-html.test.ts` |
    | One warm browser, two at a time, timeout, crash relaunch, nothing fetched | `test/integration/core/pdf-renderer.test.ts` |
    | The bill route, its VOID and LBP lines | `test/integration/routes/bill-pdf.test.ts` |
    | PDFs agree with the statements' JSON | `test/integration/routes/statements-pdf.test.ts` |
    | Buyback `status=pending`, the zakat 422 | `test/integration/routes/launch-hardening.test.ts` |
    | The schema check, SIGTERM | `test/integration/db/schema-guard.test.ts`, `test/tools/server.test.ts` |

  - **Tests:**
    - `"every planned difference names a recorded step"`.
    - `"every NOT_IN_THE_RECORDING entry is pinned by a file that exists"` (`expectPinned`).
    - `"Node matches the FastAPI recording for phase 14, apart from the planned fixes"` (120 s timeout; real Chromium).
- [ ] **Step 5: Record**
  1. Add `export DYLD_FALLBACK_LIBRARY_PATH=/opt/homebrew/lib` to `ref-env.sh`. It is set inside the script because macOS strips `DYLD_*` from the environment of protected shells.
  2. Start `tools/ref/run-ref.sh &` fresh (with the feed stub, as for every recording) and wait for `/health`.
  3. Run: `psql jewelry_ref -f tools/ref/reset-ref.sql && psql -v ON_ERROR_STOP=1 jewelry_ref -f tools/ref/seed-accounting.sql && psql -v ON_ERROR_STOP=1 jewelry_ref -f tools/ref/seed-ar.sql && psql -v ON_ERROR_STOP=1 jewelry_ref -f tools/ref/seed-pdf.sql && npm run record -- phase-14`.
  4. Stop uvicorn and confirm port 8000 is free. Check `grep -c eyJ test/contract/phase-14/recording.json` → 0.
  5. Check that the recording shows what this plan expects: every PDF step 200 with `'<pdf>'`, Python's file names, `bill-pdf-arabic-number` 500, and the 404 and 422 texts.
- [ ] **Step 6: Run and commit**
  - Run `npx vitest run test/contract/phase-14 && npm run lint && npm run typecheck`, then the earlier phases' replays one file at a time. Expected: all pass, Phase 10's CSV included.
  - `git commit -m "test(contract): phase-14 PDF recording, replayed against Chromium output"`

### Task 13: Phase 14 close-out [controller]

**Files:**
- Create: `reports/phase-14.md` (generated)
- Modify: `reports/equivalent-mutants.json`, and tests where mutants survive

- [ ] **Step 1: One combined whole-branch review** (opus): `superpowers:requesting-code-review` + `ponytail:ponytail-review` + the `security-audit` lens, on the branch against its base plus the two frontend commits. Focus:
  - HTML injection into the PDF documents (every value escaped; the CSP meta; aborted requests)
  - SSRF through the renderer
  - `requireAccounting` on all six PDF answers
  - the file-name header
  - the 503 path never leaving a browser context or a slot behind
  - SIGTERM ordering (renderer closed on `preClose`, before the drain)
  - the Dockerfile: non-root user, no secrets in layers, `.dockerignore` excludes `.env*`
  - the CI image job's test credentials are test values only
  - no 500 on any query or path input
- [ ] **Step 2: One fix wave.** Small fixes may go in directly; each one gets its test.
- [ ] **Step 3: ONE mutation run** under `TZ=UTC`:
  1. Seed `reports/mutation/stryker-incremental.json` from the main checkout and clear survivors of lines that no longer exist.
  2. Run `npm run test:coverage && TZ=UTC npm run mutation`.
  3. A local Timeout is not a kill: re-run each one with `--mutate "file:L-L"`.
  4. Kill each survivor with a sharper test, or list it in `equivalent-mutants.json` with a reason. Likely candidates are the CSS string, `--disable-dev-shm-usage`, and the `handleSIG*` flags.
  5. Never lower a target. Check CI after the push.
- [ ] **Step 4: Metrics gate.** `npm run metrics -- phase-14`. Expected: exit 0, with `src/core` at 95/90/85, the rest at 85/80/70, complexity ≤ 10, and 0 tsc, ESLint or `any` errors. Commit: `git commit -m "chore: phase 14 metrics report"`.
- [ ] **Step 5: ZAP baseline** (`zap-scan`, native baseline) against `http://localhost:8001` on a throwaway local database, with real admin and accountant session cookies substituted into the headers. This is the owner's own app, run locally.
- [ ] **Step 6: `playwright-cli` click-through** on a throwaway database.
  - **Setup:** `npm run db:migrate && npm run db:seed`, then the reference seeds of Task 12. Start Node with `npx tsx src/server.ts` on :8001, with an explicit environment (`ENVIRONMENT=development`). Start the frontend `node-backend` on :3000.
  - **Steps:**
    1. On the receivables screen, download the statement in English and Arabic, and an invoice PDF (5 (a)). Open each PDF in the browser and screenshot it: the Arabic letters joined and right to left, the opening row, the numbers left to right.
    2. On the expenses screen, download a bill PDF in both languages.
    3. On the statements screen, download all three PDFs in both languages.
    4. Check each carry fixed in Task 10.
    5. On a fresh database, enter one supplier debt and the opening entry on the opening screen; the journal shows it.
  - Fix what looks wrong, with a test per fix.
- [ ] **Step 7:** `superpowers:finishing-a-development-branch`: squash merge (after Phase 13), push, then `/graphify . --update` from the project root. The frontend `node-backend` branch still waits for Task 14.

### Task 14: Launch notes [OWNER]

The owner runs these steps in order. Claude runs nothing here unless the owner asks, and then only the steps marked "ask Claude".

**Rules for the whole task:**
- Never paste a password, key or connection string into a chat.
- Commands that take a secret read it with `read -rs`, so it is neither shown nor kept in the shell history.
- Each step ends with a check: what you should see.

**A. Before launch day**
1. **The accountant.** Go through every question in `docs/plans/carries/accountant-revisit.md` with your accountant (the first seven, Phase 12's two, and the Lebanese-pound customers question from Setup). The answers can change how you enter launch data (section K).
2. **Decide the open points** below, if you have not. Points 1, 2 and 4 change these steps.
3. **Collect** from the old Python service on Render (Environment tab): `GOLD_API_KEY`, `DISCORD_WEBHOOK_URL`, `DISCORD_ALERT_USER_ID`, and the five R2 values, plus `GOLD_API_URL` and `GOLDPRICE_URL` if they are set there. You will copy them in step F.
4. **Neon's Postgres version.** In the Neon console, open your project → SQL Editor and run `SELECT version();`.
   - **PostgreSQL 17:** go on.
   - **PostgreSQL 18:** go on. The tests run on 17 and 18 accepts the same migrations, but tell Claude, so it can add an 18 run to CI.
   - **16 or lower:** Node's first migration needs 17 or newer. Create a new Neon project on Postgres 17 in the same region, use its connection strings from here on, and delete the old project after launch.
5. **Neon backups** (open point 4): set the plan and the history window you chose (project Settings → Instant restore).
6. **Session keys (RS256).** On your laptop, in a folder outside every repo:
   ```bash
   openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out jwt_private.pem
   openssl pkey -in jwt_private.pem -pubout -out jwt_public.pem
   ```
   Check: `head -1 jwt_private.pem` prints `-----BEGIN PRIVATE KEY-----`. Render gets the private key; Vercel gets only the public one, so the website can check a login but never forge one.

**B. Stop Python.** Render → the old Python service → **Suspend**. This keeps two gold pollers and two writers off one database (Phase 4).
- Check: its page says Suspended.

**C. Safety copy (recommended).** Neon → Branches → **Create branch** from `main` named `python-final`. It is a copy of the old database at this moment.
- Check: the branch is listed.

**D. Empty the database.** Neon → your branch `main` → **Databases** → the database (usually `neondb`) → delete icon → **Delete**. Then **New database** with the same name and owner (`neondb_owner`). In the SQL Editor on the new database run:
```sql
SELECT count(*) FROM pg_tables WHERE schemaname = 'public';
SELECT count(*) FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = 'public';
SELECT count(*) FROM pg_namespace WHERE nspname IN ('drizzle');
```
- Check: all three counts are 0. Python's tables, enums and Alembic table are gone, so D5 does not carry over. Alembic never runs here again.

**E. Build the database from your laptop.** Get the **direct** connection string: Neon → Connect, with connection pooling **off** (no `-pooler` in the host). In it, change `sslmode=require` to `sslmode=verify-full` and delete `&channel_binding=require`. Node's driver ignores `channel_binding`, and `verify-full` is what `require` already does, without the warning.
```bash
git clone <backend-new GitHub URL> ~/jewelry-launch && cd ~/jewelry-launch   # a fresh clone has no .env
npm ci
read -rs DATABASE_URL && export DATABASE_URL           # paste the direct string, press Enter
npm run db:migrate                                     # check: "migrations applied"
read -r SEED_ADMIN_EMAIL && export SEED_ADMIN_EMAIL     # your owner login email
read -rs SEED_ADMIN_PASSWORD && export SEED_ADMIN_PASSWORD   # 12+ characters, new
ALLOW_REMOTE_SEED=1 JWT_ALGORITHM=RS256 JWT_ACCEPT_HS256=false \
  JWT_PRIVATE_KEY="$(cat /path/to/jwt_private.pem)" npm run db:seed
# check: "seeded: admin created" and "chart: … new accounts, tax codes: … new"
unset DATABASE_URL SEED_ADMIN_PASSWORD
```

**F. Create the Render web service.** Render → New → Web Service → connect the `backend-new` GitHub repository.
- **Settings:** Language **Docker**; branch `main`; Dockerfile path `./Dockerfile`; region **the one nearest your Neon region** (Neon shows it on the project page); instance type per open point 2 (not Free: it sleeps after 15 minutes and drops the gold poller); Health Check Path `/health`; Auto-Deploy **On Commit**.
- **Environment variables:**

  | Name | Value |
  |---|---|
  | `DATABASE_URL` | the direct string from E |
  | `JWT_ALGORITHM` | `RS256` |
  | `JWT_PRIVATE_KEY` | the whole content of `jwt_private.pem`, pasted as is |
  | `JWT_PUBLIC_KEY` | the whole content of `jwt_public.pem` |
  | `JWT_ACCEPT_HS256` | `false` |
  | `TRUST_PROXY` | `2` (checked in I) |
  | `GOLD_API_KEY`, `DISCORD_WEBHOOK_URL`, `DISCORD_ALERT_USER_ID` | from A.3 |
  | `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET_NAME`, `R2_PUBLIC_URL` | from A.3: all five or none |
  | `LOG_LEVEL` | `info` |

  Leave these unset:
  - `ENVIRONMENT`: unset means production, so cookies are Secure.
  - `PORT` and `HOST`: Render and the image set them.
  - `CORS_ORIGINS`: the browser only talks to Vercel.
  - `JWT_SECRET`
  - `SEED_ADMIN_*`
- Create, and wait for **Live**.
- Check:
  - `https://<service>.onrender.com/health` shows `{"status":"ok"}`.
  - The Logs tab shows `Database schema is current (…)`.
  - The logs have no `PDF renderer` error.

**G. Point the website at Render.** Vercel → the frontend project → Settings → Environment Variables (Production):
- set `BACKEND_API_URL` = `https://<service>.onrender.com/api`
- set `JWT_PUBLIC_KEY` = the content of `jwt_public.pem`
- delete `JWT_SECRET` and `JWT_ALGORITHM` if present

Then Settings → Build → **Node.js Version 24.x**. These take effect at the next deployment, which is step H.

**H. Merge the frontend.** On GitHub, open a pull request from `node-backend` to `main` in `jewelry_frontend`. Wait for CI to pass, then merge. Vercel deploys `main`.
- Check: the site's login page loads; logging in with the owner email from E reaches the dashboard.

**I. Dress rehearsal (ask Claude)**, on this database, which will be emptied again in J.
1. **Walk-through:** "Run a `playwright-cli` walk-through against <site URL>."
   - Make a cashier and a till sale with a receipt.
   - Make a buyback, a supplier purchase and payment, and a customer invoice and payment.
   - Download every PDF in both languages and check the Arabic visually.
   - Check the gold price page, a stock take, the periods page and the opening screen.

   Watch Render → Metrics → Memory while PDFs print: under 80 % of the instance's memory is fine (open point 2).
2. **Scan:** "Run a `zap-scan` baseline (passive only) against <site URL> and https://<service>.onrender.com." You own both. Read the report together.
3. **Client addresses** (TRUST_PROXY). Log in once from your phone on mobile data and once from the laptop on the shop's Wi-Fi. On the laptop, open `<site URL>/api/auth-audit` and find the two logins.
   - Each `client_ip` matches that device's public address (search "what is my IP" on each): keep `2`.
   - Both show the same Vercel or Render address: set `TRUST_PROXY` to `3` in Render, redeploy, and repeat.
   - Then ask Claude to send one failed login straight to `https://<service>.onrender.com/api/auth/login` with the header `X-Forwarded-For: 203.0.113.9`. If the audit shows `203.0.113.9`, someone calling Render directly can choose the address the login limiter counts. The per-account lockout still applies. Write down what you saw.
4. **Fix list:** anything that looks wrong becomes a fix on `backend-new` or the frontend, merged and deployed the normal way, with migrations first per the README.

**J. Empty again and rebuild.** The rehearsal left rows in tables that can never be edited or deleted (the tamper-evident chains), so the real shop starts from a clean database:
1. Render → **Suspend** the new service.
2. Repeat D and E.
3. Render → **Resume**.

Check: `/health` is ok, and the logs show `Database schema is current`. Photos uploaded during the rehearsal stay in the R2 bucket; they are harmless and can be deleted from Cloudflare.

**K. Launch data** (open point 1 (a); the screens are on the site):
1. Settings → auto-posting **off**. Then Accounting → Bank → **Adopt seeded accounts** (once; it answers how many it created, 5 the first time). Without it the cash position, the cash-flow statement and the dashboard's cash tile show no cash at all.
2. Enter the stock:
   - pieces on the product screen, each with its photo
   - pure gold on the lots screen
   - coins and bars on their catalog screen, then a stock adjustment for the count
3. On Accounting → Opening balances, record each supplier's debt.
4. Enter each customer who owes you as an invoice on the receivables screen.
5. On the same Opening balances screen, enter cash, bank, petty cash, the customers' total in USD and today's 24K rate, then **Post opening balances**.
6. Enter LBP cash on the journal screen (Cash (LBP) against Opening Balance Equity at the day's rate).
7. Check:
   - Accounting → trial balance balances.
   - Payables and receivables "verify" both match.
   - The inventory reconcile page shows no drift.
8. Settings → auto-posting **on**.

**L. Open the shop.**

**M. After a week of normal trading:**
1. Render → delete the old Python service.
2. Neon → delete the `python-final` branch.
3. Make sure nothing in `jewelry_backend/` is still needed. `git -C jewelry_backend status` should be clean, and `git -C jewelry_backend log --branches --not --remotes` empty, so nothing unpushed is lost. Check that `backend-new/docs/` holds the design, the feature guide, the audit and every plan.
4. Then tell Claude in chat: "delete jewelry_backend and finish Task 15". That message is the confirmation the design asks for.

### Task 15: After the old backend is deleted [controller, then subagent; only after the owner's message in M.4]

**Files:**
- Delete: the folder `jewelry_backend/` (controller, on the owner's message)
- Delete: every script in `backend-new/tools/ref/` that runs Python (`run-ref.sh`, `ref-env.sh`, `gl_oracle.py`, `gl-oracle.sh`, `ap_oracle.py`, `ap-oracle.sh`, and Phase 13's `dash_oracle.py` and `dash-oracle.sh`); `tools/record/record.ts` and the `record` script in `package.json`
- Modify: `tools/ref/README.md`, `README.md`

- [ ] **Step 1 [controller]:** delete `jewelry_backend/`. Drop the local reference database (`dropdb jewelry_ref`).
- [ ] **Step 2 [subagent]:** delete the files above. **Delete a file only if no test imports or runs it:** `grep -rn "<file name>" test tools package.json` must be empty after the deletion. Keep `contract-types.ts`, the seed SQL files, `reset-ref.sql`, `feed-stub.ts` and `s3-stub.ts`, because the replays use them. In `tools/ref/README.md`, state that the recordings and oracle outputs are frozen: the Python reference is gone, and a change to a recorded answer is now a planned difference written in the replay test.
- [ ] **Step 3:** `npm run lint && npm run typecheck && npm test`. Expected: green, every replay included. Commit: `git commit -m "chore: remove the Python reference tooling; recordings are frozen"`, then push and check CI.
- [ ] **Step 4 [controller]:** `/graphify .` from the project root, so the map no longer shows the Python code.

---

## Carries and follow-ups, sorted

| # | Item (source) | Decision | Reason |
|---|---|---|---|
| 1 | Melted products imported from Python keep their quantity (R22) | leave | Nothing is imported from Python (design §2); every Node melt zeroes the count |
| 2 | A Python MELT ledger row has no quantity, so the undo answers 409 (R9) | leave | No Python ledger rows reach Node |
| 3 | INACTIVE melted imports come back AVAILABLE on undo | leave | Same: no import |
| 4 | Periods readiness lines are English | build (Task 10) | Arabic staff read this before every month close; five keys |
| 5 | Next month's readiness stays "Blocked" after a close | build (Task 10) | One line; a wrong "Blocked" stops a close |
| 6 | Journal: LBP amount columns say "(USD)"; negative amounts accepted by the form | build (Task 10) | A wrong currency label invites wrong amounts in the books |
| 7 | Admin sidebar on the left in Arabic | build (Task 10) | One class; every Arabic screen |
| 8 | Accountant sees admin-only period buttons | build (Task 10) | Buttons that always answer 403 confuse staff |
| 9 | Journal memo has no length limit | leave | Accountant-only route, bounded by the 1 MiB body limit, and no screen sends long memos; a new limit would be a refusal Python never had |
| 10 | Buyback "pending" filtered in the browser over 50 rows | build (Tasks 6, 10) | The owner asked for it at launch prep; older pending buybacks were invisible |
| 11 | Zakat snapshot 500 on overflow | build (Task 6) | No route may answer 500 on input |
| 12 | Ledger presets lack the stock-take events and refs | build (Task 10) | Five events, two refs |
| 13 | Stock-take review shows truncated ids | build (Task 10) | Staff cannot tell which coin they counted |
| 14 | Receivables screen always sends CASH | build (Task 10) | With auto-posting on, every LBP customer payment would be refused |
| 15 | Statement PDFs print the opening figure as a first row | build (Task 1) | Owner decision 3a |
| 16 | Python-era AR invariants checked at import (R24) | leave | No AR import; Node's rules hold for every row it writes |
| — | Phase 10 Adjustment 13: imported Python orders colliding with the `ORD{YYYYMMDD}` counter | leave | No order import |
| — | Followups: setval of `item_code_*` after an import of FN- codes | leave | No import; under open point 1 (b) the import task must do it |
| — | Followups: compiled start | build (Task 7) | |
| — | Followups: low-privilege runtime role; chain-head export | open point 3 | Security against cost |
| — | Followups: SIGTERM; schema check | build (Task 7) | |
| — | Followups: duplicate `prev_hash` before 0001; leftover enums; the active gold override after 0005 | leave (moot) | Neon is emptied (D checks for zero types) |
| — | Followups: stop Python first | Task 14 B | |
| — | Followups: the frontend JWT key matches Node's | Task 14 G | RS256: Vercel holds the public key only |
| — | Followups: TRUST_PROXY; audit "not checked: client IPs" | Task 14 I.3 | Measured on the deployed app; the residual risk is written down |
| — | Followups: Secure cookies in production | Task 14 F | `ENVIRONMENT` unset |
| — | Followups: the staff unlock route before cutover (Phase 2 L5) | done | `POST /api/staff/:id/unlock` is built (Phase 3) |
| — | Followups: SameSite=none would make body-less POSTs CSRF-able | Task 14 F | Stays `lax` behind the Vercel proxy |
| 17 | The bank-statement and reconciliation screen (Phase 12 close-out; its open point 5) | leave until after launch (combined open point 5 (a)) | Python had no screen either; with no statement imported, no line blocks a month close. If the owner picks 5 (b), the controller writes a task here |
| 18 | Python-era bank accounts, statements and vendor bills (Phase 12 close-out) | leave | No import (design §2); the seeded accounts are adopted on launch day (Task 14 K.1) |
| — | KPI and VAT pages' Excel buttons fail silently (Phase 13) | build (Task 10) | One `catch` each; a refused download must show why |
| — | Accountant list (the first 7 questions, Phase 12's two, and open point 1's LBP-customers question) | Task 14 A.1 | Answers may change a rule; no code until they do |

## Self-review

- **Spec coverage:**
  - PDFs: AR statement and invoice (Task 3), bill (Task 4), financial statements (Task 5), all from the same HTML (Task 1), rendered by Chromium off the request thread (Task 2; P7 test in Task 3), Arabic in Noto Naskh Arabic (Tasks 2, 3, 9).
  - Production setup:
    - the Render service on the Docker image (Tasks 9, 14 F)
    - Neon emptied, then built by `db:migrate` and `db:seed` (14 D, E), with Alembic never run again
    - `BACKEND_API_URL` (14 G)
    - merging `node-backend` (14 H)
    - zap-scan and the playwright-cli walk-through against the deployed app (14 I)
    - deleting `jewelry_backend/` at the end (14 M, 15)
  - CI off the Node 20 actions in both repos (Tasks 9, 10).
  - Every carry and follow-up is sorted above. Launch data is open point 1.
  - The audit's P7 has a task and a test; D5 and the IP "not checked" are covered in Task 14.
- **Step scan:** no step says "handle errors" or "add validation" without the exact text. The only code blocks are owner commands, whose exact text is the point.
- **Types:**
  - `PdfRenderer`, `InvoicePdfData`, `BillPdfData`, `IncomeStatementPdf`, `BalanceSheetPdf`, `CashFlowPdf` and `SchemaCheck` are each defined once.
  - `sendPdf` sits beside Phase 13's `attachment`, `safeFilename` and `sendXlsx` in `src/routes/download.ts` (Adjustment 12).
  - `StatementOut` is Phase 9's as built.
- **Proportion:** the build tasks give signatures, values and test names only; Task 14 is long because it is the owner's runbook.

## Open points for the owner

Answer "use recommendations", or pick per point. The plan is written with the recommended defaults.

**Combined numbering:** these are points 9–14 of `docs/plans/2026-12-09-phases-12-14-open-points.md` (1 here = 9, … 6 = 14). The reconciliation screen (carry 17) is combined point 5, Phase 12's.

1. **How the shop's opening stock, debts and cash get into the new system (launch data).** The database starts empty. Before the first sale it needs:
   - every piece, pure-gold lot, coin and bar on the shelf
   - what you owe each supplier, in cash and in grams
   - what customers owe you
   - the cash and the bank balance
   - **(a) Type them in on the existing screens, plus a new "Opening balances" screen (Task 11)** that records each supplier's debt and posts the opening entry. Cost: about a day to build the screen. On launch day, about 2–3 minutes a piece on the product screen, with its photo and printed code done at the same time. Every row goes through the same tested routes as daily work and leaves its history.
   - (b) A one-off import from a spreadsheet you fill in (pieces, lots, coins and bars, supplier debts, customer debts, cash). Cost: about 3–4 days to build and test a second write path into the tamper-evident records. Photos still have to be added piece by piece afterwards. Fastest if you have many hundreds of pieces.
   - (c) Import only the pieces; everything else as (a). Cost: close to (b)'s build.
   - **Recommended: (a)** unless you have more than about 500 pieces. Then (c).
   - Either way: customers who owe in Lebanese pounds are a question for your accountant, added to the accountant list in Setup. And either way, the seeded bank accounts are adopted once (Task 14 K.1).
2. **The size of the Render server.** It runs the shop and prints PDFs with a built-in browser, which needs memory.
   - **(a) Standard: 2 GB of memory, 1 CPU.** Cost: about $25 a month (Render's price list, not checked here). Two PDFs can print at once with room to spare.
   - (b) Starter: 512 MB, half a CPU. Cost: about $7 a month. Printing two PDFs at once may run out of memory and restart the server, which drops the tills for a minute. The plan would print one PDF at a time.
   - (Free is not offered: it sleeps after 15 minutes and stops the gold-price updates.)
   - **Recommended: (a).** You can step down to (b) after a month if Render's memory graph stays under 300 MB.
3. **Extra protection for the tamper-evident records (deferred from the first phases).** Today the app connects to the database as its owner. Anyone who obtained that password could rewrite history and recompute the fingerprints, so nothing would show.
   - **(a) Once a day, the app posts the three fingerprint chains' latest marks to your Discord channel and its log (Task 8).** Any later rewrite no longer matches what Discord recorded. Cost: about half a day.
   - (b) (a), plus a separate database login for the app that cannot change table definitions or switch off the audit triggers; migrations keep the owner login. Cost: 1–2 more days, and a second password to manage.
   - (c) Neither for now. Cost: none today; the gap stays.
   - **Recommended: (a).**
4. **Database backups.** Neon can restore the database to any moment within its "history window".
   - **(a) A paid Neon plan with a 7-day window (Launch plan).** Cost: Neon's monthly price, not checked here, plus $0.20 per GB-month of history. A mistake found the next day can still be undone.
   - (b) Free plan (6 hours), plus you run a weekly export from your laptop. Cost: your time, and anything between exports can be lost.
   - (c) Free plan only. Cost: a mistake noticed after 6 hours cannot be undone.
   - **Recommended: (a).**
5. **Printing a customer invoice.** The old system could make an invoice PDF, but no screen offered it.
   - **(a) A "PDF" button on each invoice in the receivables screen.** Cost: about an hour.
   - (b) Leave it as before (no button). Cost: none; only a direct link works.
   - **Recommended: (a).**
6. **A security update for the website's framework.** The frontend runs Next.js 14.2.3, which predates later security fixes in the same 14.2 line (for example the middleware bypass fixed in 14.2.25).
   - **(a) Move to the newest 14.2.x before merging `node-backend` (Task 10).** Cost: an hour, plus the full frontend test and build run.
   - (b) Leave it. Cost: known issues stay. Every API call is checked by Node anyway, so the exposure is page access, not data.
   - **Recommended: (a).**

**Contradictions found between the sources** (the plan follows the recommended reading):
- **C1.** Design §9 asks for zap-scan and a walk-through "against the deployed app", while §11 says "Staging: none". **Recommended:** rehearse on the emptied production database, then empty it again before real data (Task 14 I–J). Test rows in the tamper-evident tables can never be deleted, so they must not stay.
- **C2.** The followups ask to check duplicate `prev_hash` values and the active gold override on "an existing database". Design §11 empties Neon first. **Recommended:** moot; Task 14 D checks the database is empty.
- **C3.** Python's startup guard only warned when the migrations table was missing. **Recommended:** Node refuses to start. A missing table means the wrong database or no `db:migrate`, and Render keeps the old instance serving while the new one fails its health check.
- **C4.** Carries 1–3, 16, the ORD counter and the setval note assume an import of Python's rows; design §2 rules that out. **Recommended:** leave them. Open point 1 (b) would import a fresh spreadsheet, not Python rows, and would carry only the setval note.
- **C5.** The dispatch asks for "a pool or queue so a request never waits on a browser launch", while a 512 MB server cannot hold a pool. **Recommended:** one warm browser and a queue of two pages (Architecture), with the server size in open point 2.

## Owner decisions

Owner, 2026-12-09: "Use recommendations" — every point in `2026-12-09-phases-12-14-open-points.md` takes its recommended answer (a), and the 17 decisions already taken stand.
- 9 (a) launch data typed into the existing screens plus a new Opening balances screen (Task 11 builds it; no spreadsheet import); 10 (a) Render Standard 2 GB; 11 (a) daily chain-head post to Discord (Task 8); 12 (a) paid Neon plan, 7-day restore window; 13 (a) a PDF button per invoice; 14 (a) newest Next.js 14.2.x before launch.
