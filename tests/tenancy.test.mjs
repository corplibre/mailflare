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
	entryPoints: { scope: join(root, "src/lib/tenancy/scope.ts"), managed: join(root, "src/lib/tenancy/managed.ts") },
	outdir: outDir,
	outExtension: { ".js": ".mjs" },
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	logLevel: "silent",
});
const load = (name) => import(pathToFileURL(join(outDir, `${name}.mjs`)).href);
const { scopeBucket, scopeEmail, scopeQueue, scopeNamespace, TENANT_HEADER, TENANT_QUEUE_FIELD } = await load("scope");
const { managedRouteResponse } = await load("managed");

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
		createMultipartUpload: record("createMultipartUpload", {}),
		resumeMultipartUpload: record("resumeMultipartUpload", {}),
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
	for (const path of ["/api/backups", "/api/backups/restore", "/api/%62ackups", "/API/Backups", "//api//backups", "/api/setup/status", "/api/auth/register", "/api/seed", "/api/admin/update", "/api/backups.rsc", "/api/setup.rsc", "/api/seed%2Ersc", "/api/admin/migrations.rsc/"]) assert.equal(answer(path), 403, path);
	for (const path of ["/setup", "/register", "/backups", "/backups.rsc"]) assert.equal(answer(path), 302, path);
	for (const path of ["/api/messages", "/api/licenses", "/api/backups-list", "/inbox"]) assert.equal(answer(path), undefined, path);
	assert.equal(answer("/api/%ZZ"), 400);
});
