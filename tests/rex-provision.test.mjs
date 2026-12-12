import assert from "node:assert/strict";
import test from "node:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { loadApp, sharedMailboxSeed } from "./helpers/real-db.mjs";

const { app, newDatabase } = await loadApp("rex-provision", `
	export * from "./src/lib/rex/provision.ts";
	export { processRequest } from "./src/lib/jmap/processor.ts";
	export { authenticateApiKeyValue } from "./src/lib/api/key-auth.ts";
`);

const OIDC = { OIDC_ISSUER: "http://idp.test/oidc", OIDC_AUDIENCE: "mail" };
const claims = (over = {}) => ({ iss: "http://idp.test/oidc", sub: "s1", email: "delegate@example.com", emailVerified: true, ...over });

async function fixture(t) {
	const made = await newDatabase(t, sharedMailboxSeed("read_only"));
	Object.assign(made.env, OIDC);
	return made;
}
const users = (sqlite) => sqlite.prepare("SELECT count(*) AS n FROM users").get().n;

test("ID token: signature, audience and issuer are enforced", async (t) => {
	const { env } = await fixture(t);
	const { publicKey, privateKey } = await generateKeyPair("ES384");
	const jwks = { keys: [{ ...(await exportJWK(publicKey)), alg: "ES384" }] };
	const token = (aud, key = privateKey) => new SignJWT({ email: "Delegate@example.com", email_verified: true })
		.setProtectedHeader({ alg: "ES384" }).setIssuer(OIDC.OIDC_ISSUER).setAudience(aud).setSubject("s1").setIssuedAt().setExpirationTime("5m").sign(key);
	assert.equal((await app.verifyIdToken(env, await token("mail"), jwks)).email, "delegate@example.com");
	await assert.rejects(async () => app.verifyIdToken(env, await token("other"), jwks), { status: 401 });
	const other = await generateKeyPair("ES384");
	await assert.rejects(async () => app.verifyIdToken(env, await token("mail", other.privateKey), jwks), { status: 401 });
});

test("enrolment maps a verified e-mail to an existing account only", async (t) => {
	const { env, sqlite } = await fixture(t);
	const before = users(sqlite);
	await assert.rejects(() => app.createEnrollment(env, claims({ email: "nobody@example.com" }), "d1", "x"), { status: 403 });
	await assert.rejects(() => app.createEnrollment(env, claims({ emailVerified: false }), "d1", "x"), { status: 403 });
	assert.equal(users(sqlite), before);
	await app.createEnrollment(env, claims(), "d1", "x");
	await assert.rejects(() => app.createEnrollment(env, claims({ sub: "s2" }), "d2", "x"), { status: 403 });
});

test("a code works once; unenrolment ends the key", async (t) => {
	const { env } = await fixture(t);
	const { code } = await app.createEnrollment(env, claims(), "d1", "Phone");
	const { key } = await app.redeemEnrollment(env, code);
	await assert.rejects(() => app.redeemEnrollment(env, code), { status: 401 });
	const auth = await app.authenticateApiKeyValue(env, key);
	assert.deepEqual([auth.keyKind, auth.scopes], ["device", ["jmap"]]);
	assert.equal(await app.revokeByDeviceRef(env, "d1"), 1);
	assert.equal(await app.authenticateApiKeyValue(env, key), null);
});

test("disabling refuses the key at once and revocation keeps it dead", async (t) => {
	const { env, sqlite } = await fixture(t);
	const { code } = await app.createEnrollment(env, claims(), "d1", "Phone");
	const { key } = await app.redeemEnrollment(env, code);
	sqlite.prepare("UPDATE users SET disabled = 1 WHERE id = 'delegate'").run();
	assert.equal(await app.authenticateApiKeyValue(env, key), null);
	await app.revokeDeviceKeysOfUser(env, "delegate");
	sqlite.prepare("UPDATE users SET disabled = 0 WHERE id = 'delegate'").run();
	assert.equal(await app.authenticateApiKeyValue(env, key), null);
});

test("PushSubscription only accepts known push services", async (t) => {
	const { env, db } = await fixture(t);
	const ctx = { env, db, accountId: "delegate", origin: "http://localhost", createdIds: {}, auth: { keyId: "k", userId: "delegate", scopes: ["jmap"], mailboxIds: null, user: { id: "delegate" } } };
	const response = await app.processRequest(ctx, { using: ["urn:ietf:params:jmap:core"], methodCalls: [["PushSubscription/set", { create: { a: { deviceClientId: "d", url: "https://attacker.example/x", keys: { p256dh: "AA", auth: "AA" } } } }, "0"]] });
	assert.equal(response.methodResponses[0][1].notCreated.a.type, "invalidProperties");
});
