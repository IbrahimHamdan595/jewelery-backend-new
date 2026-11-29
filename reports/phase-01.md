# Quality report: phase-01

| folder | lines % | branches % | mutation % |
| --- | --- | --- | --- |
| src/core | 100 | 98.9 | 98.9 |
| src (rest) | 100 | 97.4 | 98.1 |

Targets: core lines 95, branches 90, mutation 85; rest lines 85, branches 80, mutation 70.
Mutation score = (killed + timeout) / (killed + timeout + survived + noCoverage) x 100; CompileError, RuntimeError and Ignored mutants are excluded.

Tests: 151 in 6314 ms. Lint errors: 0. Type errors: 0. Explicit any: 0.

## Most complex functions (limit 10)
- 10 Function 'canonicalJson' @18 (src/core/canonical.ts)
- 10 Function 'verifyByLinks' @10 (src/core/chain.ts)
- 8 Function 'loadConfig' @30 (src/config.ts)
- 7 Function 'formatTimestamp' @34 (src/core/canonical.ts)
- 6 Arrow function @70 (src/core/http-errors.ts)
- 5 Async arrow function @19 (src/app.ts)
- 5 Function 'parsePort' @15 (src/config.ts)
- 5 Function 'inputAt' @44 (src/core/http-errors.ts)
- 4 Arrow function @62 (src/core/http-errors.ts)
- 4 Arrow function @14 (src/db/client.ts)

## Surviving mutants
- src/core/canonical.ts:41 MethodExpression
- src/app.ts:22 StringLiteral
- src/db/seed.ts:52 ObjectLiteral
- src/core/http-errors.ts:85 StringLiteral

## Result
- all targets met
## Equivalent mutants (reviewed, not killable)
- src/core/canonical.ts:41 `frac.padEnd(3,'0').slice(0,3)` without `.slice`: V8 parses ISO strings with more than 3 fractional digits to the same instant, so nothing observable changes.
- src/app.ts:22 and src/core/http-errors.ts:85 `.type('text/plain')` replaced by `.type('')`: Fastify gives a string payload `text/plain; charset=utf-8` anyway.
- src/db/seed.ts:52 `onConflictDoNothing({ target: users.email })` without the target: the only conflict a fresh random id can hit is the unique email, so both forms skip the same rows.
