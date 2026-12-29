// End-to-end check that two tenants of one local multi-tenant deployment cannot reach each other.
//
//   cp wrangler.tenant.jsonc.example wrangler.tenant.jsonc
//   MAILFLARE_WRANGLER_CONFIG=wrangler.tenant.jsonc npm run build
//   node scripts/tenant-e2e.mjs
//
// Runs `wrangler dev` with throwaway local storage. Nothing is deployed and no remote binding is used.
import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { promisify } from "node:util";
import WebSocket from "ws";
import { startFakeIdp } from "./fake-idp.mjs";

const PORT = Number(process.env.TENANT_E2E_PORT ?? 8791);
const TOKEN = "local-operator-token-0123456789abcdef0123";
const state = mkdtempSync(join(tmpdir(), "tenant-e2e-"));
const built = "dist/server/wrangler.json";
const idp = await startFakeIdp({ port: PORT + 1, clientId: "platform-client", clientSecret: "platform-secret" });

// Workers AI has no local mode; the test does not use it.
const config = JSON.parse(readFileSync(built, "utf8"));
assert.equal(config.name, "mailflare-tenants", "Build with MAILFLARE_WRANGLER_CONFIG=wrangler.tenant.jsonc first");
delete config.ai;
for (const binding of config.send_email ?? []) delete binding.remote;
writeFileSync(built, JSON.stringify(config));

const migrated = spawnSync("pnpm", ["exec", "wrangler", "d1", "migrations", "apply", "CONTROL", "--local", "-c", "wrangler.tenant.jsonc", "--persist-to", state], { encoding: "utf8", env: { ...process.env, CI: "1" } });
assert.equal(migrated.status, 0, migrated.stderr);

const server = spawn("pnpm", ["exec", "wrangler", "dev", "-c", built, "--local", "--port", String(PORT), "--persist-to", state, "--var", `OPERATOR_TOKEN:${TOKEN}`, "--var", "OPERATOR_HOST:operator.localhost", "--var", "HELD_DELAY_SECONDS:3", "--var", `OIDC_ISSUER:${idp.issuer}`, "--var", "OIDC_CLIENT_ID:platform-client", "--var", "OIDC_CLIENT_SECRET:platform-secret"], { detached: true, stdio: ["ignore", "pipe", "pipe"] });
let log = "";
server.stdout.on("data", (chunk) => { log += chunk; });
server.stderr.on("data", (chunk) => { log += chunk; });

function call(host, path, { method = "GET", headers = {}, body, cookie, origin = true } = {}) {
	const payload = body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body);
	return new Promise((resolve, reject) => {
		const req = httpRequest({ host: "127.0.0.1", port: PORT, path, method, headers: {
			host,
			...(origin ? { origin: `http://${host}` } : {}),
			...(cookie ? { cookie } : {}),
			...(payload !== undefined ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } : {}),
			...headers,
		} }, (res) => {
			const chunks = [];
			res.on("data", (chunk) => chunks.push(chunk));
			res.on("end", () => {
				const text = Buffer.concat(chunks).toString();
				let json;
				try { json = JSON.parse(text); } catch { json = undefined; }
				resolve({ status: res.statusCode, headers: res.headers, text, json });
			});
		});
		req.setTimeout(60_000, () => req.destroy(new Error(`timeout ${method} ${path}`)));
		req.on("error", reject);
		req.end(payload);
	});
}

const operator = (path, options = {}) => call("operator.localhost", path, { ...options, headers: { authorization: `Bearer ${TOKEN}`, ...options.headers } });
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
let passed = 0;
async function check(name, run) {
	try {
		await run();
		passed += 1;
		console.log(`ok   ${name}`);
	} catch (error) {
		console.log(`FAIL ${name}\n     ${String(error.message).split("\n").join("\n     ")}`);
		process.exitCode = 1;
	}
}

const tenants = {};
async function createTenant(key) {
	const host = `${key}.tenants.localhost`;
	const domain = `${key}-mail.test`;
	const password = `Passw0rd-for-${key}-123`;
	const created = await operator("/tenants", { method: "POST", body: { host, name: `Tenant ${key}`, domains: [domain], adminEmail: `admin@${domain}`, adminPassword: password } });
	assert.equal(created.status, 201, created.text);
	const login = await call(host, "/api/auth/login", { method: "POST", body: { email: `admin@${domain}`, password } });
	assert.equal(login.status, 200, login.text);
	const cookie = login.headers["set-cookie"].map((value) => value.split(";")[0]).join("; ");
	tenants[key] = { id: created.json.id, host, domain, password, email: `admin@${domain}`, cookie };
}
const as = (tenant, path, options = {}) => call(tenant.host, path, { cookie: tenant.cookie, ...options });

const deliver = (to, subject) =>
	call("localhost", `/cdn-cgi/handler/email?from=${encodeURIComponent("sender@outside.test")}&to=${encodeURIComponent(to)}`, {
		method: "POST", origin: false, headers: { "content-type": "message/rfc822" },
		body: `From: sender@outside.test\r\nTo: ${to}\r\nSubject: ${subject}\r\nMessage-ID: <${subject}@outside.test>\r\nDate: ${new Date().toUTCString()}\r\n\r\nbody of ${subject}\r\n`,
	});

const inbox = async (tenant) => (await as(tenant, "/api/messages?direction=inbound")).json?.messages ?? [];
async function waitForSubject(tenant, subject) {
	for (let attempt = 0; attempt < 40; attempt += 1) {
		const found = (await inbox(tenant)).find((message) => message.subject === subject);
		if (found) return found;
		await sleep(500);
	}
	throw new Error(`"${subject}" never arrived`);
}

try {
	for (let attempt = 0; ; attempt += 1) {
		try { await call("localhost", "/"); break; } catch (error) {
			if (attempt > 120) throw new Error(`wrangler dev did not start:\n${log.slice(-3000)}`, { cause: error });
			await sleep(1000);
		}
	}
	await createTenant("a");
	await createTenant("b");
	const { a, b } = tenants;

	await check("the operator API needs its token and its host", async () => {
		assert.equal((await operator("/tenants", { headers: { authorization: "Bearer wrong" } })).status, 401);
		const fromTenant = await call(a.host, "/tenants", { headers: { authorization: `Bearer ${TOKEN}` } });
		assert.notEqual(fromTenant.status, 200);
		assert.ok(!fromTenant.text.includes(b.id));
	});

	await check("an unknown host serves nothing", async () => {
		assert.equal((await call("nobody.tenants.localhost", "/api/auth/me")).status, 404);
	});

	await check("each tenant sees only its own account, mailbox and domain", async () => {
		for (const [own, other] of [[a, b], [b, a]]) {
			const me = await as(own, "/api/auth/me");
			assert.equal(me.status, 200, me.text);
			for (const path of ["/api/mailboxes", "/api/domains"]) {
				const response = await as(own, path);
				assert.equal(response.status, 200, `${path} ${response.text}`);
				assert.ok(response.text.includes(own.domain), `${path} lacks its own domain`);
				assert.ok(!response.text.includes(other.domain), `${path} shows the other tenant`);
			}
		}
	});

	await check("a password or a session does not work on the other tenant", async () => {
		const login = await call(b.host, "/api/auth/login", { method: "POST", body: { email: a.email, password: a.password } });
		assert.equal(login.status, 401, login.text);
		const me = await call(b.host, "/api/auth/me", { cookie: a.cookie });
		assert.ok(me.status === 401 || me.json?.user == null, me.text);
		assert.ok(!me.text.includes(a.domain));
		const list = await call(b.host, "/api/mailboxes", { cookie: a.cookie });
		assert.notEqual(list.status, 200, list.text);
	});

	await check("a device key works for JMAP on its own tenant only", async () => {
		const signedIn = await call(a.host, "/api/auth/device", { method: "POST", origin: false, body: { email: a.email, password: a.password, deviceName: "e2e" } });
		assert.equal(signedIn.status, 200, signedIn.text);
		const key = signedIn.json.key ?? signedIn.json.token ?? signedIn.json.apiKey;
		assert.ok(key, `no key in ${signedIn.text}`);
		const headers = { authorization: `Bearer ${key}` };
		const own = await call(a.host, "/.well-known/jmap", { headers, origin: false });
		assert.equal(own.status, 200, own.text);
		assert.ok(own.text.includes(a.domain));
		// Asked twice, so a key this isolate has just verified is tried against the other tenant's database.
		for (let attempt = 0; attempt < 2; attempt += 1) {
			assert.equal((await call(b.host, "/.well-known/jmap", { headers, origin: false })).status, 401);
		}
	});

	await check("inbound mail reaches only the tenant that holds the domain", async () => {
		assert.equal((await deliver(a.email, "only-for-a")).status, 200);
		assert.equal((await deliver(b.email, "only-for-b")).status, 200);
		const forA = await waitForSubject(a, "only-for-a");
		await waitForSubject(b, "only-for-b");
		assert.ok(!(await inbox(b)).some((message) => message.subject === "only-for-a"));
		assert.ok(!(await inbox(a)).some((message) => message.subject === "only-for-b"));
		tenants.a.messageId = forA.id;
		const stolen = await as(b, `/api/messages/${forA.id}`);
		assert.notEqual(stolen.status, 200, stolen.text);
		assert.ok(!stolen.text.includes("body of only-for-a"));
	});

	await check("a tenant sends from its own domain through the outbound queue", async () => {
		const mailbox = (await as(a, "/api/mailboxes")).json.mailboxes[0];
		const sent = await as(a, "/api/send", { method: "POST", body: { from: a.email, to: ["someone@outside.test"], subject: "sent-by-a", text: "hello", mailboxId: mailbox.id } });
		assert.ok(sent.status < 300, `${sent.status} ${sent.text}`);
		let row;
		for (let attempt = 0; attempt < 40 && row?.status !== "sent"; attempt += 1) {
			await sleep(500);
			row = (await as(a, "/api/messages?direction=outbound")).json?.messages?.find((message) => message.subject === "sent-by-a");
		}
		assert.equal(row?.status, "sent", JSON.stringify(row ?? null));
		assert.ok(!(await as(b, "/api/messages?direction=outbound")).text.includes("sent-by-a"));
	});

	await check("the operator's daily recipient limit stops further sending", async () => {
		assert.equal((await operator(`/tenants/${a.id}`, { method: "PATCH", body: { settings: { DAILY_RECIPIENT_LIMIT: "1" } } })).status, 200);
		const mailbox = (await as(a, "/api/mailboxes")).json.mailboxes[0];
		const sent = await as(a, "/api/send", { method: "POST", body: { from: a.email, to: ["someone@outside.test"], subject: "over-limit", text: "hello", mailboxId: mailbox.id } });
		let row;
		for (let attempt = 0; attempt < 40 && !["sent", "failed"].includes(row?.status); attempt += 1) {
			await sleep(500);
			row = (await as(a, "/api/messages?direction=outbound")).json?.messages?.find((message) => message.subject === "over-limit");
		}
		assert.notEqual(row?.status, "sent", `${sent.status} ${sent.text}`);
	});

	await check("anyone can reach the source offer without signing in", async () => {
		const response = await call(a.host, "/source", { origin: false });
		assert.equal(response.status, 200);
		assert.match(response.text, /github\.com\/corplibre\/mailflare\/tree\/[0-9a-f]{40}/);
		assert.match(response.text, /Affero/);
	});

	await check("a tenant adds a user without a licence key, inside its own domains only", async () => {
		const password = "Passw0rd-for-second-user-1";
		const account = (domain) => as(a, "/api/accounts", { method: "POST", body: { username: "second", domainId: domain, password } });
		const domain = (await as(a, "/api/domains")).json.domains[0];
		const created = await account(domain.id);
		assert.ok(created.status < 300, `${created.status} ${created.text}`);
		const email = `second@${a.domain}`;
		const login = await call(a.host, "/api/auth/login", { method: "POST", body: { email, password } });
		assert.equal(login.status, 200, login.text);
		const cookie = login.headers["set-cookie"].map((value) => value.split(";")[0]).join("; ");
		assert.equal((await deliver(email, "for-the-second-user")).status, 200);
		let seen;
		for (let attempt = 0; attempt < 40 && !seen?.includes("for-the-second-user"); attempt += 1) {
			await sleep(500);
			seen = (await call(a.host, "/api/messages?direction=inbound", { cookie })).text;
		}
		assert.ok(seen.includes("for-the-second-user"), seen);
		assert.ok(!seen.includes("only-for-a"), "the second user reads the administrator's mail");
		assert.notEqual((await call(a.host, "/api/accounts", { cookie })).status, 200, "a user must not manage accounts");
		assert.notEqual((await call(b.host, "/api/auth/login", { method: "POST", body: { email, password } })).status, 200);
		assert.ok(!(await as(b, "/api/accounts")).text.includes(email));
		const shared = await as(a, "/api/mailboxes", { method: "POST", body: { type: "shared", localPart: "team", domainId: domain.id, displayName: "Team" } });
		assert.ok(shared.status < 300, `${shared.status} ${shared.text}`);
		const license = await as(a, "/api/licenses");
		assert.equal(license.json.license.plan, "team", license.text);
		assert.equal((await as(a, "/api/licenses/deactivate", { method: "POST" })).status, 403);
	});

	const cookieOf = (response) => (response.headers["set-cookie"] ?? []).map((value) => value.split(";")[0]).filter((value) => !value.endsWith("=")).join("; ");
	const browser = (host, path, cookie) => call(host, path, { cookie, origin: false });
	/** A whole sign-in at the provider as `claims`; `at` answers the callback on another tenant's host. */
	async function signIn(tenant, claims, { at = tenant, state } = {}) {
		const start = await browser(tenant.host, "/api/auth/oidc/login");
		assert.equal(start.status, 303, start.text);
		const answer = idp.authorize(start.headers.location, claims);
		const back = await browser(at.host, `/api/auth/oidc/callback?code=${answer.code}&state=${state ?? answer.state}`, cookieOf(start));
		assert.equal(back.status, 303, back.text);
		return { request: answer.request, location: back.headers.location.replace(/^https?:\/\/[^/]+/, ""), cookie: cookieOf(back) };
	}
	const person = (tenant, extra = {}) => ({ sub: `sub-${tenant.domain}`, email: tenant.email, email_verified: true, organizations: [`org-${tenant.host.split(".")[0]}`], ...extra });

	await check("single sign-on is off until the operator ties a tenant to an organization", async () => {
		assert.equal((await browser(a.host, "/api/auth/oidc/login")).status, 404);
		// Naming the shared issuer is not enough either: no token is taken without the organization.
		assert.equal((await operator(`/tenants/${a.id}`, { method: "PATCH", body: { settings: { OIDC_ISSUER: idp.issuer } } })).status, 200);
		await sleep(16_000);
		const early = await idp.sign({ sub: `sub-${a.domain}` }, `https://${a.host}/jmap`);
		idp.grant(early, { sub: `sub-${a.domain}`, email: a.email, email_verified: true });
		assert.equal((await call(a.host, "/.well-known/jmap", { origin: false, headers: { authorization: `Bearer ${early}` } })).status, 401);
		for (const [tenant, organization] of [[a, "org-a"], [b, "org-b"]]) {
			const updated = await operator(`/tenants/${tenant.id}`, { method: "PATCH", body: { settings: { OIDC_ORGANIZATION: organization, OIDC_AUDIENCE: "platform-client" } } });
			assert.equal(updated.status, 200, updated.text);
			assert.ok(!updated.text.includes(organization), "settings are echoed back");
		}
		await sleep(16_000);
		const start = await browser(a.host, "/api/auth/oidc/login");
		assert.equal(start.status, 303, start.text);
		const request = new URL(start.headers.location).searchParams;
		assert.equal(request.get("client_id"), "platform-client");
		assert.equal(request.get("redirect_uri"), `http://${a.host}/api/auth/oidc/callback`);
		assert.match(request.get("scope"), /urn:logto:scope:organizations/);
	});

	await check("a member signs in to the existing account of their tenant", async () => {
		const done = await signIn(a, person(a));
		assert.equal(done.location, "/inbox");
		const me = await browser(a.host, "/api/auth/me", done.cookie);
		assert.ok(me.text.includes(a.email), me.text);
		const onB = await browser(b.host, "/api/auth/me", done.cookie);
		assert.ok(!onB.text.includes(a.email), onB.text);
	});

	await check("the shared provider does not let one tenant's people into another", async () => {
		for (const [tenant, claims, options, reason] of [
			[b, person(a), {}, "organization"],
			[b, person(a, { organizations: ["org-b"] }), {}, "no_account"],
			[a, person(a, { sub: "stranger", organizations: ["org-b"] }), {}, "organization"],
			[a, person(a, { sub: "stranger", email_verified: false }), {}, "no_account"],
			[a, person(a, { sub: "someone-else" }), {}, "no_account"],
			[a, person(a), { state: "forged" }, "failed"],
			[a, person(a), { at: b }, "failed"],
		]) {
			const done = await signIn(tenant, claims, options);
			assert.equal(done.location, `/login?oidc_error=${reason}`);
			assert.ok(!done.cookie.includes("session"), done.cookie);
		}
	});

	await check("a JMAP token for one tenant's address is refused by the other", async () => {
		const jmap = async (tenant, token) => (await call(tenant.host, "/.well-known/jmap", { origin: false, headers: { authorization: `Bearer ${token}` } })).status;
		const forA = await idp.sign({ sub: `sub-${a.domain}` }, `https://${a.host}/jmap`);
		assert.equal(await jmap(a, forA), 200);
		assert.equal(await jmap(b, forA), 401);
		// Never linked and not a member: the first use of a token does not link it.
		const stranger = await idp.sign({ sub: "b-first-use" }, `https://${b.host}/jmap`);
		idp.grant(stranger, { sub: "b-first-use", email: b.email, email_verified: true, organizations: ["org-a"] });
		assert.equal(await jmap(b, stranger), 401);
		// An opaque token is never enough on a tenant.
		idp.grant("opaque-token-of-a-long-enough", person(a));
		assert.equal(await jmap(a, "opaque-token-of-a-long-enough"), 401);
	});

	await check("device enrolment takes members only", async () => {
		const enroll = async (claims) => (await call(a.host, "/api/provision/enroll", { method: "POST", origin: false, body: { idToken: await idp.sign(claims, "platform-client"), deviceRef: "device-1", deviceName: "Phone" } })).status;
		assert.equal(await enroll(person(a, { organizations: ["org-b"] })), 401);
		assert.ok([200, 201].includes(await enroll(person(a))));
	});

	await check("mail for a domain no tenant holds is rejected", async () => {
		const response = await deliver("someone@nobody.test", "for-nobody");
		assert.notEqual(response.status, 200, response.text);
	});

	await check("a tenant cannot add a domain it was not assigned", async () => {
		for (const hostname of [b.domain, "unassigned.test"]) {
			const response = await as(a, "/api/domains", { method: "POST", body: { hostname } });
			assert.ok(response.status >= 400, `${hostname}: ${response.status} ${response.text}`);
		}
		assert.ok(!(await as(a, "/api/domains")).text.includes("unassigned.test"));
	});

	await check("Drive items stay in their tenant and cannot be shared across", async () => {
		const folder = await as(a, "/api/drive/items", { method: "POST", body: { name: "a-secret-folder" } });
		assert.ok(folder.status < 300, folder.text);
		const id = folder.json.folder?.id ?? folder.json.item?.id ?? folder.json.id;
		assert.ok(id, folder.text);
		assert.ok(!(await as(b, "/api/drive/items")).text.includes("a-secret-folder"));
		assert.notEqual((await as(b, `/api/drive/items/${id}`)).status, 200);
		assert.equal((await as(a, `/api/drive/items/${id}/shares`, { method: "POST", body: { email: b.email, role: "view" } })).status, 404);
	});

	await check("operator-owned routes are closed to tenants", async () => {
		for (const path of ["/api/backups", "/api/%62ackups", "/API/backups", "//api/backups", "/api/admin/migrations", "/api/setup/status"]) {
			const response = await as(a, path);
			assert.notEqual(response.status, 200, `${path}: ${response.text.slice(0, 200)}`);
		}
	});

	await check("the realtime hub answers from the tenant's own database", async () => {
		const open = (tenant, cookie) => new WebSocket(`ws://127.0.0.1:${PORT}/api/realtime`, { headers: { host: tenant.host, origin: `http://${tenant.host}`, cookie } });
		await assert.rejects(new Promise((resolve, reject) => {
			const foreign = open(b, a.cookie);
			foreign.on("open", () => { foreign.close(); resolve(); });
			foreign.on("error", reject);
		}), /401/);
		const socket = open(a, a.cookie);
		const reply = await new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error("no reply")), 15_000);
			socket.on("open", () => socket.send(JSON.stringify({ type: "ping" })));
			socket.on("message", (data) => { clearTimeout(timer); resolve(String(data)); });
			socket.on("close", (code, reason) => { clearTimeout(timer); reject(new Error(`closed ${code} ${reason}`)); });
			socket.on("error", (error) => { clearTimeout(timer); reject(error); });
		});
		socket.close();
		assert.ok(reply.includes("revision"), reply);
	});

	await check("the scheduled jobs run for every tenant without failing", async () => {
		const before = log.length;
		const ran = await call("localhost", `/cdn-cgi/handler/scheduled?cron=${encodeURIComponent("0 2 * * *")}`, { origin: false });
		assert.equal(ran.status, 200, ran.text);
		await sleep(3000);
		const errors = log.slice(before).split("\n").filter((line) => /error|failed/i.test(line));
		assert.deepEqual(errors, []);
	});

	await check("a full workspace refuses uploads and mail, and the operator sees why", async () => {
		const settings = (value) => operator(`/tenants/${a.id}`, { method: "PATCH", body: { settings: value } });
		assert.equal((await settings({ STORAGE_LIMIT_MB: "0" })).status, 200);
		const upload = await as(a, "/api/drive/upload", { method: "POST", body: { name: "x.txt", size: 1, contentType: "text/plain" } });
		assert.equal(upload.status, 507, upload.text);
		assert.notEqual((await deliver(a.email, "too-full")).status, 200);
		assert.equal((await deliver(b.email, "b-still-has-room")).status, 200);
		const listed = (await operator("/tenants")).json.tenants.find((tenant) => tenant.id === a.id);
		assert.equal(listed.storageLimitBytes, 0);
		assert.ok(listed.storageBytes > 0, JSON.stringify(listed));
		assert.equal((await settings({})).status, 200);
		assert.equal((await deliver(a.email, "room-again")).status, 200);
		await waitForSubject(a, "room-again");
	});

	await check("the storage scan runs for every tenant", async () => {
		const before = log.length;
		assert.equal((await call("localhost", `/cdn-cgi/handler/scheduled?cron=${encodeURIComponent("*/5 * * * *")}`, { origin: false })).status, 200);
		await sleep(3000);
		assert.deepEqual(log.slice(before).split("\n").filter((line) => /error|failed/i.test(line)), []);
		for (const tenant of (await operator("/tenants")).json.tenants) assert.ok(tenant.storageBytes > 0, JSON.stringify(tenant));
	});

	await check("the parts of an unfinished upload count against the tenant that sent them", async () => {
		const usage = async (tenant) => (await operator("/tenants")).json.tenants.find((row) => row.id === tenant.id).storageBytes;
		const [beforeA, beforeB] = [await usage(a), await usage(b)];
		const size = 6 * 1024 * 1024;
		const started = await as(a, "/api/drive/upload", { method: "POST", body: { name: "big.bin", size, contentType: "application/octet-stream" } });
		assert.equal(started.status, 200, started.text);
		const part = "x".repeat(Math.min(started.json.partSize, size));
		const sent = await as(a, `/api/drive/upload/${started.json.id}?part=1`, { method: "PUT", body: part, headers: { "content-type": "application/octet-stream" } });
		assert.equal(sent.status, 200, sent.text);
		assert.ok((await usage(a)) - beforeA >= part.length, "the part was not counted");
		assert.equal(await usage(b), beforeB);
		assert.equal((await as(a, `/api/drive/upload/${started.json.id}`, { method: "DELETE" })).status, 200);
		assert.ok((await usage(a)) - beforeA < part.length, "an abandoned part is still counted");
	});

	await check("the operator can export one tenant, and only the operator", async () => {
		const fetchExport = (path, headers) => call("operator.localhost", `/tenants/${a.id}${path}`, { headers, origin: false });
		const bearer = { authorization: `Bearer ${TOKEN}` };
		assert.equal((await fetchExport("/database", {})).status, 401);
		assert.notEqual((await as(a, `/tenants/${a.id}/database`)).status, 200);
		const database = await fetchExport("/database", bearer);
		assert.equal(database.status, 200, database.text.slice(0, 300));
		assert.ok(database.text.includes("only-for-a"));
		assert.ok(!database.text.includes("only-for-b"));
		const files = await fetchExport("/files", bearer);
		assert.equal(files.status, 200, files.text);
		assert.ok(files.json.files.length > 0, files.text);
		const one = await fetchExport(`/files/${encodeURIComponent(files.json.files[0].key)}`, bearer);
		assert.equal(one.status, 200);
		assert.equal((await fetchExport(`/files/${encodeURIComponent(`../${b.id}/x`)}`, bearer)).status, 404);
	});

	const multipart = (fields) => {
		const boundary = "e2e-boundary";
		const body = Object.entries(fields).map(([name, value]) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`).join("") + `--${boundary}--\r\n`;
		return { body, headers: { "content-type": `multipart/form-data; boundary=${boundary}` } };
	};
	const setStatus = async (tenant, status) => assert.equal((await operator(`/tenants/${tenant.id}`, { method: "PATCH", body: { status } })).status, 200);

	await check("one tenant's branding does not show on another", async () => {
		// Read both first, so anything cached from before the change would show.
		for (const tenant of [a, b]) await call(tenant.host, "/api/branding");
		const saved = await as(a, "/api/branding", { method: "PUT", ...multipart({ appName: "Only A Mail" }) });
		assert.equal(saved.status, 200, saved.text);
		assert.equal((await call(a.host, "/api/branding")).json.appName, "Only A Mail");
		assert.equal((await call(b.host, "/api/branding")).json.appName, "Mailflare");
		assert.ok(!(await call(b.host, "/login")).text.includes("Only A Mail"));
	});

	await check("work queued before a suspension is held, then done, without touching the other tenant", async () => {
		const send = async (tenant, subject) => {
			const mailbox = (await as(tenant, "/api/mailboxes")).json.mailboxes.find((box) => box.type !== "shared");
			const sent = await as(tenant, "/api/send", { method: "POST", body: { from: tenant.email, to: ["someone@outside.test"], subject, text: "hello", mailboxId: mailbox.id, undoSend: true } });
			assert.ok(sent.status < 300, `${sent.status} ${sent.text}`);
		};
		const outbound = async (tenant, subject) => (await as(tenant, "/api/messages?direction=outbound")).json?.messages?.find((message) => message.subject === subject);
		const waitSent = async (tenant, subject) => {
			let row;
			for (let attempt = 0; attempt < 60 && row?.status !== "sent"; attempt += 1) {
				await sleep(500);
				row = await outbound(tenant, subject);
			}
			assert.equal(row?.status, "sent", `${subject}: ${JSON.stringify(row ?? null)}`);
		};
		await send(b, "held-while-suspended");
		await setStatus(b, "suspended");
		await send(a, "sent-meanwhile");
		await waitSent(a, "sent-meanwhile");
		// Well past the undo window and several holding periods.
		await sleep(10_000);
		await setStatus(b, "active");
		assert.notEqual((await outbound(b, "held-while-suspended"))?.status, "sent", "it was sent while the tenant was suspended");
		await waitSent(b, "held-while-suspended");
		assert.ok(!(await outbound(a, "held-while-suspended")));
	});

	await check("an export imported into a new tenant matches, and cannot claim another's domain", async () => {
		const work = mkdtempSync(join(tmpdir(), "tenant-roundtrip-"));
		const script = (name, id, directory) =>
			promisify(execFile)("node", [`scripts/${name}.mjs`, id, directory], { env: { ...process.env, OPERATOR_URL: `http://operator.localhost:${PORT}`, OPERATOR_TOKEN: TOKEN } });
		const load = (directory) => {
			const { tables } = JSON.parse(readFileSync(join(directory, "database.json"), "utf8"));
			const root = join(directory, "files");
			const files = Object.fromEntries(readdirSync(root, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())
				.map((entry) => [relative(root, join(entry.parentPath, entry.name)), readFileSync(join(entry.parentPath, entry.name)).toString("base64")])
				.filter(([key]) => !/^(backups|spam-cache)\//.test(key)));
			return { tables, files, types: JSON.parse(readFileSync(join(directory, "files.json"), "utf8")) };
		};
		try {
			const before = join(work, "before");
			await script("tenant-export", a.id, before);
			const original = load(before);
			assert.ok(Object.keys(original.files).length > 0, "there are no files to carry");

			const bBefore = (await as(b, "/api/messages?direction=inbound")).text;
			await setStatus(b, "suspended");
			const refused = await script("tenant-import", b.id, before).then(() => "imported", (error) => error.stderr);
			assert.match(refused, /409/);
			await setStatus(b, "active");
			assert.equal((await as(b, "/api/messages?direction=inbound")).text, bBefore);
			await assert.rejects(script("tenant-import", b.id, before), /Suspend the tenant/);

			await setStatus(a, "suspended");
			assert.equal((await operator(`/tenants/${a.id}`, { method: "DELETE" })).status, 200);
			const created = await operator("/tenants", { method: "POST", body: { host: a.host, name: "Tenant a restored", domains: [a.domain], adminEmail: a.email, adminPassword: "Another-passw0rd-123" } });
			assert.equal(created.status, 201, created.text);
			a.id = created.json.id;
			await setStatus(a, "suspended");
			await script("tenant-import", a.id, before);
			const after = join(work, "after");
			await script("tenant-export", a.id, after);
			const restored = load(after);
			for (const table of Object.keys(original.tables)) assert.deepEqual(restored.tables[table], original.tables[table], `table ${table}`);
			assert.deepEqual(restored.files, original.files);
			for (const key of Object.keys(original.files)) assert.equal(restored.types[key], original.types[key], `type of ${key}`);

			await setStatus(a, "active");
			const login = await call(a.host, "/api/auth/login", { method: "POST", body: { email: a.email, password: a.password } });
			assert.equal(login.status, 200, `the exported password no longer works: ${login.text}`);
			a.cookie = login.headers["set-cookie"].map((value) => value.split(";")[0]).join("; ");
			assert.ok((await inbox(a)).some((message) => message.id === a.messageId));
			if (process.env.TENANT_E2E_KEEP_EXPORT) cpSync(before, process.env.TENANT_E2E_KEEP_EXPORT, { recursive: true });
		} finally {
			rmSync(work, { recursive: true, force: true });
		}
	});

	await check("spending one tenant's sign-in budget leaves the other's", async () => {
		const attempt = (tenant, password) => call(tenant.host, "/api/auth/login", { method: "POST", body: { email: tenant.email, password } });
		let status;
		for (let count = 0; count < 40 && status !== 429; count += 1) status = (await attempt(a, "wrong-password-123")).status;
		assert.equal(status, 429, "the limit was never reached");
		assert.equal((await attempt(b, b.password)).status, 200);
	});

	await check("a suspended tenant is closed and the other is not", async () => {
		assert.equal((await operator(`/tenants/${b.id}`, { method: "DELETE" })).status, 409, "an active tenant must not be deletable");
		assert.equal((await operator(`/tenants/${b.id}`, { method: "PATCH", body: { status: "suspended" } })).status, 200);
		assert.equal((await as(b, "/api/auth/me")).status, 503);
		assert.equal((await as(a, "/api/auth/me")).status, 200);
	});

	await check("deleting a tenant leaves the other intact and frees its domain", async () => {
		const deleted = await operator(`/tenants/${b.id}`, { method: "DELETE" });
		assert.equal(deleted.status, 200, deleted.text);
		assert.equal((await as(b, "/api/auth/me")).status, 404);
		assert.ok((await inbox(a)).some((message) => message.id === a.messageId));
		const again = await operator("/tenants", { method: "POST", body: { host: b.host, name: "Tenant b again", domains: [b.domain], adminEmail: b.email, adminPassword: b.password } });
		assert.equal(again.status, 201, again.text);
		const login = await call(b.host, "/api/auth/login", { method: "POST", body: { email: b.email, password: b.password } });
		assert.equal(login.status, 200, login.text);
		const cookie = login.headers["set-cookie"].map((value) => value.split(";")[0]).join("; ");
		assert.ok(!(await call(b.host, "/api/messages?direction=inbound", { cookie })).text.includes("only-for-b"), "old mail came back");
	});
} catch (error) {
	console.log(`ABORT ${error.stack}`);
	process.exitCode = 1;
} finally {
	process.kill(-server.pid);
	if (process.exitCode) writeFileSync(join(tmpdir(), "tenant-e2e.log"), log);
	idp.close();
	rmSync(state, { recursive: true, force: true });
	console.log(`${passed} checks passed${process.exitCode ? `; server log: ${join(tmpdir(), "tenant-e2e.log")}` : ""}`);
}
