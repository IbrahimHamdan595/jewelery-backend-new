import { afterAll, beforeAll, expect, it } from 'vitest';
import { newId } from '../../../src/core/ids.js';
import { users } from '../../../src/db/schema.js';
import { harness, type Harness } from '../../helpers/app.js';

let h: Harness;
beforeAll(async () => {
  h = await harness();
});
afterAll(() => h.close());

const insert = (email: string) =>
  h.db.insert(users).values({ id: newId(), email, name: 'N', passwordHash: 'x', role: 'CASHIER', isActive: true, tokenVersion: 0 });

it("the CHECK refuses 'Sara@x.com' and ' sara@x.com' with 23514", async () => {
  for (const email of ['Sara@x.com', ' sara@x.com']) {
    await expect(insert(email)).rejects.toMatchObject({ cause: { code: '23514', constraint: 'users_email_lower' } });
  }
});

it("it accepts 'sara@x.com'", async () => {
  await expect(insert('sara@x.com')).resolves.toBeDefined();
});
