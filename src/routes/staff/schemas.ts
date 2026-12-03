import { z } from 'zod';
import { pydanticJson } from '../../core/datetime-out.js';
import { emailField, passwordField, textField } from '../../core/fields.js';

/** A1, A2: the email is trimmed and lower-cased, the password is 8+ characters. Unknown keys (role, token_version) are stripped. */
export const staffCreateBody = z.object({ email: emailField, name: textField, password: passwordField });

// null means "unchanged", as in Python's exclude_unset-free handling; is_active is a strict boolean
export const staffUpdateBody = z.object({
  name: textField.nullable().optional(),
  password: passwordField.nullable().optional(),
  is_active: z.boolean().nullable().optional(),
});
export type StaffUpdate = z.output<typeof staffUpdateBody>;

export const staffParams = z.object({ id: textField });

type StaffRow = { id: string; email: string; name: string; role: string; isActive: boolean; createdAt: string };

/** Python's StaffOut. */
export const staffOut = (u: StaffRow) => ({
  id: u.id,
  email: u.email,
  name: u.name,
  role: u.role,
  is_active: u.isActive,
  created_at: pydanticJson(u.createdAt),
});
