import { eq } from "drizzle-orm";
import { getDb } from "@/db";
import { mailboxes, users } from "@/db/schema";
import { PASSWORDLESS_PASSWORD_HASH } from "@/lib/auth/password";
import { hasAdminAccount } from "@/lib/auth/setup";
import { ensureBookingUsername } from "@/lib/booking/username";
import { isUniqueConstraintError } from "@/lib/database-errors";
import { addDomainForUser } from "@/lib/domains/service";
import { newId } from "@/lib/ids";
import { ensureMailboxDomainRouting } from "@/lib/mailboxes/domain-addresses";
import type { Tenant } from "./types";

/**
 * A tenant's first administrator is created on its first request: the account, its domain and its mailbox,
 * which is what first-run registration would create. Does nothing once an administrator exists.
 */
export async function ensureTenantAdmin(env: CloudflareEnv, tenant: Tenant): Promise<void> {
	if (await hasAdminAccount(env)) return;
	const [username, hostname] = tenant.adminEmail.split("@");
	const db = getDb(env);
	const userId = newId("usr");
	try {
		await db.insert(users).values({
			id: userId,
			email: tenant.adminEmail,
			passwordHash: tenant.adminPasswordHash ?? PASSWORDLESS_PASSWORD_HASH,
			name: tenant.adminName?.trim() || username,
			role: "admin",
			isPrimaryAdmin: true,
			remoteContentMode: "ask",
		});
	} catch (error) {
		if (isUniqueConstraintError(error)) return; // another request is creating it
		throw error;
	}
	try {
		await ensureBookingUsername(env, userId, tenant.adminEmail);
		const { domain } = await addDomainForUser(env, userId, hostname, { enableRouting: true, enableSending: true });
		const mailbox = { id: newId("mbx"), userId, domainId: domain.id, localPart: username, displayName: username };
		await db.insert(mailboxes).values(mailbox);
		await ensureMailboxDomainRouting(env, db, { ...mailbox, useAllDomains: true });
	} catch (error) {
		await db.delete(users).where(eq(users.id, userId)).catch(() => undefined); // retried on the next request
		throw error;
	}
}
