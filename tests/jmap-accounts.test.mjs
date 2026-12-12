import assert from "node:assert/strict";
import test from "node:test";
import { loadApp, sharedMailboxSeed } from "./helpers/real-db.mjs";

const { app, newDatabase } = await loadApp("jmap-accounts", `
	export { buildSession } from "./src/lib/jmap/session.ts";
	export { listAccounts, contextForAccount } from "./src/lib/jmap/accounts.ts";
	export { processRequest } from "./src/lib/jmap/processor.ts";
`);

const login = (userId, email) => ({ userId, user: { id: userId, email, role: "user" }, scopes: ["jmap"], mailboxIds: null });
const context = (db, env, auth) => ({ env, db, accountId: auth.userId, origin: "http://localhost", createdIds: {}, memo: undefined, auth });
const call = async (ctx, method, args) => (await app.processRequest(ctx, { using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"], methodCalls: [[method, args, "c"]] })).methodResponses[0];

test("the session has one account per mailbox: own is personal, a shared one is not, read-only is flagged", async (t) => {
	const { env, db } = await newDatabase(t, sharedMailboxSeed("read_only"));
	const ctx = context(db, env, login("delegate", "delegate@example.com"));
	const session = app.buildSession(ctx, "s", await app.listAccounts(ctx));
	assert.deepEqual(Object.keys(session.accounts).sort(), ["mb-delegate", "mb-team"]);
	assert.equal(session.accounts["mb-delegate"].isPersonal, true);
	assert.equal(session.accounts["mb-delegate"].isReadOnly, false);
	assert.equal(session.accounts["mb-team"].isPersonal, false);
	assert.equal(session.accounts["mb-team"].isReadOnly, true);
	assert.equal(session.accounts["mb-team"].accountCapabilities["urn:ietf:params:jmap:submission"], undefined);
	assert.equal(session.primaryAccounts["urn:ietf:params:jmap:mail"], "mb-delegate", "the login's own mailbox is primary");
});

test("a login with no mailbox has no accounts", async (t) => {
	const { env, db } = await newDatabase(t, sharedMailboxSeed("read_only"));
	const ctx = context(db, env, login("nobody", "nobody@example.com"));
	const session = app.buildSession(ctx, "s", await app.listAccounts(ctx));
	assert.deepEqual(session.accounts, {});
	assert.deepEqual(session.primaryAccounts, {});
});

test("each account answers only for its own mailbox; an unknown account is accountNotFound; the old account id still works", async (t) => {
	const { env, db } = await newDatabase(t, sharedMailboxSeed("full_access"));
	const ctx = context(db, env, login("delegate", "delegate@example.com"));
	const own = await call(ctx, "Mailbox/get", { accountId: "mb-delegate", ids: null });
	assert.equal(own[0], "Mailbox/get");
	assert.equal(own[1].accountId, "mb-delegate");
	assert.ok(own[1].list.length === 6 && own[1].list.every((m) => m.parentId === null));
	const team = await call(ctx, "Mailbox/get", { accountId: "mb-team", ids: null });
	assert.equal(team[1].accountId, "mb-team");
	assert.ok(team[1].list.every((m) => m.id.startsWith("mb-team")), "nothing of another mailbox");
	assert.deepEqual((await call(ctx, "Mailbox/get", { accountId: "mb-admin", ids: null }))[1], { type: "accountNotFound" });
	const whole = await call(ctx, "Mailbox/get", { accountId: "delegate", ids: null });
	assert.equal(whole[0], "Mailbox/get");
	assert.ok(whole[1].list.some((m) => m.parentId === null && m.role === null), "the older account keeps its mailbox nodes");
});

test("identities are per account", async (t) => {
	const { env, db } = await newDatabase(t, sharedMailboxSeed("full_access"));
	const ctx = context(db, env, login("delegate", "delegate@example.com"));
	const own = await call(ctx, "Identity/get", { accountId: "mb-delegate", ids: null });
	const team = await call(ctx, "Identity/get", { accountId: "mb-team", ids: null });
	assert.ok(own[1].list.length > 0 && team[1].list.length > 0);
	assert.ok(own[1].list.every((i) => i.email.startsWith("delegate@")));
	assert.ok(team[1].list.every((i) => i.email.startsWith("team@")));
});
