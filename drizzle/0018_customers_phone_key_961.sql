-- phoneKey (src/core/customers.ts) folds +961 / 00961 into the local form: 7 digits take a 0 (03 123 999), 8 stay as they are (71 555 001). The saved keys follow.
UPDATE "customers" SET "phone_key" = regexp_replace(regexp_replace("phone_key", '^(00)?961([0-9]{7})$', '0\2'), '^(00)?961([0-9]{8})$', '\2') WHERE "phone_key" ~ '^(00)?961[0-9]{7,8}$';
