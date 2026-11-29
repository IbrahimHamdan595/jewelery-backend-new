# Quality report: phase-01

| folder | lines % | branches % | mutation % |
| --- | --- | --- | --- |
| src/core | 100 | 98 | 96.4 |
| src (rest) | 100 | 98.3 | 98.6 |

Targets: core lines 95, branches 90, mutation 85; rest lines 85, branches 80, mutation 70.
Mutation score = (killed + timeout) / (killed + timeout + survived + noCoverage) x 100; CompileError, RuntimeError and Ignored mutants are excluded.

Tests: 209 in 8597 ms. Lint errors: 0. Type errors: 0. Explicit any: 0.

## Most complex functions (limit 10)
- 10 Function 'canonicalJson' @18 (src/core/canonical.ts)
- 10 Function 'verifyByLinks' @26 (src/core/chain.ts)
- 9 Function 'loadConfig' @51 (src/config.ts)
- 7 Function 'formatTimestamp' @34 (src/core/canonical.ts)
- 6 Arrow function @80 (src/core/http-errors.ts)
- 5 Async arrow function @19 (src/app.ts)
- 5 Function 'parsePort' @16 (src/config.ts)
- 5 Function 'parseBool' @33 (src/config.ts)
- 5 Function 'parseCookies' @41 (src/config.ts)
- 5 Function 'inputAt' @44 (src/core/http-errors.ts)

## Surviving mutants
- src/app.ts:22 StringLiteral
- src/core/canonical.ts:41 MethodExpression
- src/core/http-errors.ts:58 StringLiteral
- src/core/http-errors.ts:57 ConditionalExpression
- src/core/http-errors.ts:57 ConditionalExpression
- src/core/http-errors.ts:57 ConditionalExpression
- src/core/http-errors.ts:57 StringLiteral
- src/core/http-errors.ts:57 StringLiteral
- src/core/http-errors.ts:95 StringLiteral
- src/db/seed.ts:52 ObjectLiteral

## Result
- all targets met
