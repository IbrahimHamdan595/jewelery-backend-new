import { DrizzleQueryError } from 'drizzle-orm';
import { stdSerializers } from 'pino';

/**
 * Pino's `err` serializer, except for Drizzle's query error: its message, stack and `params` field all carry the bound
 * values (password hashes, emails). Those are dropped; the query text and the cause (the driver's error) are kept.
 */
export function errSerializer(err: Error): ReturnType<typeof stdSerializers.err> {
  if (!(err instanceof DrizzleQueryError)) return stdSerializers.err(err);
  const clean = new Error(`Failed query: ${err.query}`, { cause: err.cause });
  clean.name = err.name;
  // the stack's first lines repeat the message; keep only its frames
  clean.stack = [`${clean.name}: ${clean.message}`, ...(err.stack ?? '').split('\n').filter((l) => /^\s+at /.test(l))].join('\n');
  return stdSerializers.err(Object.assign(clean, { query: err.query }));
}
