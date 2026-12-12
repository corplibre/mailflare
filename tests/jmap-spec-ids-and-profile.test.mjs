import assert from "node:assert/strict";
import test from "node:test";
import { loadApp, sharedMailboxSeed } from "./helpers/real-db.mjs";

const { app, newDatabase } = await loadApp("jmap-spec-ids", `
	export * from "./src/lib/jmap/ids.ts";
	export { buildAllMailboxes, mailboxSet } from "./src/lib/jmap/mailboxes.ts";
	export { authenticateApiRequest } from "./src/lib/api/key-auth.ts";
	export { newId } from "./src/lib/ids.ts";
`);

// RFC 8620 §1.2: 1-255 characters of A-Z a-z 0-9 "-" "_"; must not start with "-".
const JMAP_ID = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,254}$/;
const MAILBOX = app.newId("mbx");
const FOLDER = app.newId("fld");

test("every composite id Mailflare produces is a valid JMAP Id", () => {
	assert.match(MAILBOX, /^mbx_[A-Za-z0-9_-]{21}$/);
	const ids = [
		app.encodeMailboxRef({ kind: "account", mailboxId: MAILBOX }),
		...app.SYSTEM_ROLES.map((role) => app.encodeMailboxRef({ kind: "role", mailboxId: MAILBOX, role })),
		app.encodeMailboxRef({ kind: "folder", mailboxId: MAILBOX, folderId: FOLDER }),
		app.attachmentBlobId("att_abc"), app.messageBlobId("msg_abc"), app.uploadBlobId("upl_abc"),
		app.identityId(MAILBOX, "Name.Surname+tag@Example.COM"),
	];
	for (const id of ids) assert.match(id, JMAP_ID, id);
});

test("ids decode back to what was encoded", () => {
	for (const role of app.SYSTEM_ROLES) assert.deepEqual(app.decodeMailboxRef(app.encodeMailboxRef({ kind: "role", mailboxId: MAILBOX, role })), { kind: "role", mailboxId: MAILBOX, role });
	assert.deepEqual(app.decodeMailboxRef(app.encodeMailboxRef({ kind: "folder", mailboxId: MAILBOX, folderId: FOLDER })), { kind: "folder", mailboxId: MAILBOX, folderId: FOLDER });
	assert.deepEqual(app.decodeMailboxRef(MAILBOX), { kind: "account", mailboxId: MAILBOX });
	assert.deepEqual(app.decodeBlobId(app.attachmentBlobId("att_a-b_c")), { kind: "att", id: "att_a-b_c" });
	assert.deepEqual(app.decodeIdentityId(app.identityId(MAILBOX, "A.B@Example.com")), { mailboxId: MAILBOX, address: "a.b@example.com" });
});

test("a mailbox id with a '-r-' or '-f-' inside it is not misread", () => {
	const tricky = "mbx_ab-r-inbox-f-xyz_-AAAAA".slice(0, 25);
	assert.equal(tricky.length, 25);
	assert.deepEqual(app.decodeMailboxRef(app.encodeMailboxRef({ kind: "role", mailboxId: tricky, role: "sent" })), { kind: "role", mailboxId: tricky, role: "sent" });
	assert.deepEqual(app.decodeMailboxRef(app.encodeMailboxRef({ kind: "folder", mailboxId: tricky, folderId: "fld_x-f-y" })), { kind: "folder", mailboxId: tricky, folderId: "fld_x-f-y" });
});

test("ids from before the change (joined with '~') are still understood", () => {
	assert.deepEqual(app.decodeMailboxRef(`${MAILBOX}~inbox`), { kind: "role", mailboxId: MAILBOX, role: "inbox" });
	assert.deepEqual(app.decodeMailboxRef(`${MAILBOX}~f~${FOLDER}`), { kind: "folder", mailboxId: MAILBOX, folderId: FOLDER });
	assert.deepEqual(app.decodeBlobId("att~att_old"), { kind: "att", id: "att_old" });
	assert.deepEqual(app.decodeBlobId("up~upl_old"), { kind: "up", id: "upl_old" });
	assert.deepEqual(app.decodeIdentityId(`${MAILBOX}~me@example.com`), { mailboxId: MAILBOX, address: "me@example.com" });
});

test("a mailbox id of an unexpected shape keeps the old form instead of becoming ambiguous", () => {
	assert.equal(app.encodeMailboxRef({ kind: "role", mailboxId: "mb-short", role: "inbox" }), "mb-short~inbox");
	assert.deepEqual(app.decodeMailboxRef("mb-short~inbox"), { kind: "role", mailboxId: "mb-short", role: "inbox" });
});

const ctx = (db, env, accountMailboxId) => ({
	env, db, accountId: accountMailboxId ?? "acct", origin: "http://localhost", createdIds: {}, memo: undefined,
	...(accountMailboxId ? { accountMailboxId } : {}),
	auth: { userId: "delegate", user: { id: "delegate", email: "delegate@example.com", role: "user" }, scopes: ["jmap"], mailboxIds: accountMailboxId ? [accountMailboxId] : null },
});

test("a mailbox addressed as its own account has its role folders at the top level; the whole-login account is unchanged", async (t) => {
	const { env, db } = await newDatabase(t, sharedMailboxSeed("full_access"));
	const whole = await app.buildAllMailboxes(ctx(db, env));
	assert.equal(whole.filter((m) => m.parentId === null).length, 2, "one node per mailbox in the older account");
	assert.ok(whole.filter((m) => m.role).every((m) => m.parentId !== null));
	const own = await app.buildAllMailboxes(ctx(db, env, "mb-delegate"));
	assert.equal(own.length, app.SYSTEM_ROLES.length, "six role folders and nothing else");
	assert.ok(own.every((m) => m.parentId === null && m.role), "all at the top level, each with a role");
	assert.equal(new Set(own.map((m) => m.role)).size, app.SYSTEM_ROLES.length);
});

test("creating a top-level mailbox in an account puts the folder in that account's mailbox", async (t) => {
	const { env, db, sqlite } = await newDatabase(t, sharedMailboxSeed("full_access"));
	const result = await app.mailboxSet(ctx(db, env, "mb-delegate"), { create: { a: { name: "Outbox", parentId: null } } });
	assert.deepEqual(Object.keys(result.notCreated ?? {}), []);
	assert.equal(sqlite.prepare("SELECT mailbox_id AS m FROM folders WHERE name = 'Outbox'").get().m, "mb-delegate");
	const refused = await app.mailboxSet(ctx(db, env), { create: { b: { name: "Nope", parentId: null } } });
	assert.ok(refused.notCreated.b, "the older whole-login account still needs a mailbox as parent");
});

test("thread ids made from a Message-ID are valid JMAP Ids and decode back", () => {
	for (const key of ["7e09c951-60a8-4376-9160-ec01defd0c5c@seed.test", "<a.b+c@例え.jp>", "msg_abc123", "thr-looks-encoded"]) {
		const id = app.encodeThreadId(key);
		assert.match(id, JMAP_ID, id);
		assert.equal(app.decodeThreadId(id), key);
	}
	assert.equal(app.encodeThreadId("msg_abc123"), "msg_abc123", "a key that already is valid stays as it is");
});
