// Phase names become file paths (test/contract/<phase>, reports/<phase>.md): keep them to one plain segment.
export function assertPhase(phase: string): void {
  if (!/^[\w.-]+$/.test(phase) || phase.includes('..')) throw new Error(`invalid phase name "${phase}"`);
}
