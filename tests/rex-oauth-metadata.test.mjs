import assert from "node:assert/strict";
import test from "node:test";
import { loadApp } from "./helpers/real-db.mjs";

const { app } = await loadApp("rex-oauth-metadata", `export { oauthMetadata, clearOAuthMetadataCache } from "./src/lib/rex/oauth-metadata.ts";`);
const { oauthMetadata, clearOAuthMetadataCache } = app;

const ISSUER = "https://idp.example/oidc";
const idpDoc = { issuer: ISSUER, authorization_endpoint: `${ISSUER}/auth`, token_endpoint: `${ISSUER}/token`, end_session_endpoint: `${ISSUER}/session/end`, jwks_uri: `${ISSUER}/jwks` };
const reachable = async (url) => (String(url).endsWith("/.well-known/openid-configuration") ? Response.json(idpDoc) : new Response("", { status: 404 }));
const unreachable = async () => { throw new Error("offline"); };

test("answers nothing until the issuer and the native client are both set", async () => {
	clearOAuthMetadataCache();
	assert.equal(await oauthMetadata({}, reachable), null);
	assert.equal(await oauthMetadata({ OIDC_ISSUER: ISSUER }, reachable), null);
	assert.equal(await oauthMetadata({ OIDC_NATIVE_CLIENT_ID: "abc" }, reachable), null);
});

test("names the IdP's endpoints and the native client, redirect and resource", async () => {
	clearOAuthMetadataCache();
	const doc = await oauthMetadata({ OIDC_ISSUER: `${ISSUER}/`, OIDC_NATIVE_CLIENT_ID: "native1", OIDC_JMAP_AUDIENCE: "https://x.example/jmap" }, reachable);
	assert.equal(doc.issuer, ISSUER);
	assert.equal(doc.authorization_endpoint, `${ISSUER}/auth`);
	assert.equal(doc.token_endpoint, `${ISSUER}/token`);
	assert.deepEqual(doc.code_challenge_methods_supported, ["S256"]);
	assert.equal(doc.rex_native_client_id, "native1");
	assert.equal(doc.rex_native_redirect_uri, "bulwarkmobile://auth/callback");
	assert.equal("rex_native_resource" in doc, false, "no resource is announced unless OIDC_NATIVE_RESOURCE is set");
});

test("an explicit redirect URI and resource win; an unreachable IdP falls back to the usual layout", async () => {
	clearOAuthMetadataCache();
	const doc = await oauthMetadata({ OIDC_ISSUER: ISSUER, OIDC_NATIVE_CLIENT_ID: "n", OIDC_NATIVE_REDIRECT_URI: "app:/cb", OIDC_NATIVE_RESOURCE: "res", OIDC_JMAP_AUDIENCE: "aud" }, unreachable);
	assert.equal(doc.token_endpoint, `${ISSUER}/token`);
	assert.equal(doc.rex_native_redirect_uri, "app:/cb");
	assert.equal(doc.rex_native_resource, "res");
});

test("an IdP document for another issuer is not trusted", async () => {
	clearOAuthMetadataCache();
	const other = async () => Response.json({ ...idpDoc, issuer: "https://evil.example", token_endpoint: "https://evil.example/token" });
	const doc = await oauthMetadata({ OIDC_ISSUER: ISSUER, OIDC_NATIVE_CLIENT_ID: "n" }, other);
	assert.equal(doc.token_endpoint, `${ISSUER}/token`);
});
