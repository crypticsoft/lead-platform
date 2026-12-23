# Set up a tenant (the conductor)

A tenant is two things: entries in the YAML config, and rows you add with SQL. Do both, then let the readiness board say
whether it worked. There is no sign-up and no provisioning command.

## Before you start

- Ask for: the business name, the owner's name (and Telegram user id, if they approve from chat), service area ZIPs,
  timezone, and where leads should be delivered.
- The database is Postgres (Supabase included). `pglite://./dir` is the local, nothing-to-install option. SQLite is not
  supported.

## 1. Config

Make a tenant id (`uuidgen | tr A-Z a-z`). In `lead-platform.yaml` add, using `examples/` as the pattern:

- `database.url: ${DATABASE_URL}`
- a source under `sources`, with `tenant: <id>`, a `campaign` and an `auth` key read from the environment
- `destinations` and `routes`, unless the tenant shares existing ones
- only if used: `messaging.numbers` and `engagement.tenants.<id>`, `booking.calendars.<name>.tenant`

Source and destination names are shared by every tenant in the file, so prefix them (`acme-website`).
The person puts secrets in the environment themselves. Never ask for one in chat.

Run `lead-platform-engine check --config lead-platform.yaml`, then `serve`. Starting creates the tables and a `tenants`
row for each id in `sources`. Restart after every config change.

## 2. SQL

Write this out filled in, show it, and have the person run it (Supabase SQL editor, or `psql "$DATABASE_URL"`). Run it
yourself only if they ask. Connect as the database owner (`postgres` on Supabase). Both statements are safe to repeat.
Double any `'` inside a name.

```sql
UPDATE tenants SET name = 'BUSINESS NAME' WHERE id = 'TENANT_ID';

INSERT INTO members (tenant_id, role, chat_identities)
SELECT 'TENANT_ID', 'owner', '{"name": "OWNER NAME"}'::jsonb   -- add "telegram": "USER_ID" to approve from chat
WHERE NOT EXISTS (SELECT 1 FROM members WHERE tenant_id = 'TENANT_ID' AND role = 'owner');
```

Check it (expect one row, with the business name):

```sql
SELECT t.name, m.role, m.chat_identities FROM tenants t JOIN members m ON m.tenant_id = t.id WHERE t.id = 'TENANT_ID';
```

A `pglite://` database has no console or `psql`. Use `supabase start` or any local Postgres for setup instead.

## 3. Turn the board green

1. Call `readiness.get` with the tenant id. Stop when `ready` is true.
2. Take the first step that is `red`, then the `unproven` ones. Each says `how`.
3. Carrier registration, ad-account access and anything that costs money are the person's to do: say what is needed and
   wait.
4. After each change call `readiness.get` again. A step counts only when the board says `green`.
5. A later campaign change is filed with `document.propose` and decided by a person.

Test leads must use the person's own phone and email, or addresses they name. Use a ZIP and service the campaign accepts, and
check that the answer's `route` is not `reject`: the source step turns green even for a rejected lead.

The admin and agent keys reach every tenant. Never give either one to a tenant.
