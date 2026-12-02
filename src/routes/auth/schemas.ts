import { z } from 'zod';
import { pydanticParams } from '../../core/http-errors.js';

// Pydantic's min_length counts characters (code points); Zod's .min() counts UTF-16 units, where an emoji is two
const minChars = (n: number) =>
  z.string().refine((s) => [...s].length >= n, {
    message: `String should have at least ${n} characters`,
    params: pydanticParams('string_too_short', { min_length: n }),
  });

// A1: trimmed and lower-cased before the lookup. Pydantic's EmailStr also refuses special-use domains (.test,
// .local); that is not copied, so local accounts such as owner@example.test can sign in.
// At most 254 characters (the RFC limit), refused as email-validator refuses a long address.
const email = z
  .string()
  .transform((s) => s.trim().toLowerCase())
  .refine((s) => s.length <= 254, {
    message: 'value is not a valid email address: The email address is too long.',
    params: pydanticParams('value_error', { reason: 'The email address is too long.' }),
  })
  .pipe(z.email());

// bcrypt cannot hash a NUL byte (hashPassword throws RangeError, which would be a 500)
const newPassword = minChars(8).refine((s) => !s.includes('\0'), {
  message: 'Value error, password must not contain NUL characters',
  params: pydanticParams('value_error'),
});

/** Python's LoginRequest. */
export const loginBody = z.object({ email, password: z.string() });

/** Python's ChangePasswordRequest. */
export const changePasswordBody = z.object({ current_password: z.string(), new_password: newPassword });

/** Python's UserOut. */
export const userOut = (u: { id: string; email: string; name: string; role: string; isActive: boolean }) => ({
  id: u.id,
  email: u.email,
  name: u.name,
  role: u.role,
  is_active: u.isActive,
});
