# Quality report: phase-02

| folder | lines % | branches % | mutation % |
| --- | --- | --- | --- |
| src/core | 100 | 98.4 | 98 |
| src (rest) | 100 | 96.4 | 98.7 |

Targets: core lines 95, branches 90, mutation 85; rest lines 85, branches 80, mutation 70.
Mutation score = (killed + timeout) / (killed + timeout + survived + noCoverage) x 100; CompileError, RuntimeError and Ignored mutants are excluded.

Tests: 587 in 40272 ms. Lint errors: 0. Type errors: 0. Explicit any: 0.

## Most complex functions (limit 10)
- 10 Function 'parseJwt' @78 (src/config.ts)
- 10 Function 'canonicalJson' @18 (src/core/canonical.ts)
- 10 Function 'verifyByLinks' @38 (src/core/chain.ts)
- 9 Function 'loadConfig' @109 (src/config.ts)
- 9 Function 'toPydantic' @108 (src/core/http-errors.ts)
- 8 Async function 'verifyAuthAuditChain' @107 (src/core/auth-audit.ts)
- 8 Function 'canonicalIp' @10 (src/core/client-ip.ts)
- 7 Function 'parseTrustProxy' @100 (src/config.ts)
- 7 Function 'formatTimestamp' @34 (src/core/canonical.ts)
- 7 Function 'echoedInput' @79 (src/core/http-errors.ts)

## Surviving mutants
- src/app.ts:63 StringLiteral (equivalent: .type('text/plain') turned into .type(''): Fastify sends a string payload as text/plain; charset=utf-8 anyway.)
- src/core/canonical.ts:41 MethodExpression (equivalent: frac.padEnd(3, '0') without .slice(0, 3): V8 reads an ISO string with more than 3 fraction digits as the same instant, so nothing observable changes.)
- src/core/client-ip.ts:16 ConditionalExpression (equivalent: `isIP(v4) === 4` forced true: Node's isIP only accepts ::ffff:a.b.c.d as IPv6 when the dotted part is a valid IPv4 (::ffff:999.1.1.1 and ::ffff:1.2.3.04 are 0), and raw already passed isIP === 6, so a regex match is always a valid IPv4.)
- src/core/datetime-out.ts:8 StringLiteral (equivalent: the '' default for a missing fraction turned into text with no digits 1-9: the fraction is dropped in both cases.)
- src/core/http-errors.ts:98 StringLiteral (equivalent: the '' default for a non-string email turned into text with no '@': emailReason answers 'An email address must have an @-sign.' for both.)
- src/core/http-errors.ts:174 StringLiteral (equivalent: .type('text/plain') turned into .type(''): Fastify sends a string payload as text/plain; charset=utf-8 anyway.)
- src/core/jwt.ts:76 ObjectLiteral (equivalent: jwtVerify(probe, pub, {}) without algorithms: the probe is RS256 and the key an RSA key, so it verifies the same.)
- src/core/jwt.ts:70 StringLiteral (equivalent: the startup probe's sub '' instead of 'startup-self-check': nothing reads the probe's claims.)
- src/core/jwt.ts:70 ObjectLiteral (equivalent: the startup probe's payload {} instead of {sub}: the probe is only signed and verified again, nothing reads its claims.)
- src/core/jwt.ts:86 CallExpression (equivalent: catch without the throw: alg stays undefined, no key matches it, and the next line throws the same InvalidTokenError.)
- src/core/log-serializers.ts:13 StringLiteral (equivalent: the '' default for a missing err.stack turned into text: it is split into lines and only lines starting with whitespace and 'at ' are kept, so no line survives either way and the stack is just its first line.)
- src/plugins/auth.ts:24 UnaryOperator (equivalent: -1 became +1 for a missing header: !header already returns null on the next line.)
- src/routes/auth/routes.ts:20 StringLiteral (equivalent: the 'unknown' rate-limit key when clientIp is null: a connected socket always has an address, so it cannot be reached.)
- src/routes/auth-audit/routes.ts:44 StringLiteral (equivalent: the '' default for regex group 1: the group is not optional, so a match always has it.)
- src/routes/auth-audit/routes.ts:45 MethodExpression (equivalent: toLowerCase instead of toUpperCase on the zone: JavaScript Date.parse and Postgres both read a lower-case z as the same instant.)
- src/routes/auth-audit/routes.ts:126 StringLiteral (equivalent: the list route's path '' instead of '/': inside the /api/auth-audit prefix both register exactly /api/auth-audit, and prefixTrailingSlash 'no-slash' refuses the slash form either way.)

## Result
- all targets met
