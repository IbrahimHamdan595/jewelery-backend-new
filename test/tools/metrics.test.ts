import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildReport,
  coverageSplit,
  MissingInputError,
  mutationSplit,
  readEquivalent,
  readJson,
  tscPath,
  typeCheckResult,
  type MetricsInput,
} from '../../tools/metrics/report.js';

const good = (): MetricsInput => ({
  phase: 'phase-01',
  core: { lines: 95, branches: 90, mutationScore: 85 },
  other: { lines: 85, branches: 80, mutationScore: 70 },
  complexity: [{ file: 'src/a.ts', fn: 'f', value: 10 }],
  lintErrors: 0,
  typeErrors: 0,
  anyCount: 0,
  tests: { count: 0, durationMs: 0 },
  survivors: [],
});

describe('buildReport', () => {
  it('passes when every target is met', () => {
    const r = buildReport(good());
    expect(r.failures).toEqual([]);
    expect(r.markdown).toContain('| src/core | 95');
    expect(r.markdown).toContain('phase-01');
  });

  it.each([
    ['core lines', (i: MetricsInput) => (i.core.lines = 94.9), 'core lines', '95'],
    ['core branches', (i: MetricsInput) => (i.core.branches = 89), 'core branches', '90'],
    ['core mutation', (i: MetricsInput) => (i.core.mutationScore = 84), 'core mutation score', '85'],
    ['other lines', (i: MetricsInput) => (i.other.lines = 84), 'other lines', '85'],
    ['other branches', (i: MetricsInput) => (i.other.branches = 79), 'other branches', '80'],
    ['other mutation', (i: MetricsInput) => (i.other.mutationScore = 69), 'other mutation score', '70'],
    ['complexity', (i: MetricsInput) => i.complexity.push({ file: 'src/b.ts', fn: 'g', value: 11 }), 'complexity', '10'],
    ['lint', (i: MetricsInput) => (i.lintErrors = 1), 'lint errors', '0'],
    ['types', (i: MetricsInput) => (i.typeErrors = 1), 'type errors', '0'],
    ['any', (i: MetricsInput) => (i.anyCount = 1), 'explicit any', '0'],
  ])('fails each target independently: %s', (_n, mutate, metric, target) => {
    const i = good();
    mutate(i);
    const { failures } = buildReport(i);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain(metric);
    expect(failures[0]).toContain(target);
  });

  it('lists survivors with file:line and mutator', () => {
    const i = good();
    i.survivors = [{ file: 'src/core/money.ts', line: 12, mutator: 'ArithmeticOperator' }];
    expect(buildReport(i).markdown).toContain('src/core/money.ts:12 ArithmeticOperator');
  });
});

describe('mutationSplit', () => {
  it('scores per folder, excluding compile errors, null when empty', () => {
    const m = (status: string) => ({ status, mutatorName: 'X', location: { start: { line: 1 } } });
    const r = mutationSplit({
      'src/core/a.ts': { mutants: [m('Killed'), m('Timeout'), m('Survived'), m('NoCoverage'), m('CompileError')] },
    });
    expect(r.core).toBe(50);
    expect(r.other).toBeNull();
    expect(r.survivors).toHaveLength(2);
  });
});

describe('buildReport gaps', () => {
  it('a null mutation score says no mutants were found, not "n/a is below"', () => {
    const i = good();
    i.core.mutationScore = null;
    const { failures } = buildReport(i);
    expect(failures).toEqual(['core mutation score: no mutants found for src/core']);
    i.core.mutationScore = 85;
    i.other.mutationScore = null;
    expect(buildReport(i).failures).toEqual(['other mutation score: no mutants found for src (rest)']);
  });

  it('gathering problems are failures', () => {
    const i = good();
    i.problems = ['type check did not run cleanly'];
    expect(buildReport(i).failures).toEqual(['type check did not run cleanly']);
  });
});

describe('typeCheckResult', () => {
  it('counts error TS lines', () => {
    expect(typeCheckResult({ status: 2, stdout: 'a.ts(1,1): error TS1\nb.ts(2,2): error TS2\n' })).toEqual({ count: 2 });
  });
  it('a clean run is fine', () => {
    expect(typeCheckResult({ status: 0, stdout: '' })).toEqual({ count: 0 });
  });
  it('non-zero status with no error lines did not run cleanly', () => {
    expect(typeCheckResult({ status: 1, stdout: '' }).problem).toMatch(/did not run cleanly/);
    expect(typeCheckResult({ status: null, stdout: null }).problem).toMatch(/did not run cleanly/);
  });
  it('a spawn error did not run cleanly', () => {
    expect(typeCheckResult({ status: 0, error: new Error('ENOENT'), stdout: '' }).problem).toMatch(/did not run cleanly/);
  });
});

describe('coverageSplit', () => {
  const e = (lines: [number, number], branches: [number, number]) => ({
    lines: { covered: lines[0], total: lines[1] },
    branches: { covered: branches[0], total: branches[1] },
  });
  const at = (rel: string) => join(process.cwd(), rel);

  it('splits core from the rest by path and ignores total and non-src files', () => {
    const r = coverageSplit({
      total: e([0, 100], [0, 100]),
      [at('src/core/a.ts')]: e([9, 10], [1, 2]),
      [at('src/core/b.ts')]: e([1, 10], [1, 2]),
      [at('src/app.ts')]: e([3, 4], [2, 4]),
      [at('src/db/x.ts')]: e([1, 4], [0, 4]),
      [at('tools/y.ts')]: e([0, 99], [0, 99]),
    });
    expect(r.core).toEqual({ lines: 50, branches: 50, mutationScore: null });
    expect(r.other).toEqual({ lines: 50, branches: 25, mutationScore: null });
  });

  it('a folder with no files scores 0, a file with zero branches scores 100', () => {
    expect(coverageSplit({}).core).toEqual({ lines: 0, branches: 0, mutationScore: null });
    const r = coverageSplit({ [at('src/core/a.ts')]: e([5, 5], [0, 0]) });
    expect(r.core).toEqual({ lines: 100, branches: 100, mutationScore: null });
  });
});

describe('mutationSplit statuses', () => {
  const m = (status: string, line = 1) => ({ status, mutatorName: 'X', location: { start: { line } } });
  it('RuntimeError and Ignored mutants are excluded from the score', () => {
    const r = mutationSplit({ 'src/db/a.ts': { mutants: [m('Killed'), m('RuntimeError'), m('Ignored'), m('Survived', 7)] } });
    expect(r.other).toBe(50);
    expect(r.core).toBeNull();
    expect(r.survivors).toEqual([{ file: 'src/db/a.ts', line: 7, mutator: 'X' }]);
  });
  it('a folder with only excluded mutants has no score', () => {
    expect(mutationSplit({ 'src/core/a.ts': { mutants: [m('Ignored'), m('CompileError')] } }).core).toBeNull();
  });
});

describe('missing inputs', () => {
  it('readJson names the file and the commands to run', () => {
    const err = (() => {
      try {
        readJson('coverage/nope.json');
      } catch (e) {
        return e;
      }
    })();
    expect(err).toBeInstanceOf(MissingInputError);
    expect((err as Error).message).toBe('missing coverage/nope.json — run `npm run test:coverage` and `npm run mutation` first');
  });

  it('the CLI prints one line and exits 1 when the inputs are absent', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'metrics-'));
    const script = join(process.cwd(), 'tools/metrics/report.ts');
    const r = spawnSync(`${process.cwd()}/node_modules/.bin/tsx`, [script, 'p'], { cwd, encoding: 'utf8', env: { PATH: process.env.PATH ?? '' } });
    expect(r.status).toBe(1);
    expect(r.stderr.trim().split('\n')).toEqual(['missing coverage/coverage-summary.json — run `npm run test:coverage` and `npm run mutation` first']);
  });
});

describe('hardening', () => {
  it('runs the project tsc, not npx', () => {
    expect(tscPath()).toBe(`${process.cwd()}/node_modules/.bin/tsc`);
    expect(existsSync(tscPath())).toBe(true);
  });

  it.each(['../x', 'a/b', 'a..b', 'x y'])('the CLI refuses the phase name %j', (phase) => {
    const script = join(process.cwd(), 'tools/metrics/report.ts');
    const r = spawnSync(`${process.cwd()}/node_modules/.bin/tsx`, [script, phase], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '' } });
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/invalid phase name/);
  });
});

describe('equivalent mutants', () => {
  const survivor = { file: 'src/core/money.ts', line: 12, mutator: 'ArithmeticOperator' };

  it('a survivor that is not on the list fails the report', () => {
    const i = good();
    i.survivors = [survivor];
    expect(buildReport(i).failures).toEqual(['surviving mutant src/core/money.ts:12 ArithmeticOperator is not in reports/equivalent-mutants.json']);
  });

  it('a listed survivor passes and the report shows why it is equivalent', () => {
    const i = good();
    i.survivors = [survivor];
    i.equivalent = [{ ...survivor, reason: 'same result' }];
    const r = buildReport(i);
    expect(r.failures).toEqual([]);
    expect(r.markdown).toContain('- src/core/money.ts:12 ArithmeticOperator (equivalent: same result)');
  });

  it('the same line with another mutator is a different survivor', () => {
    const i = good();
    i.survivors = [{ ...survivor, mutator: 'EqualityOperator' }];
    i.equivalent = [{ ...survivor, reason: 'same result' }];
    expect(buildReport(i).failures).toHaveLength(1);
  });

  it('a listed entry that no longer survives is shown as stale, not failed', () => {
    const i = good();
    i.equivalent = [{ ...survivor, reason: 'same result' }];
    const r = buildReport(i);
    expect(r.failures).toEqual([]);
    expect(r.markdown).toContain('## Stale equivalent-mutant entries\n- src/core/money.ts:12 ArithmeticOperator');
  });

  it('readEquivalent: no file is an empty list, a malformed file is refused', () => {
    const dir = mkdtempSync(join(tmpdir(), 'equivalent-'));
    expect(readEquivalent(join(dir, 'absent.json'))).toEqual([]);
    for (const bad of [{}, [{ file: 'x', line: '1', mutator: 'm', reason: 'r' }], [{ file: 'x', line: 1, mutator: 'm', reason: ' ' }], [null]]) {
      writeFileSync(join(dir, 'e.json'), JSON.stringify(bad));
      expect(() => readEquivalent(join(dir, 'e.json'))).toThrow(/expected a list of \{file, line, mutator, reason\}/);
    }
  });

  it('the checked-in list is well formed', () => {
    expect(readEquivalent().length).toBeGreaterThan(0);
  });
});
