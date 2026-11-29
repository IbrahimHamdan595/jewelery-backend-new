import { describe, expect, it } from 'vitest';
import { buildReport, mutationSplit, type MetricsInput } from '../../tools/metrics/report.js';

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
