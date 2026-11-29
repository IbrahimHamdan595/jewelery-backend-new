import bcrypt from 'bcrypt';

const MIN_LENGTH = 8;
const MAX_BYTES = 72; // bcrypt silently truncates beyond this

export class PasswordTooLongError extends Error {
  constructor() {
    super(`Password must be at most ${MAX_BYTES} bytes in UTF-8`);
    this.name = 'PasswordTooLongError';
  }
}

export async function hashPassword(plain: string): Promise<string> {
  if (plain.includes('\0')) throw new RangeError('Password must not contain a NUL character');
  if (plain.length < MIN_LENGTH) throw new RangeError(`Password must be at least ${MIN_LENGTH} characters`);
  if (Buffer.byteLength(plain, 'utf8') > MAX_BYTES) throw new PasswordTooLongError();
  return bcrypt.hash(plain, 12);
}
