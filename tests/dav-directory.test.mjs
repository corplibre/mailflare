import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-dav-directory-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

await build({
	stdin: {
		contents: `
			export { handleDavRequest, isDavPath } from "./src/lib/dav/handler.ts";
			export { isDavEnabled, clearDavEnabledCache } from "./src/lib/dav/settings.ts";
			export { generateAppPassword, generateApiKey } from "./src/lib/api-keys.ts";
			export { clearApiKeyVerificationCache } from "./src/lib/api/find-api-key.ts";
			export { availableAppPasswordProtocols } from "./src/lib/auth/app-passwords.ts";
			export { applyDirectoryPush, parseDirectoryPush } from "./src/lib/dav/directory.ts";
			export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
			export { applyMigrations } from "./server/runtime/migrate.ts";
		`,
		resolveDir: root,
		sourcefile: "dav-handler-entry.ts",
	},
	outfile: join(outDir, "entry.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	tsconfig: join(root, "tsconfig.json"),
	packages: "external",
	alias: { "cloudflare:workers": "./server/runtime/cloudflare-workers.ts" },
	logLevel: "silent",
});

const { handleDavRequest, isDavPath, isDavEnabled, clearDavEnabledCache, generateAppPassword, generateApiKey, clearApiKeyVerificationCache, availableAppPasswordProtocols, applyDirectoryPush, parseDirectoryPush, SqliteDatabase, applyMigrations } = await import(pathToFileURL(join(outDir, "entry.mjs")).href);

const ORIGIN = "https://mail.example.test";

async function fixture(t, { enabled = true, calendarEnabled = true, limiter } = {}) {
	clearApiKeyVerificationCache();
	clearDavEnabledCache();
	const database = new SqliteDatabase(":memory:");
	t.after(() => {
		database.db.close();
		clearApiKeyVerificationCache();
		clearDavEnabledCache();
	});
	await applyMigrations(database, join(root, "drizzle/migrations"));
	const insertUser = database.db.prepare("INSERT INTO users (id, email, name, password_hash, role, calendar_enabled, created_at) VALUES (?, ?, ?, 'x', 'user', ?, 1)");
	insertUser.run("u1", "u1@one.test", "User One", calendarEnabled ? 1 : 0);
	insertUser.run("u2", "u2@one.test", "User Two", 1);
	database.db.prepare("INSERT INTO domains (id, user_id, zone_id, hostname, created_at) VALUES ('d1', 'u1', 'z', 'one.test', 1)").run();
	database.db.prepare("INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES ('m1', 'u1', 'd1', 'sales', 1)").run();
	if (enabled) database.db.prepare("UPDATE app_settings SET dav_enabled = 1, dav_contacts_enabled = 1 WHERE id = 'default'").run();
	const env = { DB: database, DAV_RATE_LIMIT: limiter };
	const key = await generateAppPassword();
	database.db
		.prepare("INSERT INTO api_keys (id, user_id, name, prefix, key_hash, key_sha256, kind, scopes, created_at) VALUES ('k1', 'u1', 'phone', ?, ?, ?, 'app', '[\"dav\"]', 1)")
		.run(key.prefix, key.hash, key.sha256);
	return { database, env, key };
}

const basic = (password) => `Basic ${Buffer.from(`me@example.test:${password}`).toString("base64")}`;
const dav = (env, method, path, { key, body, headers = {}, origin = ORIGIN } = {}) =>
	handleDavRequest(new Request(`${origin}${path}`, { method, body, headers: { ...(key ? { Authorization: basic(key.fullKey) } : {}), ...headers } }), env);
const propfind = (env, path, key, body, depth = "0", headers = {}) => dav(env, "PROPFIND", path, { key, body, headers: { Depth: depth, "Content-Type": "application/xml", ...headers } });
const PROP = (names) => `<?xml version="1.0"?><A:propfind xmlns:A="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:R="urn:ietf:params:xml:ns:carddav"><A:prop>${names}</A:prop></A:propfind>`;


const R = "urn:ietf:params:xml:ns:carddav";
const SNAPSHOT = (rev, extra = {}) => ({
	rev,
	organization: "RE-X",
	departments: [{ id: "sales", name: "営業部" }, { id: "support", name: "サポート" }, { id: "empty", name: "空の部" }],
	entries: [
		{ id: "agent-1", name: "山田 太郎", extension: "1001", departmentId: "sales", phone: "+81312345678", email: "yamada@one.test", kind: "agent" },
		{ id: "agent-2", name: "佐藤 花子", extension: "1002", departmentId: "sales", kind: "agent" },
		{ id: "agent-3", name: "鈴木 一郎", extension: "1003", departmentId: "support", kind: "agent" },
		{ id: "main-1", name: "代表", extension: "9000", kind: "main" },
	],
	...extra,
});
const names = (xml) => [...xml.matchAll(/<D:href>([^<]+\.vcf)<\/D:href>/g)].map((m) => decodeURIComponent(m[1].split("/").pop())).sort();
const BOOK = "/dav/addressbooks/u1/";

test("the directory shows as a company book and one book per department that has people", async (t) => {
	const { env, key } = await fixture(t);
	assert.equal((await applyDirectoryPush(env, SNAPSHOT(10))).applied, true);
	const home = await (await propfind(env, BOOK, key, PROP("<A:displayname/><A:resourcetype/>"), "1")).text();
	assert.match(home, /\/dav\/addressbooks\/u1\/directory\//);
	assert.match(home, /directory-sales\//);
	assert.match(home, /directory-support\//);
	assert.doesNotMatch(home, /directory-empty/);
	assert.match(home, /全社の電話帳/);
	assert.match(home, /営業部の電話帳/);
});

test("a tenant without a directory shows no extra books", async (t) => {
	const { env, key } = await fixture(t);
	const home = await (await propfind(env, BOOK, key, PROP("<A:displayname/>"), "1")).text();
	assert.doesNotMatch(home, /directory/);
	assert.equal((await propfind(env, `${BOOK}directory/`, key, PROP("<A:displayname/>"))).status, 404);
});

test("the company book lists everyone, a department book only its people", async (t) => {
	const { env, key } = await fixture(t);
	await applyDirectoryPush(env, SNAPSHOT(10));
	const all = await (await propfind(env, `${BOOK}directory/`, key, PROP("<A:getetag/>"), "1")).text();
	assert.deepEqual(names(all), ["agent-1.vcf", "agent-2.vcf", "agent-3.vcf", "main-1.vcf"]);
	const sales = await (await propfind(env, `${BOOK}directory-sales/`, key, PROP("<A:getetag/>"), "1")).text();
	assert.deepEqual(names(sales), ["agent-1.vcf", "agent-2.vcf"]);
});

test("multiget returns the card with name, extension, outside number, email and department", async (t) => {
	const { env, key } = await fixture(t);
	await applyDirectoryPush(env, SNAPSHOT(10));
	const body = `<?xml version="1.0"?><R:addressbook-multiget xmlns:A="DAV:" xmlns:R="${R}"><A:prop><A:getetag/><R:address-data/></A:prop><A:href>${BOOK}directory/agent-1.vcf</A:href><A:href>${BOOK}directory/nobody.vcf</A:href></R:addressbook-multiget>`;
	const response = await dav(env, "REPORT", `${BOOK}directory/`, { key, body, headers: { Depth: "1", "Content-Type": "application/xml" } });
	assert.equal(response.status, 207);
	const xml = await response.text();
	assert.match(xml, /FN:山田 太郎/);
	assert.match(xml, /TEL;TYPE=WORK,VOICE:1001/);
	assert.match(xml, /TEL;TYPE=WORK:\+81312345678/);
	assert.match(xml, /EMAIL;TYPE=INTERNET,WORK:yamada@one.test/);
	assert.match(xml, /ORG:RE-X;営業部/);
	assert.match(xml, /404/);
});

test("a department book does not serve a card of another department", async (t) => {
	const { env, key } = await fixture(t);
	await applyDirectoryPush(env, SNAPSHOT(10));
	assert.equal((await dav(env, "GET", `${BOOK}directory-sales/agent-3.vcf`, { key })).status, 404);
	assert.equal((await dav(env, "GET", `${BOOK}directory-sales/agent-1.vcf`, { key })).status, 200);
});

test("GET gives the card with an ETag, and If-None-Match answers 304", async (t) => {
	const { env, key } = await fixture(t);
	await applyDirectoryPush(env, SNAPSHOT(10));
	const first = await dav(env, "GET", `${BOOK}directory/agent-2.vcf`, { key });
	assert.equal(first.status, 200);
	assert.match(first.headers.get("Content-Type"), /text\/vcard/);
	assert.match(await first.text(), /BEGIN:VCARD\r\nVERSION:3.0/);
	const again = await dav(env, "GET", `${BOOK}directory/agent-2.vcf`, { key, headers: { "If-None-Match": first.headers.get("ETag") } });
	assert.equal(again.status, 304);
});

test("the books are read-only: every write is 403", async (t) => {
	const { env, key } = await fixture(t);
	await applyDirectoryPush(env, SNAPSHOT(10));
	const card = "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:x\r\nFN:X\r\nEND:VCARD\r\n";
	for (const [method, path, body] of [["PUT", `${BOOK}directory/new.vcf`, card], ["PUT", `${BOOK}directory/agent-1.vcf`, card], ["DELETE", `${BOOK}directory/agent-1.vcf`], ["DELETE", `${BOOK}directory/`], ["PROPPATCH", `${BOOK}directory/`, "<x/>"], ["PUT", `${BOOK}directory-sales/new.vcf`, card]]) {
		assert.equal((await dav(env, method, path, { key, body, headers: { "Content-Type": "text/vcard" } })).status, 403, `${method} ${path}`);
	}
	const privileges = await (await propfind(env, `${BOOK}directory/`, key, PROP("<A:current-user-privilege-set/>"))).text();
	assert.match(privileges, /<D:read\/>/);
	assert.doesNotMatch(privileges, /<D:write/);
});

test("a change in the ledger follows: a moved person changes book, a removed one disappears, an unchanged card keeps its ETag", async (t) => {
	const { env, key } = await fixture(t);
	await applyDirectoryPush(env, SNAPSHOT(10));
	const etagOf = async (path) => (await dav(env, "GET", path, { key })).headers.get("ETag");
	const before = { stay: await etagOf(`${BOOK}directory/agent-2.vcf`), moved: await etagOf(`${BOOK}directory/agent-1.vcf`) };
	const ctagBefore = (await (await propfind(env, `${BOOK}directory/`, key, PROP("<CS:getctag xmlns:CS=\"http://calendarserver.org/ns/\"/>"))).text()).match(/getctag>([^<]+)</)[1];
	const next = SNAPSHOT(11);
	next.entries = next.entries.filter((entry) => entry.id !== "main-1").map((entry) => (entry.id === "agent-1" ? { ...entry, departmentId: "support" } : entry));
	assert.equal((await applyDirectoryPush(env, next)).applied, true);
	const sales = await (await propfind(env, `${BOOK}directory-sales/`, key, PROP("<A:getetag/>"), "1")).text();
	const support = await (await propfind(env, `${BOOK}directory-support/`, key, PROP("<A:getetag/>"), "1")).text();
	assert.deepEqual(names(sales), ["agent-2.vcf"]);
	assert.deepEqual(names(support), ["agent-1.vcf", "agent-3.vcf"]);
	assert.equal((await dav(env, "GET", `${BOOK}directory/main-1.vcf`, { key })).status, 404);
	assert.equal(await etagOf(`${BOOK}directory/agent-2.vcf`), before.stay);
	assert.notEqual(await etagOf(`${BOOK}directory/agent-1.vcf`), before.moved);
	const ctagAfter = (await (await propfind(env, `${BOOK}directory/`, key, PROP("<CS:getctag xmlns:CS=\"http://calendarserver.org/ns/\"/>"))).text()).match(/getctag>([^<]+)</)[1];
	assert.notEqual(ctagAfter, ctagBefore);
});

test("an older push is ignored, the same revision applies again", async (t) => {
	const { env, key } = await fixture(t);
	await applyDirectoryPush(env, SNAPSHOT(10));
	const older = SNAPSHOT(9);
	older.entries = [];
	assert.equal((await applyDirectoryPush(env, older)).applied, false);
	assert.equal((await applyDirectoryPush(env, SNAPSHOT(10))).applied, true);
	const all = await (await propfind(env, `${BOOK}directory/`, key, PROP("<A:getetag/>"), "1")).text();
	assert.equal(names(all).length, 4);
});

test("another tenant's database has its own directory: nothing crosses, and another user's id is not reachable", async (t) => {
	const one = await fixture(t);
	const two = await fixture(t);
	await applyDirectoryPush(one.env, SNAPSHOT(10));
	const other = await (await propfind(two.env, BOOK, two.key, PROP("<A:displayname/>"), "1")).text();
	assert.doesNotMatch(other, /directory/);
	assert.equal((await dav(two.env, "GET", `${BOOK}directory/agent-1.vcf`, { key: two.key })).status, 404);
	assert.equal((await propfind(one.env, "/dav/addressbooks/u2/directory/", one.key, PROP("<A:displayname/>"))).status, 404);
});

test("a push is checked: ids, names, duplicates and size", () => {
	assert.throws(() => parseDirectoryPush({ rev: -1, entries: [] }), /rev/);
	assert.throws(() => parseDirectoryPush({ rev: 1, entries: [{ id: "a/b", name: "x" }] }), /id/);
	assert.throws(() => parseDirectoryPush({ rev: 1, entries: [{ id: "a", name: "" }] }), /name/);
	assert.throws(() => parseDirectoryPush({ rev: 1, entries: [{ id: "a", name: "x" }, { id: "a", name: "y" }] }), /Duplicate/);
	const parsed = parseDirectoryPush({ rev: 1, departments: [{ id: "d", name: "D" }], entries: [{ id: "a", name: "x", departmentId: "unknown" }] });
	assert.equal(parsed.entries[0].departmentId, "", "an unlisted department leaves the person in the company book only");
});

test("long Japanese lines are folded without splitting a character", async (t) => {
	const { env, key } = await fixture(t);
	await applyDirectoryPush(env, { rev: 1, entries: [{ id: "long", name: "あ".repeat(60), extension: "1" }] });
	const card = await (await dav(env, "GET", `${BOOK}directory/long.vcf`, { key })).text();
	for (const line of card.split("\r\n")) assert.ok(new TextEncoder().encode(line).byteLength <= 76, line);
	assert.ok(card.replace(/\r\n /g, "").includes(`FN:${"あ".repeat(60)}`));
});

const CRM = (rev, members, entries = [{ id: "c1", name: "顧客 一郎", phone: "+81300000001" }]) => ({ book: { id: "crm", name: "顧客の電話帳", ...(members === undefined ? {} : { members }) }, rev, entries });

test("an extra book is pushed on its own and leaves the directory alone", async (t) => {
	const { env, key } = await fixture(t);
	await applyDirectoryPush(env, SNAPSHOT(10));
	assert.deepEqual(await applyDirectoryPush(env, CRM(1)), { applied: true, rev: 1, entries: 1, departments: 0 });
	const home = await (await propfind(env, BOOK, key, PROP("<A:displayname/>"), "1")).text();
	assert.match(home, /book-crm\//);
	assert.match(home, /顧客の電話帳/);
	assert.deepEqual(names(await (await propfind(env, `${BOOK}book-crm/`, key, PROP("<A:getetag/>"), "1")).text()), ["c1.vcf"]);
	assert.deepEqual(names(await (await propfind(env, `${BOOK}directory/`, key, PROP("<A:getetag/>"), "1")).text()), ["agent-1.vcf", "agent-2.vcf", "agent-3.vcf", "main-1.vcf"]);
	assert.equal((await dav(env, "PUT", `${BOOK}book-crm/c1.vcf`, { key, body: "x", headers: { "Content-Type": "text/vcard" } })).status, 403);
	// Its revision is its own, and a ledger push does not remove it.
	assert.equal((await applyDirectoryPush(env, CRM(0))).applied, false);
	await applyDirectoryPush(env, SNAPSHOT(11));
	assert.equal((await dav(env, "GET", `${BOOK}book-crm/c1.vcf`, { key })).status, 200);
	// An empty push empties the book; it is still listed (a 404 would leave the copies on the devices).
	await applyDirectoryPush(env, CRM(2, undefined, []));
	assert.deepEqual(names(await (await propfind(env, `${BOOK}book-crm/`, key, PROP("<A:getetag/>"), "1")).text()), []);
});

test("a book limited to some logins does not exist for anyone else", async (t) => {
	const { env, key } = await fixture(t);
	for (const members of [["u2@one.test"], []]) {
		await applyDirectoryPush(env, CRM(1, members));
		const home = await (await propfind(env, BOOK, key, PROP("<A:displayname/>"), "1")).text();
		assert.doesNotMatch(home, /book-crm|顧客/);
		assert.equal((await propfind(env, `${BOOK}book-crm/`, key, PROP("<A:displayname/>"), "1")).status, 404);
		assert.equal((await dav(env, "GET", `${BOOK}book-crm/c1.vcf`, { key })).status, 404);
		assert.equal((await dav(env, "REPORT", `${BOOK}book-crm/`, { key, body: `<R:addressbook-query xmlns:A="DAV:" xmlns:R="${R}"><A:prop><R:address-data/></A:prop></R:addressbook-query>`, headers: { "Content-Type": "application/xml" } })).status, 404);
	}
	await applyDirectoryPush(env, CRM(2, ["U1@One.test"]));
	assert.equal((await dav(env, "GET", `${BOOK}book-crm/c1.vcf`, { key })).status, 200);
});

test("a login that lost a book sees it empty, so its next sync clears the copies; it is gone after 30 days", async (t) => {
	const { env, key, database } = await fixture(t);
	const card = () => dav(env, "GET", `${BOOK}book-crm/c1.vcf`, { key });
	const home = async () => (await (await propfind(env, BOOK, key, PROP("<A:displayname/>"), "1")).text());
	const ctag = async () => (await (await propfind(env, `${BOOK}book-crm/`, key, PROP("<A:getctag xmlns:A=\"http://calendarserver.org/ns/\"/>"))).text());
	await applyDirectoryPush(env, CRM(1, ["u1@one.test"]));
	assert.equal((await card()).status, 200);
	const before = await ctag();
	await applyDirectoryPush(env, CRM(2, ["u2@one.test"]));
	// Listed, no cards, no card reachable, and the CTag moved so the client looks again.
	assert.match(await home(), /book-crm\//);
	assert.deepEqual(names(await (await propfind(env, `${BOOK}book-crm/`, key, PROP("<A:getetag/>"), "1")).text()), []);
	assert.equal((await card()).status, 404);
	assert.notEqual(await ctag(), before);
	// Someone who never had it still sees nothing.
	await applyDirectoryPush(env, CRM(3, ["u2@one.test", "u3@one.test"]));
	assert.match(await home(), /book-crm\//);
	// Being given it back restores the cards.
	await applyDirectoryPush(env, CRM(4, ["u1@one.test"]));
	assert.equal((await card()).status, 200);
	// Lost again, then the 30 days pass: not listed any more.
	await applyDirectoryPush(env, CRM(5, ["u2@one.test"]));
	database.db.prepare("UPDATE directory_books SET revoked = ? WHERE id = 'crm'").run(JSON.stringify({ "u1@one.test": Date.now() - 31 * 24 * 3600 * 1000 }));
	assert.doesNotMatch(await home(), /book-crm\//);
	assert.equal((await propfind(env, `${BOOK}book-crm/`, key, PROP("<A:displayname/>"), "1")).status, 404);
});

test("a book made for everyone, then limited, is empty for those left out; a login that was never named never sees it", async (t) => {
	const { env, key } = await fixture(t);
	await applyDirectoryPush(env, CRM(1));
	assert.equal((await dav(env, "GET", `${BOOK}book-crm/c1.vcf`, { key })).status, 200);
	await applyDirectoryPush(env, CRM(2, ["u2@one.test"]));
	assert.equal((await dav(env, "GET", `${BOOK}book-crm/c1.vcf`, { key })).status, 404);
	assert.match(await (await propfind(env, BOOK, key, PROP("<A:displayname/>"), "1")).text(), /book-crm\//);
});

test("a closed book stays, empty, for its people, then goes", async (t) => {
	const { env, key, database } = await fixture(t);
	await applyDirectoryPush(env, CRM(1));
	await applyDirectoryPush(env, { ...CRM(2), book: { id: "crm", name: "顧客の電話帳", close: true } });
	assert.match(await (await propfind(env, BOOK, key, PROP("<A:displayname/>"), "1")).text(), /book-crm\//);
	assert.equal((await dav(env, "GET", `${BOOK}book-crm/c1.vcf`, { key })).status, 404);
	database.db.prepare("UPDATE directory_books SET closed_at = ? WHERE id = 'crm'").run(Date.now() - 31 * 24 * 3600 * 1000);
	assert.equal((await propfind(env, `${BOOK}book-crm/`, key, PROP("<A:displayname/>"), "1")).status, 404);
	await assert.rejects(applyDirectoryPush(env, { ...CRM(3), book: { id: "crm", name: "x", close: "yes" } }), /close/);
});

test("a malformed member list or book id is refused, never read as everyone", async (t) => {
	const { env } = await fixture(t);
	for (const members of ["u1@one.test", [1], ["nobody"]]) await assert.rejects(applyDirectoryPush(env, CRM(1, members)), /members/);
	await assert.rejects(applyDirectoryPush(env, { ...CRM(1), book: { id: "a_b", name: "x" } }), /book needs/);
});
