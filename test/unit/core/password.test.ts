import bcrypt from 'bcrypt';
import { expect, test } from 'vitest';
import { DUMMY_PASSWORD_HASH, hashPassword, PasswordTooLongError, verifyPassword } from '../../../src/core/password.js';

test('hash is bcrypt $2b$ cost 12', async () => {
  expect(await hashPassword('secret-pw')).toMatch(/^\$2b\$12\$/);
});

test("the too-long error gives Python's message with the byte count, and carries its name", async () => {
  const err = await hashPassword('a'.repeat(73)).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(PasswordTooLongError);
  expect((err as Error).message).toBe(
    'Password is too long: it is 73 bytes and the limit is 72 bytes (accented and non-Latin characters count as more than one).',
  );
  expect((err as Error).name).toBe('PasswordTooLongError');
  await expect(hashPassword('é'.repeat(37))).rejects.toThrow('it is 74 bytes');
});

test('72-byte limit counts UTF-8 bytes', async () => {
  await expect(hashPassword('a'.repeat(72))).resolves.toMatch(/^\$2b\$12\$/);
  await expect(hashPassword('é'.repeat(36))).resolves.toMatch(/^\$2b\$12\$/); // exactly 72 bytes
  await expect(hashPassword('é'.repeat(36) + 'a')).rejects.toBeInstanceOf(PasswordTooLongError); // 73 bytes
  await expect(hashPassword('é'.repeat(37))).rejects.toBeInstanceOf(PasswordTooLongError);
});

test('rejects a NUL character and passwords shorter than 8', async () => {
  await expect(hashPassword('abcd\0efgh')).rejects.toThrow('Password must not contain a NUL character');
  await expect(hashPassword('1234567')).rejects.toThrow('Password must be at least 8 characters');
  await expect(hashPassword('12345678')).resolves.toMatch(/^\$2b\$12\$/);
});

test('verifyPassword: the right password and nothing else', async () => {
  const h = await hashPassword('correct-horse-1');
  expect(await verifyPassword('correct-horse-1', h)).toBe(true);
  expect(await verifyPassword('correct-horse-2', h)).toBe(false);
  expect(await verifyPassword('', h)).toBe(false);
});

test('verifyPassword reads only the first 72 bytes, as bcrypt does', async () => {
  const h = await hashPassword('a'.repeat(72));
  expect(await verifyPassword('a'.repeat(72) + 'anything', h)).toBe(true);
  expect(await verifyPassword('a'.repeat(71), h)).toBe(false);
});

test('a NUL never verifies, even where bcrypt would stop reading at it', async () => {
  const h = await hashPassword('correct-horse-1');
  expect(await verifyPassword('correct-horse-1\0tail', h)).toBe(false);
});

test('the dummy hash is a real hash of the same cost, and matches nothing ordinary', async () => {
  expect(DUMMY_PASSWORD_HASH.slice(0, 7)).toBe((await hashPassword('whatever-1')).slice(0, 7));
  expect(DUMMY_PASSWORD_HASH).toMatch(/^\$2b\$12\$[./A-Za-z0-9]{53}$/);
  expect(bcrypt.getRounds(DUMMY_PASSWORD_HASH)).toBe(12);
  expect(await verifyPassword('', DUMMY_PASSWORD_HASH)).toBe(false);
});
