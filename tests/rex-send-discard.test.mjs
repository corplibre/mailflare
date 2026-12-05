import assert from "node:assert/strict";
import test from "node:test";
import { loadApp, sharedMailboxSeed } from "./helpers/real-db.mjs";

const { app, newDatabase } = await loadApp("rex-send", `export { sendEmail } from "./src/lib/email/send.ts";`);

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
