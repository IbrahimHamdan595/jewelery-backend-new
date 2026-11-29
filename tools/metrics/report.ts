import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { relative } from 'node:path';
import { ESLint } from 'eslint';

export type FolderMetrics = { lines: number; branches: number; mutationScore: number | null };
export type MetricsInput = {
  phase: string;
  core: FolderMetrics;
  other: FolderMetrics;
  complexity: { file: string; fn: string; value: number }[];
  lintErrors: number;
  typeErrors: number;
  anyCount: number;
  tests: { count: number; durationMs: number };
  survivors: { file: string; line: number; mutator: string }[];
};

const round = (n: number): number => Math.round(n * 10) / 10;
const fmt = (n: number | null): string => (n === null ? 'n/a' : String(round(n)));

export function buildReport(input: MetricsInput): { markdown: string; failures: string[] } {
  const failures: string[] = [];
  const minimum = (name: string, value: number | null, target: number): void => {
    if (value === null || value < target) failures.push(`${name} ${fmt(value)} is below the target of ${target}`);
  };
  const zero = (name: string, value: number): void => {
    if (value !== 0) failures.push(`${name} is ${value}, target is 0`);
  };
  const { core, other } = input;
  minimum('core lines', core.lines, 95);
  minimum('core branches', core.branches, 90);
  minimum('core mutation score', core.mutationScore, 85);
  minimum('other lines', other.lines, 85);
  minimum('other branches', other.branches, 80);
  minimum('other mutation score', other.mutationScore, 70);
  const worst = input.complexity.filter((c) => c.value > 10);
  for (const c of worst) failures.push(`complexity of ${c.fn} (${c.file}) is ${c.value}, target is at most 10`);
  zero('lint errors', input.lintErrors);
  zero('type errors', input.typeErrors);
  zero('explicit any count', input.anyCount);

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
    '## Surviving mutants',
    ...(input.survivors.length
      ? input.survivors.map((s) => `- ${s.file}:${s.line} ${s.mutator}`)
      : ['- none']),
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

const readJson = <T>(path: string): T => JSON.parse(readFileSync(path, 'utf8')) as T;

async function gather(phase: string): Promise<MetricsInput> {
  const cov = coverageSplit(readJson('coverage/coverage-summary.json'));
  const mut = mutationSplit(readJson<{ files: Record<string, { mutants: Mutant[] }> }>('reports/mutation/mutation.json').files);

  const lint = await new ESLint().lintFiles(['.']);
  const lintErrors = lint.reduce((n, r) => n + r.errorCount, 0);
  const anyCount = lint.flatMap((r) => r.messages).filter((m) => m.ruleId === '@typescript-eslint/no-explicit-any').length;

  const cx = await new ESLint({ overrideConfig: { rules: { complexity: ['warn', 1] } } }).lintFiles(['src']);
  const complexity = cx
    .flatMap((r) =>
      r.messages.flatMap((m) => {
        const hit = /^(.*?) has a complexity of (\d+)/.exec(m.message);
        return hit ? [{ file: relative(process.cwd(), r.filePath), fn: `${hit[1]} @${m.line}`, value: Number(hit[2]) }] : [];
      }),
    )
    .sort((a, b) => b.value - a.value)
    .slice(0, 10);

  const tsc = spawnSync('npx', ['tsc', '--noEmit'], { encoding: 'utf8' });
  const typeErrors = (tsc.stdout.match(/error TS/g) ?? []).length;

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
  };
}

if (import.meta.main) {
  const phase = process.argv[2];
  if (!phase) {
    console.error('usage: npm run metrics -- <phase-name>');
    process.exit(2);
  }
  const { markdown, failures } = buildReport(await gather(phase));
  mkdirSync('reports', { recursive: true });
  writeFileSync(`reports/${phase}.md`, markdown);
  console.log(markdown);
  process.exit(failures.length ? 1 : 0);
}
