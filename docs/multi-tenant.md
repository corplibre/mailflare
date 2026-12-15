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
| Rate limits | Each limiter key carries the tenant id, so budgets are per tenant |

The deployment binds no `DB`, `BUCKET` or `EMAIL`, so code running without a tenant fails instead of reaching shared data. A tenant's env holds only the values listed in `src/lib/tenancy/index.ts`.

## Deploy

Needs a Workers Paid plan account. Set `CLOUDFLARE_ACCOUNT_ID` so Wrangler cannot pick the wrong account.

1. `cp wrangler.tenant.jsonc.example wrangler.tenant.jsonc` and set `OPERATOR_HOST`.
2. Create the resources, and put the `database_id` the first command prints under `d1_databases` in the file:
   ```
   npx wrangler d1 create mailflare-control
   npx wrangler r2 bucket create mailflare-tenants
   for q in inbound inbound-dlq outbound agent; do npx wrangler queues create mailflare-tenants-$q; done
   ```
3. `node scripts/deploy-tenants.mjs` (it applies the control database migrations and refuses code that is not committed and pushed; see Source offer).
4. `npx wrangler secret put OPERATOR_TOKEN -c wrangler.tenant.jsonc` (32 characters or more).
5. Route the operator host and each tenant host to the Worker.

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
| `GET /tenants/:id/database`, `/files`, `/files/<key>` | Export (see below) |

`settings` takes the sign-in settings (`OIDC_ORGANIZATION`, `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `OIDC_AUDIENCE`, `OIDC_JMAP_AUDIENCE`, `OIDC_ALLOWED_CLIENTS`; see Single sign-on) and `PROVISION_ADMIN_TOKEN`, plus three limits:

- `DAILY_RECIPIENT_LIMIT`: recipients per UTC day through Cloudflare Email Sending (default `500`). Mail sent with the tenant's own Resend or SES key is not counted.
- `STORAGE_LIMIT_MB`: files and database together (default `10240`). A full tenant gets `507` on uploads and its inbound mail is rejected as "Mailbox full". `GET /tenants` reports `storageBytes`.
- `SHARED_AI`: `"true"` lets the tenant use the operator's Workers AI (off by default).

A change reaches every isolate within 15 seconds.

The storage total grows with each write and is recomputed from a scan about hourly (every five minutes when the tenant is near its limit), so deleted files free room after the next scan. Parts of unfinished uploads count at once and stop counting after 7 days, when R2 discards them. Mail already accepted (including by Resend or SES) and queued jobs are always stored, so these and database growth can take a tenant past its limit.

## Single sign-on

Tenants sign in with OpenID Connect at one identity provider (Logto) by default. Accounts stay local: an administrator creates the account in the tenant, and the provider only proves who is signing in. No account is ever created by signing in, and password and passkey sign-in keep working.

### Design

- **One issuer.** The platform sets `OIDC_ISSUER`, `OIDC_CLIENT_ID` (wrangler `vars`) and `OIDC_CLIENT_SECRET` (secret). A tenant inherits nothing until the operator sets its `OIDC_ORGANIZATION`, and on the shared issuer a tenant without it has no OIDC at all.
- **Organization.** The ID token (or userinfo) must list the tenant's organization in `organizations`. This applies to browser sign-in, device enrolment and the first use of a JMAP token.
- **Audience.** A JMAP access token must be issued for the tenant's own API resource, `https://<tenant host>/jmap` unless `OIDC_JMAP_AUDIENCE` says otherwise. Opaque tokens are refused.
- **Client.** One confidential web application can serve every tenant (register each tenant's redirect URI), or a tenant can have its own with `OIDC_CLIENT_ID` and `OIDC_CLIENT_SECRET`.
- **Account binding.** A verified e-mail equal to the account's address binds the provider's `(issuer, sub)` once, in the tenant's own database. After that the subject decides.
- **Cookies** are host-only, so a session never crosses tenants.

A separate issuer per tenant was considered and is not the default: it adds a provider to run for each tenant and gains no isolation that the checks above and the per-tenant database do not give. A customer who wants their own directory can be federated inside the shared provider (enterprise SSO). If a tenant has to leave, set its `OIDC_ISSUER`, `OIDC_CLIENT_ID` and `OIDC_CLIENT_SECRET`; the platform's secret is never sent to another issuer, and accounts bind again by e-mail under the new one.

### Set up a tenant

1. In Logto: create the organization and add the tenant's people. Each needs a primary e-mail equal to their address in Mailflare.
2. In the web application: add `https://<tenant host>/api/auth/oidc/callback` as a redirect URI.
3. For mail apps: create the API resource `https://<tenant host>/jmap`.
4. `PATCH /tenants/:id` with `{"settings":{"OIDC_ORGANIZATION":"<organization id>"}}`. `settings` replaces all of the tenant's settings, so send the others too.

The sign-in page then shows "Sign in with single sign-on".

### Limits

- A mail app's token works only once the account is bound, by one browser sign-in or device enrolment: Logto's userinfo does not accept a token issued for an API resource.
- Removing someone from the organization stops new browser sign-ins, not existing sessions, device keys or JMAP tokens of a bound account. To cut access, disable the account in Mailflare.
- Accounts that require a second factor cannot use single sign-on, provider tokens or device enrolment.
- A binding cannot be reset yet: if a person is recreated at the provider (new `sub`), they use their password.
- Logto users and organizations are managed by hand; there is no SCIM.

## Suspension

A suspended tenant's hosts answer `503` and its scheduled jobs do not run. New inbound mail is refused with a temporary error. Work already queued is sent back to the queue every hour until the tenant is active again, so it is not lost, and queued outbound mail goes out on resumption.

A suspension longer than the queues keep a message (Cloudflare's retention) has not been tested.

## Forwarding

Forwarded mail goes through Email Routing, so it is not counted in `DAILY_RECIPIENT_LIMIT`, and destination addresses must be verified by the operator. Cloudflare verifies them per account, so an address verified for one tenant is accepted for all.

## Export

```
OPERATOR_URL=https://<operator host> OPERATOR_TOKEN=… node scripts/tenant-export.mjs <tenant id> <empty directory>
```

It saves `database.json` (every table, in the format of the app's backup restore) and every file under `files/`. The copy holds password and API key hashes and sessions, so protect it accordingly. It works for suspended tenants. The copy of the database left in the bucket is deleted by the next storage scan after an hour.

## Import

```
OPERATOR_URL=https://<operator host> OPERATOR_TOKEN=… node scripts/tenant-import.mjs <tenant id> <export directory>
```

The target must be suspended and hold every mail domain the export names. The files are copied, then the database is **replaced**. A file or a database over the Workers request size limit (100 MB on most plans) cannot be imported this way, and a very large database may exceed the Worker's memory. `database.json` can also be restored into a single-tenant install under **Backups**; copy `files/` into its bucket yourself. Cloudflare also keeps point-in-time history of each Durable Object database; no operator command for it exists yet.

## Source offer (AGPL-3.0)

Tenants use a modified version over a network, so section 13 requires offering them its source. `/source` states the licence and links to the deployed commit, and the sign-in, app, booking and shared-file pages link to it. This repository must stay public, and every deployed commit must be pushed to it. The licence covers the code, not the Mailflare name or logo.

## Licences

A tenant needs no licence key: every licensed feature (more accounts with no seat limit, shared mailboxes, forwarding, custom branding) is on, and licence activation is closed. This is the operator's decision for this deployment only (2026-12-15), made under the AGPL-3.0. A single-tenant install (`worker.ts`) has the same features open (decided 2026-12-15, after the tenant build); only the licence screens and activation remain.

## Not covered

- Backup and restore are closed to tenants; the operator exports and imports.
- Scheduled jobs and storage scans run tenant by tenant in one invocation; watch this as the number of tenants grows.
- A request already in flight on another isolate can recreate an empty database for a just-deleted tenant. Tenant ids are never reused.

## Check a real deployment

```
OPERATOR_URL=https://<operator host> OPERATOR_TOKEN=… node scripts/tenant-smoke.mjs <test tenant host> <test mail domain>
```

It creates a throwaway tenant on a host and domain already routed to the Worker, checks sign-in, the source offer, the export and suspension, and deletes it. Mail delivery needs DNS and Email Routing and is checked by hand: send to `admin@<test mail domain>` and reply from it, with `--keep` so the tenant stays.

## Test

```
cp wrangler.tenant.jsonc.example wrangler.tenant.jsonc   # set OPERATOR_HOST to operator.localhost
MAILFLARE_WRANGLER_CONFIG=wrangler.tenant.jsonc npm run build
node scripts/tenant-e2e.mjs

npm run build                        # the single-tenant worker
node scripts/single-tenant-gate-e2e.mjs   # its licence checks still apply
```
