import { and, eq, gt, inArray, isNull } from "drizzle-orm";
import { getDb } from "@/db";
import { apiKeys, mcpKeyMailboxes, users } from "@/db/schema";
import { jmapPushSubscriptions as subs } from "@/db/schema/rex";
import { newId } from "@/lib/ids";
import { getVapidPublicKey, hasValidPushKeys, isSupportedPushEndpoint, sendEncryptedWebPush } from "@/lib/push/server";
import type { JmapMethodHandler } from "@/lib/jmap/types";

/** RFC 8620 §7.2 PushSubscription over Web Push, with the server's VAPID key (RFC 9749). */
export const CAPABILITY_WEBPUSH_VAPID = "urn:ietf:params:jmap:webpush-vapid";

export function vapidCapability(env: CloudflareEnv): Record<string, unknown> {
	const applicationServerKey = getVapidPublicKey(env);
	return applicationServerKey ? { [CAPABILITY_WEBPUSH_VAPID]: { applicationServerKey } } : {};
}

/** A push relay the operator named in PUSH_RELAY_URLS: it takes the plain JMAP push body (RFC 8620 §7.2), no Web Push keys. */
export function isRelayEndpoint(env: CloudflareEnv, endpoint: string): boolean {
	try {
		const url = new URL(endpoint);
		const origins = (env.PUSH_RELAY_URLS ?? "").split(",").map((o) => o.trim().replace(/\/+$/, "")).filter(Boolean);
		return origins.includes(url.origin) && url.pathname.startsWith("/api/push/jmap/");
	} catch {
		return false;
	}
}

/** One push to a subscription: plain JSON to a relay, an encrypted VAPID Web Push to a browser push service. */
export async function deliver(env: CloudflareEnv, sub: { url: string; p256dh: string; auth: string }, payload: string): Promise<Response | null> {
	if (isRelayEndpoint(env, sub.url)) {
		return fetch(sub.url, { method: "POST", headers: { "Content-Type": "application/json" }, body: payload, signal: AbortSignal.timeout(10_000) }).catch(() => null);
	}
	return sendEncryptedWebPush(env, { endpoint: sub.url, p256dh: sub.p256dh, auth: sub.auth }, payload);
}

const MAX_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_PER_KEY = 5;

function expiry(requested: unknown): number {
	const wanted = typeof requested === "string" ? Date.parse(requested) : NaN;
	const max = Date.now() + MAX_LIFETIME_MS;
	return Number.isFinite(wanted) ? Math.min(wanted, max) : max;
}

/** A key sees and changes only the subscriptions it made, so revoking it ends them (cascade). */
export const pushSubscriptionGet: JmapMethodHandler = async (ctx, args) => {
	const rows = await ctx.db.select().from(subs).where(and(eq(subs.apiKeyId, ctx.auth.keyId), gt(subs.expiresAt, Date.now())));
	const ids = args.ids as string[] | null | undefined;
	const found = ids ? rows.filter((row) => ids.includes(row.id)) : rows;
	// url and keys are never returned (RFC 8620 §7.2.1).
	return {
		list: found.map((row) => ({ id: row.id, deviceClientId: row.deviceClientId, verificationCode: row.verified ? row.verificationCode : null, expires: new Date(row.expiresAt).toISOString(), types: row.types ? JSON.parse(row.types) : null })),
		notFound: ids ? ids.filter((id) => !found.some((row) => row.id === id)) : [],
	};
};

export const pushSubscriptionSet: JmapMethodHandler = async (ctx, args) => {
	const created: Record<string, unknown> = {};
	const notCreated: Record<string, unknown> = {};
	const updated: Record<string, null> = {};
	const notUpdated: Record<string, unknown> = {};
	const destroyed: string[] = [];
	const notDestroyed: Record<string, unknown> = {};
	const own = eq(subs.apiKeyId, ctx.auth.keyId);

	for (const id of (args.destroy ?? []) as string[]) {
		const removed = await ctx.db.delete(subs).where(and(own, eq(subs.id, id))).returning({ id: subs.id });
		if (removed.length) destroyed.push(id);
		else notDestroyed[id] = { type: "notFound" };
	}

	for (const [creationId, value] of Object.entries((args.create ?? {}) as Record<string, Record<string, unknown>>)) {
		const url = typeof value.url === "string" ? value.url : "";
		const keys = value.keys as { p256dh?: string; auth?: string } | undefined;
		const deviceClientId = typeof value.deviceClientId === "string" ? value.deviceClientId.slice(0, 200) : "";
		// Only known push services: the server POSTs to this URL.
		// Name only what is actually wrong: clients word their error message after these properties.
		const viaRelay = isRelayEndpoint(ctx.env, url);
		const invalid = viaRelay ? (deviceClientId ? [] : ["deviceClientId"]) : [
			...(deviceClientId ? [] : ["deviceClientId"]),
			...(isSupportedPushEndpoint(url) ? [] : ["url"]),
			...(keys?.p256dh && keys.auth && hasValidPushKeys({ p256dh: keys.p256dh, auth: keys.auth }) ? [] : ["keys"]),
		];
		if (invalid.length || (!viaRelay && (!keys?.p256dh || !keys.auth))) {
			notCreated[creationId] = { type: "invalidProperties", properties: invalid };
			continue;
		}
		await ctx.db.delete(subs).where(and(own, eq(subs.deviceClientId, deviceClientId)));
		if ((await ctx.db.select({ id: subs.id }).from(subs).where(own)).length >= MAX_PER_KEY) {
			notCreated[creationId] = { type: "overQuota" };
			continue;
		}
		const row = {
			id: newId("psub"), userId: ctx.auth.userId, apiKeyId: ctx.auth.keyId, deviceClientId, url,
			p256dh: keys?.p256dh ?? "", auth: keys?.auth ?? "", verificationCode: crypto.randomUUID(), verified: false,
			types: Array.isArray(value.types) ? JSON.stringify(value.types) : null, expiresAt: expiry(value.expires),
		};
		await ctx.db.insert(subs).values(row);
		const response = await deliver(ctx.env, row, JSON.stringify({ "@type": "PushVerification", pushSubscriptionId: row.id, verificationCode: row.verificationCode }));
		if (!response?.ok) console.warn(`JMAP push verification not delivered (${response?.status ?? "no VAPID key"})`);
		created[creationId] = { id: row.id, expires: new Date(row.expiresAt).toISOString() };
	}

	for (const [id, patch] of Object.entries((args.update ?? {}) as Record<string, Record<string, unknown>>)) {
		const [row] = await ctx.db.select().from(subs).where(and(own, eq(subs.id, id))).limit(1);
		if (!row) {
			notUpdated[id] = { type: "notFound" };
			continue;
		}
		if (patch.verificationCode !== undefined && patch.verificationCode !== row.verificationCode) {
			notUpdated[id] = { type: "invalidProperties", properties: ["verificationCode"] };
			continue;
		}
		await ctx.db.update(subs).set({
			...(patch.verificationCode !== undefined ? { verified: true } : {}),
			...(patch.expires !== undefined ? { expiresAt: expiry(patch.expires) } : {}),
		}).where(eq(subs.id, id));
		updated[id] = null;
	}

	return { accountId: null, created, notCreated, updated, notUpdated, destroyed, notDestroyed };
};

/** New mail: a content-free StateChange to every verified subscription whose key is still usable. */
export async function sendJmapPush(env: CloudflareEnv, userIds: string[], mailboxId: string): Promise<void> {
	if (userIds.length === 0) return;
	const db = getDb(env);
	const rows = await db
		.select({ id: subs.id, userId: subs.userId, keyId: subs.apiKeyId, url: subs.url, p256dh: subs.p256dh, auth: subs.auth, types: subs.types, scoped: apiKeys.mailboxScopeEnabled })
		.from(subs)
		.innerJoin(apiKeys, eq(subs.apiKeyId, apiKeys.id))
		.innerJoin(users, eq(subs.userId, users.id))
		.where(and(inArray(subs.userId, userIds), eq(subs.verified, true), gt(subs.expiresAt, Date.now()), eq(users.disabled, false), isNull(users.deletedAt)));
	const allowed = rows.some((row) => row.scoped)
		? new Set((await db.select({ keyId: mcpKeyMailboxes.keyId }).from(mcpKeyMailboxes).where(eq(mcpKeyMailboxes.mailboxId, mailboxId))).map((row) => row.keyId))
		: null;
	const state = String(Date.now());
	await Promise.allSettled(rows.map(async (row) => {
		if (row.scoped && !allowed?.has(row.keyId)) return;
		if (row.types && !(JSON.parse(row.types) as string[]).includes("EmailDelivery")) return;
		const response = await deliver(env, row, JSON.stringify({ "@type": "StateChange", changed: { [row.userId]: { EmailDelivery: state } } }));
		if (response?.status === 404 || response?.status === 410) await db.delete(subs).where(eq(subs.id, row.id));
		else console.log(`JMAP push ${response?.status ?? "skipped"}`);
	}));
}
