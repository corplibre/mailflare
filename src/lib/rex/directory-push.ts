import { and, eq, gt, isNull } from "drizzle-orm";
import { getDb } from "@/db";
import { apiKeys, users } from "@/db/schema";
import { jmapPushSubscriptions as subs } from "@/db/schema/rex";
import { parseScopes } from "@/lib/api-keys";
import { davAccountId, davRights } from "@/lib/jmap/dav/common";
import type { JmapContext } from "@/lib/jmap/types";
import { deliver } from "./jmap-push";

const DIRECTORY_TYPES = ["ContactCard", "AddressBook"];

/**
 * A change of the company directory or of an extra book (`token` names the new state): a StateChange for the contact types to every subscription that asked for
 * them and may read contacts, so a device fetches again without waiting for its periodic sync. Keyed by the account
 * the contacts are offered on (the login's own first mailbox), which is what a client routes the change by.
 */
export async function sendDirectoryPush(env: CloudflareEnv, token: string): Promise<void> {
	const db = getDb(env);
	const rows = await db
		.select({ id: subs.id, url: subs.url, p256dh: subs.p256dh, auth: subs.auth, types: subs.types, keyId: apiKeys.id, keyKind: apiKeys.kind, scopes: apiKeys.scopes, scoped: apiKeys.mailboxScopeEnabled, userId: users.id, email: users.email, role: users.role, calendarEnabled: users.calendarEnabled })
		.from(subs)
		.innerJoin(apiKeys, eq(subs.apiKeyId, apiKeys.id))
		.innerJoin(users, eq(subs.userId, users.id))
		.where(and(eq(subs.verified, true), gt(subs.expiresAt, Date.now()), eq(users.disabled, false), isNull(users.deletedAt)));
	await Promise.allSettled(rows.map(async (row) => {
		const wanted = row.types ? DIRECTORY_TYPES.filter((type) => (JSON.parse(row.types as string) as string[]).includes(type)) : DIRECTORY_TYPES;
		if (!wanted.length) return;
		// As much of a request's context as the two questions below read.
		const ctx = {
			env, db, accountId: row.userId, keyRestricted: !!row.scoped, memo: null,
			auth: { userId: row.userId, keyId: row.keyId, keyKind: row.keyKind, scopes: parseScopes(row.scopes), mailboxIds: null, user: { id: row.userId, email: row.email, role: row.role, calendarEnabled: row.calendarEnabled } },
		} as unknown as JmapContext;
		if (!(await davRights(ctx, "contacts")).read) return;
		const accountId = await davAccountId(ctx);
		if (!accountId) return;
		const changed = { [accountId]: Object.fromEntries(wanted.map((type) => [type, token])) };
		const response = await deliver(env, row, JSON.stringify({ "@type": "StateChange", changed }));
		if (response?.status === 404 || response?.status === 410) await db.delete(subs).where(eq(subs.id, row.id));
		else console.log(`JMAP directory push ${response?.status ?? "skipped"}`);
	}));
}
