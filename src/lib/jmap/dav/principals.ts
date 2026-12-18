import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import { domains, mailboxes, users } from "@/db/schema";
import { getDb } from "@/db";
import { busyPeriods, MAX_FREE_BUSY_WINDOW_MS } from "@/lib/dav/free-busy";
import { JmapError, unsupportedFilter } from "../errors";
import type { JmapContext, JmapMethodHandler } from "../types";
import { davAccountId, davRights, page, pick, requestedIds } from "./common";

/**
 * Colleagues and their free/busy (RFC 9670 Principals, and Principal/getAvailability of JMAP Calendars).
 *
 * Mailflare has no organisation or tenant record, so "the same organisation" is defined here as: both people own an
 * enabled personal mailbox on the same domain, and the operator has listed that domain in DIRECTORY_DOMAINS. Unset (the
 * default) there is no directory at all, so a domain whose accounts are unrelated members of the public shows nothing.
 *
 * Free/busy answers times and a busy state, nothing else: no title, place, guests, description, id or calendar name.
 */

const MAX_COLLEAGUES = 1000;

export function directoryDomains(env: CloudflareEnv): string[] {
	return (env.DIRECTORY_DOMAINS ?? "").split(",").map((domain) => domain.trim().toLowerCase()).filter(Boolean);
}

type Colleague = { id: string; userId: string; name: string; email: string };

/** The listed domains on which the login has its own personal mailbox. */
async function ownDirectoryDomainIds(ctx: JmapContext): Promise<string[]> {
	const listed = directoryDomains(ctx.env);
	if (!listed.length) return [];
	const rows = await getDb(ctx.env)
		.select({ id: domains.id, hostname: domains.hostname })
		.from(mailboxes)
		.innerJoin(domains, eq(mailboxes.domainId, domains.id))
		.where(and(eq(mailboxes.userId, ctx.auth.userId), eq(mailboxes.type, "personal"), eq(mailboxes.disabled, false)));
	return [...new Set(rows.filter((row) => listed.includes(row.hostname.toLowerCase())).map((row) => row.id))];
}

/** One principal per person, the login included, ordered by name. */
async function colleagues(ctx: JmapContext): Promise<Colleague[]> {
	const domainIds = await ownDirectoryDomainIds(ctx);
	if (!domainIds.length) return [];
	const rows = await getDb(ctx.env)
		.select({ id: mailboxes.id, userId: users.id, userName: users.name, displayName: mailboxes.displayName, localPart: mailboxes.localPart, hostname: domains.hostname })
		.from(mailboxes)
		.innerJoin(domains, eq(mailboxes.domainId, domains.id))
		.innerJoin(users, eq(mailboxes.userId, users.id))
		.where(and(inArray(mailboxes.domainId, domainIds), eq(mailboxes.type, "personal"), eq(mailboxes.disabled, false), eq(users.disabled, false), isNull(users.deletedAt), eq(users.calendarEnabled, true)))
		.orderBy(asc(mailboxes.createdAt), asc(mailboxes.id))
		.limit(MAX_COLLEAGUES);
	// The login's own principal is its primary account.
	const own = await davAccountId(ctx);
	const byUser = new Map<string, Colleague>();
	for (const row of rows) {
		if (byUser.has(row.userId) && !(row.userId === ctx.auth.userId && row.id === own)) continue;
		byUser.set(row.userId, { id: row.id, userId: row.userId, name: row.displayName || row.userName, email: `${row.localPart}@${row.hostname}` });
	}
	return [...byUser.values()].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

/** Whether the session offers the directory to this login. */
export async function offersDirectory(ctx: JmapContext): Promise<boolean> {
	return (await davRights(ctx, "calendars")).read && (await ownDirectoryDomainIds(ctx)).length > 0;
}

async function enter(ctx: JmapContext): Promise<Colleague[]> {
	const ownAccount = ctx.accountMailboxId === undefined ? ctx.accountId === ctx.auth.userId : ctx.accountMailboxId === (await davAccountId(ctx));
	if (!ownAccount || !(await davRights(ctx, "calendars")).read) throw new JmapError("accountNotSupportedByMethod");
	const list = await colleagues(ctx);
	if (!list.length) throw new JmapError("forbidden", "There is no directory for this account");
	return list;
}

const principal = (colleague: Colleague) => ({
	id: colleague.id,
	type: "individual",
	name: colleague.name,
	description: null,
	email: colleague.email,
	timeZone: null,
	capabilities: { "urn:ietf:params:jmap:calendars": { mayGetAvailability: true, mayShareWith: false } },
});

export const principalGet: JmapMethodHandler = async (ctx, args) => {
	const all = await enter(ctx);
	const ids = requestedIds(args);
	const byId = new Map(all.map((colleague) => [colleague.id, colleague]));
	const list = (ids ?? all.map((colleague) => colleague.id)).flatMap((id) => (byId.has(id) ? [pick(principal(byId.get(id)!), args.properties)] : []));
	return { accountId: ctx.accountId, state: "0", list, notFound: (ids ?? []).filter((id) => !byId.has(id)) };
};

export const principalQuery: JmapMethodHandler = async (ctx, args) => {
	const all = await enter(ctx);
	const filter = (args.filter ?? {}) as Record<string, unknown>;
	const unknown = Object.keys(filter).find((key) => !["email", "name", "text", "type"].includes(key));
	if (unknown) throw unsupportedFilter(unknown);
	const has = (value: string, wanted: unknown) => wanted === undefined || value.toLowerCase().includes(String(wanted).toLowerCase());
	const ids = all
		.filter((c) => has(c.email, filter.email) && has(c.name, filter.name) && (filter.text === undefined || has(c.name, filter.text) || has(c.email, filter.text)) && (filter.type === undefined || filter.type === "individual"))
		.map((c) => c.id);
	return page(ctx, args, ids, "0");
};

const utc = (value: number) => new Date(value).toISOString().replace(/\.\d{3}Z$/, "Z");

export const principalGetAvailability: JmapMethodHandler = async (ctx, args) => {
	const all = await enter(ctx);
	const instant = (value: unknown, name: string) => {
		const date = typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(value) ? new Date(value) : null;
		if (!date || Number.isNaN(date.getTime())) throw new JmapError("invalidArguments", name);
		return date;
	};
	const from = instant(args.utcStart, "utcStart");
	const to = instant(args.utcEnd, "utcEnd");
	if (to <= from) throw new JmapError("invalidArguments", "utcEnd");
	if (to.getTime() - from.getTime() > MAX_FREE_BUSY_WINDOW_MS) throw new JmapError("requestTooLarge", "Ask about a shorter time");
	// An id that is not a colleague reads the same whether it exists or not.
	const target = all.find((colleague) => colleague.id === args.id);
	if (!target) throw new JmapError("notFound");
	const list = (await busyPeriods(ctx.env, target.userId, ctx.auth.user.timeZone ?? null, from, to)).map((period) => ({ utcStart: utc(period.start), utcEnd: utc(period.end), busyStatus: period.busyStatus, event: null }));
	return { accountId: ctx.accountId, list };
};
