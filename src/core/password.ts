import bcrypt from 'bcrypt';

const MAX_BYTES = 72; // bcrypt silently truncates beyond this

export class PasswordTooLongError extends Error {
  constructor() {
    super(`Password must be at most ${MAX_BYTES} bytes in UTF-8`);
    this.name = 'PasswordTooLongError';
  }
}

export async function hashPassword(plain: string): Promise<string> {
  if (Buffer.byteLength(plain, 'utf8') > MAX_BYTES) throw new PasswordTooLongError();
  return bcrypt.hash(plain, 12);
}
