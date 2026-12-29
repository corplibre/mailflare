import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { loadApp } from "./helpers/real-db.mjs";

const { app, newDatabase } = await loadApp("jmap-calendar-contacts", `
	export { buildSession } from "./src/lib/jmap/session.ts";
	export { listAccounts } from "./src/lib/jmap/accounts.ts";
	export { processRequest } from "./src/lib/jmap/processor.ts";
	export { davRights } from "./src/lib/jmap/dav/common.ts";
	export { offersDirectory } from "./src/lib/jmap/dav/principals.ts";
	export { handleDavRequest } from "./src/lib/dav/handler.ts";
	export { clearDavEnabledCache } from "./src/lib/dav/settings.ts";
	export { generateAppPassword } from "./src/lib/api-keys.ts";
	export { registerInboundInvite } from "./src/lib/calendar/invite-store.ts";
	export { FileBucket } from "./server/runtime/file-bucket.ts";
	export { applyDirectoryPush } from "./src/lib/dav/directory.ts";
	export { putCard } from "./src/lib/dav/card-write.ts";
`, {
	// No mail leaves a test: what would be sent is collected, and an address in `failing` is refused.
	mocks: {
		"@/lib/email/send": `export async function sendEmail(env, input) {
			const to = [input.to].flat()[0];
			if (env.failing?.includes(to)) throw new Error("refused");
			env.sent.push({ from: input.from, to, subject: input.subject, ics: new TextDecoder().decode(input.attachments[0].content) });
			return { messageId: "m" };
		}`,
	},
});

const buckets = mkdtempSync(join(tmpdir(), "jmap-dav-"));
after(() => rmSync(buckets, { recursive: true, force: true }));

// Fictitious people: alice and bob share corp.test; mallory runs another organisation on other.test.
const SEED = `
	INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES
		('alice', 'alice@corp.test', 'x', 'Alice Example', 'admin', 1),
		('bob', 'bob@corp.test', 'x', 'Bob Example', 'user', 1),
		('mallory', 'mallory@other.test', 'x', 'Mallory Example', 'user', 1);
	INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('d1', 'alice', 'corp.test', 'z1', 'active', 1), ('d2', 'mallory', 'other.test', 'z2', 'active', 1);
	INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, use_all_domains, created_at) VALUES
		('mb-alice', 'alice', 'd1', 'alice', 'personal', 0, 1),
		('mb-bob', 'bob', 'd1', 'bob', 'personal', 0, 1),
		('mb-mallory', 'mallory', 'd2', 'mallory', 'personal', 0, 1);
	UPDATE app_settings SET dav_enabled = 1, dav_contacts_enabled = 1 WHERE id = 'default';
`;

async function world(t, { directory = "corp.test,other.test" } = {}) {
	app.clearDavEnabledCache();
	const { env, sqlite, db } = await newDatabase(t, SEED);
	Object.assign(env, { BUCKET: new app.FileBucket(mkdtempSync(join(buckets, "b-"))), DIRECTORY_DOMAINS: directory, sent: [] });
	const auth = (id, over = {}) => {
		const domain = id === "mallory" ? "other.test" : "corp.test";
		return { keyKind: "app", keyId: "k", userId: id, email: `${id}@${domain}`, scopes: ["jmap", "dav"], mailboxIds: null, user: { id, email: `${id}@${domain}`, name: id, role: "user", calendarEnabled: true, timeZone: "Asia/Tokyo" }, ...over };
	};
	const context = (id, over) => ({ env, db, accountId: id, origin: "https://mail.corp.test", createdIds: {}, auth: auth(id, over) });
	const call = async (id, method, args = {}, over) => (await app.processRequest(context(id, over), { using: ["urn:ietf:params:jmap:core"], methodCalls: [[method, { accountId: `mb-${id}`, ...args }, "c"]] })).methodResponses[0];
	const ok = async (id, method, args) => {
		const [name, result] = await call(id, method, args);
		assert.equal(name, method, JSON.stringify(result));
		return result;
	};
	const create = async (id, type, value, args = {}) => {
		const result = await ok(id, `${type}/set`, { create: { n: value }, ...args });
		assert.ok(result.created.n, JSON.stringify(result.notCreated));
		return result.created.n;
	};
	const update = async (id, type, object, patch, args = {}) => {
		const result = await ok(id, `${type}/set`, { update: { [object]: patch }, ...args });
		assert.deepEqual(result.notUpdated, {});
	};
	const get = async (id, type, object) => (await ok(id, `${type}/get`, { ids: [object] })).list[0];
	return { env, sqlite, db, context, call, ok, create, update, get };
}

async function davClient(w, user) {
	const key = await app.generateAppPassword();
	w.sqlite.prepare("INSERT INTO api_keys (id, user_id, name, prefix, key_hash, key_sha256, kind, scopes, created_at) VALUES (?, ?, 'phone', ?, ?, ?, 'app', '[\"dav\"]', 1)").run(`k-${user}`, user, key.prefix, key.hash, key.sha256);
	return async (method, path, body, headers = {}) => {
		const response = await app.handleDavRequest(new Request(`https://mail.corp.test${path}`, { method, body, headers: { Authorization: `Basic ${Buffer.from(`x:${key.fullKey}`).toString("base64")}`, ...headers } }), w.env);
		return { status: response.status, text: (await response.text()).replace(/\r\n /g, "") };
	};
}

const EVENT = { "@type": "Event", title: "Planning", start: "2027-03-02T10:00:00", timeZone: "Asia/Tokyo", duration: "PT1H", calendarIds: { default: true } };
const guests = (...emails) => ({
	organizerCalendarAddress: "mailto:alice@corp.test",
	participants: Object.fromEntries([
		["o", { "@type": "Participant", calendarAddress: "mailto:alice@corp.test", roles: { owner: true }, participationStatus: "accepted" }],
		...emails.map((email, i) => [`g${i}`, { "@type": "Participant", calendarAddress: `mailto:${email}`, roles: { attendee: true }, participationStatus: "needs-action", expectReply: true }]),
	]),
});

test("calendar and contacts are offered on the login's own account only, with the DAV permissions", async (t) => {
	const w = await world(t);
	const session = async (over) => {
		const ctx = w.context("alice", over);
		return app.buildSession(ctx, "s", await app.listAccounts(ctx), { calendars: await app.davRights(ctx, "calendars"), contacts: await app.davRights(ctx, "contacts"), directory: await app.offersDirectory(ctx) });
	};
	const full = await session();
	for (const name of ["calendars", "contacts", "principals", "principals:availability"]) assert.ok(full.capabilities[`urn:ietf:params:jmap:${name}`], name);
	assert.equal(full.primaryAccounts["urn:ietf:params:jmap:calendars"], "mb-alice");
	for (const over of [{ scopes: ["jmap"] }, { mailboxIds: ["mb-alice"] }]) {
		assert.equal((await session(over)).capabilities["urn:ietf:params:jmap:calendars"], undefined, JSON.stringify(over));
		assert.equal((await w.call("alice", "CalendarEvent/get", { ids: [] }, over))[1].type, "accountNotSupportedByMethod");
		assert.equal((await w.call("alice", "ContactCard/get", { ids: [] }, over))[1].type, "accountNotSupportedByMethod");
	}
	assert.equal((await w.call("alice", "Calendar/get", { ids: null }, { scopes: ["jmap"], keyKind: "device" }))[0], "Calendar/get", "a signed-in person");
});

test("an event made over JMAP is the CalDAV event, and an update keeps what JMAP does not know", async (t) => {
	const w = await world(t);
	const dav = await davClient(w, "alice");
	const since = (await w.ok("alice", "CalendarEvent/get", { ids: [] })).state;
	const made = await w.create("alice", "CalendarEvent", { ...EVENT, description: "notes", locations: { l: { "@type": "Location", name: "Room 1" } }, alerts: { a: { "@type": "Alert", trigger: { "@type": "OffsetTrigger", offset: "-PT15M" }, action: "display" } } });
	assert.equal(made.utcStart, "2027-03-02T01:00:00Z");
	const path = `/dav/calendars/alice/default/`;
	const report = await dav("REPORT", path, `<C:calendar-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><D:prop><C:calendar-data/></D:prop><C:filter><C:comp-filter name="VCALENDAR"/></C:filter></C:calendar-query>`, { Depth: "1", "Content-Type": "application/xml" });
	assert.equal(report.status, 207, report.text);
	assert.match(report.text, /SUMMARY:Planning/);
	assert.match(report.text, /TRIGGER:-PT15M/);
	const href = /<D:href>([^<]+\.ics)<\/D:href>/.exec(report.text)[1];

	// A CalDAV client adds properties of its own; JMAP then changes the title.
	const body = (await dav("GET", href)).text.replace("SUMMARY:Planning", "SUMMARY:Planning\r\nX-VENDOR-NOTE:keep me\r\nGEO:35.0;139.0").replace(/\r?\n/g, "\r\n");
	assert.equal((await dav("PUT", href, body, { "Content-Type": "text/calendar" })).status, 204);
	await w.update("alice", "CalendarEvent", made.id, { title: "Planning v2" });
	const after = (await dav("GET", href)).text;
	for (const line of ["SUMMARY:Planning v2", "X-VENDOR-NOTE:keep me", "GEO:35.0;139.0", "LOCATION:Room 1", "DESCRIPTION:notes", "DTSTART;TZID=Asia/Tokyo:20270302T100000"]) assert.ok(after.includes(line), `${line}\n${after}`);
	assert.equal((await w.get("alice", "CalendarEvent", made.id)).title, "Planning v2");
	assert.deepEqual((await w.ok("alice", "CalendarEvent/changes", { sinceState: since })).created, [made.id]);

	// A series with one occurrence moved and one removed.
	await w.update("alice", "CalendarEvent", made.id, { recurrenceRule: { frequency: "weekly", count: 4 } });
	await w.update("alice", "CalendarEvent", made.id, { "recurrenceOverrides/2027-03-09T10:00:00": { start: "2027-03-09T15:00:00" }, "recurrenceOverrides/2027-03-16T10:00:00": { excluded: true } });
	const series = await w.get("alice", "CalendarEvent", made.id);
	assert.equal(series.recurrenceRule.count, 4);
	assert.equal(series.recurrenceOverrides["2027-03-09T10:00:00"].start, "2027-03-09T15:00:00");
	assert.deepEqual(series.recurrenceOverrides["2027-03-16T10:00:00"], { excluded: true });
	const inRange = (after, before) => w.ok("alice", "CalendarEvent/query", { timeZone: "Asia/Tokyo", filter: { after, before } });
	assert.deepEqual((await inRange("2027-03-09T00:00:00", "2027-03-10T00:00:00")).ids, [made.id]);
	assert.deepEqual((await inRange("2027-03-16T00:00:00", "2027-03-17T00:00:00")).ids, []);

	await w.ok("alice", "CalendarEvent/set", { destroy: [made.id] });
	assert.equal((await dav("GET", href)).status, 404);
	assert.deepEqual((await w.ok("alice", "CalendarEvent/query", {})).ids, []);
});

test("what cannot be kept is refused, never silently dropped", async (t) => {
	const w = await world(t);
	for (const value of [{ ...EVENT, links: { a: { href: "https://example.test" } } }, { ...EVENT, "@type": "Task" }, { ...EVENT, recurrenceRule: { frequency: "hourly" } }, { ...EVENT, calendarIds: { other: true } }]) {
		assert.equal((await w.ok("alice", "CalendarEvent/set", { create: { n: value } })).notCreated.n.type, "invalidProperties", JSON.stringify(value));
	}
	assert.equal((await w.ok("alice", "Calendar/set", { create: { n: { name: "Private" } } })).notCreated.n.type, "forbidden");
	assert.equal((await w.ok("alice", "CalendarEvent/set", { update: { h333333: {} } })).notUpdated.h333333.type, "invalidProperties");
});

test("a contact made over JMAP is the CardDAV card, and an update keeps what JMAP does not know", async (t) => {
	const w = await world(t);
	const dav = await davClient(w, "alice");
	const made = await w.create("alice", "ContactCard", { "@type": "Card", version: "1.0", uid: "urn:uuid:11111111-1111-1111-1111-111111111111", addressBookIds: { default: true }, name: { components: [{ kind: "given", value: "Dana" }, { kind: "surname", value: "Sample" }] }, emails: { e: { address: "dana@example.test", contexts: { work: true } } }, phones: { p: { number: "+81 3 0000 0000", features: { mobile: true } } } });
	const list = await dav("PROPFIND", "/dav/addressbooks/alice/default/", undefined, { Depth: "1" });
	const href = [...list.text.matchAll(/<D:href>([^<]+\.vcf)<\/D:href>/g)].map((m) => m[1])[0];
	assert.ok(href, list.text);
	const body = (await dav("GET", href)).text;
	assert.match(body, /FN:Dana Sample/);
	assert.equal((await dav("PUT", href, body.replace("END:VCARD", "item1.X-CUSTOM:keep me\r\nitem2.EMAIL:second@example.test\r\nitem2.X-ABLABEL:Club\r\nPHOTO;ENCODING=b;TYPE=JPEG:/9j/AAAA\r\nEND:VCARD"), { "Content-Type": "text/vcard" })).status, 204);
	const seen = await w.get("alice", "ContactCard", made.id);
	assert.equal(Object.keys(seen.emails).length, 2);
	assert.match(seen.media.m1.uri, /^data:image\/jpeg;base64,/);
	await w.update("alice", "ContactCard", made.id, { "emails/e1/address": "dana2@example.test", notes: { n: { note: "met at the fair" } } });
	const after = (await dav("GET", href)).text;
	for (const line of ["item1.X-CUSTOM:keep me", "item2.EMAIL:second@example.test", "item2.X-ABLABEL:Club", "PHOTO;ENCODING=b", "dana2@example.test", "NOTE:met at the fair", "FN:Dana Sample"]) assert.ok(after.includes(line), `${line}\n${after}`);
	assert.deepEqual((await w.ok("alice", "ContactCard/query", { filter: { text: "fair" } })).ids, [made.id]);
	await w.ok("alice", "ContactCard/set", { destroy: [made.id] });
	assert.equal((await dav("GET", href)).status, 404);
});

test("another user's events and cards cannot be read, changed, removed or found", async (t) => {
	const w = await world(t);
	const event = await w.create("alice", "CalendarEvent", EVENT);
	const card = await w.create("alice", "ContactCard", { name: { full: "Secret Person" } });
	for (const [type, object] of [["CalendarEvent", event], ["ContactCard", card]]) {
		assert.deepEqual((await w.ok("bob", `${type}/get`, { ids: [object.id] })).notFound, [object.id]);
		const set = await w.ok("bob", `${type}/set`, { update: { [object.id]: { title: "x" } }, destroy: [object.id] });
		assert.equal(set.notUpdated[object.id].type, "notFound");
		assert.equal(set.notDestroyed[object.id].type, "notFound");
		assert.deepEqual((await w.ok("bob", `${type}/query`, {})).ids, []);
		assert.equal((await w.call("bob", `${type}/get`, { accountId: "mb-alice", ids: [object.id] }))[1].type, "accountNotFound");
	}
	assert.deepEqual((await w.ok("bob", "CalendarEvent/query", { filter: { uid: event.uid } })).ids, []);
});

test("invitations: request, change and cancellation go out by mail only when asked", async (t) => {
	const w = await world(t);
	await w.create("alice", "CalendarEvent", { ...EVENT, ...guests("bob@corp.test") });
	assert.equal(w.env.sent.length, 0);
	const made = await w.create("alice", "CalendarEvent", { ...EVENT, ...guests("bob@corp.test", "guest@example.test") }, { sendSchedulingMessages: true });
	assert.deepEqual(w.env.sent.map((m) => [m.from, m.to]), [["alice@corp.test", "bob@corp.test"], ["alice@corp.test", "guest@example.test"]]);
	assert.match(w.env.sent[0].ics, /METHOD:REQUEST/);
	assert.doesNotMatch(w.env.sent[0].ics, /VALARM|SCHEDULE-STATUS/);
	w.env.sent.length = 0;
	await w.update("alice", "CalendarEvent", made.id, { start: "2027-03-02T13:00:00" }, { sendSchedulingMessages: true });
	assert.equal(w.env.sent.length, 2);
	assert.match(w.env.sent[0].ics, /SEQUENCE:1/);
	w.env.sent.length = 0;
	await w.ok("alice", "CalendarEvent/set", { destroy: [made.id], sendSchedulingMessages: true });
	assert.equal(w.env.sent.length, 2);
	assert.match(w.env.sent[0].ics, /METHOD:CANCEL/);

	// A failed delivery is reported, not claimed as sent.
	w.env.failing = ["guest@example.test"];
	const partly = await w.create("alice", "CalendarEvent", { ...EVENT, ...guests("guest@example.test") }, { sendSchedulingMessages: true });
	assert.deepEqual(partly.schedulingFailed, ["guest@example.test"]);
	assert.deepEqual(Object.values(partly.participants).find((p) => p.email === "guest@example.test").scheduleStatus, ["5.1"]);
	// A key that may not send mail cannot make the server send it, and nothing is stored.
	const before = (await w.ok("alice", "CalendarEvent/query", {})).ids.length;
	const [name, error] = await w.call("alice", "CalendarEvent/set", { sendSchedulingMessages: true, create: { n: { ...EVENT, ...guests("bob@corp.test") } } }, { keyKind: "legacy", scopes: ["jmap", "calendar:write"] });
	assert.ok(name === "error" && error.type === "forbidden", JSON.stringify(error));
	assert.equal((await w.ok("alice", "CalendarEvent/query", {})).ids.length, before);
});

async function deliverMail(w, { userId, mailboxId, from, ics }) {
	const messageId = `msg-${Math.random().toString(36).slice(2)}`;
	w.sqlite.prepare("INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, status, created_at) VALUES (?, ?, ?, 'inbound', ?, ?, 'Invitation', 'received', 1)").run(messageId, userId, mailboxId, from, `${userId}@corp.test`);
	const content = new TextEncoder().encode(ics);
	await w.env.BUCKET.put(`att/${messageId}`, content);
	w.sqlite.prepare("INSERT INTO message_attachments (id, message_id, filename, content_type, size, r2_key, created_at) VALUES (?, ?, 'invite.ics', 'text/calendar', ?, ?, 1)").run(`att-${messageId}`, messageId, content.byteLength, `att/${messageId}`);
	await app.registerInboundInvite(w.env, { userId, mailboxId, messageId, senderAddress: from, attachments: [{ filename: "invite.ics", type: "text/calendar", content: content.buffer }] });
}

test("invitations: the guest finds it, answers, and the organizer's copy shows the answer", async (t) => {
	const w = await world(t);
	const made = await w.create("alice", "CalendarEvent", { ...EVENT, ...guests("bob@corp.test") }, { sendSchedulingMessages: true });
	await deliverMail(w, { userId: "bob", mailboxId: "mb-bob", from: "alice@corp.test", ics: w.env.sent[0].ics });
	// Unanswered: not on the calendar, but found by its UID as a client does from the mail.
	assert.deepEqual((await w.ok("bob", "CalendarEvent/query", {})).ids, []);
	const [id] = (await w.ok("bob", "CalendarEvent/query", { filter: { uid: made.uid } })).ids;
	assert.ok(id, "found by uid");
	const invitation = await w.get("bob", "CalendarEvent", id);
	assert.equal(invitation.uid, made.uid);
	assert.equal(invitation.isOrigin, false);
	const [me, mine] = Object.entries(invitation.participants).find(([, p]) => p.email === "bob@corp.test");
	assert.equal(mine.participationStatus, "needs-action");
	w.env.sent.length = 0;
	await w.update("bob", "CalendarEvent", id, { [`participants/${me}/participationStatus`]: "accepted" }, { sendSchedulingMessages: true });
	assert.deepEqual(w.env.sent.map((m) => [m.from, m.to]), [["bob@corp.test", "alice@corp.test"]]);
	assert.match(w.env.sent[0].ics, /METHOD:REPLY[\s\S]*PARTSTAT=ACCEPTED/);
	assert.deepEqual((await w.ok("bob", "CalendarEvent/query", {})).ids, [id]);
	assert.equal(Object.values((await w.get("bob", "CalendarEvent", id)).participants).find((p) => p.email === "bob@corp.test").participationStatus, "accepted");

	await deliverMail(w, { userId: "alice", mailboxId: "mb-alice", from: "bob@corp.test", ics: w.env.sent[0].ics });
	const organizers = await w.get("alice", "CalendarEvent", made.id);
	assert.equal(Object.values(organizers.participants).find((p) => p.email === "bob@corp.test").participationStatus, "accepted");
});

test("free/busy: colleagues of the same organisation see times only; others and other tenants see nothing", async (t) => {
	const w = await world(t);
	const secret = { ...EVENT, title: "SECRET-TITLE", description: "SECRET-DESC", privacy: "private", locations: { l: { name: "SECRET-PLACE" } }, ...guests("secret-guest@example.test") };
	await w.create("alice", "CalendarEvent", secret);
	await w.create("alice", "CalendarEvent", { ...EVENT, start: "2027-03-02T10:30:00" });
	await w.create("alice", "CalendarEvent", { ...EVENT, start: "2027-03-02T14:00:00", freeBusyStatus: "free" });
	await w.create("alice", "CalendarEvent", { ...EVENT, start: "2027-03-02T16:00:00", status: "tentative" });
	await w.create("alice", "CalendarEvent", { ...EVENT, start: "2027-03-01T09:00:00", recurrenceRule: { frequency: "daily", count: 3 } });
	const window = { id: "mb-alice", utcStart: "2027-03-02T00:00:00Z", utcEnd: "2027-03-03T00:00:00Z" };
	const answer = await w.ok("bob", "Principal/getAvailability", window);
	assert.deepEqual(answer.list, [
		// The daily 09:00 meeting touches the two that follow: one block, their edges not shown.
		{ utcStart: "2027-03-02T00:00:00Z", utcEnd: "2027-03-02T02:30:00Z", busyStatus: "confirmed", event: null },
		{ utcStart: "2027-03-02T07:00:00Z", utcEnd: "2027-03-02T08:00:00Z", busyStatus: "tentative", event: null },
	]);
	const wire = JSON.stringify(answer) + JSON.stringify(await w.ok("bob", "Principal/get", { ids: null }));
	assert.doesNotMatch(wire, /SECRET|secret-guest|Planning/);
	assert.doesNotMatch(wire, /mallory/);
	const found = await w.ok("bob", "Principal/query", { filter: { email: "alice@corp.test" } });
	assert.deepEqual(found.ids, ["mb-alice"]);

	// Another tenant: an id from outside reads the same as one that does not exist.
	assert.deepEqual((await w.ok("mallory", "Principal/get", { ids: ["mb-alice", "mb-bob"] })).list, []);
	for (const id of ["mb-alice", "nobody"]) assert.equal((await w.call("mallory", "Principal/getAvailability", { ...window, id }))[1].type, "notFound");
	assert.equal((await w.call("mallory", "Principal/getAvailability", { ...window, accountId: "mb-alice" }))[1].type, "accountNotFound");
});

test("free/busy is off unless the domain is listed", async (t) => {
	for (const directory of [undefined, "", "elsewhere.test"]) {
		const w = await world(t, { directory: directory ?? "" });
		assert.equal(await app.offersDirectory(w.context("bob")), false);
		assert.equal((await w.call("bob", "Principal/query", {}))[1].type, "forbidden");
		assert.equal((await w.call("bob", "Principal/getAvailability", { id: "mb-alice", utcStart: "2027-03-02T00:00:00Z", utcEnd: "2027-03-03T00:00:00Z" }))[1].type, "forbidden");
	}
});

test("one request cannot spend more D1 queries than a Worker invocation has: the rest is refused, not half done", async (t) => {
	const { ok, call, env, context } = await world(t);
	const cards = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`c${i}`, { name: { full: `Person ${i}` } }]));
	const first = await ok("alice", "ContactCard/set", { create: cards });
	assert.equal(Object.keys(first.created).length, 47);
	assert.equal(Object.keys(first.notCreated).length, 53);
	assert.equal(first.notCreated.c99.type, "rateLimit");

	// The calls of one request share the budget.
	const some = (from) => ({ accountId: "mb-alice", create: Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`n${from + i}`, { name: { full: `Other ${from + i}` } }])) });
	const both = await app.processRequest(context("alice"), { using: ["urn:ietf:params:jmap:core"], methodCalls: [["ContactCard/set", some(0), "a"], ["ContactCard/set", some(40), "b"]] });
	assert.equal(Object.keys(both.methodResponses[1][1].created).length, 7);

	const guests = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`g${i}`, { calendarAddress: `mailto:guest${i}@example.test`, roles: { attendee: true } }]));
	const [name, refused] = await call("alice", "CalendarEvent/set", {
		sendSchedulingMessages: true,
		create: { e: { title: "All hands", start: "2026-12-20T10:00:00", timeZone: "Asia/Tokyo", duration: "PT1H", organizerCalendarAddress: "mailto:alice@corp.test", participants: guests } },
	});
	assert.equal(name, "error", JSON.stringify(refused));
	assert.equal(refused.type, "forbidden");
	assert.equal(env.sent.length, 0);
	assert.equal((await ok("alice", "CalendarEvent/query", {})).ids.length, 0);
});

test("the company directory shows as read-only address books: company-wide and per department", async (t) => {
	const w = await world(t);
	const before = await w.ok("alice", "AddressBook/get", {});
	assert.deepEqual(before.list.map((book) => book.id), ["default"]);
	await app.applyDirectoryPush(w.env, {
		rev: 1,
		organization: "RE-X",
		departments: [{ id: "sales", name: "営業部" }],
		entries: [
			{ id: "a1", name: "佐藤 花子", extension: "1002", departmentId: "sales", email: "hanako@corp.test", kind: "agent" },
			{ id: "m1", name: "代表", extension: "9000", kind: "main" },
		],
	});
	const books = await w.ok("alice", "AddressBook/get", {});
	assert.deepEqual(books.list.map((book) => book.id), ["default", "directory", "directory-sales"]);
	assert.equal(books.list[1].name, "全社の電話帳");
	assert.ok(books.list.slice(1).every((book) => book.myRights.mayWrite === false && book.myRights.mayRead === true && book.isDefault === false));
	assert.deepEqual((await w.ok("alice", "ContactCard/query", { filter: { inAddressBook: "directory" } })).ids.sort(), ["d-a1", "d-m1"]);
	assert.deepEqual((await w.ok("alice", "ContactCard/query", { filter: { inAddressBook: "directory-sales" } })).ids, ["d-a1"]);
	assert.deepEqual((await w.ok("alice", "ContactCard/query", { filter: { inAddressBook: "default" } })).ids, [], "directory people are not in the personal book");
	assert.deepEqual((await w.ok("alice", "ContactCard/query", { filter: { text: "1002" } })).ids, ["d-a1"], "found by extension");
	// Adding a participant (PTT, broadcast): pick from the directory by name or department, without knowing a number.
	for (const text of ["花子", "営業"]) assert.deepEqual((await w.ok("alice", "ContactCard/query", { filter: { operator: "AND", conditions: [{ inAddressBook: "directory" }, { text }] } })).ids, ["d-a1"], `found by ${text}`);
	const got = await w.ok("alice", "ContactCard/get", { ids: ["d-a1", "d-nope"] });
	assert.equal(got.list[0].name.full, "佐藤 花子");
	assert.deepEqual(got.list[0].addressBookIds, { directory: true, "directory-sales": true });
	assert.ok(Object.values(got.list[0].phones).some((phone) => phone.number === "1002"));
	assert.deepEqual(got.notFound, ["d-nope"]);
	const refused = await w.ok("alice", "ContactCard/set", { update: { "d-a1": { name: { full: "x" } } }, destroy: ["d-m1"] });
	assert.ok(refused.notUpdated["d-a1"] && refused.notDestroyed["d-m1"], "the directory cannot be edited or removed");
});

test("a ledger change reaches a client that syncs by changes: the state carries the directory revision", async (t) => {
	const w = await world(t);
	const push = (rev, entries) => app.applyDirectoryPush(w.env, { rev, organization: "RE-X", entries });
	const state = async () => (await w.ok("alice", "ContactCard/get", { ids: [] })).state;
	const changes = (type, sinceState) => w.call("alice", `${type}/changes`, { sinceState });
	const assertRefetch = async (type, sinceState) => {
		const [name, result] = await changes(type, sinceState);
		assert.deepEqual([name, result.type], ["error", "cannotCalculateChanges"], `${type} since ${sinceState}`);
	};

	const none = await state();
	assert.doesNotMatch(none, /:d/, "no directory: the plain book state");
	await w.create("alice", "ContactCard", { name: { full: "個人の知人" } });
	assert.equal((await changes("ContactCard", none))[1].created.length, 1);
	const beforeDirectory = await state();

	await push(1, [{ id: "a1", name: "佐藤 花子", extension: "1002" }]);
	await assertRefetch("ContactCard", beforeDirectory);
	await assertRefetch("AddressBook", beforeDirectory);

	// Same revision: the personal book's changes are still calculated, and the new state can be used again.
	const current = await state();
	assert.match(current, /:d1$/);
	const made = await w.create("alice", "ContactCard", { name: { full: "もう一人" } });
	const [, delta] = await changes("ContactCard", current);
	assert.deepEqual([delta.created, delta.oldState], [[made.id], current]);
	assert.equal(delta.newState, await state());
	assert.deepEqual((await changes("ContactCard", delta.newState))[1].created, []);
	assert.equal((await changes("AddressBook", current))[0], "AddressBook/changes");

	// Rename, new extension, one added and one removed: each arrives as a new revision.
	await push(2, [{ id: "a2", name: "鈴木 一郎", extension: "1003" }]);
	await assertRefetch("ContactCard", delta.newState);
	await assertRefetch("AddressBook", delta.newState);
	assert.deepEqual((await w.ok("alice", "ContactCard/query", { filter: { inAddressBook: "directory" } })).ids, ["d-a2"]);
});

test("directory readings: found by kana in any form, ordered by 五十音, and carried on the card", async (t) => {
	const w = await world(t);
	await app.applyDirectoryPush(w.env, {
		rev: 1,
		entries: [
			{ id: "w", name: "渡辺 三郎", reading: "ワタナベ サブロウ", extension: "1001" },
			{ id: "a", name: "青木 一子", reading: "あおき かずこ", extension: "1002" },
			{ id: "s", name: "佐藤 花子", reading: "サトウ ハナコ", extension: "1003" },
		],
	});
	const query = async (args) => (await w.ok("alice", "ContactCard/query", args)).ids;
	// By kanji code order this would be 佐藤, 渡辺, 青木.
	assert.deepEqual(await query({ sort: [{ property: "name" }] }), ["d-a", "d-s", "d-w"]);
	assert.deepEqual(await query({ sort: [{ property: "name", isAscending: false }] }), ["d-w", "d-s", "d-a"]);
	for (const text of ["さとう", "サトウハナコ", "ｻﾄｳ", "はなこ"]) {
		assert.deepEqual(await query({ filter: { text } }), ["d-s"], `text ${text}`);
		assert.deepEqual(await query({ filter: { name: text } }), ["d-s"], `name ${text}`);
	}
	const [card] = (await w.ok("alice", "ContactCard/get", { ids: ["d-s"] })).list;
	assert.deepEqual(card.name.components, [{ kind: "surname", value: "佐藤 花子", phonetic: "サトウ ハナコ" }]);
});

test("a newer directory revision is pushed to the subscriptions that sync contacts, under the contacts account", async (t) => {
	const w = await world(t);
	w.env.PUSH_RELAY_URLS = "https://push.example.com";
	const sent = [];
	t.mock.method(globalThis, "fetch", async (url, init) => {
		sent.push({ url: String(url).split("/").pop(), body: JSON.parse(init.body) });
		return new Response(null, { status: String(url).endsWith("/gone") ? 410 : 200 });
	});
	const subscribe = (name, { user = "alice", kind = "app", scopes = ["jmap", "dav"], scoped = 0, types = ["EmailDelivery", "ContactCard", "AddressBook"], verified = 1, expires = Date.now() + 60_000 } = {}) => {
		w.sqlite.prepare("INSERT INTO api_keys (id, user_id, name, prefix, key_hash, kind, scopes, mailbox_scope_enabled, created_at) VALUES (?,?,?,?,?,?,?,?,1)").run(`k-${name}`, user, name, name, "x", kind, JSON.stringify(scopes), scoped);
		w.sqlite.prepare("INSERT INTO jmap_push_subscriptions (id, user_id, api_key_id, device_client_id, url, p256dh, auth, verification_code, verified, types, expires_at) VALUES (?,?,?,?,?,'','','v',?,?,?)").run(`s-${name}`, user, `k-${name}`, name, `https://push.example.com/api/push/jmap/${name}`, verified, types && JSON.stringify(types), expires);
	};
	subscribe("phone");
	subscribe("all-types", { user: "bob", types: null });
	subscribe("device", { kind: "device", scopes: [], types: ["ContactCard"] });
	subscribe("gone");
	subscribe("mail-only", { types: ["EmailDelivery"] });
	subscribe("no-dav", { scopes: ["jmap"] });
	subscribe("one-mailbox", { scoped: 1 });
	subscribe("unverified", { verified: 0 });
	subscribe("expired", { expires: 1 });

	const push = (rev, name = "佐藤 花子") => app.applyDirectoryPush(w.env, { rev, entries: [{ id: "a1", name, extension: "1002" }] });
	await push(1);
	assert.deepEqual(sent.map((item) => item.url).sort(), ["all-types", "device", "gone", "phone"]);
	const body = (name) => sent.find((item) => item.url === name).body;
	assert.deepEqual(body("phone"), { "@type": "StateChange", changed: { "mb-alice": { ContactCard: "d1", AddressBook: "d1" } } });
	assert.deepEqual(body("all-types").changed, { "mb-bob": { ContactCard: "d1", AddressBook: "d1" } });
	assert.deepEqual(body("device").changed, { "mb-alice": { ContactCard: "d1" } });
	assert.equal(w.sqlite.prepare("SELECT count(*) AS n FROM jmap_push_subscriptions WHERE id = 's-gone'").get().n, 0, "a dead subscription is removed");

	sent.length = 0;
	await push(1);
	await push(0);
	assert.deepEqual(sent, [], "the same or an older revision announces nothing");
	await push(2, "鈴木 一郎");
	assert.deepEqual(sent.map((item) => item.url).sort(), ["all-types", "device", "phone"]);
	assert.equal(body("phone").changed["mb-alice"].ContactCard, "d2");

	w.sqlite.prepare("UPDATE app_settings SET dav_contacts_enabled = 0").run();
	app.clearDavEnabledCache();
	sent.length = 0;
	await push(3);
	assert.deepEqual(sent, [], "contacts switched off");
});

test("personal cards carry their reading: written, read back, found and ordered by it", async (t) => {
	const w = await world(t);
	const make = (surname, given, surnameReading, givenReading) => w.create("alice", "ContactCard", { name: { components: [
		{ kind: "surname", value: surname, ...(surnameReading ? { phonetic: surnameReading } : {}) },
		{ kind: "given", value: given, ...(givenReading ? { phonetic: givenReading } : {}) },
	] } });
	const watanabe = await make("渡辺", "三郎", "ワタナベ", "サブロウ");
	const aoki = await make("青木", "一子", "アオキ", "カズコ");
	const sato = await make("佐藤", "花子", "サトウ", "ハナコ");
	const get = async (id) => (await w.ok("alice", "ContactCard/get", { ids: [id] })).list[0];
	const readings = async (id) => (await get(id)).name.components.map((part) => [part.kind, part.value, part.phonetic]);
	assert.deepEqual(await readings(sato.id), [["given", "花子", "ハナコ"], ["surname", "佐藤", "サトウ"]]);
	const query = async (args) => (await w.ok("alice", "ContactCard/query", args)).ids;
	assert.deepEqual(await query({ sort: [{ property: "name" }] }), [aoki.id, sato.id, watanabe.id]);
	for (const text of ["さとう", "サトウハナコ", "はなこ"]) {
		assert.deepEqual(await query({ filter: { text } }), [sato.id], `text ${text}`);
		assert.deepEqual(await query({ filter: { name: text } }), [sato.id], `name ${text}`);
	}

	// A change elsewhere keeps the readings; a renamed part has the reading sent with it, or none.
	await w.update("alice", "ContactCard", sato.id, { phones: { p: { number: "1002" } } });
	assert.equal((await readings(sato.id))[1][2], "サトウ");
	await w.update("alice", "ContactCard", sato.id, { name: { components: [{ kind: "surname", value: "鈴木" }, { kind: "given", value: "花子", phonetic: "ハナコ" }] } });
	assert.deepEqual(await readings(sato.id), [["given", "花子", "ハナコ"], ["surname", "鈴木", undefined]]);
	assert.deepEqual(await query({ filter: { text: "さとう" } }), []);

	// A reading a CardDAV client gave for a part it did not write survives a save through JMAP.
	const half = await w.create("alice", "ContactCard", { name: { components: [{ kind: "surname", value: "高橋" }, { kind: "given", value: "", phonetic: "タカシ" }] } });
	const card = await get(half.id);
	assert.equal(card.name.full, "高橋");
	assert.deepEqual(await readings(half.id), [["given", "", "タカシ"], ["surname", "高橋", undefined]]);
});

test("a CardDAV client may write the UID of a JMAP-made card without its urn:uuid prefix", async (t) => {
	const w = await world(t);
	const made = await w.create("alice", "ContactCard", { name: { full: "山田 太郎" } });
	const card = await w.get("alice", "ContactCard", made.id);
	assert.match(card.uid, /^urn:uuid:/);
	const row = () => w.sqlite.prepare("SELECT name, uid FROM dav_cards WHERE id = ?").get(made.id);
	const put = async (name, uid) => (await app.putCard({ env: w.env, userId: "alice", email: "alice@corp.test", name: "alice", timeZone: null, origin: "https://mail.corp.test" }, name, new Request("https://mail.corp.test/dav/", { method: "PUT", headers: { "Content-Type": "text/vcard" }, body: `BEGIN:VCARD\r\nVERSION:4.0\r\nUID:${uid}\r\nFN:山田 太郎\r\nTEL:09000000003\r\nEND:VCARD\r\n` }))).status;

	assert.equal(await put(row().name, card.uid.slice("urn:uuid:".length)), 204);
	assert.equal(row().uid, card.uid, "the stored UID stays");
	assert.deepEqual(Object.values((await w.get("alice", "ContactCard", made.id)).phones).map((phone) => phone.number), ["09000000003"]);
	assert.equal(await put(row().name, "11111111-2222-3333-4444-555555555555"), 403, "another UID is still refused");
	assert.equal(await put("other.vcf", card.uid.slice("urn:uuid:".length)), 403, "a second card cannot take the same UID in either form");
});

test("an extra book limited to some logins is absent from every JMAP read of the others", async (t) => {
	const w = await world(t);
	const push = (rev, members) => app.applyDirectoryPush(w.env, { book: { id: "crm", name: "顧客の電話帳", members }, rev, entries: [{ id: "c_1", name: "顧客 一郎", phone: "+81300000001" }] });
	const books = async (who) => (await w.ok(who, "AddressBook/get", {})).list.map((book) => book.id);
	const cards = async (who) => (await w.ok(who, "ContactCard/query", {})).ids;
	const state = async (who) => (await w.ok(who, "ContactCard/get", { ids: [] })).state;
	const before = await state("bob");
	await push(1, ["alice@corp.test"]);
	assert.deepEqual(await books("alice"), ["default", "book-crm"]);
	assert.deepEqual(await cards("alice"), ["b-crm_c_1"]);
	assert.deepEqual((await w.ok("alice", "ContactCard/query", { filter: { inAddressBook: "book-crm" } })).ids, ["b-crm_c_1"]);
	assert.deepEqual((await w.ok("alice", "ContactCard/get", { ids: ["b-crm_c_1"] })).list[0].addressBookIds, { "book-crm": true });
	assert.deepEqual(await books("bob"), ["default"]);
	assert.deepEqual(await cards("bob"), []);
	assert.deepEqual((await w.ok("bob", "ContactCard/get", { ids: ["b-crm_c_1"] })).notFound, ["b-crm_c_1"]);
	assert.equal(await state("bob"), before, "a book bob cannot see does not change his state");
	// Losing the book changes the state, so a client that synced it fetches again.
	const had = await state("alice");
	await push(2, ["bob@corp.test"]);
	assert.notEqual(await state("alice"), had);
	assert.deepEqual(await cards("alice"), []);
});

// What a JSCalendar client sends when one occurrence is changed: the occurrence's sequence, and for a
// meeting its organizer, inside the override.
const WEEKLY = { ...EVENT, recurrenceRule: { frequency: "weekly", count: 4 } };
const SECOND = "2027-03-09T10:00:00";

test("one occurrence is changed by a patch that carries the series' sequence", async (t) => {
	const w = await world(t);
	const made = await w.create("alice", "CalendarEvent", WEEKLY);
	await w.update("alice", "CalendarEvent", made.id, { [`recurrenceOverrides/${SECOND}`]: { title: "Planning, second", sequence: 0 } });
	let series = await w.get("alice", "CalendarEvent", made.id);
	assert.equal(series.title, "Planning");
	assert.equal(series.recurrenceOverrides[SECOND].title, "Planning, second");

	// Every occurrence afterwards: the series and the override it already has both go one up.
	await w.update("alice", "CalendarEvent", made.id, { title: "Planning v2", sequence: 1, [`recurrenceOverrides/${SECOND}/sequence`]: 1 });
	series = await w.get("alice", "CalendarEvent", made.id);
	assert.equal(series.title, "Planning v2");
	assert.equal(series.sequence, 1);
	assert.equal(series.recurrenceOverrides[SECOND].title, "Planning, second");
});

test("one occurrence of a meeting is changed with its organizer named; another organizer is refused", async (t) => {
	const w = await world(t);
	const made = await w.create("alice", "CalendarEvent", { ...WEEKLY, ...guests("bob@corp.test") });
	const current = await w.get("alice", "CalendarEvent", made.id);
	const patch = { title: "Planning, second", sequence: 0, organizerCalendarAddress: current.organizerCalendarAddress, participants: current.participants };
	await w.update("alice", "CalendarEvent", made.id, { [`recurrenceOverrides/${SECOND}`]: patch }, { sendSchedulingMessages: true });
	const series = await w.get("alice", "CalendarEvent", made.id);
	assert.equal(series.recurrenceOverrides[SECOND].title, "Planning, second");
	assert.ok(w.env.sent.some((m) => m.to === "bob@corp.test" && m.ics.includes("Planning\\, second")), "the guest is told");

	const refused = await w.ok("alice", "CalendarEvent/set", { update: { [made.id]: { "recurrenceOverrides/2027-03-16T10:00:00": { title: "x", organizerCalendarAddress: "mailto:mallory@other.test" } } } });
	assert.equal(refused.notUpdated[made.id].type, "invalidProperties");
});

test("a changed occurrence does not rank below a series that has moved on", async (t) => {
	const w = await world(t);
	const dav = await davClient(w, "alice");
	const made = await w.create("alice", "CalendarEvent", WEEKLY);
	await w.update("alice", "CalendarEvent", made.id, { sequence: 3 });
	await w.update("alice", "CalendarEvent", made.id, { [`recurrenceOverrides/${SECOND}`]: { title: "Planning, second", sequence: 1 } });
	const report = await dav("REPORT", `/dav/calendars/alice/default/`, `<C:calendar-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><D:prop><C:calendar-data/></D:prop><C:filter><C:comp-filter name="VCALENDAR"/></C:filter></C:calendar-query>`, { Depth: "1", "Content-Type": "application/xml" });
	const override = report.text.split("BEGIN:VEVENT").find((block) => block.includes("RECURRENCE-ID"));
	assert.match(override, /SEQUENCE:3/);
});
