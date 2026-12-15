// Checks a deployed multi-tenant Worker with a throwaway tenant. See docs/multi-tenant.md.
//
//   OPERATOR_URL=https://operator.example.com OPERATOR_TOKEN=… node scripts/tenant-smoke.mjs <tenant host> <mail domain> [--keep]
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";

const [host, domain, keep] = process.argv.slice(2);
const { OPERATOR_URL, OPERATOR_TOKEN } = process.env;
if (!host || !domain || !OPERATOR_URL || !OPERATOR_TOKEN) throw new Error("Usage: OPERATOR_URL=… OPERATOR_TOKEN=… node scripts/tenant-smoke.mjs <tenant host> <mail domain> [--keep]");

const origin = `https://${host}`;
const email = `admin@${domain}`;
const password = randomBytes(18).toString("base64url");
const operator = (path, method = "GET", body) =>
	fetch(new URL(path, OPERATOR_URL), { method, redirect: "error", headers: { authorization: `Bearer ${OPERATOR_TOKEN}`, "content-type": "application/json" }, body: body && JSON.stringify(body) });
const tenant = (path, init = {}) => fetch(new URL(path, origin), { redirect: "manual", ...init, headers: { origin, ...init.headers } });
const step = (name) => console.log(`ok   ${name}`);
/** Control-database changes reach every isolate within 15 seconds. */
const settle = () => new Promise((done) => setTimeout(done, 20_000));

const created = await operator("/tenants", "POST", { host, name: "Smoke test", domains: [domain], adminEmail: email, adminPassword: password });
assert.equal(created.status, 201, await created.clone().text());
const { id } = await created.json();
step(`tenant ${id} created`);
try {
	await settle();
	const login = await tenant("/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password }) });
	assert.equal(login.status, 200, await login.clone().text());
	const cookie = login.headers.getSetCookie().map((value) => value.split(";")[0]).join("; ");
	step("the administrator signs in");

	const mailboxes = await tenant("/api/mailboxes", { headers: { cookie } });
	assert.ok((await mailboxes.text()).includes(domain));
	step("the mailbox exists");

	assert.match(await (await tenant("/source")).text(), /github\.com\/corplibre\/mailflare\/tree\/[0-9a-f]{40}/);
	step("the source offer names the deployed commit");

	assert.equal((await tenant("/api/backups", { headers: { cookie } })).status, 403);
	step("operator-owned routes are closed");

	const database = await operator(`/tenants/${id}/database`);
	assert.equal(database.status, 200, await database.clone().text());
	assert.ok((await database.text()).includes(email));
	step("the export holds the database");

	if (keep === "--keep") {
		console.log(`Kept. Sign in at ${origin} as ${email} with password ${password}; delete with PATCH status=suspended, then DELETE /tenants/${id}.`);
	} else {
		assert.equal((await operator(`/tenants/${id}`, "PATCH", { status: "suspended" })).status, 200);
		await settle();
		assert.equal((await tenant("/api/auth/me", { headers: { cookie } })).status, 503);
		step("suspension closes the tenant");
	}
} finally {
	if (keep !== "--keep") {
		await operator(`/tenants/${id}`, "PATCH", { status: "suspended" });
		assert.equal((await operator(`/tenants/${id}`, "DELETE")).status, 200);
		step("tenant deleted");
	}
}
