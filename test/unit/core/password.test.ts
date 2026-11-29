import { expect, test } from 'vitest';
import { hashPassword, PasswordTooLongError } from '../../../src/core/password.js';

test('hash is bcrypt $2b$ cost 12', async () => {
  expect(await hashPassword('secret')).toMatch(/^\$2b\$12\$/);
});

test('72-byte limit counts UTF-8 bytes', async () => {
  await expect(hashPassword('a'.repeat(72))).resolves.toMatch(/^\$2b\$12\$/);
  await expect(hashPassword('é'.repeat(36))).resolves.toMatch(/^\$2b\$12\$/); // exactly 72 bytes
  await expect(hashPassword('é'.repeat(36) + 'a')).rejects.toBeInstanceOf(PasswordTooLongError); // 73 bytes
  await expect(hashPassword('é'.repeat(37))).rejects.toBeInstanceOf(PasswordTooLongError);
});
