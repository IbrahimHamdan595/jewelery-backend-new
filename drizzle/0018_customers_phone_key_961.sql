-- phoneKey (src/core/customers.ts) now writes Lebanon's +961 / 00961 forms as 0 + the rest; the saved keys follow, or lookups miss them.
UPDATE "customers" SET "phone_key" = regexp_replace("phone_key", '^(00)?961([0-9]{7,})$', '0\2') WHERE "phone_key" ~ '^(00)?961[0-9]{7,}$';
