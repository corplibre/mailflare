// Checks what a single-tenant install without a key may do: more accounts, shared mailboxes, forwarding
// and custom branding, all without a licence.
//
//   npm run build
//   node scripts/single-tenant-gate-e2e.mjs [tenant export directory]
//
// With a directory written by tenant-export.mjs, also restores its database with the stock backup restore.
//
// Runs `wrangler dev` with throwaway local storage. Nothing is deployed and no remote binding is used.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PORT = Number(process.env.GATE_E2E_PORT ?? 8792);
const state = mkdtempSync(join(tmpdir(), "gate-e2e-"));
const built = "dist/server/wrangler.json";

const config = JSON.parse(readFileSync(built, "utf8"));
assert.equal(config.name, "mailflare", "Build the single-tenant worker first (npm run build)");
// Workers AI has no local mode; a forged tenant variable must not switch the licensed features on.
delete config.ai;
for (const binding of config.send_email ?? []) delete binding.remote;
writeFileSync(built, JSON.stringify(config));

const migrated = spawnSync("pnpm", ["exec", "wrangler", "d1", "migrations", "apply", "DB", "--local", "-c", "wrangler.jsonc", "--persist-to", state], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, env: { ...process.env, CI: "1" } });
assert.equal(migrated.status, 0, migrated.stderr);

const server = spawn("pnpm", ["exec", "wrangler", "dev", "-c", built, "--local", "--port", String(PORT), "--persist-to", state, "--var", "MAILFLARE_TENANT:forged"], { detached: true, stdio: ["ignore", "pipe", "pipe"] });
let log = "";
server.stdout.on("data", (chunk) => { log += chunk; });
server.stderr.on("data", (chunk) => { log += chunk; });

const origin = `http://localhost:${PORT}`;
let cookie = "";
const call = (path, body, method = body ? "POST" : "GET") =>
	fetch(origin + path, { method, redirect: "manual", headers: { origin, cookie, "content-type": "application/json" }, body: body && JSON.stringify(body) });

try {
	for (let attempt = 0; ; attempt += 1) {
		try { await call("/api/setup/status"); break; } catch (error) {
			if (attempt > 120) throw new Error(`wrangler dev did not start:\n${log.slice(-3000)}`, { cause: error });
			await new Promise((done) => setTimeout(done, 1000));
		}
	}
	const password = "Passw0rd-single-tenant-1";
	const registered = await call("/api/auth/register", { domain: "single.test", username: "admin", password, resetEmail: "reset@outside.test", skipDns: true });
	assert.equal(registered.status, 200, await registered.clone().text());
	const login = await call("/api/auth/login", { email: "admin@single.test", password });
	assert.equal(login.status, 200, await login.clone().text());
	cookie = login.headers.getSetCookie().map((value) => value.split(";")[0]).join("; ");

	const { license } = await (await call("/api/licenses")).json();
	assert.equal(license.plan, "community");
	assert.equal(license.active, false);
	console.log("ok   an install without a key is community");

	const { domains } = await (await call("/api/domains")).json();
	const account = await call("/api/accounts", { username: "second", domainId: domains[0].id, password });
	assert.equal(account.status, 201, await account.clone().text());
	console.log("ok   it can add a second account");

	const adminCookie = cookie;
	cookie = "";
	const secondLogin = await call("/api/auth/login", { email: "second@single.test", password });
	assert.equal(secondLogin.status, 200, await secondLogin.clone().text());
	cookie = secondLogin.headers.getSetCookie().map((value) => value.split(";")[0]).join("; ");
	const own = (await (await call("/api/mailboxes")).json()).mailboxes;
	assert.deepEqual(own.map((box) => box.localPart), ["second"]);
	console.log("ok   the second account signs in and sees only its own mailbox");

	// Without DNS the domain stays pending, and mail for a pending domain is refused.
	const activated = spawnSync("pnpm", ["exec", "wrangler", "d1", "execute", "DB", "--local", "-c", "wrangler.jsonc", "--persist-to", state, "--command", "UPDATE domains SET status = 'active', sending_provider = 'cloudflare', sending_enabled = 1"], { encoding: "utf8" });
	assert.equal(activated.status, 0, activated.stderr);
	const inbound = (to, subject) => fetch(`${origin}/cdn-cgi/handler/email?from=${encodeURIComponent("outside@example.net")}&to=${encodeURIComponent(to)}`, { method: "POST", body: `From: outside@example.net\r\nTo: ${to}\r\nSubject: ${subject}\r\nMessage-ID: <${subject}@example.net>\r\nDate: ${new Date().toUTCString()}\r\n\r\nhello\r\n` });
	await inbound("second@single.test", "for-second");
	await inbound("admin@single.test", "for-admin");
	let mine = "";
	for (let attempt = 0; attempt < 60 && !mine.includes("for-second"); attempt += 1) {
		await new Promise((done) => setTimeout(done, 1000));
		mine = await (await call("/api/messages?direction=inbound")).text();
	}
	assert.ok(mine.includes("for-second"), "inbound mail never appeared");
	assert.ok(!mine.includes("for-admin"));
	console.log("ok   it receives its own mail and not the administrator's");

	const sent = await call("/api/send", { from: "second@single.test", to: ["admin@single.test"], subject: "from-second", text: "hi", mailboxId: own[0].id });
	assert.ok(sent.status < 300, `${sent.status} ${await sent.text()}`);
	console.log("ok   it sends from its own address");

	const asAdmin = await call("/api/send", { from: "admin@single.test", to: ["outside@example.net"], subject: "spoof", text: "no", mailboxId: own[0].id });
	assert.ok(asAdmin.status >= 400, "sent as the administrator");
	console.log("ok   it cannot send as the administrator");

	assert.equal((await call("/api/accounts")).status, 403);
	console.log("ok   an ordinary account cannot manage accounts");

	const forwarding = await call("/api/settings/forwarding", { forwardingEmail: "elsewhere@example.net" }, "PATCH");
	cookie = adminCookie;
	const adminForwarding = await call("/api/accounts");
	assert.equal(adminForwarding.status, 200);
	const { accounts, seats } = await adminForwarding.json();
	assert.equal(seats.limit, null);
	const secondId = accounts.find((item) => item.email === "second@single.test").id;
	const forwarded = await call(`/api/accounts/${secondId}`, { name: "second", role: "user", disabled: false, canManageMailboxes: false, forwardingEmail: "elsewhere@example.net" }, "PATCH");
	// Past the licence gate the change still asks for a verification code (401), which is not a licence refusal.
	const forwardedText = await forwarded.text();
	assert.ok(forwarded.status !== 403 && !/licen[sc]e/i.test(forwardedText), `${forwarded.status} ${forwardedText}`);
	assert.notEqual(forwarding.status, 403, `own forwarding: ${forwarding.status}`);
	console.log("ok   forwarding needs no licence");

	const branding = new FormData();
	branding.set("appName", "Renamed");
	const branded = await fetch(`${origin}/api/branding`, { method: "PUT", headers: { origin, cookie }, body: branding });
	assert.equal(branded.status, 200, `branding: ${branded.status} ${await branded.clone().text()}`);
	assert.ok((await (await call("/api/branding")).text()).includes("Renamed"));
	console.log("ok   custom branding needs no licence");

	const shared = await call("/api/mailboxes", { type: "shared", localPart: "team", domainId: domains[0].id, displayName: "Team" });
	assert.equal(shared.status, 200, await shared.clone().text());
	console.log("ok   it can create a shared mailbox");
	const { id: sharedId } = await shared.json();
	const members = await call(`/api/mailboxes/${sharedId}/access`);
	assert.equal(members.status, 200, await members.clone().text());
	console.log("ok   it can list who shares it");

	const activation = await call("/api/licenses/activate", {});
	assert.ok(![403, 404].includes(activation.status), `activation is closed: ${activation.status}`);
	console.log("ok   licence activation stays open");

	const exported = process.argv[2];
	if (exported) {
		const content = readFileSync(join(exported, "database.json"), "utf8");
		const form = new FormData();
		form.set("backup", new Blob([content], { type: "application/json" }), "database.json");
		const restored = await fetch(`${origin}/api/backups/restore`, { method: "POST", headers: { origin, cookie }, body: form });
		assert.equal(restored.status, 200, await restored.clone().text());
		const { tables } = JSON.parse(content);
		const admin = tables.users.find((user) => user.is_primary_admin);
		const signIn = await call("/api/auth/login", { email: admin.email, password: `Passw0rd-for-${admin.email.split("@")[1].split("-")[0]}-123` });
		assert.equal(signIn.status, 200, await signIn.clone().text());
		cookie = signIn.headers.getSetCookie().map((value) => value.split(";")[0]).join("; ");
		const inbox = await (await call("/api/messages?direction=inbound")).text();
		assert.ok(inbox.includes("only-for-a"), inbox.slice(0, 300));
		const after = await (await call("/api/licenses")).json();
		assert.equal(after.license.plan, "community", "the export carried a licence with it");
		console.log("ok   a tenant export restores into a single-tenant install, still community");
	}
} catch (error) {
	console.log(`FAIL ${error.message}`);
	process.exitCode = 1;
} finally {
	process.kill(-server.pid);
	if (process.exitCode) writeFileSync(join(tmpdir(), "gate-e2e.log"), log);
	rmSync(state, { recursive: true, force: true });
}
