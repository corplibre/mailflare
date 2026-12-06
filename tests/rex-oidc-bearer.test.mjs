import assert from "node:assert/strict";
import test from "node:test";
import { loadApp, sharedMailboxSeed } from "./helpers/real-db.mjs";

const { app, newDatabase } = await loadApp("rex-oidc-bearer", `export { authenticateApiRequest } from "./src/lib/api/key-auth.ts";`);

const ISSUER = "http://idp.test/oidc";
let counter = 0;
const token = () => `opaque-access-token-${++counter}-padding-padding`;
const request = (value) => new Request("http://localhost/jmap/session", { headers: { Authorization: `Bearer ${value}` } });

/** The issuer's userinfo endpoint, answered from a table of token -> claims. */
function idp(table) {
	const calls = [];
	const original = globalThis.fetch;
	globalThis.fetch = async (url, init) => {
		calls.push(String(url));
		const claims = table[String(init?.headers?.Authorization ?? "").slice(7)];
		return claims ? Response.json(claims) : new Response("{}", { status: 401 });
	};
	return { calls, restore: () => { globalThis.fetch = original; } };
}
async function fixture(t, over = {}) {
	const made = await newDatabase(t, sharedMailboxSeed("read_only"));
	Object.assign(made.env, { OIDC_ISSUER: ISSUER, ...over });
	return made;
}

test("a verified e-mail picks the existing account once, then the subject is bound", async (t) => {
	const { env, sqlite } = await fixture(t);
	const a = token();
	const stub = idp({ [a]: { sub: "s1", email: "Delegate@example.com", email_verified: true } });
	t.after(stub.restore);
	const auth = await app.authenticateApiRequest(env, request(a), "jmap");
	assert.equal(auth.userId, "delegate");
	assert.deepEqual(auth.scopes, ["jmap"]);
	assert.equal(sqlite.prepare("SELECT user_id FROM oidc_identities WHERE subject = 's1'").get().user_id, "delegate");
	assert.equal(stub.calls[0], `${ISSUER}/me`);
});

test("nothing is ever created, and an unverified or unknown e-mail is refused", async (t) => {
	const { env, sqlite } = await fixture(t);
	const [unverified, unknown] = [token(), token()];
	const stub = idp({ [unverified]: { sub: "s2", email: "delegate@example.com", email_verified: false }, [unknown]: { sub: "s3", email: "nobody@example.com", email_verified: true } });
	t.after(stub.restore);
	const before = sqlite.prepare("SELECT count(*) AS n FROM users").get().n;
	assert.equal(await app.authenticateApiRequest(env, request(unverified), "jmap"), null);
	assert.equal(await app.authenticateApiRequest(env, request(unknown), "jmap"), null);
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM users").get().n, before);
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM oidc_identities").get().n, 0);
});

test("a disabled account is refused at once, even for an already bound subject", async (t) => {
	const { env, sqlite } = await fixture(t);
	const a = token();
	const stub = idp({ [a]: { sub: "s4", email: "delegate@example.com", email_verified: true } });
	t.after(stub.restore);
	assert.ok(await app.authenticateApiRequest(env, request(a), "jmap"));
	sqlite.prepare("UPDATE users SET disabled = 1 WHERE id = 'delegate'").run();
	assert.equal(await app.authenticateApiRequest(env, request(a), "jmap"), null, "the answer is cached for a minute, the account check is not");
});

test("a subject already bound to one account cannot be pointed at another by changing the e-mail", async (t) => {
	const { env } = await fixture(t);
	const [first, second] = [token(), token()];
	const stub = idp({ [first]: { sub: "s5", email: "delegate@example.com", email_verified: true }, [second]: { sub: "s5", email: "author@example.com", email_verified: true } });
	t.after(stub.restore);
	assert.equal((await app.authenticateApiRequest(env, request(first), "jmap")).userId, "delegate");
	assert.equal((await app.authenticateApiRequest(env, request(second), "jmap")).userId, "delegate");
});

test("an IdP token works for JMAP only, and only when an issuer is configured", async (t) => {
	const { env } = await fixture(t);
	const a = token();
	const stub = idp({ [a]: { sub: "s6", email: "delegate@example.com", email_verified: true } });
	t.after(stub.restore);
	assert.equal(await app.authenticateApiRequest(env, request(a), "dav"), null);
	assert.equal(await app.authenticateApiRequest(env, request(a)), null);
	assert.equal(stub.calls.length, 0, "no call to the issuer for other protocols");
	delete env.OIDC_ISSUER;
	assert.equal(await app.authenticateApiRequest(env, request(a), "jmap"), null);
	assert.equal(stub.calls.length, 0);
});

test("a token the issuer does not know is refused", async (t) => {
	const { env } = await fixture(t);
	const stub = idp({});
	t.after(stub.restore);
	assert.equal(await app.authenticateApiRequest(env, request(token()), "jmap"), null);
});
