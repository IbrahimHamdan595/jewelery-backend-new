# Quality report: phase-03

| folder | lines % | branches % | mutation % |
| --- | --- | --- | --- |
| src/core | 100 | 98.5 | 98.6 |
| src (rest) | 100 | 97 | 98.3 |

Targets: core lines 95, branches 90, mutation 85; rest lines 85, branches 80, mutation 70.
Mutation score = (killed + timeout) / (killed + timeout + survived + noCoverage) x 100; CompileError, RuntimeError and Ignored mutants are excluded.

Tests: 802 in 40451 ms. Lint errors: 0. Type errors: 0. Explicit any: 0.

## Most complex functions (limit 10)
- 10 Function 'parseJwt' @78 (src/config.ts)
- 10 Function 'canonicalJson' @18 (src/core/canonical.ts)
- 10 Function 'verifyByLinks' @38 (src/core/chain.ts)
- 9 Function 'loadConfig' @109 (src/config.ts)
- 9 Function 'toPydantic' @125 (src/core/http-errors.ts)
- 8 Async function 'verifyAuthAuditChain' @121 (src/core/auth-audit.ts)
- 8 Function 'canonicalIp' @10 (src/core/client-ip.ts)
- 8 Function 'readDecimal' @43 (src/core/fields.ts)
- 8 Function 'staffChange' @24 (src/routes/staff/routes.ts)
- 7 Function 'parseTrustProxy' @100 (src/config.ts)

## Surviving mutants
- src/app.ts:65 StringLiteral (equivalent: .type('text/plain') turned into .type(''): Fastify sends a string payload as text/plain; charset=utf-8 anyway.)
- src/core/client-ip.ts:16 ConditionalExpression (equivalent: isIP(v4) === 4 turned into true: the address already passed isIP(raw) === 6, and Node accepts an embedded dotted quad only when it is a valid IPv4, so every match of MAPPED_V4 here is an IPv4.)
- src/core/http-errors.ts:105 StringLiteral (equivalent: the '' default for a non-string email turned into text with no '@': emailReason answers 'An email address must have an @-sign.' for both.)
- src/core/http-errors.ts:120 StringLiteral (equivalent: the '' separator of q.join('') in the one-value branch: join only places a separator between elements, and there is at most one here.)
- src/core/http-errors.ts:192 StringLiteral (equivalent: .type('text/plain') turned into .type(''): Fastify sends a string payload as text/plain; charset=utf-8 anyway.)
- src/core/jwt.ts:70 ObjectLiteral (equivalent: the startup probe's payload {} instead of {sub}: the probe is only signed and verified again, nothing reads its claims.)
- src/core/jwt.ts:70 StringLiteral (equivalent: the startup probe's sub '' instead of 'startup-self-check': nothing reads the probe's claims.)
- src/core/jwt.ts:76 ObjectLiteral (equivalent: jwtVerify(probe, pub, {}) without algorithms: the probe is RS256 and the key an RSA key, so it verifies the same.)
- src/core/jwt.ts:86 CallExpression (equivalent: catch without the throw: alg stays undefined, no key matches it, and the next line throws the same InvalidTokenError.)
- src/core/log-serializers.ts:13 StringLiteral (equivalent: the '' default of a missing err.stack turned into text: the filter keeps only lines that start with whitespace and 'at ', and the text has none, so the stack is the same.)
- src/core/login-lockout.ts:83 ObjectLiteral (equivalent: the select {id: users.id} turned into select {}: that query exists only for its FOR NO KEY UPDATE row lock; its columns are never read.)
- src/core/login-lockout.ts:84 ArithmeticOperator (equivalent: the fetch limit MAX - 1 turned into MAX + 1: only prior.length + 1 >= MAX is read, which is the same truth value whether the query stops at MAX - 1 or fetches more.)
- src/routes/auth/routes.ts:20 StringLiteral (equivalent: the 'unknown' fallback of the rate-limit key: clientIp(req) is null only when neither req.ip nor the socket peer is an address, and an accepted request always has a socket peer.)
- src/routes/auth-audit/routes.ts:45 StringLiteral (equivalent: the '' default for regex group 1: the group is not optional, so a match always has it.)
- src/routes/auth-audit/routes.ts:46 MethodExpression (equivalent: toLowerCase instead of toUpperCase on the zone: JavaScript Date.parse and Postgres both read a lower-case z as the same instant.)
- src/routes/auth-audit/routes.ts:127 StringLiteral (equivalent: the list route's path '' instead of '/': inside the /api/auth-audit prefix both register exactly /api/auth-audit, and prefixTrailingSlash 'no-slash' refuses the slash form either way.)
- src/routes/settings/routes.ts:105 StringLiteral (equivalent: the route path '' instead of '/': inside its prefix both register exactly the same URL, and prefixTrailingSlash 'no-slash' refuses the slash form either way.)
- src/routes/settings/routes.ts:106 StringLiteral (equivalent: the route path '' instead of '/': inside its prefix both register exactly the same URL, and prefixTrailingSlash 'no-slash' refuses the slash form either way.)
- src/routes/staff/routes.ts:60 StringLiteral (equivalent: the route path '' instead of '/': inside its prefix both register exactly the same URL, and prefixTrailingSlash 'no-slash' refuses the slash form either way.)
- src/routes/staff/routes.ts:73 ObjectLiteral (equivalent: onConflictDoNothing({target: users.email}) turned into onConflictDoNothing({}): the id is a fresh random one, so email is the only unique key a new row can collide with, and DO NOTHING without a target skips it the same way.)
- src/routes/staff/routes.ts:113 ObjectLiteral (equivalent: the select {id: users.id} turned into select {}: the row is only tested for existing, and its columns are never read.)

## Result
- all targets met
