import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { relative } from 'node:path';
import { ESLint } from 'eslint';
import { assertPhase } from '../phase.js';

export type FolderMetrics = { lines: number; branches: number; mutationScore: number | null };
export type MutantAt = { file: string; line: number; mutator: string };
/** A reviewed survivor that no test can kill, with the reason (reports/equivalent-mutants.json). */
export type EquivalentMutant = MutantAt & { reason: string };
export type MetricsInput = {
  phase: string;
  core: FolderMetrics;
  other: FolderMetrics;
  complexity: { file: string; fn: string; value: number }[];
  lintErrors: number;
  typeErrors: number;
  anyCount: number;
  tests: { count: number; durationMs: number };
  survivors: MutantAt[];
  /** the reviewed list; any survivor not on it fails the report */
  equivalent?: EquivalentMutant[];
  /** gathering steps that did not run cleanly; each is a failure on its own */
  problems?: string[];
};

const round = (n: number): number => Math.round(n * 10) / 10;
const fmt = (n: number | null): string => (n === null ? 'n/a' : String(round(n)));

const mutantKey = (m: MutantAt): string => `${m.file}:${m.line} ${m.mutator}`;

/** Every survivor must be on the reviewed list; listed entries that no longer survive are shown as stale, not failed. */
export function survivorReport(survivors: MutantAt[], listed: EquivalentMutant[]): { lines: string[]; failures: string[] } {
  const reasons = new Map(listed.map((e) => [mutantKey(e), e.reason]));
  const keys = survivors.map(mutantKey);
  const failures = keys.filter((k) => !reasons.has(k)).map((k) => `surviving mutant ${k} is not in reports/equivalent-mutants.json`);
  const stale = [...reasons.keys()].filter((k) => !keys.includes(k));
  const lines = [
    '## Surviving mutants',
    ...(keys.length ? keys.map((k) => `- ${k}${reasons.has(k) ? ` (equivalent: ${reasons.get(k)})` : ''}`) : ['- none']),
    ...(stale.length ? ['', '## Stale equivalent-mutant entries', ...stale.map((k) => `- ${k}`)] : []),
  ];
  return { lines, failures };
}

export function buildReport(input: MetricsInput): { markdown: string; failures: string[] } {
  const failures: string[] = [];
  const minimum = (name: string, value: number | null, target: number, folder?: string): void => {
    if (value === null) failures.push(`${name}: no mutants found for ${folder ?? 'this folder'}`);
    else if (value < target) failures.push(`${name} ${fmt(value)} is below the target of ${target}`);
  };
  const zero = (name: string, value: number): void => {
    if (value !== 0) failures.push(`${name} is ${value}, target is 0`);
  };
  const { core, other } = input;
  minimum('core lines', core.lines, 95);
  minimum('core branches', core.branches, 90);
  minimum('core mutation score', core.mutationScore, 85, 'src/core');
  minimum('other lines', other.lines, 85);
  minimum('other branches', other.branches, 80);
  minimum('other mutation score', other.mutationScore, 70, 'src (rest)');
  const worst = input.complexity.filter((c) => c.value > 10);
  for (const c of worst) failures.push(`complexity of ${c.fn} (${c.file}) is ${c.value}, target is at most 10`);
  zero('lint errors', input.lintErrors);
  zero('type errors', input.typeErrors);
  zero('explicit any count', input.anyCount);
  const survived = survivorReport(input.survivors, input.equivalent ?? []);
  failures.push(...survived.failures);
  failures.push(...(input.problems ?? []));

  const md = [
    `# Quality report: ${input.phase}`,
    '',
    '| folder | lines % | branches % | mutation % |',
    '| --- | --- | --- | --- |',
    `| src/core | ${fmt(core.lines)} | ${fmt(core.branches)} | ${fmt(core.mutationScore)} |`,
    `| src (rest) | ${fmt(other.lines)} | ${fmt(other.branches)} | ${fmt(other.mutationScore)} |`,
    '',
    'Targets: core lines 95, branches 90, mutation 85; rest lines 85, branches 80, mutation 70.',
    'Mutation score = (killed + timeout) / (killed + timeout + survived + noCoverage) x 100; CompileError, RuntimeError and Ignored mutants are excluded.',
    '',
    `Tests: ${input.tests.count} in ${input.tests.durationMs} ms. Lint errors: ${input.lintErrors}. Type errors: ${input.typeErrors}. Explicit any: ${input.anyCount}.`,
    '',
    '## Most complex functions (limit 10)',
    ...(input.complexity.length
      ? input.complexity.map((c) => `- ${c.value} ${c.fn} (${c.file})`)
      : ['- none']),
    '',
    ...survived.lines,
    '',
    '## Result',
    ...(failures.length ? failures.map((f) => `- FAIL ${f}`) : ['- all targets met']),
    '',
  ].join('\n');
  return { markdown: md, failures };
}

// ---- gathering (CLI only) ----

type Cov = { total: number; covered: number };
type SummaryEntry = { lines: Cov; branches: Cov };

export function coverageSplit(summary: Record<string, SummaryEntry>): { core: FolderMetrics; other: FolderMetrics } {
  const acc = {
    core: { l: [0, 0], b: [0, 0], n: 0 },
    other: { l: [0, 0], b: [0, 0], n: 0 },
  };
  for (const [file, e] of Object.entries(summary)) {
    if (file === 'total') continue;
    const rel = relative(process.cwd(), file).replaceAll('\\', '/');
    if (!rel.startsWith('src/')) continue;
    const a = rel.startsWith('src/core/') ? acc.core : acc.other;
    a.l[0]! += e.lines.covered; a.l[1]! += e.lines.total;
    a.b[0]! += e.branches.covered; a.b[1]! += e.branches.total;
    a.n++;
  }
  const pct = (v: number[], n: number): number => (n === 0 ? 0 : v[1] === 0 ? 100 : ((v[0]! / v[1]!) * 100));
  const fm = (a: typeof acc.core): FolderMetrics => ({ lines: pct(a.l, a.n), branches: pct(a.b, a.n), mutationScore: null });
  return { core: fm(acc.core), other: fm(acc.other) };
}

type Mutant = { status: string; mutatorName: string; location: { start: { line: number } } };

export function mutationSplit(files: Record<string, { mutants: Mutant[] }>): {
  core: number | null;
  other: number | null;
  survivors: MetricsInput['survivors'];
} {
  const c = { core: [0, 0], other: [0, 0] };
  const survivors: MetricsInput['survivors'] = [];
  for (const [file, { mutants }] of Object.entries(files)) {
    const a = file.startsWith('src/core/') ? c.core : c.other;
    for (const m of mutants) {
      if (m.status === 'Killed' || m.status === 'Timeout') { a[0]!++; a[1]!++; }
      else if (m.status === 'Survived' || m.status === 'NoCoverage') {
        a[1]!++;
        survivors.push({ file, line: m.location.start.line, mutator: m.mutatorName });
      }
    }
  }
  const score = (a: number[]): number | null => (a[1] === 0 ? null : (a[0]! / a[1]!) * 100);
  return { core: score(c.core), other: score(c.other), survivors };
}

/** The project's own compiler: never `npx`, which could fetch a package from the registry. */
export const tscPath = (cwd = process.cwd()): string => `${cwd}/node_modules/.bin/tsc`;

export class MissingInputError extends Error {}

const isEquivalent = (e: unknown): e is EquivalentMutant => {
  const m = (e ?? {}) as Partial<Record<keyof EquivalentMutant, unknown>>;
  return typeof m.file === 'string' && Number.isInteger(m.line) && typeof m.mutator === 'string' && typeof m.reason === 'string' && m.reason.trim() !== '';
};

/** The checked-in list of equivalent mutants; no file means an empty list, so every survivor fails. */
export function readEquivalent(path = 'reports/equivalent-mutants.json'): EquivalentMutant[] {
  if (!existsSync(path)) return [];
  const list: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (!Array.isArray(list) || !list.every(isEquivalent)) throw new Error(`${path}: expected a list of {file, line, mutator, reason}`);
  return list;
}

export function readJson<T>(path: string): T {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    throw new MissingInputError(`missing ${path} — run \`npm run test:coverage\` and \`npm run mutation\` first`);
  }
  return JSON.parse(text) as T;
}

/** A type check that exited non-zero without a single `error TS` line did not run cleanly (npx missing, crash). */
export function typeCheckResult(r: { status: number | null; error?: Error; stdout?: string | null }): { count: number; problem?: string } {
  const count = (r.stdout?.match(/error TS/g) ?? []).length;
  if (r.error || (r.status !== 0 && count === 0)) return { count, problem: 'type check did not run cleanly' };
  return { count };
}

async function gather(phase: string): Promise<MetricsInput> {
  const cov = coverageSplit(readJson('coverage/coverage-summary.json'));
  const mut = mutationSplit(readJson<{ files: Record<string, { mutants: Mutant[] }> }>('reports/mutation/mutation.json').files);

  const problems: string[] = [];
  let lint: ESLint.LintResult[] = [];
  let cx: ESLint.LintResult[] = [];
  try {
    lint = await new ESLint().lintFiles(['.']);
    cx = await new ESLint({ overrideConfig: { rules: { complexity: ['warn', 1] } } }).lintFiles(['src']);
  } catch (e) {
    problems.push(`ESLint did not run cleanly: ${e instanceof Error ? e.message : String(e)}`);
  }
  const lintErrors = lint.reduce((n, r) => n + r.errorCount, 0);
  const anyCount = lint.flatMap((r) => r.messages).filter((m) => m.ruleId === '@typescript-eslint/no-explicit-any').length;

  const complexity = cx
    .flatMap((r) =>
      r.messages.flatMap((m) => {
        const hit = /^(.*?) has a complexity of (\d+)/.exec(m.message);
        return hit ? [{ file: relative(process.cwd(), r.filePath), fn: `${hit[1]} @${m.line}`, value: Number(hit[2]) }] : [];
      }),
    )
    .sort((a, b) => b.value - a.value)
    .slice(0, 10);

  const tsc = spawnSync(tscPath(), ['--noEmit'], { encoding: 'utf8' });
  const tc = typeCheckResult(tsc);
  const typeErrors = tc.count;
  if (tc.problem) problems.push(tc.problem);

  const vt = readJson<{ numTotalTests: number; startTime: number; testResults: { endTime: number }[] }>('coverage/vitest-results.json');
  const durationMs = Math.round(Math.max(0, ...vt.testResults.map((t) => t.endTime)) - vt.startTime);

  return {
    phase,
    core: { ...cov.core, mutationScore: mut.core },
    other: { ...cov.other, mutationScore: mut.other },
    complexity,
    lintErrors,
    typeErrors,
    anyCount,
    tests: { count: vt.numTotalTests, durationMs },
    survivors: mut.survivors,
    equivalent: readEquivalent(),
    problems,
  };
}

if (import.meta.main) {
  const phase = process.argv[2];
  if (!phase) {
    console.error('usage: npm run metrics -- <phase-name>');
    process.exit(2);
  }
  try {
    assertPhase(phase);
  } catch (e) {
    console.error((e as Error).message);
    process.exit(2);
  }
  let input: MetricsInput;
  try {
    input = await gather(phase);
  } catch (e) {
    if (!(e instanceof MissingInputError)) throw e;
    console.error(e.message);
    process.exit(1);
  }
  const { markdown, failures } = buildReport(input);
  mkdirSync('reports', { recursive: true });
  writeFileSync(`reports/${phase}.md`, markdown);
  console.log(markdown);
  process.exit(failures.length ? 1 : 0);
}
