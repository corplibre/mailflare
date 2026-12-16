import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-jmap-push-relay-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

await build({
	stdin: { contents: `export { isRelayEndpoint } from "./src/lib/rex/jmap-push.ts";`, resolveDir: root, sourcefile: "entry.ts" },
	outfile: join(outDir, "entry.mjs"), bundle: true, platform: "node", format: "esm", packages: "external",
	alias: { "@": join(root, "src") }, logLevel: "silent",
});
const { isRelayEndpoint } = await import(pathToFileURL(join(outDir, "entry.mjs")).href);

test("only the relays the operator named, and only its JMAP push path, take plain JSON pushes", () => {
	const env = { PUSH_RELAY_URLS: "https://push.example.com, https://relay.example.org/" };
	assert.equal(isRelayEndpoint(env, "https://push.example.com/api/push/jmap/abc"), true);
	assert.equal(isRelayEndpoint(env, "https://relay.example.org/api/push/jmap/abc?k=1"), true);
	assert.equal(isRelayEndpoint(env, "https://push.example.com/other"), false, "another path on the relay host");
	assert.equal(isRelayEndpoint(env, "https://evil.example.net/api/push/jmap/abc"), false, "a host that is not listed");
	assert.equal(isRelayEndpoint(env, "http://push.example.com/api/push/jmap/abc"), false, "a different scheme is a different origin");
	assert.equal(isRelayEndpoint({}, "https://push.example.com/api/push/jmap/abc"), false, "off unless configured");
	assert.equal(isRelayEndpoint(env, "not a url"), false);
});
