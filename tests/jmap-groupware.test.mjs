import assert from "node:assert/strict";
import test from "node:test";
import { loadApp, sharedMailboxSeed } from "./helpers/real-db.mjs";

const { app, newDatabase } = await loadApp("jmap-groupware", `
	export { buildSession } from "./src/lib/jmap/session.ts";
	export { listAccounts } from "./src/lib/jmap/accounts.ts";
	export { processRequest, SUPPORTED_CAPABILITIES } from "./src/lib/jmap/processor.ts";
	export { applyDirectoryPush } from "./src/lib/dav/directory.ts";
	export { rruleToJs, vcardToContact, instantOf, localDateTime } from "./src/lib/jmap/groupware.ts";
`);

const CAL = "urn:ietf:params:jmap:calendars";
const CON = "urn:ietf:params:jmap:contacts";
const login = (userId, email) => ({ userId, user: { id: userId, email, role: "user" }, scopes: ["jmap"], mailboxIds: null });
const context = (db, env, auth) => ({ env, db, accountId: auth.userId, origin: "http://localhost", createdIds: {}, memo: undefined, auth });
const call = async (ctx, accountId, method, args) =>
	(await app.processRequest(ctx, { using: ["urn:ietf:params:jmap:core", CAL, CON], methodCalls: [[method, { accountId, ...args }, "c"]] })).methodResponses[0];

const T = (iso) => Date.parse(iso) / 1000;
const VCARD = "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:card-1\r\nFN:Taro Yamada\r\nN:Yamada;Taro;;;\r\nEMAIL;TYPE=WORK:taro@example.test\r\nTEL;TYPE=CELL:+81 90 1234 5678\r\nORG:ACME;Sales\r\nNOTE:hello\\, world\r\nEND:VCARD\r\n";

function seed(sqlite) {
	const ev = sqlite.prepare("INSERT INTO calendar_events (id, user_id, title, location, attendees, starts_at, ends_at, time_zone, repeat, repeat_days, reminder_minutes, created_at, updated_at) VALUES (?, 'delegate', ?, ?, ?, ?, ?, ?, ?, '[]', ?, 1, 2)");
	ev.run("e-once", "Lunch", "Cafe", '["guest@example.test"]', T("2026-12-17T03:00:00Z"), T("2026-12-17T04:00:00Z"), "Asia/Tokyo", "none", 15);
	ev.run("e-weekly", "Standup", "", "[]", T("2026-12-14T00:00:00Z"), T("2026-12-14T00:30:00Z"), "Asia/Tokyo", "weekly", null);
	ev.run("e-old", "Last year", "", "[]", T("2025-01-10T00:00:00Z"), T("2025-01-10T01:00:00Z"), null, "none", null);
	sqlite.prepare("INSERT INTO dav_cards (id, user_id, collection_id, name, uid, body, version, fn, emails, size, created_at, updated_at) VALUES ('k1', 'delegate', 'card:delegate', 'k1.vcf', 'card-1', ?, '3.0', 'Taro Yamada', '[\"taro@example.test\"]', ?, 1, 2)").run(VCARD, VCARD.length);
}

const SEED = sharedMailboxSeed("full_access");
const DIRECTORY = { rev: 1, organization: "RE-X", departments: [{ id: "sales", name: "営業部" }], entries: [{ id: "a1", name: "佐藤 花子", extension: "1002", departmentId: "sales", email: "s@one.test", kind: "agent" }, { id: "m1", name: "代表", extension: "9000", kind: "main" }] };

async function fixture(t) {
	const { env, db, sqlite } = await newDatabase(t, SEED);
	seed(sqlite);
	const ctx = context(db, env, login("delegate", "delegate@example.com"));
	return { env, db, sqlite, ctx };
}

test("the session offers calendars and contacts on the login's own first account only", async (t) => {
	const { ctx } = await fixture(t);
	const session = app.buildSession(ctx, "s", await app.listAccounts(ctx));
	assert.ok(CAL in session.capabilities && CON in session.capabilities);
	assert.equal(session.primaryAccounts[CAL], "mb-delegate");
	assert.equal(session.primaryAccounts[CON], "mb-delegate");
	assert.ok(CAL in session.accounts["mb-delegate"].accountCapabilities);
	assert.equal(session.accounts["mb-team"].accountCapabilities[CAL], undefined);
	assert.ok(app.SUPPORTED_CAPABILITIES.has(CAL) && app.SUPPORTED_CAPABILITIES.has(CON));
});

test("a shared mailbox account does not serve calendars or contacts", async (t) => {
	const { ctx } = await fixture(t);
	assert.equal((await call(ctx, "mb-team", "Calendar/get", {}))[1].type, "accountNotSupportedByMethod");
	assert.equal((await call(ctx, "mb-team", "ContactCard/query", {}))[1].type, "accountNotSupportedByMethod");
});

test("Calendar/get returns the one default calendar, read-only", async (t) => {
	const { ctx } = await fixture(t);
	const [name, body] = await call(ctx, "mb-delegate", "Calendar/get", { properties: ["id", "name", "isDefault", "myRights"] });
	assert.equal(name, "Calendar/get");
	assert.equal(body.list.length, 1);
	assert.equal(body.list[0].id, "default");
	assert.equal(body.list[0].isDefault, true);
	assert.equal(body.list[0].myRights.mayReadItems, true);
	assert.equal(body.list[0].myRights.mayWriteAll, false);
	assert.equal(typeof body.state, "string");
});

test("CalendarEvent/query by range returns the events in it, a repeating series on the days it occurs", async (t) => {
	const { ctx } = await fixture(t);
	const [, body] = await call(ctx, "mb-delegate", "CalendarEvent/query", { filter: { operator: "AND", conditions: [{ inCalendars: ["default"] }, { after: "2026-12-17T00:00:00", before: "2026-12-18T00:00:00" }] }, timeZone: "Asia/Tokyo" });
	assert.deepEqual(body.ids, ["e-once"], "Thursday: the lunch, not the Monday series");
	assert.equal(body.total, 1);
	const monday = await call(ctx, "mb-delegate", "CalendarEvent/query", { filter: { after: "2026-12-21T00:00:00", before: "2026-12-22T00:00:00" }, timeZone: "Asia/Tokyo" });
	assert.deepEqual(monday[1].ids, ["e-weekly"], "a later Monday has the repeating series");
	const outside = await call(ctx, "mb-delegate", "CalendarEvent/query", { filter: { after: "2026-12-10T00:00:00", before: "2026-12-11T00:00:00" }, timeZone: "Asia/Tokyo" });
	assert.deepEqual(outside[1].ids, [], "nothing on a day before the series started and no one-off");
	const none = await call(ctx, "mb-delegate", "CalendarEvent/query", { filter: { inCalendars: ["other"] } });
	assert.deepEqual(none[1].ids, []);
	const bad = await call(ctx, "mb-delegate", "CalendarEvent/query", { filter: { operator: "OR", conditions: [] } });
	assert.equal(bad[1].type, "unsupportedFilter");
});

test("CalendarEvent/get gives JSCalendar: local start in the event zone, duration, UTC bounds, alert, participant, recurrence", async (t) => {
	const { ctx } = await fixture(t);
	const [, body] = await call(ctx, "mb-delegate", "CalendarEvent/get", { ids: ["e-once", "e-weekly", "nope"] });
	assert.deepEqual(body.notFound, ["nope"]);
	const once = body.list.find((e) => e.id === "e-once");
	assert.equal(once.title, "Lunch");
	assert.equal(once.start, "2026-12-17T12:00:00");
	assert.equal(once.timeZone, "Asia/Tokyo");
	assert.equal(once.duration, "PT1H");
	assert.equal(once.utcStart, "2026-12-17T03:00:00Z");
	assert.equal(once.utcEnd, "2026-12-17T04:00:00Z");
	assert.deepEqual(once.calendarIds, { default: true });
	assert.equal(once.locations.l1.name, "Cafe");
	assert.equal(once.alerts.a1.trigger.offset, "-PT15M");
	assert.equal(Object.values(once.participants)[0].email, "guest@example.test");
	assert.equal(once.uid, "e-once@mailflare");
	const weekly = body.list.find((e) => e.id === "e-weekly");
	assert.equal(weekly.recurrenceRule.frequency, "weekly");
	assert.equal(weekly.start, "2026-12-14T09:00:00");
	const old = (await call(ctx, "mb-delegate", "CalendarEvent/get", { ids: ["e-old"], properties: ["title", "timeZone", "start"] }))[1].list[0];
	assert.deepEqual(old, { id: "e-old", title: "Last year", timeZone: "Etc/UTC", start: "2025-01-10T00:00:00" });
});

test("another user's event id is not found", async (t) => {
	const { ctx, sqlite } = await fixture(t);
	sqlite.prepare("INSERT INTO calendar_events (id, user_id, title, starts_at, ends_at, created_at, updated_at) VALUES ('theirs', 'admin', 'Private', 1000, 2000, 1, 1)").run();
	const [, body] = await call(ctx, "mb-delegate", "CalendarEvent/get", { ids: ["theirs"] });
	assert.deepEqual(body.list, []);
	assert.deepEqual(body.notFound, ["theirs"]);
});

test("changes methods answer cannotCalculateChanges, writes are refused per object", async (t) => {
	const { ctx } = await fixture(t);
	assert.equal((await call(ctx, "mb-delegate", "CalendarEvent/changes", { sinceState: "x" }))[1].type, "cannotCalculateChanges");
	assert.equal((await call(ctx, "mb-delegate", "ContactCard/changes", { sinceState: "x" }))[1].type, "cannotCalculateChanges");
	const [, set] = await call(ctx, "mb-delegate", "CalendarEvent/set", { create: { n: { title: "x" } }, destroy: ["e-once"] });
	assert.equal(set.notCreated.n.type, "forbidden");
	assert.equal(set.notDestroyed["e-once"].type, "forbidden");
	assert.equal((await call(ctx, "mb-delegate", "CalendarEvent/get", { ids: ["e-once"] }))[1].list.length, 1, "still there");
});

test("AddressBook/get lists the personal book and the directory books, all read-only for directory", async (t) => {
	const { ctx, env } = await fixture(t);
	let [, body] = await call(ctx, "mb-delegate", "AddressBook/get", {});
	assert.deepEqual(body.list.map((b) => b.id), ["default"]);
	await app.applyDirectoryPush(env, DIRECTORY);
	[, body] = await call(ctx, "mb-delegate", "AddressBook/get", {});
	assert.deepEqual(body.list.map((b) => b.id), ["default", "directory", "directory-sales"]);
	assert.equal(body.list[1].name, "全社の電話帳");
	assert.equal(body.list[2].name, "営業部の電話帳");
	assert.ok(body.list.every((b) => b.myRights.mayRead === true && b.myRights.mayWrite === false));
	assert.equal(body.list[0].isDefault, true);
});

test("ContactCard: own cards convert to JSContact; directory cards sit in the company and department books", async (t) => {
	const { ctx, env } = await fixture(t);
	await app.applyDirectoryPush(env, DIRECTORY);
	const all = (await call(ctx, "mb-delegate", "ContactCard/query", {}))[1];
	assert.equal(all.total, 3);
	const own = (await call(ctx, "mb-delegate", "ContactCard/query", { filter: { inAddressBook: "default" } }))[1];
	assert.deepEqual(own.ids, ["c-k1"]);
	const company = (await call(ctx, "mb-delegate", "ContactCard/query", { filter: { inAddressBook: "directory" } }))[1];
	assert.deepEqual([...company.ids].sort(), ["d-a1", "d-m1"]);
	const sales = (await call(ctx, "mb-delegate", "ContactCard/query", { filter: { inAddressBook: "directory-sales" } }))[1];
	assert.deepEqual(sales.ids, ["d-a1"]);
	const found = (await call(ctx, "mb-delegate", "ContactCard/query", { filter: { text: "1002" } }))[1];
	assert.deepEqual(found.ids, ["d-a1"], "search by extension finds the person");
	const [, got] = await call(ctx, "mb-delegate", "ContactCard/get", { ids: ["c-k1", "d-a1", "zzz"] });
	assert.deepEqual(got.notFound, ["zzz"]);
	const taro = got.list.find((c) => c.id === "c-k1");
	assert.equal(taro.name.full, "Taro Yamada");
	assert.equal(taro.name.components.find((c) => c.kind === "surname").value, "Yamada");
	assert.equal(Object.values(taro.emails)[0].address, "taro@example.test");
	assert.equal(Object.values(taro.phones)[0].number, "+81 90 1234 5678");
	assert.equal(Object.values(taro.organizations)[0].name, "ACME");
	assert.equal(Object.values(taro.notes)[0].note, "hello, world");
	assert.deepEqual(taro.addressBookIds, { default: true });
	const hanako = got.list.find((c) => c.id === "d-a1");
	assert.equal(hanako.name.full, "佐藤 花子");
	assert.deepEqual(hanako.addressBookIds, { directory: true, "directory-sales": true });
	assert.ok(Object.values(hanako.phones).some((p) => p.number === "1002"));
	assert.equal(Object.values(hanako.emails)[0].address, "s@one.test");
	const set = (await call(ctx, "mb-delegate", "ContactCard/set", { update: { "d-a1": { name: { full: "x" } } } }))[1];
	assert.equal(set.notUpdated["d-a1"].type, "forbidden");
});

test("helpers: rrule to JSCalendar, time zone round trip", () => {
	assert.deepEqual(app.rruleToJs("RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,FR", "Asia/Tokyo"), { "@type": "RecurrenceRule", frequency: "weekly", interval: 2, byDay: [{ "@type": "NDay", day: "mo" }, { "@type": "NDay", day: "fr" }] });
	assert.equal(app.rruleToJs("RRULE:FREQ=MONTHLY;BYDAY=2TU;UNTIL=20270101T000000Z", "Asia/Tokyo").until, "2027-01-01T09:00:00");
	assert.equal(app.rruleToJs("RRULE:FREQ=NOPE", null), null);
	const at = app.instantOf("2026-12-17T12:00:00", "Asia/Tokyo");
	assert.equal(at.toISOString(), "2026-12-17T03:00:00.000Z");
	assert.equal(app.localDateTime(at, "America/New_York"), "2026-12-16T22:00:00");
});
