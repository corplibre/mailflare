import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadApp, sharedMailboxSeed } from "./helpers/real-db.mjs";

const { app, newDatabase } = await loadApp("rex-send", `
	export { sendEmail } from "./src/lib/email/send.ts";
	export { FileBucket } from "./server/runtime/file-bucket.ts";
	export { storeUpload } from "./src/lib/jmap/blobs.ts";
	export { processRequest } from "./src/lib/jmap/processor.ts";
`);

for (const discardOnFailure of [false, true]) {
	test(`a send the provider refuses ${discardOnFailure ? "leaves no copy" : "keeps a failed copy"} (discardOnFailure=${discardOnFailure})`, async (t) => {
		const { env, sqlite } = await newDatabase(t, sharedMailboxSeed("full_access"));
		const mailbox = sqlite.prepare("SELECT m.id, m.local_part || '@' || d.hostname AS address, m.user_id AS userId FROM mailboxes m JOIN domains d ON d.id = m.domain_id LIMIT 1").get();
		// No outbound provider is configured, so delivery fails after the row is stored.
		await assert.rejects(app.sendEmail(env, { userId: mailbox.userId, mailboxId: mailbox.id, from: mailbox.address, to: ["x@example.net"], subject: "refused", text: "t", discardOnFailure }));
		const rows = sqlite.prepare("SELECT status FROM messages WHERE subject = 'refused'").all().map((row) => row.status);
		assert.deepEqual(rows, discardOnFailure ? [] : ["failed"]);
	});
}

test("a refused JMAP submission keeps the draft and its attachment, and puts nothing under Sent", async (t) => {
	const { env, db, sqlite } = await newDatabase(t, sharedMailboxSeed("read_only"));
	const bucketDir = mkdtempSync(join(tmpdir(), "mailflare-rex-send-"));
	t.after(() => rmSync(bucketDir, { recursive: true, force: true }));
	env.BUCKET = new app.FileBucket(bucketDir);
	const ctx = {
		env, db, accountId: "delegate", origin: "http://localhost", createdIds: {},
		auth: { userId: "delegate", user: { id: "delegate", email: "delegate@example.com", role: "user" }, scopes: ["jmap"], mailboxIds: null },
	};
	const call = async (name, args) => {
		const response = await app.processRequest(ctx, {
			using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail", "urn:ietf:params:jmap:submission"],
			methodCalls: [[name, { accountId: ctx.accountId, ...args }, "c"]],
		});
		const [[method, result]] = response.methodResponses;
		assert.equal(method, name, JSON.stringify(result));
		return result;
	};
	const file = await app.storeUpload(ctx, new TextEncoder().encode("Notes").buffer, "text/plain", "notes.txt");
	const identity = (await call("Identity/get", {})).list.find((item) => item.email === "delegate@example.com");
	const draft = await call("Email/set", { create: { d: {
		mailboxIds: { "mb-delegate~drafts": true },
		from: [{ email: "delegate@example.com" }],
		to: [{ email: "recipient@example.net" }],
		subject: "refused",
		bodyStructure: { type: "multipart/mixed", subParts: [{ type: "text/plain", partId: "text" }, { blobId: file.blobId, type: "text/plain", name: "notes.txt", disposition: "attachment" }] },
		bodyValues: { text: { value: "body" } },
	} } });
	const draftId = draft.created.d.id;

	// No outbound provider is configured, so delivery fails.
	const submission = await call("EmailSubmission/set", { create: { s: { emailId: draftId, identityId: identity.id } } });
	assert.ok(submission.notCreated.s, JSON.stringify(submission));
	assert.deepEqual({ ...submission.created }, {});
	const rows = sqlite.prepare("SELECT id, status FROM messages WHERE subject = 'refused'").all().map((row) => ({ ...row }));
	assert.deepEqual(rows, [{ id: draftId, status: "draft" }]);
	const stored = sqlite.prepare("SELECT r2_key FROM message_attachments WHERE message_id = ?").all(draftId);
	assert.equal(stored.length, 1);
	assert.ok(await env.BUCKET.get(stored[0].r2_key), "the draft's attachment object survives");
});
