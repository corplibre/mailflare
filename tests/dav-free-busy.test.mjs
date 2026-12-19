import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-dav-free-busy-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

await build({
	stdin: {
		contents: `
			export { handleDavRequest } from "./src/lib/dav/handler.ts";
			export { clearDavEnabledCache } from "./src/lib/dav/settings.ts";
			export { generateAppPassword } from "./src/lib/api-keys.ts";
			export { clearApiKeyVerificationCache } from "./src/lib/api/find-api-key.ts";
			export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
			export { applyMigrations } from "./server/runtime/migrate.ts";
		`,
		resolveDir: root,
		sourcefile: "dav-reports-entry.ts",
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

const { handleDavRequest, clearDavEnabledCache, generateAppPassword, clearApiKeyVerificationCache, SqliteDatabase, applyMigrations } = await import(pathToFileURL(join(outDir, "entry.mjs")).href);

const ORIGIN = "https://mail.example.test";
const CAL = "/dav/calendars/u1/default/";
const BOOK = "/dav/addressbooks/u1/default/";
const sec = (iso) => Math.floor(Date.parse(iso) / 1000);

/** The database wrapped so a test can count statements and the most bound parameters one statement carried. */
function counting(database) {
	const stats = { queries: 0, maxParams: 0, maxRows: 0 };
	const wrap = (statement, params = 0) => {
		const note = (result) => (Promise.resolve(result).then((rows) => void (stats.maxRows = Math.max(stats.maxRows, Array.isArray(rows) ? rows.length : Array.isArray(rows?.results) ? rows.results.length : 0))), result);
		const count = () => (stats.queries++, (stats.maxParams = Math.max(stats.maxParams, params)));
		return {
			bind: (...values) => wrap(statement.bind(...values), values.length),
			run: () => (count(), statement.run()),
			all: () => (count(), note(statement.all())),
			raw: (options) => (count(), note(statement.raw(options))),
			first: (column) => (count(), statement.first(column)),
		};
	};
	const proxy = new Proxy(database, { get: (target, key) => (key === "prepare" ? (sql) => wrap(target.prepare(sql)) : typeof target[key] === "function" ? target[key].bind(target) : target[key]) });
	return { proxy, stats };
}

async function fixture(t, { calendarEnabled = true } = {}) {
	clearApiKeyVerificationCache();
	clearDavEnabledCache();
	const database = new SqliteDatabase(":memory:");
	t.after(() => {
		database.db.close();
		clearApiKeyVerificationCache();
		clearDavEnabledCache();
	});
	await applyMigrations(database, join(root, "drizzle/migrations"));
	const sql = database.db;
	const insertUser = sql.prepare("INSERT INTO users (id, email, name, password_hash, role, calendar_enabled, time_zone, created_at) VALUES (?, ?, ?, 'x', 'user', ?, ?, 1)");
	insertUser.run("u1", "u1@one.test", "User One", calendarEnabled ? 1 : 0, "Europe/Berlin");
	insertUser.run("u2", "u2@one.test", "User Two", 1, null);
	sql.prepare("UPDATE app_settings SET dav_enabled = 1, dav_contacts_enabled = 1 WHERE id = 'default'").run();
	const key = await generateAppPassword();
	sql.prepare("INSERT INTO api_keys (id, user_id, name, prefix, key_hash, key_sha256, kind, scopes, created_at) VALUES ('k1', 'u1', 'phone', ?, ?, ?, 'app', '[\"dav\"]', 1)").run(key.prefix, key.hash, key.sha256);
	const { proxy, stats } = counting(database);
	return { database, sql, key, stats, env: { DB: proxy } };
}

const basic = (password) => `Basic ${Buffer.from(`me@example.test:${password}`).toString("base64")}`;
const call = (env, method, path, { key, body, headers = {} } = {}) => handleDavRequest(new Request(`${ORIGIN}${path}`, { method, body, headers: { ...(key ? { Authorization: basic(key.fullKey) } : {}), ...headers } }), env);
const xml = { "Content-Type": "application/xml" };
const propfind = (env, path, key, props, depth = "0") => call(env, "PROPFIND", path, { key, body: `<?xml version="1.0"?><A:propfind xmlns:A="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:R="urn:ietf:params:xml:ns:carddav" xmlns:S="http://calendarserver.org/ns/"><A:prop>${props}</A:prop></A:propfind>`, headers: { Depth: depth, ...xml } });
const report = (env, path, key, body, depth = "1") => call(env, "REPORT", path, { key, body: `<?xml version="1.0"?>${body}`, headers: { Depth: depth, ...xml } });
const NS = `xmlns:A="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:R="urn:ietf:params:xml:ns:carddav"`;

let counter = 0;
function addEvent(sql, fields = {}) {
	const row = { id: `evt${++counter}`, user_id: "u1", title: "Event", description: "", location: "", starts_at: sec("2026-11-02T17:00:00Z"), ends_at: sec("2026-11-02T18:00:00Z"), repeat: "none", repeat_days: "[]", excluded_occurrences: "[]", time_zone: null, response_status: null, rrule: null, recurrence_id: null, dav_object_id: null, all_day: 0, created_at: 1, updated_at: sec("2026-11-01T00:00:00Z"), ...fields };
	const names = Object.keys(row);
	sql.prepare(`INSERT INTO calendar_events (${names.join(", ")}) VALUES (${names.map((n) => `@${n}`).join(", ")})`).run(row);
	return row.id;
}


const ics = (uid, lines, start = "20270105T100000Z", end = "20270105T110000Z") => ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//t//EN", "BEGIN:VEVENT", `UID:${uid}`, "DTSTAMP:20261201T000000Z", `DTSTART${start.includes(":") || start.includes("=") ? start : `:${start}`}`, `DTEND${end.includes(":") || end.includes("=") ? end : `:${end}`}`, `SUMMARY:secret-${uid}`, ...lines, "END:VEVENT", "END:VCALENDAR", ""].join("\r\n");
const put = (env, key, name, body, path = CAL) => call(env, "PUT", `${path}${name}.ics`, { key, body, headers: { "Content-Type": "text/calendar" } });
const fbq = (start, end) => `<C:free-busy-query ${NS}><C:time-range${start ? ` start="${start}"` : ""}${end ? ` end="${end}"` : ""}/></C:free-busy-query>`;
const WINDOW = ["20270105T000000Z", "20270112T000000Z"];
/** The FREEBUSY lines of a VFREEBUSY answer as { BUSY: [..pairs], "BUSY-TENTATIVE": [..] }. */
function freebusy(text) {
	const unfolded = text.replace(/\r\n[ \t]/g, "");
	const out = {};
	for (const line of unfolded.split("\r\n")) {
		const match = /^FREEBUSY;FBTYPE=([A-Z-]+):(.*)$/.exec(line);
		if (match) out[match[1]] = [...(out[match[1]] ?? []), ...match[2].split(",")];
	}
	return out;
}

test("the calendar collection advertises free-busy-query and the read-free-busy privilege", async (t) => {
	const { env, key } = await fixture(t);
	const text = await (await propfind(env, CAL, key, "<A:supported-report-set/><A:current-user-privilege-set/>")).text();
	assert.match(text, /<D:report><C:free-busy-query\/><\/D:report>/);
	assert.match(text, /<D:privilege><C:read-free-busy\/><\/D:privilege>/);
	const book = await (await propfind(env, BOOK, key, "<A:supported-report-set/><A:current-user-privilege-set/>")).text();
	assert.doesNotMatch(book, /free-busy/);
});

test("free-busy-query answers a VFREEBUSY of the busy times: events, series, exceptions; free time and hidden events do not count", async (t) => {
	const { env, key, sql } = await fixture(t);
	// DAV events: busy, an overlapping one (merged), tentative, transparent, cancelled, an all-day one (read in the user's zone), a series with an EXDATE.
	assert.equal((await put(env, key, "busy", ics("busy", []))).status, 201);
	assert.equal((await put(env, key, "overlap", ics("overlap", [], "20270105T103000Z", "20270105T113000Z"))).status, 201);
	assert.equal((await put(env, key, "tent", ics("tent", ["STATUS:TENTATIVE"], "20270105T130000Z", "20270105T140000Z"))).status, 201);
	assert.equal((await put(env, key, "free", ics("free", ["TRANSP:TRANSPARENT"], "20270105T150000Z", "20270105T160000Z"))).status, 201);
	assert.equal((await put(env, key, "gone", ics("gone", ["STATUS:CANCELLED"], "20270105T170000Z", "20270105T180000Z"))).status, 201);
	assert.equal((await put(env, key, "allday", ics("allday", [], ";VALUE=DATE:20270106", ";VALUE=DATE:20270107"))).status, 201);
	assert.equal((await put(env, key, "series", ics("series", ["RRULE:FREQ=DAILY;COUNT=4", "EXDATE:20270108T090000Z"], "20270107T090000Z", "20270107T093000Z"))).status, 201);
	// A tentative stretch inside a confirmed one is not listed twice.
	assert.equal((await put(env, key, "inside", ics("inside", ["STATUS:TENTATIVE"], "20270105T104500Z", "20270105T110000Z"))).status, 201);
	// Native rows: a declined and an unanswered invitation are not on the calendar.
	addEvent(sql, { id: "nat", starts_at: sec("2027-01-11T08:00:00Z"), ends_at: sec("2027-01-11T09:00:00Z") });
	addEvent(sql, { id: "dec", starts_at: sec("2027-01-05T20:00:00Z"), ends_at: sec("2027-01-05T21:00:00Z"), response_status: "declined" });
	addEvent(sql, { id: "pending", starts_at: sec("2027-01-05T22:00:00Z"), ends_at: sec("2027-01-05T23:00:00Z"), response_status: "needs-action" });
	const response = await report(env, CAL, key, fbq(...WINDOW));
	assert.equal(response.status, 200);
	assert.match(response.headers.get("Content-Type"), /^text\/calendar/);
	const text = await response.text();
	assert.match(text, /^BEGIN:VCALENDAR\r\nVERSION:2\.0\r\n/);
	assert.match(text, /BEGIN:VFREEBUSY\r\nDTSTART:20270105T000000Z\r\nDTEND:20270112T000000Z\r\nDTSTAMP:\d{8}T\d{6}Z\r\n/);
	const periods = freebusy(text);
	assert.deepEqual(periods.BUSY, ["20270105T100000Z/20270105T113000Z", "20270105T230000Z/20270106T230000Z", "20270107T090000Z/20270107T093000Z", "20270109T090000Z/20270109T093000Z", "20270110T090000Z/20270110T093000Z", "20270111T080000Z/20270111T090000Z"]);
	// The all-day event is the user's day (Europe/Berlin here), not a UTC one.
	assert.deepEqual(periods["BUSY-TENTATIVE"], ["20270105T130000Z/20270105T140000Z"]);
	// Nothing but times leaves: no titles, UIDs or guests.
	assert.doesNotMatch(text, /secret|UID|SUMMARY|ATTENDEE|ORGANIZER/);
});

test("free-busy-query counts a moved occurrence of a series where it now is and not where it was", async (t) => {
	const { env, key } = await fixture(t);
	const body = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//t//EN",
		"BEGIN:VEVENT", "UID:moved", "DTSTAMP:20261201T000000Z", "DTSTART:20270105T090000Z", "DTEND:20270105T093000Z", "RRULE:FREQ=DAILY;COUNT=3", "SUMMARY:s", "END:VEVENT",
		"BEGIN:VEVENT", "UID:moved", "DTSTAMP:20261201T000000Z", "RECURRENCE-ID:20270106T090000Z", "DTSTART:20270106T150000Z", "DTEND:20270106T160000Z", "SUMMARY:s moved", "END:VEVENT", "END:VCALENDAR", ""].join("\r\n");
	assert.equal((await put(env, key, "moved", body)).status, 201);
	const periods = freebusy(await (await report(env, CAL, key, fbq(...WINDOW))).text());
	assert.deepEqual(periods.BUSY, ["20270105T090000Z/20270105T093000Z", "20270106T150000Z/20270106T160000Z", "20270107T090000Z/20270107T093000Z"]);
});

test("free-busy-query clips to the window and answers an empty VFREEBUSY for free time", async (t) => {
	const { env, key } = await fixture(t);
	await put(env, key, "busy", ics("busy", [], "20270105T100000Z", "20270105T120000Z"));
	const clipped = freebusy(await (await report(env, CAL, key, fbq("20270105T110000Z", "20270105T230000Z"))).text());
	assert.deepEqual(clipped.BUSY, ["20270105T110000Z/20270105T120000Z"]);
	const empty = await report(env, CAL, key, fbq("20270301T000000Z", "20270302T000000Z"));
	assert.equal(empty.status, 200);
	const text = await empty.text();
	assert.match(text, /BEGIN:VFREEBUSY[\s\S]*END:VFREEBUSY/);
	assert.doesNotMatch(text, /FREEBUSY;/);
});

test("free-busy-query refuses a malformed or oversized request", async (t) => {
	const { env, key } = await fixture(t);
	const status = async (body, depth) => (await report(env, CAL, key, body, depth)).status;
	assert.equal(await status(`<C:free-busy-query ${NS}/>`), 400, "no time-range");
	assert.equal(await status(fbq("20270105T000000Z", undefined)), 400, "no end");
	assert.equal(await status(fbq(undefined, "20270105T000000Z")), 400, "no start");
	assert.equal(await status(fbq("20270110T000000Z", "20270105T000000Z")), 400, "end before start");
	assert.equal(await status(fbq("20270105T000000Z", "20270105T000000Z")), 400, "empty window");
	assert.equal(await status(fbq("2027-01-05", "20270111T000000Z")), 400, "not a UTC date-time");
	assert.equal(await status(fbq("20270230T000000Z", "20270311T000000Z")), 400, "a date that does not exist");
	assert.equal(await status(`<C:free-busy-query ${NS}><C:time-range start="20270105T000000Z" end="20270111T000000Z"/><C:time-range start="20270105T000000Z" end="20270111T000000Z"/></C:free-busy-query>`), 400, "two ranges");
	const wide = await report(env, CAL, key, fbq("20270101T000000Z", "20280601T000000Z"));
	assert.equal(wide.status, 403);
	assert.match(await wide.text(), /number-of-matches-within-limits/);
	assert.equal(await status(fbq(...WINDOW), "infinity"), 403);
	// The address book has no free time to ask about.
	const book = await report(env, BOOK, key, fbq(...WINDOW));
	assert.equal(book.status, 403);
	assert.match(await book.text(), /supported-report/);
});

test("free-busy-query shows one user's calendar only: no other user, no other database", async (t) => {
	const a = await fixture(t);
	const b = await fixture(t);
	// The same user id, calendar path and UID in two databases (two tenants): each answers from its own.
	await put(a.env, a.key, "same", ics("same", [], "20270105T100000Z", "20270105T110000Z"));
	await put(b.env, b.key, "same", ics("same", [], "20270106T100000Z", "20270106T110000Z"));
	assert.deepEqual(freebusy(await (await report(a.env, CAL, a.key, fbq(...WINDOW))).text()).BUSY, ["20270105T100000Z/20270105T110000Z"]);
	assert.deepEqual(freebusy(await (await report(b.env, CAL, b.key, fbq(...WINDOW))).text()).BUSY, ["20270106T100000Z/20270106T110000Z"]);
	// Another user of the same database: u2's events are not in u1's answer, and u1 cannot ask for u2's calendar.
	addEvent(a.sql, { id: "theirs", user_id: "u2", starts_at: sec("2027-01-07T12:00:00Z"), ends_at: sec("2027-01-07T13:00:00Z") });
	const mine = freebusy(await (await report(a.env, CAL, a.key, fbq(...WINDOW))).text());
	assert.deepEqual(mine.BUSY, ["20270105T100000Z/20270105T110000Z"]);
	const other = await report(a.env, "/dav/calendars/u2/default/", a.key, fbq(...WINDOW));
	assert.ok([403, 404].includes(other.status), `status ${other.status}`);
	assert.doesNotMatch(await other.text(), /VFREEBUSY|FREEBUSY/);
	// A database without the other tenant's password does not accept it.
	const stranger = await report(b.env, CAL, a.key, fbq(...WINDOW));
	assert.equal(stranger.status, 401);
	assert.doesNotMatch(await stranger.text(), /FREEBUSY/);
});

test("free-busy-query follows the switches: calendar sync off, calendar off for the account, no credentials", async (t) => {
	const { env, key, sql } = await fixture(t);
	assert.equal((await report(env, CAL, undefined, fbq(...WINDOW))).status, 401);
	sql.prepare("UPDATE users SET calendar_enabled = 0 WHERE id = 'u1'").run();
	assert.equal((await report(env, CAL, key, fbq(...WINDOW))).status, 403);
	sql.prepare("UPDATE users SET calendar_enabled = 1 WHERE id = 'u1'").run();
	sql.prepare("UPDATE app_settings SET dav_enabled = 0 WHERE id = 'default'").run();
	clearDavEnabledCache();
	assert.equal((await report(env, CAL, key, fbq(...WINDOW))).status, 404);
});

test("a free-busy-query on a calendar object resource is a 403, whether or not the resource exists", async (t) => {
	const { env, key } = await fixture(t);
	await put(env, key, "ev", ics("ev", [], "20270105T100000Z", "20270105T110000Z"));
	for (const depth of ["0", "1"]) {
		for (const name of ["ev", "nope"]) {
			const response = await report(env, `${CAL}${name}.ics`, key, fbq(...WINDOW), depth);
			assert.equal(response.status, 403, `${name} depth ${depth}`);
			assert.doesNotMatch(await response.text(), /VFREEBUSY|FREEBUSY|secret/);
		}
	}
	// The same question about the calendar itself is still answered.
	assert.equal((await report(env, CAL, key, fbq(...WINDOW), "0")).status, 200);
	// Without a password nothing is said about it.
	assert.equal((await call(env, "REPORT", `${CAL}ev.ics`, { body: `<?xml version="1.0"?>${fbq(...WINDOW)}`, headers: { Depth: "0", ...xml } })).status, 401);
});

test("every report on a calendar object resource is a 403; an unreadable body is told as such (400, 413, 415)", async (t) => {
	const { env, key } = await fixture(t);
	await put(env, key, "ev", ics("ev", [], "20270105T100000Z", "20270105T110000Z"));
	const D = 'xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"';
	const bodies = {
		"calendar-query": `<C:calendar-query ${D}><D:prop><D:getetag/></D:prop><C:filter><C:comp-filter name="VCALENDAR"/></C:filter></C:calendar-query>`,
		"calendar-multiget": `<C:calendar-multiget ${D}><D:prop><D:getetag/><C:calendar-data/></D:prop><D:href>${CAL}ev.ics</D:href></C:calendar-multiget>`,
		"sync-collection": `<D:sync-collection xmlns:D="DAV:"><D:sync-token/><D:sync-level>1</D:sync-level><D:prop><D:getetag/></D:prop></D:sync-collection>`,
		"unknown report": `<D:version-tree xmlns:D="DAV:"/>`,
	};
	for (const name of ["ev", "nope"]) {
		for (const [kind, body] of Object.entries(bodies)) {
			const response = await report(env, `${CAL}${name}.ics`, key, body, "0");
			assert.equal(response.status, 403, `${kind} on ${name}`);
			assert.doesNotMatch(await response.text(), /secret|VEVENT|multistatus/);
		}
	}
	const at = `${CAL}ev.ics`;
	// An empty body is still a 403; a body that cannot be read is not.
	assert.equal((await call(env, "REPORT", at, { key, headers: { Depth: "0", ...xml } })).status, 403);
	assert.equal((await call(env, "REPORT", at, { key, body: "<not-closed", headers: { Depth: "0", ...xml } })).status, 400);
	assert.equal((await call(env, "REPORT", at, { key, body: bodies["calendar-query"], headers: { Depth: "0", "Content-Type": "application/json" } })).status, 415);
	assert.equal((await call(env, "REPORT", at, { key, body: `<?xml version="1.0"?><C:calendar-query ${D}>${" ".repeat(2_000_000)}</C:calendar-query>`, headers: { Depth: "0", ...xml } })).status, 413);
	// No password: nothing is said, whatever the body.
	assert.equal((await call(env, "REPORT", at, { body: bodies["calendar-multiget"], headers: { Depth: "0", ...xml } })).status, 401);
	// The calendar itself still answers.
	assert.equal((await report(env, CAL, key, bodies["calendar-multiget"], "1")).status, 207);
});
