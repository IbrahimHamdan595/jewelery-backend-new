import { z } from 'zod';
import { emailField, passwordField } from '../../core/fields.js';

/** Python's LoginRequest. */
export const loginBody = z.object({ email: emailField, password: z.string() });

/** Python's ChangePasswordRequest. */
export const changePasswordBody = z.object({ current_password: z.string(), new_password: passwordField });

/** Python's UserOut. */
export const userOut = (u: { id: string; email: string; name: string; role: string; isActive: boolean }) => ({
  id: u.id,
  email: u.email,
  name: u.name,
  role: u.role,
  is_active: u.isActive,
});
