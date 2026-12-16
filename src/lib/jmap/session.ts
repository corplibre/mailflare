import { CAPABILITY_AVAILABILITY, CAPABILITY_PRINCIPALS, CAPABILITY_CALENDARS, CAPABILITY_CONTACTS, CAPABILITY_CORE, CAPABILITY_MAIL, CAPABILITY_SUBMISSION, LIMITS } from "./constants";
import { isPersonalAccount } from "./accounts";
import type { AccessibleMailbox, JmapContext } from "./types";
import { vapidCapability } from "@/lib/rex/jmap-push";

export type DavOffer = { calendars: { read: boolean }; contacts: { read: boolean }; directory?: boolean };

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
export function buildSession(ctx: JmapContext, sessionState: string, mailboxes: AccessibleMailbox[] = [], dav?: DavOffer) {
	const base = `${ctx.origin}/jmap`;
	// Calendar and contacts belong to the user, so they are offered on the login's own first mailbox only.
	const davAccount = mailboxes.length && isPersonalAccount(ctx, mailboxes[0]) ? mailboxes[0].id : null;
	const davCapabilities: Record<string, object> = {};
	if (davAccount && dav?.calendars.read) {
		davCapabilities[CAPABILITY_CALENDARS] = { maxCalendarsPerEvent: 1, minDateTime: "1900-01-01T00:00:00", maxDateTime: "2200-01-01T00:00:00", maxExpandedQueryDuration: "P0D", maxParticipantsPerEvent: 200, mayCreateCalendar: false };
	}
	if (davAccount && dav?.contacts.read) davCapabilities[CAPABILITY_CONTACTS] = { maxAddressBooksPerCard: 1, mayCreateAddressBook: false };
	if (davAccount && dav?.directory) {
		davCapabilities[CAPABILITY_PRINCIPALS] = { currentUserPrincipalId: davAccount };
		davCapabilities[CAPABILITY_AVAILABILITY] = { maxAvailabilityDuration: "P400D" };
	}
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
			...vapidCapability(ctx.env),
			...Object.fromEntries(Object.keys(davCapabilities).map((name) => [name, {}])),
		},
		accounts: Object.fromEntries(mailboxes.map((mailbox) => [mailbox.id, {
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
				...(mailbox.id === davAccount ? davCapabilities : {}),
			},
		}])),
		primaryAccounts: mailboxes.length ? { [CAPABILITY_MAIL]: mailboxes[0].id, ...(mailboxes[0].permission === "read_only" ? {} : { [CAPABILITY_SUBMISSION]: mailboxes[0].id }), ...Object.fromEntries(Object.keys(davCapabilities).map((name) => [name, davAccount!])) } : {},
		username: ctx.auth.email,
		apiUrl: `${base}/api`,
		downloadUrl: `${base}/download/{accountId}/{blobId}/{name}?type={type}`,
		uploadUrl: `${base}/upload/{accountId}`,
		eventSourceUrl: `${base}/eventsource?types={types}&closeafter={closeafter}&ping={ping}`,
		state: sessionState,
	};
}
