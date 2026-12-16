import { listJmapMailboxes } from "./access";
import type { AccessibleMailbox, JmapContext } from "./types";

/**
 * RFC 8620 §1.6.2 / 8621: a JMAP account owns one Mailbox tree, its Identities and its mail. Mailflare's unit
 * with exactly that shape is the mailbox (an address with its folders), so each mailbox the login can reach is
 * one account whose id is the mailbox id. A mailbox shared with the login is an account that is not personal.
 * A login with several mailboxes therefore has several accounts, as multi-account clients expect.
 *
 * The account id that used to stand for the whole login (the user id, all mailboxes under account nodes) is
 * still accepted so clients that cached it keep working; it is no longer advertised in the session.
 */
export function isPersonalAccount(ctx: JmapContext, mailbox: AccessibleMailbox): boolean {
	return mailbox.type === "personal" && mailbox.userId === ctx.auth.userId;
}

/** The accounts of the session, the login's own primary mailbox first. */
export async function listAccounts(ctx: JmapContext): Promise<AccessibleMailbox[]> {
	const rows = await listJmapMailboxes(ctx);
	return [...rows].sort((a, b) => Number(isPersonalAccount(ctx, b)) - Number(isPersonalAccount(ctx, a)) || Number(b.isPrimary) - Number(a.isPrimary));
}

/** The context for a request's `accountId`, or null when the login has no such account. */
export async function contextForAccount(ctx: JmapContext, accountId: string): Promise<JmapContext | null> {
	if (accountId === ctx.accountId) return ctx;
	const mailbox = (await listJmapMailboxes(ctx)).find((row) => row.id === accountId);
	if (!mailbox) return null;
	return { ...ctx, accountId: mailbox.id, accountMailboxId: mailbox.id, keyRestricted: ctx.keyRestricted ?? ctx.auth.mailboxIds !== null, auth: { ...ctx.auth, mailboxIds: [mailbox.id] }, memo: ctx.memo === null ? null : {} };
}
