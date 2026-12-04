const pick = (e: unknown): { code?: unknown; constraint?: unknown } | null => (e !== null && typeof e === 'object' ? e : null);

/** SQLSTATE and constraint of a Postgres error, read from the error or its `cause` (Drizzle wraps driver errors). */
export function pgError(e: unknown): { code: string; constraint: string | undefined } | null {
  for (const x of [pick(e), pick((e as { cause?: unknown } | null)?.cause)]) {
    if (typeof x?.code === 'string' && x.code.length === 5) {
      return { code: x.code, constraint: typeof x.constraint === 'string' ? x.constraint : undefined };
    }
  }
  return null;
}
