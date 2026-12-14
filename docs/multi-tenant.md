# Multi-tenant deployment (Cloudflare)

One Worker serves many tenants, told apart by hostname. It is a separate deployment from a normal install, which is unchanged.

The design is adapted from [0xBEEBAD/mailflare](https://github.com/0xBEEBAD/mailflare) (AGPL-3.0).

## What separates tenants

| Data | Boundary |
| --- | --- |
| Database (accounts, mail, settings, audit logs) | One SQLite Durable Object per tenant |
| Files | `t/<tenant id>/` prefix in one R2 bucket |
| Realtime, queues | Object names and messages carry the tenant id |
| Mail domains | Assigned by the operator; a domain belongs to one tenant |
| Sending through Cloudflare | Refused unless the sender's domain is assigned to the tenant |

The deployment binds no `DB`, `BUCKET` or `EMAIL`, so code running without a tenant fails instead of reaching shared data. A tenant's env holds only the values listed in `src/lib/tenancy/index.ts`.

## Deploy

1. `cp wrangler.tenant.jsonc.example wrangler.tenant.jsonc` and set `OPERATOR_HOST`.
2. Create the D1 database `mailflare-control`, the R2 bucket `mailflare-tenants` and the queues named in the file.
3. `npx wrangler d1 migrations apply CONTROL --remote -c wrangler.tenant.jsonc`
4. `MAILFLARE_WRANGLER_CONFIG=wrangler.tenant.jsonc npm run build && npx wrangler deploy`
5. `npx wrangler secret put OPERATOR_TOKEN -c wrangler.tenant.jsonc` (32 characters or more).
6. Route the operator host and each tenant host to the Worker.

## Add a tenant

```
curl https://<operator host>/tenants -H "Authorization: Bearer $OPERATOR_TOKEN" -H 'Content-Type: application/json' \
  -d '{"host":"mail.customer.example","name":"Customer","domains":["customer.example"],"adminEmail":"admin@customer.example","adminPassword":"…"}'
```

The administrator, its domain and mailbox are created on the tenant's first request. Tenants have no Cloudflare API token, so the operator sets up each domain's DNS, Email Routing (to this Worker) and Email Sending.

| Request | Effect |
| --- | --- |
| `GET /tenants` | List tenants |
| `PATCH /tenants/:id` | `name`, `status` (`active` or `suspended`), `domains`, `settings` |
| `DELETE /tenants/:id` | Delete a suspended tenant's database and files |

`settings` takes `OIDC_ISSUER`, `OIDC_AUDIENCE`, `OIDC_JMAP_AUDIENCE`, `OIDC_ALLOWED_CLIENTS` and `PROVISION_ADMIN_TOKEN`. A change reaches every isolate within 15 seconds.

## Licences

Licensing works as on a normal install and is per tenant: each tenant activates its own key under **Admin → Licences**. Without one a tenant has one account.

## Not covered

- Backup and restore are closed to tenants. There is no per-tenant export yet.
- No per-tenant limits on storage, sending or AI use. The AI binding and rate limiters are shared.
- Scheduled jobs run tenant by tenant in one invocation; watch this as the number of tenants grows.
- A request already in flight on another isolate can recreate an empty database for a just-deleted tenant. Tenant ids are never reused.

## Test

```
cp wrangler.tenant.jsonc.example wrangler.tenant.jsonc   # set OPERATOR_HOST to operator.localhost
MAILFLARE_WRANGLER_CONFIG=wrangler.tenant.jsonc npm run build
node scripts/tenant-e2e.mjs
```
