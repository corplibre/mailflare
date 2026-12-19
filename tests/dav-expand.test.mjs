import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-dav-expand-"));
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
const report = (env, path, key, body, depth = "1") => call(env, "REPORT", path, { key, body: `<?xml version="1.0"?>${body}`, headers: { Depth: depth, ...xml } });
const NS = `xmlns:A="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:R="urn:ietf:params:xml:ns:carddav"`;

let counter = 0;
function addEvent(sql, fields = {}) {
	const row = { id: `evt${++counter}`, user_id: "u1", title: "Event", description: "", location: "", starts_at: sec("2026-11-02T17:00:00Z"), ends_at: sec("2026-11-02T18:00:00Z"), repeat: "none", repeat_days: "[]", excluded_occurrences: "[]", time_zone: null, response_status: null, rrule: null, recurrence_id: null, dav_object_id: null, all_day: 0, created_at: 1, updated_at: sec("2026-11-01T00:00:00Z"), ...fields };
	const names = Object.keys(row);
	sql.prepare(`INSERT INTO calendar_events (${names.join(", ")}) VALUES (${names.map((n) => `@${n}`).join(", ")})`).run(row);
	return row.id;
}
const etagOf = (text, name) => text.match(new RegExp(`${name}</D:href><D:propstat><D:prop><D:getetag>&quot;(\\w+)&quot;`))?.[1];


const ics = (uid, lines, start = "20270105T100000Z", end = "20270105T110000Z") => ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//t//EN", "BEGIN:VEVENT", `UID:${uid}`, "DTSTAMP:20261201T000000Z", `DTSTART${start.includes(":") || start.includes("=") ? start : `:${start}`}`, `DTEND${end.includes(":") || end.includes("=") ? end : `:${end}`}`, `SUMMARY:secret-${uid}`, ...lines, "END:VEVENT", "END:VCALENDAR", ""].join("\r\n");
const put = (env, key, name, body, path = CAL) => call(env, "PUT", `${path}${name}.ics`, { key, body, headers: { "Content-Type": "text/calendar" } });

const calendarQuery = (data, extra = "") => `<C:calendar-query ${NS}><A:prop><A:getetag/>${data}</A:prop><C:filter><C:comp-filter name="VCALENDAR"><C:comp-filter name="VEVENT">${extra}</C:comp-filter></C:comp-filter></C:filter></C:calendar-query>`;
const expand = (start, end) => `<C:calendar-data><C:expand start="${start}" end="${end}"/></C:calendar-data>`;
const limitSet = (start, end) => `<C:calendar-data><C:limit-recurrence-set start="${start}" end="${end}"/></C:calendar-data>`;
const uidIs = (uid) => `<C:prop-filter name="UID"><C:text-match>${uid}</C:text-match></C:prop-filter>`;
/** The VEVENTs of a calendar-data answer as arrays of their lines, with the XML escaping undone. */
function vevents(text) {
	const data = text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/\r\n[ \t]/g, "");
	return [...data.matchAll(/BEGIN:VEVENT\r\n([\s\S]*?)\r\nEND:VEVENT/g)].map((m) => m[1].split("\r\n"));
}
const prop = (event, name) => event.find((line) => line.startsWith(`${name}:`) || line.startsWith(`${name};`));
const SERIES = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//t//EN",
	"BEGIN:VTIMEZONE", "TZID:Asia/Tokyo", "BEGIN:STANDARD", "DTSTART:19700101T000000", "TZOFFSETFROM:+0900", "TZOFFSETTO:+0900", "END:STANDARD", "END:VTIMEZONE",
	"BEGIN:VEVENT", "UID:series", "DTSTAMP:20261201T000000Z", "DTSTART;TZID=Asia/Tokyo:20270107T180000", "DTEND;TZID=Asia/Tokyo:20270107T190000", "RRULE:FREQ=DAILY;COUNT=6", "EXDATE;TZID=Asia/Tokyo:20270108T180000", "SUMMARY:Standup", "LOCATION:Room 1", "END:VEVENT",
	"BEGIN:VEVENT", "UID:series", "DTSTAMP:20261201T000000Z", "RECURRENCE-ID;TZID=Asia/Tokyo:20270109T180000", "DTSTART;TZID=Asia/Tokyo:20270109T200000", "DTEND;TZID=Asia/Tokyo:20270109T210000", "SUMMARY:Standup late", "END:VEVENT",
	"END:VCALENDAR", ""].join("\r\n");

test("expand returns one VEVENT per occurrence in the window: UTC times, a RECURRENCE-ID each, no rule, exceptions in place, no VTIMEZONE", async (t) => {
	const { env, key } = await fixture(t);
	assert.equal((await put(env, key, "series", SERIES)).status, 201);
	const response = await report(env, CAL, key, calendarQuery(expand("20270107T000000Z", "20270111T000000Z"), uidIs("series")));
	assert.equal(response.status, 207);
	const text = await response.text();
	const events = vevents(text);
	// 18:00 JST is 09:00Z; the 8th is excluded and the 9th is moved to 20:00 JST (11:00Z).
	assert.deepEqual(events.map((e) => prop(e, "DTSTART")), ["DTSTART:20270107T090000Z", "DTSTART:20270109T110000Z", "DTSTART:20270110T090000Z"]);
	assert.deepEqual(events.map((e) => prop(e, "DTEND")), ["DTEND:20270107T100000Z", "DTEND:20270109T120000Z", "DTEND:20270110T100000Z"]);
	assert.deepEqual(events.map((e) => prop(e, "RECURRENCE-ID")), ["RECURRENCE-ID:20270107T090000Z", "RECURRENCE-ID:20270109T090000Z", "RECURRENCE-ID:20270110T090000Z"]);
	assert.deepEqual(events.map((e) => prop(e, "SUMMARY")), ["SUMMARY:Standup", "SUMMARY:Standup late", "SUMMARY:Standup"]);
	for (const event of events) {
		assert.equal(prop(event, "UID"), "UID:series");
		assert.ok(!prop(event, "RRULE") && !prop(event, "EXDATE") && !prop(event, "RDATE"));
	}
	assert.doesNotMatch(text.replace(/&lt;/g, "<"), /VTIMEZONE/);
	assert.equal(prop(events[0], "LOCATION"), "LOCATION:Room 1");
});

test("expand answers the same ETag as a plain query and leaves the stored object alone", async (t) => {
	const { env, key } = await fixture(t);
	await put(env, key, "series", SERIES);
	const plain = await (await report(env, CAL, key, calendarQuery("<C:calendar-data/>", uidIs("series")))).text();
	const expanded = await (await report(env, CAL, key, calendarQuery(expand("20270107T000000Z", "20270111T000000Z"), uidIs("series")))).text();
	assert.equal(etagOf(expanded, "series.ics"), etagOf(plain, "series.ics"));
	const got = await (await call(env, "GET", `${CAL}series.ics`, { key })).text();
	assert.match(got, /RRULE:FREQ=DAILY;COUNT=6/);
	assert.match(plain.replace(/&lt;/g, "<"), /RRULE:FREQ=DAILY;COUNT=6/);
});

test("expand returns a single event as itself in UTC, an all-day event as the instants of its days, and a native series from its rows", async (t) => {
	const { env, key, sql } = await fixture(t);
	await put(env, key, "one", ics("one", [], ";TZID=Asia/Tokyo:20270105T100000", ";TZID=Asia/Tokyo:20270105T110000"));
	await put(env, key, "day", ics("day", [], ";VALUE=DATE:20270106", ";VALUE=DATE:20270107"));
	addEvent(sql, { id: "weekly", repeat: "weekly", repeat_days: "[1]", starts_at: sec("2027-01-04T08:00:00Z"), ends_at: sec("2027-01-04T09:00:00Z"), excluded_occurrences: JSON.stringify([Date.parse("2027-01-11T08:00:00Z")]) });
	const text = await (await report(env, CAL, key, calendarQuery(expand("20270104T000000Z", "20270125T000000Z")))).text();
	const events = vevents(text);
	const by = (uid) => events.filter((e) => prop(e, "UID") === `UID:${uid}`);
	const [one] = by("one");
	assert.equal(prop(one, "DTSTART"), "DTSTART:20270105T010000Z");
	assert.equal(prop(one, "DTEND"), "DTEND:20270105T020000Z");
	assert.equal(prop(one, "RECURRENCE-ID"), undefined);
	const [day] = by("day");
	// The all-day event is the user's day (Europe/Berlin), returned as UTC date-times (RFC 4791 9.6.5), not as dates.
	assert.equal(prop(day, "DTSTART"), "DTSTART:20270105T230000Z");
	assert.equal(prop(day, "DTEND"), "DTEND:20270106T230000Z");
	assert.ok(!text.includes("VALUE=DATE"), "no date value is left in an expanded answer");
	const weekly = events.filter((e) => prop(e, "UID") === "UID:weekly@mailflare");
	assert.deepEqual(weekly.map((e) => prop(e, "DTSTART")), ["DTSTART:20270104T080000Z", "DTSTART:20270118T080000Z"]);
	assert.deepEqual(weekly.map((e) => prop(e, "RECURRENCE-ID")), ["RECURRENCE-ID:20270104T080000Z", "RECURRENCE-ID:20270118T080000Z"]);
});

test("limit-recurrence-set keeps the master with its rule and the exceptions that fall in the window", async (t) => {
	const { env, key } = await fixture(t);
	await put(env, key, "series", SERIES);
	const inWindow = vevents(await (await report(env, CAL, key, calendarQuery(limitSet("20270109T000000Z", "20270110T000000Z"), uidIs("series")))).text());
	assert.equal(inWindow.length, 2);
	assert.ok(prop(inWindow[0], "RRULE") && !prop(inWindow[0], "RECURRENCE-ID"));
	assert.match(prop(inWindow[1], "RECURRENCE-ID"), /20270109/);
	const outside = vevents(await (await report(env, CAL, key, calendarQuery(limitSet("20270301T000000Z", "20270302T000000Z"), uidIs("series")))).text());
	assert.equal(outside.length, 1);
	assert.ok(prop(outside[0], "RRULE"));
	// The zone of the master is still described.
	assert.match((await (await report(env, CAL, key, calendarQuery(limitSet("20270109T000000Z", "20270110T000000Z"), uidIs("series")))).text()).replace(/&lt;/g, "<"), /BEGIN:VTIMEZONE/);
});

test("expand and limit-recurrence-set work in a multiget too", async (t) => {
	const { env, key } = await fixture(t);
	await put(env, key, "series", SERIES);
	const body = `<C:calendar-multiget ${NS}><A:prop>${expand("20270110T000000Z", "20270111T000000Z")}</A:prop><A:href>${CAL}series.ics</A:href></C:calendar-multiget>`;
	const events = vevents(await (await report(env, CAL, key, body)).text());
	assert.deepEqual(events.map((e) => prop(e, "DTSTART")), ["DTSTART:20270110T090000Z"]);
});

test("a malformed or oversized expand is refused before anything is read; other media types still are", async (t) => {
	const { env, key } = await fixture(t);
	const status = async (data) => (await report(env, CAL, key, calendarQuery(data))).status;
	assert.equal(await status(`<C:calendar-data><C:expand start="20270107T000000Z"/></C:calendar-data>`), 400);
	assert.equal(await status(expand("20270111T000000Z", "20270107T000000Z")), 400);
	assert.equal(await status(expand("2027-01-07", "20270111T000000Z")), 400);
	assert.equal(await status(`<C:calendar-data><C:expand start="20270107T000000Z" end="20270111T000000Z"/><C:limit-recurrence-set start="20270107T000000Z" end="20270111T000000Z"/></C:calendar-data>`), 400);
	const wide = await report(env, CAL, key, calendarQuery(expand("20270101T000000Z", "20280601T000000Z")));
	assert.equal(wide.status, 403);
	assert.match(await wide.text(), /number-of-matches-within-limits/);
	const other = await report(env, CAL, key, calendarQuery(`<C:calendar-data content-type="application/json"/>`));
	assert.equal(other.status, 403);
	assert.match(await other.text(), /supported-calendar-data/);
});

test("expand of an all-day series gives each day as UTC instants with the day's own RECURRENCE-ID", async (t) => {
	const { env, key } = await fixture(t);
	await put(env, key, "days", ics("days", ["RRULE:FREQ=DAILY;COUNT=3"], ";VALUE=DATE:20270111", ";VALUE=DATE:20270112"));
	const events = vevents(await (await report(env, CAL, key, calendarQuery(expand("20270110T000000Z", "20270114T000000Z"), uidIs("days")))).text());
	// Berlin (UTC+1) midnights.
	assert.deepEqual(events.map((e) => prop(e, "DTSTART")), ["DTSTART:20270110T230000Z", "DTSTART:20270111T230000Z", "DTSTART:20270112T230000Z"]);
	assert.deepEqual(events.map((e) => prop(e, "DTEND")), ["DTEND:20270111T230000Z", "DTEND:20270112T230000Z", "DTEND:20270113T230000Z"]);
	assert.deepEqual(events.map((e) => prop(e, "RECURRENCE-ID")), ["RECURRENCE-ID:20270110T230000Z", "RECURRENCE-ID:20270111T230000Z", "RECURRENCE-ID:20270112T230000Z"]);
	assert.ok(events.every((e) => !prop(e, "RRULE")));
});
