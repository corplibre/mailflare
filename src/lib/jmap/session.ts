import { CAPABILITY_CORE, CAPABILITY_MAIL, CAPABILITY_SUBMISSION, LIMITS } from "./constants";
import { isPersonalAccount } from "./accounts";
import type { AccessibleMailbox, JmapContext } from "./types";
import { CALENDAR_ACCOUNT_CAPABILITY, CAPABILITY_CALENDARS, CAPABILITY_CONTACTS, CONTACTS_ACCOUNT_CAPABILITY } from "./groupware";
import { vapidCapability } from "@/lib/rex/jmap-push";

/** Origin clients should use for JMAP: the configured APP_URL, else the origin the request arrived on. */
export function jmapOrigin(env: Pick<CloudflareEnv, "APP_URL">, request: Request): string {
	return env.APP_URL?.trim().replace(/\/+$/, "") || new URL(request.url).origin;
}

/** The full session URL a client without /.well-known discovery needs. */
export function jmapSessionUrl(env: Pick<CloudflareEnv, "APP_URL">, request: Request): string {
	return `${jmapOrigin(env, request)}/jmap/session`;
}

/**
 * The Session object (RFC 8620 §2). One account per Mailflare mailbox the login can reach (see accounts.ts);
 * `isPersonal` is true for the login's own mailboxes and `isReadOnly` follows the permission it was given.
 * A login with no mailbox gets an empty `accounts`, which is what the RFC prescribes.
 */
export function buildSession(ctx: JmapContext, sessionState: string, mailboxes: AccessibleMailbox[] = []) {
	const base = `${ctx.origin}/jmap`;
	return {
		capabilities: {
			[CAPABILITY_CORE]: {
				maxSizeUpload: LIMITS.maxSizeUpload,
				maxConcurrentUpload: 4,
				maxSizeRequest: LIMITS.maxSizeRequest,
				maxConcurrentRequests: 4,
				maxCallsInRequest: LIMITS.maxCallsInRequest,
				maxObjectsInGet: LIMITS.maxObjectsInGet,
				maxObjectsInSet: LIMITS.maxObjectsInSet,
				collationAlgorithms: ["i;ascii-casemap", "i;unicode-casemap"],
			},
			[CAPABILITY_MAIL]: {},
			[CAPABILITY_SUBMISSION]: {},
			[CAPABILITY_CALENDARS]: {},
			[CAPABILITY_CONTACTS]: {},
			...vapidCapability(ctx.env),
		},
		accounts: Object.fromEntries(mailboxes.map((mailbox, index) => [mailbox.id, {
			name: mailbox.displayName ? `${mailbox.displayName} <${mailbox.localPart}@${mailbox.hostname}>` : `${mailbox.localPart}@${mailbox.hostname}`,
			isPersonal: isPersonalAccount(ctx, mailbox),
			isReadOnly: mailbox.permission === "read_only",
			accountCapabilities: {
				[CAPABILITY_MAIL]: {
					maxMailboxesPerEmail: 1,
					maxMailboxDepth: 1,
					maxSizeMailboxName: 80,
					maxSizeAttachmentsPerEmail: LIMITS.maxSizeAttachmentsPerEmail,
					emailQuerySortOptions: ["receivedAt", "sentAt", "subject", "from", "size", "hasKeyword"],
					mayCreateTopLevelMailbox: mailbox.permission === "full_access",
				},
				...(mailbox.permission === "read_only" ? {} : { [CAPABILITY_SUBMISSION]: { maxDelayedSend: 0, submissionExtensions: {} } }),
				// Calendars and contacts are the login's own: only its primary personal account carries them.
				...(index === 0 && isPersonalAccount(ctx, mailbox) ? { [CAPABILITY_CALENDARS]: CALENDAR_ACCOUNT_CAPABILITY, [CAPABILITY_CONTACTS]: CONTACTS_ACCOUNT_CAPABILITY } : {}),
			},
		}])),
		primaryAccounts: mailboxes.length ? { [CAPABILITY_MAIL]: mailboxes[0].id, ...(isPersonalAccount(ctx, mailboxes[0]) ? { [CAPABILITY_CALENDARS]: mailboxes[0].id, [CAPABILITY_CONTACTS]: mailboxes[0].id } : {}), ...(mailboxes[0].permission === "read_only" ? {} : { [CAPABILITY_SUBMISSION]: mailboxes[0].id }) } : {},
		username: ctx.auth.email,
		apiUrl: `${base}/api`,
		downloadUrl: `${base}/download/{accountId}/{blobId}/{name}?type={type}`,
		uploadUrl: `${base}/upload/{accountId}`,
		eventSourceUrl: `${base}/eventsource?types={types}&closeafter={closeafter}&ping={ping}`,
		state: sessionState,
	};
}
