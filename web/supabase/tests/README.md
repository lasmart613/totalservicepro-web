# SQL proofs

Throwaway local Postgres only. Never point these at a live database.

```
createdb fax_phone_ok_grant_proof
psql "postgresql:///fax_phone_ok_grant_proof" -v ON_ERROR_STOP=1 \
  -f web/supabase/tests/20261216_fax_phone_ok_grant.sql
dropdb fax_phone_ok_grant_proof
```

That proof applies `000930`, `000976`, and `000979`, then `000983`. It does not use `000980`–`000982`. Other proofs in this directory use the same `createdb` / `psql` / `dropdb` shape; the command is in each file's header.
