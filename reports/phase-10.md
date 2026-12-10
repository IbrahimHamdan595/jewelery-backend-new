# Quality report: phase-10

| folder | lines % | branches % | mutation % |
| --- | --- | --- | --- |
| src/core | 99.9 | 97.9 | 98.3 |
| src (rest) | 100 | 95.3 | 95.9 |

Targets: core lines 95, branches 90, mutation 85; rest lines 85, branches 80, mutation 70.
Mutation score = (killed + timeout) / (killed + timeout + survived + noCoverage) x 100; CompileError, RuntimeError and Ignored mutants are excluded.

Tests: 2870 in 97180 ms. Lint errors: 0. Type errors: 0. Explicit any: 0.

## Most complex functions (limit 10)
- 10 Function 'parseJwt' @99 (src/config.ts)
- 10 Function 'loadConfig' @192 (src/config.ts)
- 10 Async function 'createReceipt' @244 (src/core/ar.ts)
- 10 Function 'canonicalJson' @18 (src/core/canonical.ts)
- 10 Function 'verifyByLinks' @38 (src/core/chain.ts)
- 10 Function 'settlementLegs' @26 (src/core/gl-fx.ts)
- 10 Async function 'accountLedger' @173 (src/core/gl-reports.ts)
- 10 Async function 'attempt' @72 (src/core/gold-feed.ts)
- 10 Function 'parseAckInstant' @29 (src/core/gold-guard.ts)
- 10 Function 'toPydantic' @126 (src/core/http-errors.ts)

## Surviving mutants
- src/app.ts:58 StringLiteral (equivalent: removeContentTypeParser('application/json') turned into removeContentTypeParser(''): no parser is registered under '', and Fastify's addContentTypeParser may replace the built-in JSON parser anyway (existingParser is false while the default is registered), so the next line installs the same single JSON parser either way.)
- src/app.ts:98 StringLiteral (equivalent: .type('text/plain') turned into .type(''): Fastify sends a string payload as text/plain; charset=utf-8 anyway.)
- src/config.ts:179 StringLiteral (equivalent: the '' defaults of the R2 destructuring: r2Values returns exactly five trimmed non-empty strings, so no default ever applies.)
- src/config.ts:179 StringLiteral (equivalent: the '' defaults of the R2 destructuring: r2Values returns exactly five trimmed non-empty strings, so no default ever applies.)
- src/config.ts:179 StringLiteral (equivalent: the '' defaults of the R2 destructuring: r2Values returns exactly five trimmed non-empty strings, so no default ever applies.)
- src/config.ts:179 StringLiteral (equivalent: the '' defaults of the R2 destructuring: r2Values returns exactly five trimmed non-empty strings, so no default ever applies.)
- src/config.ts:179 StringLiteral (equivalent: the '' defaults of the R2 destructuring: r2Values returns exactly five trimmed non-empty strings, so no default ever applies.)
- src/config.ts:185 StringLiteral (equivalent: the '' fallback of httpUrl for R2_PUBLIC_URL: r2Values has already refused an empty value, so the fallback is unreachable.)
- src/config.ts:186 StringLiteral (equivalent: the '' fallback of httpUrl for R2_ENDPOINT: the argument is `trimmed(...) || default`, never empty, so the fallback is unreachable.)
- src/core/adjustments.ts:44 StringLiteral (equivalent: the message of the 'adjustment not inserted' guard after an INSERT ... RETURNING of one row: the row always comes back; the throw only narrows the type under noUncheckedIndexedAccess.)
- src/core/ar.ts:23 StringLiteral (equivalent: the message of the 'customer not inserted' guard after an INSERT ... RETURNING of one row: the row always comes back; the throw only narrows the type under noUncheckedIndexedAccess.)
- src/core/ar.ts:122 StringLiteral (equivalent: the '1' last fallback of the invoice rate turned into '': it applies only when the settings row is missing, and the seed always creates it (lbp_exchange_rate is NOT NULL), so no request reaches it.)
- src/core/ar.ts:146 StringLiteral (equivalent: the message of the 'invoice not inserted' guard after an INSERT ... RETURNING of one row: the row always comes back; the throw only narrows the type under noUncheckedIndexedAccess.)
- src/core/ar.ts:174 StringLiteral (equivalent: the message of the 'invoice not inserted' guard after an INSERT ... RETURNING of one row: the row always comes back; the throw only narrows the type under noUncheckedIndexedAccess.)
- src/core/ar.ts:224 StringLiteral (equivalent: the '1' last fallback of the receipt rate turned into '': it applies only when the settings row is missing, and the seed always creates it (lbp_exchange_rate is NOT NULL), so no request reaches it.)
- src/core/ar.ts:273 StringLiteral (equivalent: the message of the 'receipt not inserted' guard after an INSERT ... RETURNING of one row: the row always comes back; the throw only narrows the type under noUncheckedIndexedAccess.)
- src/core/ar.ts:81 ConditionalExpression (equivalent: `c.creditLimit !== null` forced true: assertCreditLimit returns at once for a null limit, so the only difference is one unneeded openBalances query; the answer is the same.)
- src/core/buybacks.ts:69 StringLiteral (equivalent: the message of the 'buyback not inserted' (INSERT ... RETURNING of one row) guard: it throws a plain Error that Fastify answers 500 with its generic body, so the text is never visible and no test can see it.)
- src/core/client-ip.ts:3 Regex (equivalent: only the mutant that drops $ survives (a Stryker run on this line, 2026-12-04: the other 6 regex mutants are killed by the canonicalIp rows). It is equivalent: raw already passed isIP === 6, so an embedded dotted quad can only end the address, and the greedy \d{1,3} of its last octet reaches the end anyway.)
- src/core/client-ip.ts:16 ConditionalExpression (equivalent: isIP(v4) === 4 turned into true: the address already passed isIP(raw) === 6, and Node accepts an embedded dotted quad only when it is a valid IPv4, so every match of MAPPED_V4 here is an IPv4.)
- src/core/daterange.ts:33 ConditionalExpression (equivalent: off1 === off2 turned into false: the result is off2 either way, because off1 is off2 whenever the test is true.)
- src/core/fields.ts:190 StringLiteral (equivalent: the '' default for regex group 1: the group is not optional, so a match always has it.)
- src/core/gl-lines.ts:89 ArrayDeclaration (equivalent: the [] of a metal line with no karat turned into a bucket name: a metal line with no karat makes a bucket no line matches, so it nets to 0 and adds no error (Python's 'None' bucket).)
- src/core/gold-feed.ts:29 ConditionalExpression (equivalent: typeof raw === 'number' turned into true: Number.isFinite does not coerce, so it is already false for every non-number and the next branch handles it.)
- src/core/gold-feed.ts:91 StringLiteral (equivalent: the initial `cause = ''`: the loop always runs twice and sets cause from a retry result before the final throw (a final or ok result returns or throws earlier).)
- src/core/gold-feed.ts:114 StringLiteral (equivalent: the 'unexpected error' text for a non-Error in causeOf: fetchFeed only ever throws Error objects, so the fallback is an unreachable defensive branch.)
- src/core/gold-rate.ts:121 StringLiteral (equivalent: the message of the 'gold rate not inserted' guard: an INSERT ... RETURNING of one row always returns it; the guard only narrows the type under noUncheckedIndexedAccess.)
- src/core/http-errors.ts:106 StringLiteral (equivalent: the '' default for a non-string email turned into text with no '@': emailReason answers 'An email address must have an @-sign.' for both.)
- src/core/http-errors.ts:121 StringLiteral (equivalent: the '' separator of q.join('') in the one-value branch: join only places a separator between elements, and there is at most one here.)
- src/core/http-errors.ts:193 StringLiteral (equivalent: .type('text/plain') turned into .type(''): Fastify sends a string payload as text/plain; charset=utf-8 anyway.)
- src/core/jwt.ts:70 ObjectLiteral (equivalent: the startup probe's payload {} instead of {sub}: the probe is only signed and verified again, nothing reads its claims.)
- src/core/jwt.ts:70 StringLiteral (equivalent: the startup probe's sub '' instead of 'startup-self-check': nothing reads the probe's claims.)
- src/core/jwt.ts:76 ObjectLiteral (equivalent: jwtVerify(probe, pub, {}) without algorithms: the probe is RS256 and the key an RSA key, so it verifies the same.)
- src/core/jwt.ts:85 BlockStatement (equivalent: the catch block of decodeProtectedHeader emptied: alg stays undefined, no key matches it, and the next line throws the same InvalidTokenError (the same reason as the line 86 entry).)
- src/core/jwt.ts:86 CallExpression (equivalent: catch without the throw: alg stays undefined, no key matches it, and the next line throws the same InvalidTokenError.)
- src/core/log-serializers.ts:13 StringLiteral (equivalent: the '' default of a missing err.stack turned into text: the filter keeps only lines that start with whitespace and 'at ', and the text has none, so the stack is the same.)
- src/core/login-lockout.ts:83 ObjectLiteral (equivalent: the select {id: users.id} turned into select {}: that query exists only for its FOR NO KEY UPDATE row lock; its columns are never read.)
- src/core/login-lockout.ts:84 ArithmeticOperator (equivalent: the fetch limit MAX - 1 turned into MAX + 1: only prior.length + 1 >= MAX is read, which is the same truth value whether the query stops at MAX - 1 or fetches more.)
- src/core/lots.ts:35 StringLiteral (equivalent: the message of the 'not inserted' guard after an INSERT ... RETURNING of one row: the row always comes back; the throw only narrows the type under noUncheckedIndexedAccess.)
- src/core/melts.ts:169 StringLiteral (equivalent: the message of the 'melted product missing' guard: it throws a plain Error that Fastify answers 500 with its generic body, so the text is never visible and no test can see it.)
- src/core/melts.ts:184 StringLiteral (equivalent: the message of the 'melted buyback missing or not pointing at the lot' guard: it throws a plain Error that Fastify answers 500 with its generic body, so the text is never visible and no test can see it.)
- src/core/melts.ts:211 ObjectLiteral (equivalent: the select {id: ...} of the already-undone check turned into select {}: the row is only tested for existence, so the columns read do not matter.)
- src/core/notify.ts:31 ArrowFunction (equivalent: .finally(() => inFlight.delete(p)) turned into a no-op: it only frees the set entry; a settled promise makes flush() resolve the same, and the notifier lives as long as the process.)
- src/core/period-close.ts:57 MethodExpression (equivalent: the earlier-years list sort (comparator a - b, or the .sort itself): the order only shapes the detail text, and the GROUP BY y, account query returns its groups through a sorted GroupAggregate on every plan the planner picks for these tables, so no test can reach an unsorted order; the three-year test pins the text.)
- src/core/period-close.ts:57 ArithmeticOperator (equivalent: the earlier-years list sort (comparator a - b, or the .sort itself): the order only shapes the detail text, and the GROUP BY y, account query returns its groups through a sorted GroupAggregate on every plan the planner picks for these tables, so no test can reach an unsorted order; the three-year test pins the text.)
- src/core/period-close.ts:161 ObjectLiteral (equivalent: onConflictDoNothing({target: [year, period_no]}) turned into no target: DO NOTHING without a target skips on any unique conflict, and the only unique key a fresh row (random id) can hit is that one.)
- src/core/polish.ts:62 StringLiteral (equivalent: the message of the 'product not inserted' (INSERT ... RETURNING of one row) guard: it throws a plain Error that Fastify answers 500 with its generic body, so the text is never visible and no test can see it.)
- src/core/r2.ts:34 StringLiteral (equivalent: the 'unknown' fallback in the R2 failure log: the AWS SDK only throws Error objects, so a non-Error is unreachable.)
- src/core/reconcile.ts:87 EqualityOperator (equivalent: the drift sign test `> 0` turned into `>= 0`: unitDriftAlert's only caller passes unitDrifts' rows, whose HAVING keeps stored <> computed, so drift is never 0 and both tests print the same sign.)
- src/core/stock-take.ts:66 EqualityOperator (equivalent: the id tie-break `a.id < b.id` turned into `<=`: the comparator only compares two different lines, and the line id is the primary key, so a.id === b.id never holds and both pick the same order.)
- src/plugins/auth.ts:25 EqualityOperator (equivalent: `space < 1` turned into `space <= 1`: a one-character scheme can never equal 'bearer', so the next line answers null for it anyway.)
- src/routes/accounting/accounts.ts:17 ObjectLiteral (equivalent: the select {id: …} of assertParent turned into select {}: only whether a row exists is read, never a column.)
- src/routes/accounting/accounts.ts:28 ConditionalExpression (equivalent: `if (diff.name)` forced true: keep() turns a null body field into undefined at parse time, so the body holds a string or undefined; set.name = undefined is left out of the UPDATE by Drizzle, and an empty diff returns before any write (the mixed null/real PATCH test pins it).)
- src/routes/accounting/accounts.ts:29 ConditionalExpression (equivalent: `if (diff.parent_id)` forced true: keep() turns a null body field into undefined at parse time, so set.parentId is a string or undefined; undefined is left out of the UPDATE by Drizzle, and an empty diff returns before any write (the mixed null/real PATCH test pins it).)
- src/routes/accounting/accounts.ts:30 ConditionalExpression (equivalent: `if (diff.is_active)` forced true: keep() turns a null body field into undefined at parse time, so set.isActive is a boolean or undefined; undefined is left out of the UPDATE by Drizzle, and an empty diff returns before any write (the mixed null/real PATCH test pins it).)
- src/routes/accounting/accounts.ts:64 ObjectLiteral (equivalent: onConflictDoNothing({target: glAccounts.code}) turned into no target: DO NOTHING without a target skips on any unique conflict, and the only unique key a fresh row (random id) can hit is that one.)
- src/routes/accounting/journal.ts:19 ConditionalExpression (equivalent: the empty-entries early return forced false: inArray(entryId, []) is an always-false predicate in Drizzle, so the query returns no lines and the answer is the same [].)
- src/routes/accounting/periods.ts:48 ObjectLiteral (equivalent: onConflictDoNothing({target: [year, period_no]}) turned into no target: DO NOTHING without a target skips on any unique conflict, and the only unique key a fresh row (random id) can hit is that one.)
- src/routes/accounting/schemas.ts:101 MethodExpression (equivalent: the .sort of the response lines dropped: posted lines come from RETURNING (insert order, chunk by chunk) or ORDER BY line_no, already in line_no order (pinned in gl.test.ts).)
- src/routes/accounting/schemas.ts:102 ArithmeticOperator (equivalent: the line_no comparator a - b turned into a + b: the lines already arrive in line_no order, so the sort never reorders.)
- src/routes/auth/routes.ts:20 StringLiteral (equivalent: the 'unknown' fallback of the rate-limit key: clientIp(req) is null only when neither req.ip nor the socket peer is an address, and an accepted request always has a socket peer.)
- src/routes/buybacks/routes.ts:44 StringLiteral (equivalent: the message of the 'settings row missing' (Python's 500; the seed always creates the row) guard: it throws a plain Error that Fastify answers 500 with its generic body, so the text is never visible and no test can see it.)
- src/routes/catalog/unit-types.ts:94 StringLiteral (equivalent: the initial `code = b.code ?? ''`: the loop runs at least once and sets code before the final throw.)
- src/routes/catalog/unit-types.ts:104 ObjectLiteral (equivalent: onConflictDoNothing({target: code}) turned into onConflictDoNothing({}): the id is a fresh random one, so code is the only unique key a new row can collide with, and DO NOTHING without a target skips it the same way.)
- src/routes/catalog/unit-types.ts:139 StringLiteral (equivalent: the 404 text after UPDATE ... RETURNING on a row this transaction holds FOR NO KEY UPDATE: the update cannot miss it, so the throw is unreachable.)
- src/routes/catalog/unit-types.ts:153 ObjectLiteral (equivalent: the select {id: ...} turned into select {}: the row is only tested for existing, and its columns are never read.)
- src/routes/catalog/unit-types.ts:197 ConditionalExpression (equivalent: the empty-patch shortcut forced false: applyUpdate then computes an empty diff, writes nothing and returns the same row, so the answer is the same.)
- src/routes/categories/routes.ts:21 ArrowFunction (equivalent: isEmpty turned into a no-op: an empty PATCH then goes through applyUpdate, whose empty diff writes nothing and returns the same row (a missing id is 404 on both paths).)
- src/routes/categories/routes.ts:21 ConditionalExpression (equivalent: isEmpty forced false (or turned into a no-op): an empty PATCH then goes through applyUpdate, whose empty diff writes nothing and returns the same row (a missing id is 404 on both paths).)
- src/routes/categories/routes.ts:42 ConditionalExpression (equivalent: `if (diff.name_en)` forced true: body.name_en is undefined or equal to the stored value then, and Drizzle skips undefined while an equal value rewrites the same column value.)
- src/routes/categories/routes.ts:43 ConditionalExpression (equivalent: `if (diff.name_ar)` forced true: body.name_ar is undefined or equal to the stored value then, and Drizzle skips undefined while an equal value rewrites the same column value.)
- src/routes/categories/routes.ts:44 ConditionalExpression (equivalent: `if (diff.slug)` forced true: body.slug is undefined or equal to the stored value then, and Drizzle skips undefined while an equal value rewrites the same column value.)
- src/routes/categories/routes.ts:45 ConditionalExpression (equivalent: `if (diff.is_active)` forced true: body.is_active is undefined or equal to the stored value then, and Drizzle skips undefined while an equal value rewrites the same column value.)
- src/routes/categories/routes.ts:73 ObjectLiteral (equivalent: the select {id: ...} turned into select {}: the row is only tested for existing, and its columns are never read.)
- src/routes/categories/routes.ts:81 ObjectLiteral (equivalent: the select {id: ...} turned into select {}: the row is only tested for existing, and its columns are never read.)
- src/routes/categories/routes.ts:82 ConditionalExpression (equivalent: the in-use guard forced false: the DELETE then hits fk_products_category_id (23503), the catch below answers the same 409 text, and the transaction rolls back before any ledger row is kept.)
- src/routes/categories/routes.ts:115 ObjectLiteral (equivalent: the select {id: ...} turned into select {}: the row is only tested for existing, and its columns are never read.)
- src/routes/categories/routes.ts:132 BlockStatement (equivalent: the empty-body branch emptied: the PATCH falls through to applyUpdate, whose empty diff writes nothing and returns the same row (a missing id is 404 on both paths).)
- src/routes/categories/schemas.ts:10 Regex (equivalent: the end-trim regex /^-+|-+$/ reduced to one dash: the replace before it has already collapsed every run of non-alphanumerics into a single '-', so at most one dash can sit at either end.)
- src/routes/categories/schemas.ts:10 Regex (equivalent: the end-trim regex /^-+|-+$/ reduced to one dash: the replace before it has already collapsed every run of non-alphanumerics into a single '-', so at most one dash can sit at either end.)
- src/routes/gold-price/routes.ts:98 StringLiteral (equivalent: the '24h' default key of `RANGE_HOURS.get(range ?? '24h')` turned into '': no key matches, so the `?? 24` fallback gives the same 24 hours.)
- src/routes/gold-price/schemas.ts:19 StringLiteral (equivalent: the '24h' key of RANGE_HOURS turned into '': '24h' then falls back to the `?? 24` default of the handler, the same 24 hours.)
- src/routes/lots/routes.ts:96 ConditionalExpression (equivalent: the read in PATCH never taking FOR NO KEY UPDATE: a PATCH with notes still blocks on the row at its UPDATE, so only the read-then-compare of identical notes under a concurrent writer differs, with the same answer.)
- src/routes/melts/routes.ts:10 StringLiteral (equivalent: the route path '' instead of '/': inside its prefix (prefixTrailingSlash: 'no-slash') both register the same URL.)
- src/routes/products/routes.ts:31 StringLiteral (equivalent: the '' default of the status filter turned into text: status is only compared with 'active' and 'inactive', so any other value means no filter.)
- src/routes/products/routes.ts:61 ConditionalExpression (equivalent: `pg?.code === '23503'` forced true: the constraint name fk_products_category_id belongs to that foreign key only, so the second test already needs a 23503.)
- src/routes/products/routes.ts:123 StringLiteral (equivalent: the message of the 'not inserted' guard after an INSERT ... RETURNING of one row: the row always comes back; the throw only narrows the type under noUncheckedIndexedAccess.)
- src/routes/products/routes.ts:159 ObjectLiteral (equivalent: the select {id: ...} turned into select {}: the row is only tested for existing, and its columns are never read.)
- src/routes/products/routes.ts:223 StringLiteral (equivalent: the route path '' instead of '/': inside its prefix both register exactly the same URL, and prefixTrailingSlash 'no-slash' serves one spelling only.)
- src/routes/products/routes.ts:234 ConditionalExpression (equivalent: the empty-patch shortcut forced false: applyUpdate then computes an empty diff, writes nothing and returns the same row, so the answer is the same.)
- src/routes/products/upload.ts:18 StringLiteral (equivalent: the 'FST_' prefix turned into '': it would only keep a 413 whose code is not FST_, and every 413 the multipart plugin raises carries an FST_ code.)
- src/routes/products/upload.ts:28 ObjectLiteral (equivalent: the 200 response schema emptied or its option object emptied: the handler already returns exactly {url}, so serialisation is unchanged.)
- src/routes/products/upload.ts:28 ObjectLiteral (equivalent: the 200 response schema emptied or its option object emptied: the handler already returns exactly {url}, so serialisation is unchanged.)
- src/routes/products/upload.ts:40 CallExpression (equivalent: part.file.resume() removed before the 400: it only drains the rest of a refused body; inject has no socket to back up, and the response is the same.)
- src/routes/settings/routes.ts:105 StringLiteral (equivalent: the route path '' instead of '/': inside its prefix both register exactly the same URL, and prefixTrailingSlash 'no-slash' refuses the slash form either way.)
- src/routes/settings/routes.ts:106 StringLiteral (equivalent: the route path '' instead of '/': inside its prefix both register exactly the same URL, and prefixTrailingSlash 'no-slash' refuses the slash form either way.)
- src/routes/staff/routes.ts:60 StringLiteral (equivalent: the route path '' instead of '/': inside its prefix both register exactly the same URL, and prefixTrailingSlash 'no-slash' refuses the slash form either way.)
- src/routes/staff/routes.ts:65 StringLiteral (equivalent: the route path '' instead of '/': inside its prefix both register exactly the same URL, and prefixTrailingSlash: 'no-slash' serves one spelling only.)
- src/routes/staff/routes.ts:73 ObjectLiteral (equivalent: onConflictDoNothing({target: users.email}) turned into onConflictDoNothing({}): the id is a fresh random one, so email is the only unique key a new row can collide with, and DO NOTHING without a target skips it the same way.)
- src/routes/staff/routes.ts:113 ObjectLiteral (equivalent: the select {id: users.id} turned into select {}: the row is only tested for existing, and its columns are never read.)
- src/routes/stock-takes/routes.ts:35 StringLiteral (equivalent: the route path '' instead of '/': inside its prefix both register exactly the same URL, and prefixTrailingSlash 'no-slash' serves one spelling only.)
- src/routes/stock-takes/routes.ts:39 StringLiteral (equivalent: the message of the 'stock take not inserted' guard after an INSERT ... RETURNING of one row: the row always comes back; the throw only narrows the type under noUncheckedIndexedAccess.)
- src/routes/stock-takes/routes.ts:52 StringLiteral (equivalent: the route path '' instead of '/': inside its prefix both register exactly the same URL, and prefixTrailingSlash 'no-slash' serves one spelling only.)
- src/routes/stock-takes/routes.ts:93 ObjectLiteral (equivalent: onConflictDoNothing({target: [stock_take_id, ref_type, ref_id]}) turned into no target: DO NOTHING without a target skips on any unique conflict, and the only unique key a fresh row (random id) can hit is uq_stock_take_lines_unique_per_take.)
- src/routes/stock-takes/routes.ts:135 StringLiteral (equivalent: the message of the 'stock take vanished under its lock' guard: the UPDATE ... RETURNING targets the take this transaction holds FOR NO KEY UPDATE (lockDraft), and no code deletes a take, so the update cannot miss it.)
- src/routes/stock-takes/routes.ts:201 StringLiteral (equivalent: the message of the 'stock take line vanished under its take lock' guard: lockPendingLine read the line under the take lock of a SUBMITTED take, and the only line delete (the DELETE route) takes that lock first and refuses a non-DRAFT take, so the update cannot miss it.)
- src/routes/zakat/routes.ts:32 StringLiteral (equivalent: the route path '' instead of '/': inside its prefix both register exactly the same URL, and prefixTrailingSlash 'no-slash' serves one spelling only.)
- src/routes/zakat/routes.ts:42 StringLiteral (equivalent: the message of the 'zakat snapshot not inserted' guard after an INSERT ... RETURNING of one row: the row always comes back; the throw only narrows the type under noUncheckedIndexedAccess.)
- src/core/orders.ts:234 StringLiteral (equivalent: the 'order not inserted' guard message: INSERT ... RETURNING always returns the row; the guard only narrows the type.)
- src/core/orders.ts:238 ArithmeticOperator (equivalent: the sort comparator a.lineNo - c.lineNo turned into a sum: the sum is always positive, so V8's sort keeps the incoming order, which already is line order (as for the dropped .sort above).)
- src/core/orders.ts:235 MethodExpression (equivalent: the .sort of the RETURNING lines dropped: Postgres returns a multi-row INSERT ... VALUES in the order given, and the sort only guards the SQL standard's unspecified order, so no test can see a difference.)
- src/core/orders.ts:260 ObjectLiteral (equivalent: the select {id: …} of the customer-exists check turned into select {}: only whether a row exists is read, never a column.)
- src/routes/orders/schemas.ts:23 StringLiteral (equivalent: the default discount's text '0' turned into '': text is printed only in the 'Discount x% exceeds the maximum' 422, and a discount of 0 cannot exceed a maximum that settings keep at >= 0.)
- src/routes/orders/routes.ts:67 StringLiteral (equivalent: the '0' fallback of total_revenue: the aggregate (coalesce(sum(...), 0), no GROUP BY) always returns one row, so rev is never undefined.)
- src/routes/orders/routes.ts:68 StringLiteral (equivalent: the '0' fallback of avg_order_value's sum: same aggregate row as line 67, never undefined (and n is 0 when it would apply).)
- src/routes/orders/routes.ts:37 StringLiteral (equivalent: app.post('/') turned into app.post(''): under the plugin prefix with prefixTrailingSlash 'no-slash' both register exactly the prefix path (/api/orders).)

## Stale equivalent-mutant entries
- src/config.ts:147 Regex
- src/core/canonical.ts:41 MethodExpression
- src/core/datetime-out.ts:8 StringLiteral
- src/core/datetime-out.ts:42 StringLiteral
- src/core/fields.ts:165 MethodExpression
- src/core/http-errors.ts:82 ConditionalExpression
- src/core/pg-error.ts:1 ConditionalExpression
- src/db/seed.ts:52 ObjectLiteral
- src/plugins/auth.ts:24 UnaryOperator
- src/routes/auth-audit/routes.ts:71 StringLiteral
- src/routes/catalog/unit-types.ts:170 StringLiteral
- src/routes/catalog/unit-types.ts:190 StringLiteral
- src/routes/categories/routes.ts:96 StringLiteral
- src/routes/categories/routes.ts:105 StringLiteral
- src/routes/gold-price/routes.ts:89 StringLiteral
- src/routes/lots/routes.ts:28 StringLiteral
- src/routes/lots/routes.ts:74 StringLiteral
- src/routes/products/routes.ts:211 StringLiteral
- src/core/coa.ts:115 ObjectLiteral
- src/core/daterange.ts:68 ConditionalExpression
- src/core/daterange.ts:68 LogicalOperator
- src/core/gl-lines.ts:89 MethodExpression
- src/core/gl.ts:59 ObjectLiteral
- src/core/gl.ts:60 ObjectLiteral
- src/core/gl.ts:75 ObjectLiteral
- src/core/gl.ts:159 ObjectLiteral
- src/core/http-errors.ts:129 ConditionalExpression
- src/routes/adjustments/routes.ts:19 StringLiteral
- src/routes/adjustments/routes.ts:34 StringLiteral
- src/routes/ledger/routes.ts:57 StringLiteral
- src/routes/buybacks/routes.ts:72 StringLiteral
- src/routes/buybacks/routes.ts:104 StringLiteral
- src/routes/polish/routes.ts:9 StringLiteral
- src/routes/ar/schemas.ts:57 StringLiteral

## Result
- all targets met
