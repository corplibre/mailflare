import assert from "node:assert/strict";
import test from "node:test";
import { loadApp } from "./helpers/real-db.mjs";

const { app } = await loadApp("rex-push", `export { pushSubscriptionSet } from "./src/lib/rex/jmap-push.ts";`);

const keys = { p256dh: Buffer.alloc(65, 4).toString("base64url"), auth: Buffer.alloc(16, 1).toString("base64url") };
const url = "https://fcm.googleapis.com/fcm/send/abc";

// Every case is refused before the database is touched.
const refusal = async (value) => (await app.pushSubscriptionSet({ auth: { keyId: "k", userId: "u" } }, { create: { s: value } })).notCreated.s;

for (const [name, value, properties] of [
	["no keys", { deviceClientId: "d", url }, ["keys"]],
	["short keys", { deviceClientId: "d", url, keys: { p256dh: "AAAA", auth: "AAAA" } }, ["keys"]],
	["unknown push service", { deviceClientId: "d", url: "https://relay.example.com/push", keys }, ["url"]],
	["no device id", { url, keys }, ["deviceClientId"]],
]) {
	test(`PushSubscription/set names only the invalid property: ${name}`, async () => {
		assert.deepEqual(await refusal(value), { type: "invalidProperties", properties });
	});
}
