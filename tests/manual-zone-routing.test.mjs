import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-manual-zone-"));
const realFetch = globalThis.fetch, realInfo = console.info, realError = console.error;
after(() => { rmSync(outDir, { recursive: true, force: true }); globalThis.fetch = realFetch; console.info = realInfo; console.error = realError; });
await build({
	stdin: { contents: "export * from './src/lib/mailboxes/manual-zone-routing';", resolveDir: root, loader: "ts" },
	outfile: join(outDir, "m.mjs"), bundle: true, platform: "node", format: "esm", packages: "external", alias: { "@": join(root, "src") }, logLevel: "silent",
});
const m = await import(pathToFileURL(join(outDir, "m.mjs")).href);
const configured = { EMAIL_ROUTING_TOKEN: "dedicated", EMAIL_ROUTING_ZONE_ID: "zone1", EMAIL_ROUTING_ZONE_NAME: "example.test", CF_TOKEN: "general", CF_API_KEY: "key", CF_EMAIL: "a@b.c" };
const reply = (result) => new Response(JSON.stringify({ success: true, errors: [], result }), { headers: { "content-type": "application/json" } });

test("without the settings nothing is called, and the log says why once", async () => {
	const lines = [];
	console.info = (line) => lines.push(line);
	let calls = 0;
	globalThis.fetch = async () => { calls += 1; return reply([]); };
	await m.ensureManualZoneRule({}, "m.example.test", "a@m.example.test");
	await m.deleteManualZoneRule({ EMAIL_ROUTING_TOKEN: "t" }, "m.example.test", "a@m.example.test");
	assert.equal(calls, 0);
	assert.equal(lines.length, 1);
	assert.match(lines[0], /automation for manually managed zones is off/);
});

test("an address under the zone gets a rule to the Worker, with the dedicated token only", async () => {
	const seen = [];
	globalThis.fetch = async (url, init) => {
		seen.push({ url: String(url), method: init?.method ?? "GET", headers: init.headers, body: init?.body });
		return reply(init?.method === "POST" ? { id: "rule1" } : []);
	};
	await m.ensureManualZoneRule(configured, "m.example.test", "New@m.example.test");
	const post = seen.find((call) => call.method === "POST");
	assert.ok(post, JSON.stringify(seen.map((call) => call.url)));
	assert.ok(post.url.endsWith("/zones/zone1/email/routing/rules"));
	assert.equal(post.headers.Authorization, "Bearer dedicated");
	assert.equal(post.headers["X-Auth-Key"], undefined);
	const body = JSON.parse(post.body);
	assert.deepEqual(body.matchers, [{ type: "literal", field: "to", value: "new@m.example.test" }]);
	assert.deepEqual(body.actions, [{ type: "worker", value: ["mailflare"] }]);
});

test("an address outside the zone is left alone", async () => {
	let calls = 0;
	globalThis.fetch = async () => { calls += 1; return reply([]); };
	await m.ensureManualZoneRule(configured, "other.test", "a@other.test");
	await m.ensureManualZoneRule(configured, "badexample.test", "a@badexample.test");
	await m.deleteManualZoneRule(configured, "other.test", "a@other.test");
	assert.equal(calls, 0);
});

test("a rule that already exists is not created again", async () => {
	const methods = [];
	globalThis.fetch = async (_url, init) => {
		methods.push(init?.method ?? "GET");
		return reply([{ id: "r", enabled: true, matchers: [{ type: "literal", field: "to", value: "x@example.test" }], actions: [{ type: "worker", value: ["mailflare"] }] }]);
	};
	await m.ensureManualZoneRule(configured, "example.test", "x@example.test");
	assert.deepEqual(methods, ["GET"]);
});

test("deleting removes that address's rule", async () => {
	const calls = [];
	globalThis.fetch = async (url, init) => {
		calls.push(`${init?.method ?? "GET"} ${new URL(String(url)).pathname}`);
		return reply(init?.method === "DELETE" ? {} : [{ id: "r9", enabled: true, matchers: [{ type: "literal", field: "to", value: "gone@m.example.test" }], actions: [{ type: "worker", value: ["mailflare"] }] }]);
	};
	await m.deleteManualZoneRule(configured, "m.example.test", "gone@m.example.test");
	assert.ok(calls.includes("DELETE /client/v4/zones/zone1/email/routing/rules/r9"), calls.join("\n"));
});

test("a Cloudflare failure is logged and never thrown", async () => {
	const errors = [];
	console.error = (...args) => errors.push(args.join(" "));
	globalThis.fetch = async () => new Response(JSON.stringify({ success: false, errors: [{ code: 10000, message: "Authentication error" }], result: null }), { status: 403 });
	await m.ensureManualZoneRule(configured, "m.example.test", "a@m.example.test");
	await m.deleteManualZoneRule(configured, "m.example.test", "a@m.example.test");
	assert.equal(errors.length, 2);
	assert.match(errors[0], /could not create the routing rule for a@m\.example\.test/);
});
