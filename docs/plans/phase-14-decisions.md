# Phase 14 (PDFs, launch hardening, the opening-balances screen, production start, chain-head export): decisions made during the build

Owner decisions are in the plan (docs/plans/2026-12-09-node-phase-14-launch.md, "Open points for the owner", "Owner decisions" and "Planned differences from Python"). This file keeps what Phase 14 built, the owner's answers, the decisions the controller made on the owner's behalf while building (each with what it costs if wrong), the planned differences from Python, the quality results, what is carried past launch, and, because this is the last phase, the owner's launch checklist ("Left for the owner"). Nothing in that checklist has been run.

"The renderer" is the headless Chromium (a browser with no window) that turns a document's HTML into a PDF. "A slot" is one of the renderer's printing places; there is one. "The chain heads" are the latest marks of the three tamper-evident chains (stock movements, journal entries, logins). "The schema check" is the server comparing the database's migrations with its own before it starts. "Render", "Neon" and "Vercel" are the hosts: the backend server, the database and the website. "M1" to "M5" are the whole-branch review's Minor findings; "R1" to "R35" are the pre-flight rulings; "P7" is the audit finding (docs/audit-2026-11-29.md) that a PDF froze every till for 1–2 s. The plan explains each where it is used.

## What Phase 14 built, in shop terms

- Six PDFs, in English and Arabic, from Python's own HTML and labels: the customer statement, the customer invoice, the vendor bill, and the income statement, balance sheet and cash flow. Arabic prints right to left in Noto Naskh Arabic with joined letters; numbers and dates stay left to right. The statement opens with an "Opening balance" row (decision 3a), names its currency on the money columns ("(LBP)" / "(ليرة)"), and invoices and bills print their currency and, when void, "Status: VOID".
- Printing no longer freezes the tills (P7). Chromium prints in its own process; Node only waits for it. During a 345-page Arabic statement, `/health` answered every 50 ms poll in at most 21 ms.
- One PDF prints at a time; the rest queue in order. Anything still waiting or printing after 20 s, a Chromium that will not start, or a request in flight when a deploy lands answers 503 "PDF export is not available on this server." The rest of the app keeps serving. A crashed Chromium is relaunched by the next PDF.
- A "PDF" button on each customer invoice (decision 13): the receivables screen gained a per-customer invoice list, each invoice in its own currency, with the button on its row (R2).
- The opening-balances screen (decision 9, Accounting → Opening balances, admin only): suppliers' debts in cash and grams, customers' debts in USD (R3), and the one-time opening entry (cash, bank, petty cash, the customers' total, the day's 24K rate). It locks while auto-posting is on.
- Launch fixes on the screens (Task 10): period readiness lines in Arabic, the stale "Blocked" after a close, journal amounts labelled with the line's currency and negatives refused, the Arabic sidebar on the right, period buttons by role (R10), "pending only" buybacks asked of the server, the stock-take events in the ledger filters, coin and bar names in a stock-take review, the receipt's cash account following the receipt's currency (R11), and a refused Excel download on the KPI and VAT pages now shows why. Next.js moved to 14.2.35 (decision 14).
- Launch hardening (Task 6): a zakat snapshot too large for its columns answers 422 and writes nothing (Python 500); `GET /api/buybacks?status=pending` filters on the server.
- Production start (Task 7): the server runs compiled JavaScript, refuses to start when the database is behind, unmigrated, unseeded or refuses the check (Render then keeps the old version serving), and on a deploy's SIGTERM finishes the requests in flight, then exits 0.
- The daily chain-head export (decision 11, Task 8): at every start and every 24 h, the three chain heads go to Discord and the log, so a later rewrite of history can be caught against a copy kept outside the database. The README says how to check a post.
- The Docker image Render runs (Task 9): Node 26 on Debian, the Chromium headless shell and Noto fonts, tini as the first process, the non-root `node` user. CI moved to the node24 actions and gained an image job that builds the image and prints a real Arabic PDF in it.
- Not built, by decision: no import of Python data (design §2); no PDF for the account statement or KPIs (Python has none); no Arabic account names (the chart has none); no second database login (open point 3 (b) not chosen); the bank-reconciliation screen waits until after launch (Phase 12's decision 5 (a)).

The routes are two new ones, `GET /api/accounting/ar/invoices/{id}/pdf` and `GET /api/accounting/expenses/bills/{id}/pdf`, plus the `format=pdf` answers of the customer statement and the three statements, which replace Phase 9's and Phase 13's 501. All six need accounting access (accountant or admin). The AR invoice list now returns each invoice's `currency`. One new dependency, `playwright-core` 1.65.2, pinned exact. No migration, no new index; the PDF routes, the schema check and the chain-head export write nothing.

## Owner decisions

- 2026-12-09, "Use recommendations" on all fourteen points of the combined Phases 12–14 open-points file; Phase 14's are points 9 to 14, all (a):
  9. Launch data is typed into the existing screens plus a new Opening balances screen (Task 11); no spreadsheet import.
  10. Render Standard, 2 GB and 1 CPU.
  11. The daily chain-head post to Discord (Task 8).
  12. A paid Neon plan with a 7-day restore window.
  13. A PDF button on each customer invoice.
  14. The newest Next.js 14.2.x before launch.
- Contradictions, resolved as recommended: C1 the dress rehearsal runs on the emptied production database, which is emptied again before real data; C2 the old-database checks are moot because Neon is emptied; C3 the server refuses to start on a missing migrations table (Python warned); C4 the import-only carries are left; C5 one warm browser and a short queue, sized by point 10.
- During the build: 2026-12-09, "Yes, download it" (Chrome Headless Shell 159.0.8154.6, about 101 MB, plus FFmpeg 1.4 MB, from cdn.playwright.dev); 2026-12-10, "Yes, use Google's" (the same 105,717,002-byte file from Google's Chrome for Testing storage, after three failed attempts on the slow network); 2026-12-10, the Noto Naskh Arabic Regular and Bold fonts from the Noto project, installed on the Mac.
- Taken to the owner and still open: the Next.js advisories (ruling 8), M4 and M5 (ruling 18). See "Left for the owner".

## Live checks

Backend worktree at 79d79d9 (just after the rebase onto main), frontend `node-backend` at 4994d77 (it holds Tasks 10 and 11, df99bac included), on a throwaway database `jewelry_p14check` (dropped), 2026-12-22. The books were filled through the app: the opening entry on the new screen, three journal entries through the API, and "Adopt seeded accounts".

- ZAP passive baseline: 284 requests in four identities (no token 38, cashier 38, accountant 104, admin 104): the six PDFs in both languages, the JSON forms, the pending buybacks and `/health`, plus 66 edge shapes for the accountant and admin (start after end, 30 February, years 0000 and 10000, every bad shape of `lang`, `format` and `currency`, NUL, `../`, SQL-like, CRLF, a bidi override and `</style><script>` ids, 10,000-character ids). 0 High, 0 Medium, 0 Low, 0 Informational. No 5xx and no error- or warn-level log line; the 10,000-character ids get 414 before the app logs a line.
- Roles on the six PDF routes: no token 401, cashier 403, accountant and admin 200 `application/pdf` in both languages; unknown invoice and bill 404; bad dates, `lang` and `format` 422.
- Click-through (headless browser, signed in on the real login form), 5 of 5 pass:
  1. Receivables: the statement in English and Arabic for "محمد العامل" (joined, right to left, Noto Naskh embedded, opening row, numbers left to right), an LBP customer's statement in "(LBP)" / "(ليرة)", and the invoice PDF button, the void invoice reading "الحالة: ملغاة".
  2. Expenses: bill PDFs in both languages, the Arabic-numbered bill "فاتورة-١" included.
  3. Statements, December 2026: revenue 1,000.00, rent 300.00, net profit 700.00; assets 7,900.00 = liabilities 600.00 + equity 7,300.00; cash flow 0.00 → 7,900.00, reconciles. All six PDFs in both languages.
  4. Every Task 10 carry passes (readiness in Arabic, the cleared "Blocked", buttons by role under R10, journal currency, Arabic sidebar, pending filter, ledger presets, stock-take names, the receipt's cash account under R11, invoices in their own currency, the Excel refusal line).
  5. On a fresh database, one supplier debt (500.00 and K21 10 g) and the opening entry (cash 5,000, bank 2,000, petty 100) posted as JE-20261222-001 and balanced; a second post answers 409 on the screen.
- Review Focus by eye: 1 the Arabic statement, pass; 2 `/health` at most 21 ms during a 345-page, 1.94 s render, pass; 3 Chromium killed mid-life (the next PDF relaunched it) and missing (every PDF 503 with the sentence, everything else 200), pass; 4 hostile text in a name, lines, memos and the invoice and bill numbers printed literally, nothing fetched, file names safe, pass. Not live-checked: the stuck 20 s cap and the deploy order (both unit-tested; the image job checks the deploy order).
- Finding A (fixed, e7b250c): in Arabic PDFs, the dates on the statement's period line and the invoice's and bill's date line flipped to day-month-year digit order. They now keep ISO order, as the table cells do.
- Observed, not changed: the opening screen posts an opening entry with nothing typed (M5); Arabic documents print account names and cash-flow labels in English, because the API sends them in English, as Python's did; before "Adopt seeded accounts" the cash flow is all zeros; choosing an LBP customer on the receivables screen does not switch the receipt's currency (R11 follows the receipt-currency select), so a cashier can send a USD customer's payment in LBP by mistake; the receivables tie-out reads red on seeded rows that have no journal entry (seed data only).
- Chain checks after everything, ZAP and the Chromium kill included: ledger verify intact (13 rows), `verifyInventoryChain` ok (13), journal chain intact (4 rows, exactly the opening entry and the three manual ones). No PDF route or ZAP request wrote to the books or the stock.

## Decisions during the build

- Setup: worktree backend-new-phase-14, branch feat/phase-14-launch, cut on 2026-12-09 from Phase 13's plan commit (Phases 12 and 13 cut the same way from Phase 11's tip 49d6d5f); the plan was committed as 3d4d39c after the owner said "Use recommendations" and 28 conflicts between the three plans were reconciled.
- Rebases: onto Phase 13's tip f99c72e (2026-12-10, clean, 12 commits, tag phase14-pre-rebase-13); onto 8c5d0fa for Phase 12's bills, bank and VAT (2026-12-10, 19 commits, one conflict in `src/app.ts` kept both sides, tag phase14-pre-rebase-13b); onto 4cfbde9 with `--onto` from 8c5d0fa (21 commits, clean, tag phase14-pre-rebase-13c); onto Phase 13's post-fix tip 028a914 with `--onto` from 4cfbde9 (22 commits, clean, tag phase14-pre-rebase-13d); and on 2026-12-22, after Phase 13's squash merge, onto main b8eddfe with `git rebase --onto main 028a914` (tag phase14-pre-rebase-main; 25 commits). That last one had one import conflict in `src/routes/ar/routes.ts` (main's `HttpError` for the old 501 against Phase 14's PDF imports), resolved as a union; 79d79d9 then dropped the two imports left unused (`HttpError`, as the 501 is gone, and `readSnapshot`, a route-level wrap from a pre-final Phase 9 state). The branch now stands at 33 commits on main b8eddfe, HEAD 50138e3 before this file. The ledger's hashes below are pre-rebase; "Sources I could not place" maps them.
- Pre-flight scan (preflight.md, 2026-12-09): 35 findings, 0 Critical, 3 High (a wedged render never frees its slot; the invoice PDF button has no invoice rows to sit on; customers' debts cannot be entered at launch), 9 Medium, 23 Low. The scanner checked playwright-core 1.65, the GitHub actions and the node image with Context7, built the production bundle and ran the schema-check SQL on `jewelry_ref`. Each finding F`n` has the ruling R`n`, listed below.
- Task 1 (the PDF HTML and the six builders; da6476e, 268f6e3; sonnet): review found the hostile-text test pinned only some fields; fixed with a table of every printed field per builder and language. The reviewer ran Python's builders: the CSS is byte-identical and the income statement identical in both languages; the other differences are the planned ones. Deferred: listed under "Carries".
- Task 6 (zakat overflow and the pending filter; a335b35, 7b8eea1; sonnet): review asked for a product-linked pending row and tests at each column's limit and one past it; added.
- Task 7 (compiled start, schema check, graceful SIGTERM; 8b31112, 6e1f043; opus): the implementer found a real hang beyond the brief: a deploy's drain waited on the in-flight request's keep-alive socket (72 s) until the 25 s guard exited 1. Every answer now carries `Connection: close` once shutdown starts. Review traced a test flake to the tsx CLI killing its child 30 ms after forwarding SIGTERM; the test now runs `node --import tsx`. Deferred: listed under "Carries".
- Task 8 (the chain-head export; 522dea9, efec8cf; sonnet): review asked for a test that the three heads are read in one snapshot (a spy on the read-only, repeatable-read transaction) and a README check the owner can run unaided (tables, chain order, `entry_hash`, the three verify routes); both added.
- Task 9 (Dockerfile, CI, README; d28dce8, 98421e7, b648e6f; sonnet; Steps 1–6): added tini (R17) and fontconfig (R18). Review predicted CI's first run (image build and smoke steps 1–4 pass; step 5 would have failed on the then-501 statement) and found the smoke's `fc-list | grep -q` can fail a correct image under pipefail (ruling 6). The image has not been built yet: there is no Docker on the Mac, and Step 7 (push and read the image job) waits (rulings 5 and 15).
- Task 10 (frontend launch fixes; a1cc9f5, ad786fe; sonnet): review found LBP invoices shown with a dollar sign (fixed, and the backend half carried to Task 3) and that Next 14.2.35 still matches 26 npm advisories, 3 critical (ruling 8, to the owner).
- Task 11 (the opening screen; 1e10aff, df99bac; sonnet): review found the debt buttons could post twice on a quick double click, an LBP customer could get a USD-labelled invoice, and inconsistent Arabic; fixed with a busy guard, a USD-only customer picker and one wording (ruling 9).
- Task 2 (the renderer and `sendPdf`; d5f2dfd, 9fcafb2; opus): waited for the Chromium download (R31; three attempts failed on the network, the fourth came from Google's storage with the owner's yes). The renderer closes on `preClose`, before the drain, so shutdown never waits a full render deadline (a ruled deviation from the plan's `onClose`). Review traced every life-cycle path (the slot released once, a waiter past its deadline leaves the queue, one cold launch, a late launch prints nothing, a clean 503 at shutdown) and asked for tests of both timer clears.
- Task 3 (statement and invoice PDFs, P7; 0e4f0fe, 23913dc, 3ad30bc; sonnet): the AR invoice list now returns `currency` (Task 10's carry; a planned difference with three Phase 9 register entries). Review traced a 350–725 ms stall to the first load of playwright-core in a cold test harness, not to the statement (about 80–150 ms for 10,000 events); the test warms the renderer and asserts the whole render stalls the event loop under 1000 ms (ruling 10).
- Task 5 (the three statement PDFs; c556fc2; sonnet): approved first time; each PDF prints the data its handler read in one snapshot; distinct figures pinned (R20).
- R9 (two 10,000-event statements at once, measured on the Mac, 532f510): peaks of 1,358.5 MB and 1,716.8 MB of Chromium plus Node memory, above the 1,200 MB line (60 % of 2 GB), so the renderer prints one PDF at a time (ruling 13). macOS counts shared memory more than Linux does, so Render's graph is the real measure.
- Task 4 (the bill PDF; 5c02472, 35451b0; sonnet): waited for Phase 12's bills (ruling 11); review asked for a real LBP bill through the bills route instead of a USD bill edited by hand.
- Task 12 (recording and replay; 577b7cb; opus): 22 steps recorded from Python, one planned row (the Arabic bill number's file name); Phase 13's 501 register row rewritten to the PDF answer. Review approved; it ruled that `expectPinned` must never accept a `skipIf` test, so the CI-only font tests stay named in a comment.
- Whole-branch review (Task 13 Step 1; opus; code review, ponytail-review and a security-audit lens): Approved, 0 Critical, 0 Important, 5 Minor. Every value in a PDF is escaped, nothing can be fetched, all six PDF answers need accounting access, file names are safe, the 503 leaves no slot or context behind, the shutdown order holds, the image runs as non-root with no secret in a layer, and CI's credentials are test values. No earlier test was weakened, skipped or deleted.
- Fix wave (sonnet; 58795fd, 9608759, ed51a4d; ruling 18): M1 `browser.close()` is capped at 3 s on shutdown, so a wedged Chromium no longer holds a deploy until the guard exits 1; M2 the plan says `preClose`, and design.md says a PDF in flight during a deploy answers 503; M3 CI runs `apt-get update` before installing the font. Re-review: approved; its one Minor (copy the deploy-503 sentence into the README) is folded into this file's commit.
- Live checks (Task 13 Steps 5–6; sonnet): above. Finding A fixed before the mutation run (e7b250c, ruling 19); re-review approved with three deferred Minors.
- Mutation step (opus; Task 13 Steps 3 and 4): results below. The first results agent stopped BLOCKED: the Mac was in a sleep and dark-wake loop (system sleep after 1 minute, Power Nap on), which froze Stryker's dry run eight times; `caffeinate -u` woke it at 14:08 on 2026-12-22, and the re-runs ran under `caffeinate -dis`.
- Parked or accepted, none blocking:
  - M4 (supply-chain pins) and M5 (an empty opening entry): the owner's (ruling 18).
  - Re-checked and left: the render queue has no length bound (each waiter has its 20 s deadline, and only accounting staff reach it); the customer name is read outside the statement's snapshot (as the brief requires); the chain-head `stop()` does not wait for a report in flight (logged only); no 401 test on the three statement PDFs (the path is shared with the tested 403).

## Rulings made by the controller while building

Each is listed in the order made: the nineteen `Ruling:` lines in the ledger and the one plan-mandated ruling (6). The pre-flight rulings follow in the next section.

1. R1 to R35 accepted as proposed. Cost if wrong: rework in the owning task.
2. R2 keeps decision 13 (a PDF button per invoice) and grows its cost from about an hour to about half a day, because the receivables screen listed no invoices. Cost if wrong: half a day; the owner is told here.
3. R3 adds "Customer debts at launch" to the opening screen, USD only until the accountant answers the LBP-customers question, because decision 9 (a) cannot be carried out without it. Cost if wrong: about half a day of screen work.
4. R12: on the live hosts the owner signs in and creates accounts; Claude never types a password there. Cost if wrong: none.
5. Task 9 ran Steps 1–6 at once; Step 7 (push the branch, read CI's quality and image jobs) waited for the PDF tasks, because the smoke's step 5 prints a statement PDF. Cost if wrong: the image job is first seen later.
6. (Plan-mandated finding.) The brief's `docker exec … fc-list | grep -q` can return 141 on a correct image under pipefail; its intent (prove the font is installed) binds over its wording, so output is captured, then searched. Cost if wrong: none.
7. The "Arabic is drawn in Noto Naskh Arabic" test runs in CI, where the font is installed, and is skipped locally only while the font is absent. Cost if wrong: the font is proven only in CI.
8. Next 14.2.35 still matches 26 npm advisories, 3 critical; npm's only fix is Next 16.5.1, a major move. Not a defect of Task 10; taken to the owner as a launch decision. Cost if wrong: see "Left for the owner".
9. The opening screen says الزبون / الزبائن for customers throughout (R3's term); other screens keep العميل. Mixing both on one screen reads as two different people. Cost if wrong: two strings to change.
10. Task 3's whole-render stall limit is 1000 ms (a real block measured about 1.8–1.9 s; CI runs every test file in parallel on 2–4 CPUs), and `/health` stays under 500 ms. Cost if wrong: a block between 1.0 and 1.8 s goes unseen by this test.
11. Task 4 (bill PDF) waited until the branch held Phase 12's bills; Task 5 ran first. Cost if wrong: none.
12. R9's memory measurement ran after Task 5, not between Tasks 3 and 4, because the server ran from the worktree Task 5 was editing. Cost if wrong: none; it still ran before the push.
13. R9 tripped (1,358.5 and 1,716.8 MB against 1,200 MB): the renderer prints one PDF at a time, and the owner is told. The macOS overcount is a reason to re-measure on Render, not to skip the rule. Cost if wrong: a second PDF waits about 1.5–3 s behind the first.
14. The 20 s deadline keeps counting time spent in the queue: a 503 asks the accountant to retry, while an unbounded wait holds a request open. Cost if wrong: about six large statements asked for at once give a retry message.
15. Task 9 Step 7 (push and CI) waits until Phase 14 sits on main with only its own commits: carrying Phases 10–13 unmerged, CI's mutation run would fail on their survivors. The owner's yes for the push is asked then. Cost if wrong: Docker image problems surface nearer launch.
16. Task 12's recording waited for Phase 13 Task 10's review (its base), so a fix round there would not force a second rebase. Cost if wrong: the review's running time.
17. The rebase onto Phase 13's post-fix tip 028a914 waited until Task 12's implementer finished in the same tree. Cost if wrong: none.
18. The fix wave takes M1 (cap `browser.close()`), M2 (docs say `preClose`; the deploy-503 sentence) and M3 (`apt-get update`). M4 (pin the base image and actions by digest) and M5 (the empty opening entry) are the owner's calls. Cost if wrong: M4 is a pin that can be added any time; M5 one reversible empty entry.
19. Finding A is fixed before the one mutation run: every Arabic PDF showed a wrong-looking date on its first line, and the fix is a direction on one span. Cost if wrong: a slightly larger diff to re-review.
20. `pdf/schemas.ts:5` (the `lang` default) is an equivalent mutant: a missing `lang` prints the same English PDF as `'en'`, so no test can pin it. Cost if wrong: none observable.

## Pre-flight rulings (adopted)

Severity: H is a 500 on ordinary input, a real lock or race defect, or a design change; M a test that cannot fail, an owner rule not fully enforced or a stale instruction; L wording, hardening or a note for another phase. There was no C. Where the build changed a ruling, it says so.

- R1 (H): a render past its deadline frees its slot even when Chromium is wedged: the context is closed, then the browser after a 5 s grace. Cost if wrong: one wedged browser makes every PDF answer 503 until Render restarts.
- R2 (H): the receivables screen gains a per-customer invoice list with the PDF button on its rows. Cost if wrong: about half a day instead of an hour (ruling 2).
- R3 (H): customers' debts at launch are entered on the opening screen, in USD. Cost if wrong: about half a day; without it, launch-day debts go in by raw API calls or not at all.
- R4 (M): the launch notes open the accounting period before posting; without it the opening entry answers 422 "No accounting period … Open it first." Cost if wrong: one line. (The plan's Task 14 text was not amended; the checklist below carries it.)
- R5 (M): the schema check refuses on an empty migrations table, any database refusal (a wrong password or database name) and an unseeded database; only a network failure warns and starts. Cost if wrong: a database that refuses for a moment fails a deploy, and Render keeps the old version.
- R6 (M): the SIGTERM test has a request in flight, which still gets its answer. Cost if wrong: one test.
- R7 (M): "nothing is fetched" tests the renderer without the CSP, and `file://` is shown blocked. Cost if wrong: two tests.
- R8 (M): a Chromium launch is capped at 15 s (Playwright's default is 3 minutes), and warming never holds the server's start. Cost if wrong: two lines and two tests.
- R9 (M): two concurrent large PDFs measured before launch; above 1.2 GB, one at a time. It tripped (ruling 13). Cost if wrong: about 15 minutes.
- R10 (M): the period buttons shown to an accountant are exactly the routes an accountant may call (Check and Preview yes; Open, Close, Reopen, Close year admin only). Cost if wrong: a few lines.
- R11 (M): the receipt's "Paid into" follows the receipt's currency (USD → Cash, LBP → Cash (LBP)). Cost if wrong: one line.
- R12 (M): the owner signs in on the live hosts; Claude never types a password there (ruling 4). Cost if wrong: wording only. (Carried into the checklist below.)
- R13 (L): a comment and a README line say why Chromium's `--no-sandbox` is acceptable.
- R14 (L): `close()` also closes a launch still in progress.
- R15 (L): only the current browser's disconnect clears the cached browser.
- R16 (L): Discord alerts are flushed after the drain (`onClose`).
- R17 (L): tini is the image's first process.
- R18 (L): `fontconfig` is installed so the smoke can list fonts.
- R19 (L): trailing-slash and 101-character bill id tests (404, 414).
- R20 (L): the statement PDF tests use distinct figures.
- R21 (L): the label tests reach every conditional label.
- R22 (L): a grams-only supplier debt sends zero cash.
- R23 (L): the P7 test has room to run (60 s).
- R24 (L): Arabic readiness lines keep their specifics (period labels, years).
- R25 (L): journal amounts show the row's currency; the journal page computes base amounts in floating point, an after-launch item.
- R26 (L): stock-take names include inactive coins and bars.
- R27 (L): the launch check after "Adopt seeded accounts" reads the bank list (five accounts), not a count. (Carried into the checklist below.)
- R28 (L): a written check of a Discord chain-head post (README).
- R29 (L): the README says how often the chain heads are posted.
- R30 (L): `eslint-config-next` follows `next`.
- R31 (L): the controller installs the headless shell inside Task 2 (it took four attempts).
- R32 (L): Setup step 2 dropped (the accountant question was already listed).
- R33 (L): the bill-route clash test re-run after Phase 12 landed.
- R34 (L): the README says only additive migrations are safe under old code.
- R35 (L): expect a slower mutation run.
- Status at close: the final review found R1 to R35 followed in code and tests. R4, R12 and R27 change the owner's launch notes, which the plan still shows unamended.

Where sources disagreed: the review's M2 placed `onClose` at design.md:208; the fix wave found none there (the plan's lines 208, 453 and 870 held it) and added the deploy-503 sentence to design.md's production setup. The plan's prose has the receipt account default "from the customer's currency"; R11 (from the receipt's currency) was followed, and the live checks confirm it.

## Planned differences from Python

The contract test replays 22 steps from Python's recording with one planned row; PDFs are compared by status, content type, file name and a `%PDF-` start, because Chromium's bytes differ from WeasyPrint's. A register of 26 live test titles (`NOT_IN_THE_RECORDING`) lists what the recording cannot show. In shop terms:

- P7: printing no longer freezes the tills (Python held the server for 1–2 s per PDF).
- Chromium instead of WeasyPrint; the same HTML and CSS, so the documents look the same.
- The statement starts with an "Opening balance" row (decision 3a); Python started at zero.
- Statement money columns name the statement's currency ("(LBP)"); Python always printed "(USD)".
- Invoice and bill PDFs print their currency, and "Status: VOID" when void; Python printed neither.
- Arabic meta-line dates keep ISO digit order (Finding A).
- An Arabic bill number gives the file name `bill---------.pdf` (step `bill-pdf-arabic-number`); Python answered 500.
- 503 "PDF export is not available on this server." when Chromium cannot start, a PDF waits or prints past 20 s, or a deploy lands mid-print; Python answered 500 or hung.
- The document's `lang` attribute is only `ar` or `en`; Python wrote any text there (invisible in the PDF).
- The AR invoice list returns each invoice's `currency` (three Phase 9 register entries).
- `GET /api/buybacks?status=pending` filters on the server; Python ignored it.
- A zakat snapshot too large for its columns → 422 and nothing written; Python 500.
- The server refuses to start on a database that is behind, unmigrated or unseeded; Python's guard warned.
- Phase 13's 501 on the three statement PDFs is now the PDF, as Python; its register row was rewritten.
- Inherited: a trailing slash → 404; a 101-character path id → 414; NUL → 422.
- The same as Python, on purpose: Arabic documents print English account names and cash-flow labels; an unknown customer's statement is still a PDF with the id as the name.

## Mutation and metrics (Task 13, TZ=UTC)

- Suite: 3719 tests in the metrics report (the controller's coverage run; the tests added in the mutation step are not in that count).
- The one full mutation run (144 minutes, 2026-12-22, seeded from main's Phase 13 cache) gave 96.97 % (covered 97.67 %): 6200 killed, 140 timeout, 151 survived, 47 not covered, 5 runtime errors. The gate failed on 67 unlisted mutants, all in Phase 14's files. After re-running and killing or listing: 97.72 % (covered 98.35 %): 6261 killed, 130 timeout, 107 survived, 42 not covered, 3 runtime errors.
- Re-run 1 (89 targets, 53 minutes, `--force`) and re-run 2 (`app.ts:104` and `:113`, 5 mutants, 13 minutes). Each kill was first checked by applying the mutant by hand and watching the test fail; re-run 1 confirmed all 50. New tests: 01794a5 the renderer (launch options read from a mocked Playwright, call options, log lines, close paths), f2304dd the document markup, 9a12053 the chain-head export and the schema check, 39ce41f an answer before shutdown keeps its connection.
- The ten timeouts in Phase 14's files: 5 became real kills, 3 are listed as existing equivalents, and 2 (`app.ts:104`, `:113`) were killed by 39ce41f. The rest are genuine hangs (a slot never released, a deadline never firing, a download never ending) and stay timeouts.
- Two new runtime errors now fail cleanly instead of crashing Stryker: `chain-heads.ts:6` (a 24 h period mutated to 7 ns, about 86 million timer ticks; the test now asserts the 86,400,000 ms interval first) and `schema-guard.ts:57` (a database client never closed; the test now expects one `end()`). Three runtime errors are inherited (`daterange.ts:85`, `gold-feed.ts:21`, `supplier-payments.ts:88`), none in Phase 14's files.
- Equivalents (e13f5f4): 7 new entries (`pdf-renderer.ts:94` the deadline message no one can see; `schema-guard.ts:20` equality already returned; `chain-heads.ts:18` a default never used; `accounting/statements.ts:23`, `:31`, `:39` and `pdf/schemas.ts:5`, the `lang` default, ruling 20) and 6 re-pointed (`app.ts` 64→69 and 104→120; `zakat/routes.ts` 42→43; `buybacks/routes.ts` 44→45, 72→73, 104→106).
- Metrics `phase-14` (50138e3): exit 0, all targets met. src/core lines 99.9, branches 97.9, mutation 98.2; the rest 100, 94.6, 96.7. Complexity at most 10 (none of the ten functions at 10 is Phase 14's). Lint, type and explicit-any errors 0. 49 stale equivalent entries, none in a file Phase 14 changed.
- CI's `stryker-main-*` caches made since main b8eddfe must be cleared before the merge push, or a cached "Survived" comes back for the static mutants killed here (the renderer's launch options, the document labels, `app.ts:104`, `:113`, `:158`, the chain-head period).
- Real defects found by review or the live checks, not by tests: the keep-alive drain hang (Task 7, found by its implementer); LBP invoices shown in dollars (Task 10); the double-posted debts and the USD-labelled invoice for an LBP customer (Task 11); a wedged Chromium stalling the whole shutdown (M1); the flipped Arabic dates (Finding A). Found by the pre-flight before any code: the slot a wedged render never frees (R1), the missing invoice rows and customer-debt entry (R2, R3), the launch-day 422 for an unopened period (R4), the schema check's gaps (R5), the 3-minute launch hang (R8), the unmeasured memory (R9), and LBP receipts refused with auto-posting on (R11).

## Carries to later phases

Phase 14 is the last phase, so its carries are "after launch": written to docs/plans/carries/phase-14-carries.md under "After launch" with this file.

- At the merge: squash merge, then (with the owner's yes) push; read CI's quality job and the first image job, which is launch-blocking; clear CI's `stryker-main-*` caches before the push; check the first Linux run of the schema-guard localhost test; run `/graphify . --update`.
- On Render: re-measure memory while PDFs print (I.1); R9's figures are macOS figures.
- Task 15, after the owner's message in M.4: delete `jewelry_backend/` and the Python-running tools; the recordings become frozen.
- Frontend, small: show "—" for a purchase with no date on the dashboard (from Phase 13); the open invoice panel does not refresh after a receipt; a failed load for a second customer leaves the first one's panel open; "Paid into" offers Bank / Cash (USD) for an LBP receipt; choosing an LBP customer does not switch the receipt to LBP; a missing invoice currency falls back to dollars silently; LBP customers are hidden from the customer-debt picker with no hint; a cleared date sends `""` (the server answers 422); ".5" or "500." is refused with no message; an unused `debtRecorded` string; a leftover `{"…"}` class string in `layout.tsx`; the journal page computes base amounts in floating point (R25).
- Test and tooling notes (deferred minors, none blocking; for whoever next touches the file):
  - PDF builders: `AR_CCY[...]` and `kind[...]` are plain objects (a `constructor` key misbehaves, escaped anyway); `ltr` is declared after its first use; the English no-wrap test covers only the bill.
  - Renderer: the `file://` test does not pin the route abort; the grace path closes Chromium without a log line; resource hints (`dns-prefetch`) are not covered by the abort (escaping makes them unreachable); the two timer tests do not call `close()`; the default-is-one test sleeps 30 ms.
  - Routes: the opening-row regex is loose (`ar-pdf.test.ts:46`); 401 and 422 tests check status only; the void invoice PDF and currency pass-through are not pinned; invalid or missing `as_of`, start after end, a NUL `lang` and the no-session 401 untested on the statement PDFs; cash-flow rows compared by totals only; `Paid.*95000\.00` also matches inside 895000.00; one test bill is both VOID and part-paid.
  - Production start: nothing pins keep-alive before shutdown; a reply already being written when shutdown starts can still hang to the 25 s guard; a missing chain-head table reads "no migrations table"; the image smoke's curl calls have no timeouts and a failed login does not print its status; README's R34 sentence reads as two choices; `pub.pem` unused.
  - Chain heads: the interval is not `unref`'d (shutdown clears it); an empty head posts "? ?" as if normal; README's "a pass / names the first bad row" not checked against the verify answers.
  - Zakat: the `zakat_*` checks are unreachable once the totals pass.
  - Recording: the Arabic-font register row's comment could name `ar-pdf.test.ts:199`, `pdf-renderer.test.ts:47` and `ci.yml:32`; the step count 22 is hard-coded; `expectPinned` must never accept `skipIf` (adopted).
  - Still open from Phase 13: `seed-reports.sql` cannot load after `db:seed`; `readXlsx` reads bold from column A only.
- Accountant list (docs/plans/carries/accountant-revisit.md): the LBP-customers question (open point 9) is there; Phase 13's R21 stone-in-stock-value line is still not written there.

## Left for the owner

This is your launch checklist. Nothing in it has been run. Each item says what to do and why; the full commands are in the plan's Task 14, amended here by R3, R4, R12 and R27.

**Decide before launch day**

- **The accountant questions** (Task 14 A.1). Go through docs/plans/carries/accountant-revisit.md with your accountant, including how to enter customers who owe in Lebanese pounds. Why: the answers can change how you type launch data. Until that question is answered, the opening screen takes customers' debts in dollars only and hides LBP customers from its picker.
- **The website framework's security advisories** (ruling 8). Next.js 14.2.35, the newest 14.2, still matches 26 published advisories, 3 critical (among them remote code execution through the image optimizer and an issue with the CSP nonce the site uses). Options: (a) move to Next.js 16 before launch, a separate task of about 1–2 days; (b) stay on 14.2.35, switch the image optimizer off (`images.unoptimized`), and accept the rest on Vercel. Why it matters: the website is the shop's front door; every data request is still checked by the backend. Recommended: (b) for launch, then (a) as the first task after launch.
- **Pin what the image is built from** (M4). The Docker base image and the GitHub actions are pinned by name (`node:26-bookworm-slim`, `@v7`), not by their exact fingerprint. Why: if one of them is replaced upstream, what ships changes with no change in your repository. The risk is low (the official Node image and GitHub's own actions). Recommended: ask Claude to pin them by digest after launch.
- **An empty opening entry** (M5). The opening screen's "Post opening balances" button works even with nothing typed; only the confirm dialog stands in the way, and the entry can be posted once. Why: a slip on launch day uses up the one-time entry; it can be undone by reversing it in the journal and posting again, at the cost of an extra pair of entries. Options: name the figures in the confirm dialog, or disable the button until a line is typed (both small frontend changes before merging `node-backend`), or leave it and check the figures before you press. Recommended: name the figures in the dialog.
- **The Arabic wording on the opening screen** (Task 11). The screen's Arabic texts are in `jewelry_frontend` `src/i18n/ar.ts`, the `opening` block (and `openingDesc` above it); customers are الزبون / الزبائن there (ruling 9). Why: they were written by the builder, not by you. Read them once and send changes. Two earlier Arabic texts also wait for your wording: the stone-cost box (Phase 11) and "مدفوع — نقداً (ليرة)" (Phase 12).
- **English names inside Arabic documents.** Arabic statements print account names ("Sales Revenue") and cash-flow lines ("Sales & receipts") in English, because the accounts have no Arabic names and the API sends the labels in English, as Python did. Why: an Arabic reader sees mixed languages. Recommended: accept for launch; Arabic account names would be a new column and a small task after launch.
- **Render's size** (decision 10). Choose Standard (2 GB) when you create the service (F). Even so, PDFs print one at a time (ruling 13), and a month-end with about six large statements asked for at once gives a "try again" message to the later ones. Watch Render → Metrics → Memory while PDFs print during the rehearsal (I.1): under 80 % is fine.
- **Neon backups** (decision 12, A.5). Take the Launch plan and set the history window to 7 days. Why: a mistake found the next day can still be undone.
- **Phase 13's items that still stand:** decide with the accountant whether the dashboard's stock tile should include stones (R21); open one or two Excel files in Excel; the dashboard shows "No gold rate available yet" until the first rate arrives.
- **Say yes to the push.** Nothing has been pushed. The controller pushes `main` after the squash merge only on your yes, clears CI's mutation caches first, and reads the first image job. Why: the Docker image has never been built (no Docker on the Mac); a green image job, which prints a real Arabic PDF inside the image, must come before launch.

**Launch day, in order** (Task 14 B–L; never paste a password, key or connection string into a chat)

- **A.3–A.6, before you start:** copy the gold, Discord and R2 values from the old Python service on Render; check Neon's Postgres version (17 or 18 go on; 16 or lower needs a new Neon project on 17); make the two session-key files on your laptop. Why: the new service needs them, and the keys let the website check a login without being able to forge one.
- **B. Suspend the Python service on Render.** Why: two backends would run two gold pollers and two writers on one database.
- **C. Make the `python-final` branch in Neon.** Why: a copy of the old data, in case anything is needed later.
- **D. Empty the database** and check the three counts read 0. Why: Node builds its own tables; Python's must not remain.
- **E. Build it from your laptop** (`db:migrate`, then `db:seed` with your owner email and a new password). Why: the server refuses to start on a database that is not migrated and seeded (R5).
- **F. Create the Render web service** from the Dockerfile, with the environment variables listed in the plan, and wait for Live. Check `/health` and the log line "Database schema is current", and no "PDF renderer" error.
- **G. Point Vercel at Render** (`BACKEND_API_URL`, `JWT_PUBLIC_KEY`, Node 24) and **H. merge `node-backend`** into the frontend's `main`. Why: the website changes only with its next deployment.
- **I. Dress rehearsal.** Sign in yourself on the live site and create the cashier yourself (you type its password); then ask Claude to run the walk-through and the passive ZAP scan in that signed-in session (R12). For the client-address check (I.3), run the one `curl` line from the pre-flight's R12 yourself (an unknown email, so no real account is locked). Why: Claude never types a password on a production host, and the check shows whether someone calling Render directly can fake the address the login limiter counts.
- **J. Empty and rebuild again** (suspend, repeat D and E, resume). Why: the rehearsal's rows sit in tables that can never be edited or deleted.
- **K. Launch data:**
  1. Settings → auto-posting **off**. Accounting → Bank → **Adopt seeded accounts** once; check the bank screen lists the five seeded accounts, CASH, CASH_LBP and BANK among them (R27, Phase 13's R22). Why: without them the cash position, the cash flow and the dashboard's cash tile show no cash and still say they reconcile.
  2. Accounting → Periods → **Open period** for the month of the opening date; check it is listed OPEN (R4). Why: without it the opening entry and journal entries answer "No accounting period … Open it first."
  3. Enter the stock: pieces with their photos, pure-gold lots, coins and bars with a stock adjustment for the count.
  4. On Accounting → Opening balances, record each supplier's debt.
  5. On the same screen, under "Customer debts at launch", record each customer's debt in USD (R3; LBP customers as your accountant says).
  6. On the same screen, enter cash, bank, petty cash, the customers' total in USD (it must equal the debts above) and today's 24K rate; check the figures in the dialog, then **Post opening balances** (M5).
  7. Enter LBP cash on the journal screen (Cash (LBP) against Opening Balance Equity at the day's rate).
  8. Check: the trial balance balances; payables and receivables "verify" both match; the inventory reconcile page shows no drift.
  9. Settings → auto-posting **on**. Why: bills and vendor payments post to the books only with it on.
- **L. Open the shop.** A PDF being printed when you deploy answers "not available"; print it again.

**After a week of normal trading** (M): delete the old Python service on Render and the `python-final` branch in Neon; check `jewelry_backend` has nothing unpushed; then tell Claude "delete jewelry_backend and finish Task 15". That message is the confirmation the design asks for.

## Sources I could not place

- Commit hashes. The ledger's task commits are pre-rebase; after the five rebases the same work reads, matched by subject: plan 3d4d39c → 832d645; Task 1 da6476e → a8dc50a, 268f6e3 → d5b84ed; Task 6 a335b35 → e71a4a3, 7b8eea1 → b2de43b; Task 7 8b31112 → 857c16e, 6e1f043 → 76eb773; Task 8 522dea9 → 08fa293, efec8cf → 01035ae; Task 9 d28dce8 → dcee515, 98421e7 → ba6e651, b648e6f → 4772097; Task 2 d5f2dfd → 854fce2, 9fcafb2 → 74ace83; Task 3 0e4f0fe → 3c21ccf, 23913dc → 00f009a, 3ad30bc → db504fc; Task 5 c556fc2 → 40235e6; R9 532f510 → 7c809ba; Task 4 5c02472 → bc775fa, 35451b0 → 2f8b956; Task 12 577b7cb → e19f99e; fix wave 58795fd → a4dab89, 9608759 → cbbc7e6, ed51a4d → 70944fc. 79d79d9, e7b250c and the mutation step's six commits were made after the rebase onto main and keep their hashes. Matched by subject, not by content. The frontend commits (a1cc9f5, ad786fe, 1e10aff, df99bac) are unchanged; 4994d77, where the live checks ran, has df99bac below it.
- The number of rulings: the brief counts 19; the ledger has nineteen lines with `Ruling:` (one inside the mutation step's line) and one "Ruling (plan-mandated finding):" line. This file lists all twenty; with the pre-flight's R1 to R35 the total is fifty-five.
- Rebases: the brief speaks of two rebases with tags -13c, -13d and -main; the ledger shows five (tags -13, -13b, -13c, -13d, -main). I listed all five.
- The mutation run's end: the ledger says it finished "2026-12-23 08:10", but the blocker that followed is dated 2026-12-22 14:08 local, and today is 2026-12-22. I gave 2026-12-22.
- The ledger has two "Task 13 Steps 3–4 DONE" lines; they agree on the figures, and I used the mutation report for the detail.
- The mutation report's timeout table has nine rows for ten mutants (one row holds the `ar/schemas.ts:57` format and lang defaults); its counts match the ledger's 5 / 3 / 2.
- The Arabic pairs for the opening screen: the ledger says they are listed in task-11-report.md; the report says "see final handback message", which is not in the workspace. I pointed the owner at the `opening` block of `src/i18n/ar.ts` on `node-backend`.
- The launch notes: R3, R4, R12 and R27 amend the plan's Task 14 (K.4, the period, I.1 and I.3, K.1), but the plan's text was never changed. I followed the rulings in "Left for the owner".
- The live checks' 284 requests: the server logged 278; the other 6 are the 10,000-character ids, answered 414 by Node before the app logs.
- Test counts: 3719 is the coverage run before the mutation step's tests.
