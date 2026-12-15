import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-tenancy-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

await build({
	entryPoints: { scope: join(root, "src/lib/tenancy/scope.ts"), managed: join(root, "src/lib/tenancy/managed.ts"), storage: join(root, "src/lib/tenancy/storage.ts"), sso: join(root, "src/lib/tenancy/sso.ts"), licence: join(root, "tests", "tenancy-licence-entry.ts") },
	outdir: outDir,
	outExtension: { ".js": ".mjs" },
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	logLevel: "silent",
});
const load = (name) => import(pathToFileURL(join(outDir, `${name}.mjs`)).href);
const { scopeBucket, scopeEmail, scopeQueue, scopeNamespace, scopeRateLimiter, holdMessage, TENANT_HEADER, TENANT_QUEUE_FIELD } = await load("scope");
const { storageLimitBytes, DEFAULT_STORAGE_LIMIT_MB } = await load("storage");
const { managedRouteResponse } = await load("managed");
const { tenantSsoEnv } = await load("sso");

test("every bucket operation stays under the tenant's prefix", async () => {
	const calls = [];
	const record = (name, result) => (...args) => {
		calls.push([name, ...args]);
		return Promise.resolve(result);
	};
	const bucket = scopeBucket({
		get: record("get", { key: "t/one/a" }),
		head: record("head", null),
		put: record("put", { key: "t/one/a" }),
		delete: record("delete"),
		list: record("list", { objects: [{ key: "t/one/a" }], delimitedPrefixes: ["t/one/dir/"], truncated: false }),
		createMultipartUpload: record("createMultipartUpload", { key: "t/one/a", uploadId: "upload" }),
		resumeMultipartUpload: (key, uploadId) => (calls.push(["resumeMultipartUpload", key, uploadId]), { key, uploadId }),
	}, "t/one/");

	assert.equal((await bucket.get("a")).key, "a");
	await bucket.head("a");
	assert.equal((await bucket.put("a", "x")).key, "a");
	await bucket.delete("a");
	await bucket.delete(["a", "t/two/b"]);
	const listed = await bucket.list();
	await bucket.createMultipartUpload("a");
	await bucket.resumeMultipartUpload("a", "upload");

	assert.deepEqual(listed.objects.map((object) => object.key), ["a"]);
	assert.deepEqual(listed.delimitedPrefixes, ["dir/"]);
	for (const [name, first] of calls) {
		const keys = name === "list" ? [first.prefix] : [first].flat();
		for (const key of keys) assert.ok(key.startsWith("t/one/"), `${name} reached ${key}`);
	}
});

test("mail leaves only from a domain the tenant holds", async () => {
	const sent = [];
	let allowance = 5;
	const reserve = async (recipients) => recipients <= allowance && ((allowance -= recipients), true);
	const email = scopeEmail({ send: async (message) => (sent.push(message.from), { messageId: "m" }) }, ["one.test"], reserve);
	for (const from of ["a@one.test", "A <a@ONE.TEST>", { email: "a@one.test", name: "A" }]) await email.send({ from });
	for (const from of ["a@two.test", "a@one.test <a@two.test>", "a@sub.one.test", { email: "a@two.test", name: "a@one.test" }, undefined]) {
		await assert.rejects(email.send({ from }), /not assigned/);
	}
	assert.equal(sent.length, 3);

	// Every address in to, cc and bcc counts against the day's allowance.
	await assert.rejects(email.send({ from: "a@one.test", to: ["x@y.test", "z@y.test"], cc: "c@y.test" }), /sending limit/);
	await email.send({ from: "a@one.test", to: ["x@y.test"], bcc: ["b@y.test"] });
	assert.equal(sent.length, 4);
});

test("queue messages and realtime objects carry their tenant", async () => {
	const sent = [];
	const queue = scopeQueue({ send: async (body) => sent.push(body), sendBatch: async (messages) => sent.push(...messages.map((message) => message.body)) }, "one");
	await queue.send({ kind: "x", [TENANT_QUEUE_FIELD]: "two" });
	await queue.sendBatch([{ body: { kind: "y" } }]);
	assert.deepEqual(sent.map((body) => body[TENANT_QUEUE_FIELD]), ["one", "one"]);
	assert.throws(() => queue.send("text"), /object/);

	let name, forwarded;
	const hub = scopeNamespace({ getByName: (value) => ((name = value), { fetch: (request) => (forwarded = request) }) }, "one").getByName("user");
	hub.fetch(new Request("https://hub/connect", { headers: { [TENANT_HEADER]: "two" } }));
	assert.equal(name, "one:user");
	assert.equal(forwarded.headers.get(TENANT_HEADER), "one");
});

test("operator-owned routes are closed however the path is written", () => {
	const answer = (path) => managedRouteResponse(new Request(`https://one.example.com${path}`))?.status;
	for (const path of ["/api/backups", "/api/backups/restore", "/api/%62ackups", "/API/Backups", "//api//backups", "/api/setup/status", "/api/auth/register", "/api/seed", "/api/admin/update", "/api/backups.rsc", "/api/setup.rsc", "/api/seed%2Ersc", "/api/admin/migrations.rsc/", "/api/licenses/activate", "/api/licenses/deactivate"]) assert.equal(answer(path), 403, path);
	for (const path of ["/setup", "/register", "/backups", "/backups.rsc"]) assert.equal(answer(path), 302, path);
	for (const path of ["/api/messages", "/api/licenses", "/api/backups-list", "/inbox"]) assert.equal(answer(path), undefined, path);
	assert.equal(answer("/api/%ZZ"), 400);
});

test("a write that does not fit is refused before it reaches the bucket, and what is stored is counted", async () => {
	const stored = [];
	let used = 0;
	const quota = {
		require: async (incoming) => { if (used >= 10 || used + incoming > 10) throw new Error("full"); },
		add: async (bytes) => { used += bytes; },
		part: async (uploadId, part, bytes) => { pending.set(`${uploadId}/${part}`, bytes); used += bytes; },
		settle: async () => { for (const bytes of pending.values()) used -= bytes; pending.clear(); },
	};
	const pending = new Map();
	const upload = { key: "t/one/big", uploadId: "u", uploadPart: async () => ({ partNumber: 1 }), complete: async () => ({ key: "t/one/big", size: 4 }), abort: async () => undefined };
	const bucket = scopeBucket({
		put: async (key, value) => (stored.push(key), { key, size: value.length }),
		createMultipartUpload: async () => upload,
		resumeMultipartUpload: () => upload,
	}, "t/one/", quota);

	await bucket.put("a", "123456");
	await assert.rejects(bucket.put("b", "123456"), /full/);
	assert.deepEqual(stored, ["t/one/a"]);

	const started = await bucket.createMultipartUpload("big");
	assert.equal(started.key, "big");
	await assert.rejects(started.uploadPart(1, new Uint8Array(5)), /full/);
	await started.uploadPart(1, new Uint8Array(3));
	assert.equal(used, 9, "a part counts before the upload completes");
	// A stream has no length of its own; the request's Content-Length stands for it.
	const streamed = scopeBucket({ resumeMultipartUpload: () => upload }, "t/one/", quota, 2);
	await assert.rejects(streamed.resumeMultipartUpload("big", "u").uploadPart(2, new ReadableStream()), /full/);
	assert.equal((await bucket.resumeMultipartUpload("big", "u").complete([])).key, "big");
	assert.equal(used, 10);
	assert.equal(pending.size, 0);
	await assert.rejects(bucket.put("empty", ""), /full/);
	await assert.rejects(bucket.createMultipartUpload("more"), /full/);
});

test("the storage limit is the operator's, or the default when unset or unreadable", () => {
	const limit = (value) => storageLimitBytes({ settings: value === undefined ? {} : { STORAGE_LIMIT_MB: value } });
	assert.equal(limit("1"), 1024 * 1024);
	assert.equal(limit("0"), 0);
	for (const value of [undefined, "lots", "-1", "1.5"]) assert.equal(limit(value), DEFAULT_STORAGE_LIMIT_MB * 1024 * 1024);
});

test("each tenant has its own rate-limit budget", async () => {
	const keys = [];
	const limiter = { limit: async ({ key }) => (keys.push(key), { success: true }) };
	await scopeRateLimiter(limiter, "one").limit({ key: "203.0.113.1" });
	await scopeRateLimiter(limiter, "two").limit({ key: "203.0.113.1" });
	assert.deepEqual(keys, ["one:203.0.113.1", "two:203.0.113.1"]);
});

test("a suspended tenant's queued work is sent again later, not retried into the dead-letter queue", async () => {
	const log = [];
	const queue = (name) => ({ send: async (body, options) => log.push([name, body, options.delaySeconds]) });
	const queues = { inbound: queue("inbound"), outbound: queue("outbound"), agent: undefined };
	const message = { body: { id: 1 }, ack: () => log.push("ack"), retry: (options) => log.push(["retry", options.delaySeconds]) };
	await holdMessage(queues, "mailflare-tenants-inbound", message);
	await holdMessage(queues, "mailflare-tenants-agent", message);
	await holdMessage(queues, "something-else", message);
	assert.deepEqual(log, [["inbound", { id: 1 }, 3600], "ack", ["retry", 300], ["retry", 300]]);
});

test("licensed features come without a key only while a tenant is being served", async () => {
	const { isTenantDeployment, runWithTenantEnv } = await load("licence");
	assert.equal(isTenantDeployment(), false);
	// A single-tenant install has no tenant context, whatever its env holds.
	process.env.MAILFLARE_TENANT = "forged";
	assert.equal(isTenantDeployment(), false);
	delete process.env.MAILFLARE_TENANT;
	assert.equal(runWithTenantEnv({}, isTenantDeployment), false);
	assert.equal(runWithTenantEnv({ MAILFLARE_TENANT: { id: "t" } }, isTenantDeployment), true);
	assert.equal(isTenantDeployment(), false);
});

test("a sender cannot switch a tenant's forwarding off by forging the loop-guard marker", async () => {
	const { forwardedMarker, isForwardedMarkerValid, runWithTenantEnv } = await load("licence");
	const headers = { "message-id": "<m@outside.test>", from: "sender@outside.test" };
	const workspace = () => {
		let secret;
		return {
			MAILFLARE_TENANT: { id: "t" },
			BUCKET: { get: async () => (secret ? { text: async () => secret } : null), put: async (_key, value) => { secret = value; } },
		};
	};
	const [one, two] = [workspace(), workspace()];
	await runWithTenantEnv(one, async () => {
		assert.equal(await isForwardedMarkerValid(one, "1", headers), false);
		const marker = await forwardedMarker(one, headers);
		assert.equal(await isForwardedMarkerValid(one, marker, headers), true);
		await runWithTenantEnv(two, async () => assert.equal(await isForwardedMarkerValid(two, marker, headers), false));
	});
	// A single-tenant install with no secret configured behaves as before.
	assert.equal(await forwardedMarker({}, headers), "1");
});

test("held raw mail is written again before the orphan sweep could take it", async () => {
	const { refreshHeldRaw } = await load("storage");
	const day = 24 * 60 * 60_000;
	const written = [];
	const bucket = (age) => ({
		head: async () => ({ uploaded: new Date(100 * day - age) }),
		get: async () => ({ body: "raw" }),
		put: async (key) => written.push(key),
	});
	await refreshHeldRaw(bucket(day), "one", { rawR2Key: "inbound/a.eml" }, 100 * day);
	await refreshHeldRaw(bucket(8 * day), "one", { rawR2Key: "inbound/a.eml" }, 100 * day);
	await refreshHeldRaw(bucket(8 * day), "one", { type: "outbound" }, 100 * day);
	assert.deepEqual(written, ["t/one/inbound/a.eml"]);
});

test("a tenant shares the platform's provider only once tied to an organization, and never leaks its secret", () => {
	const platform = { OIDC_ISSUER: "https://idp.example/oidc", OIDC_CLIENT_ID: "platform", OIDC_CLIENT_SECRET: "platform-secret" };
	const resolve = (settings, from = platform) => tenantSsoEnv(from, settings, "mail.a.example");
	assert.deepEqual(resolve({}), {}, "nothing is inherited by default");
	assert.deepEqual(resolve({ OIDC_ORGANIZATION: "org-a" }), { OIDC_ISSUER: platform.OIDC_ISSUER, OIDC_ORGANIZATION: "org-a", OIDC_CLIENT_ID: "platform", OIDC_CLIENT_SECRET: "platform-secret", OIDC_JMAP_AUDIENCE: "https://mail.a.example/jmap" });
	// The shared issuer without an organization turns everything off, tokens and enrolment included.
	assert.deepEqual(resolve({ OIDC_ISSUER: `${platform.OIDC_ISSUER}/` }), {});
	// An issuer of its own takes only the tenant's client, even when that is missing or half given.
	const moved = { OIDC_ISSUER: "https://idp.customer.example/oidc" };
	assert.equal(resolve(moved).OIDC_CLIENT_SECRET, undefined);
	assert.equal(resolve({ ...moved, OIDC_CLIENT_ID: "theirs" }).OIDC_CLIENT_SECRET, undefined);
	assert.equal(resolve({ ...moved, OIDC_CLIENT_ID: "theirs", OIDC_CLIENT_SECRET: "their-secret" }).OIDC_CLIENT_SECRET, "their-secret");
	// Its own client on the shared issuer is never mixed with the platform's.
	assert.equal(resolve({ OIDC_ORGANIZATION: "org-a", OIDC_CLIENT_ID: "theirs" }).OIDC_CLIENT_SECRET, undefined);
	assert.deepEqual(resolve({ OIDC_ORGANIZATION: "org-a" }, {}), {});
});
