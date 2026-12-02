import bcrypt from 'bcrypt';

const COST = 12;
const MIN_LENGTH = 8;
const MAX_BYTES = 72; // all bcrypt ever reads of a password

/**
 * Python's DUMMY_PASSWORD_HASH: a real cost-12 hash of a random password that was thrown away. An unknown email is
 * checked against it, so it costs one bcrypt run like a real account (NEX-54). Its cost must equal COST.
 */
export const DUMMY_PASSWORD_HASH = '$2b$12$F0XlrDdoK9SQYcDP6E319uxuH16F3iYnuCoaHIQjrMk/W1FVQsLE.';

/** A new password bcrypt could not store in full; answered 422 with this message, as FastAPI does. */
export class PasswordTooLongError extends Error {
  constructor(bytes: number) {
    super(
      `Password is too long: it is ${bytes} bytes and the limit is ${MAX_BYTES} bytes ` +
        '(accented and non-Latin characters count as more than one).',
    );
    this.name = 'PasswordTooLongError';
  }
}

export async function hashPassword(plain: string): Promise<string> {
  if (plain.includes('\0')) throw new RangeError('Password must not contain a NUL character');
  if (plain.length < MIN_LENGTH) throw new RangeError(`Password must be at least ${MIN_LENGTH} characters`);
  const bytes = Buffer.byteLength(plain, 'utf8');
  if (bytes > MAX_BYTES) throw new PasswordTooLongError(bytes);
  return bcrypt.hash(plain, COST);
}

/**
 * Python's verify_password: only the first 72 bytes count, as bcrypt itself reads them, so every check is one
 * fixed-cost run. A NUL never verifies: the native library would stop reading at it.
 */
export async function verifyPassword(plain: string, hash: string): Promise<boolean> {
  const ok = await bcrypt.compare(Buffer.from(plain, 'utf8').subarray(0, MAX_BYTES), hash);
  return ok && !plain.includes('\0');
}
