import { and, asc, eq, gt } from "drizzle-orm";
import { davChanges, davCollections } from "@/db/schema";
import { getDb } from "@/db";
import { currentSeq, ensureSyncState } from "@/lib/dav/changes";
import type { DavContext } from "@/lib/dav/collections";
import { getDavSwitches } from "@/lib/dav/settings";
import { isPersonalAccount, listAccounts } from "../accounts";
import { LIMITS } from "../constants";
import { JmapError } from "../errors";
import type { JmapContext, JmapSetError } from "../types";

/**
 * What JMAP Calendars and Contacts share. The data is the CalDAV/CardDAV data, which belongs to a user, not to a
 * mailbox, so it is offered on one account only (the login's own primary mailbox) and only to a credential that may
 * reach it over DAV as well.
 */

export type Kind = "calendars" | "contacts";
export type DavRights = { read: boolean; write: boolean };
const NONE: DavRights = { read: false, write: false };

/**
 * The rights of this credential. Both follow the administrator's CalDAV / CardDAV switches. A key limited to some
 * mailboxes gets nothing (the data is not per mailbox). An app password needs the `dav` scope, as over DAV. A sign-in
 * at the identity provider and the app's own device key are the person signing in. A general API key needs
 * `calendar:read` / `calendar:write`; there is no contacts scope, so it gets no contacts.
 */
export async function davRights(ctx: JmapContext, kind: Kind): Promise<DavRights> {
	const restricted = ctx.keyRestricted ?? ctx.auth.mailboxIds !== null;
	if (restricted) return NONE;
	const switches = await getDavSwitches(ctx.env);
	if (!(kind === "calendars" ? switches.calendar : switches.contacts)) return NONE;
	if (kind === "calendars" && !ctx.auth.user.calendarEnabled) return NONE;
	const scopes = ctx.auth.scopes;
	if (ctx.auth.keyKind === "app") return scopes.includes("dav") ? { read: true, write: true } : NONE;
	if (ctx.auth.keyKind === "device") return { read: true, write: true };
	if (kind === "contacts") return NONE;
	const write = scopes.includes("calendar:write") || scopes.includes("*");
	return { read: write || scopes.includes("calendar:read"), write };
}

/** The account the calendar and address book are offered on: the login's own first mailbox, or null when it has none. */
export async function davAccountId(ctx: JmapContext): Promise<string | null> {
	// Also asked from inside an account-scoped call, whose context sees that one mailbox only.
	const [first] = await listAccounts({ ...ctx, auth: { ...ctx.auth, mailboxIds: null }, accountMailboxId: undefined, memo: null });
	return first && isPersonalAccount(ctx, first) ? first.id : null;
}

/** The collection's stored name, description and colour, as CalDAV / CardDAV show them. */
export const collectionSettings = async (ctx: JmapContext, collectionId: string) => (await getDb(ctx.env).select().from(davCollections).where(eq(davCollections.id, collectionId)).limit(1))[0];

/** The login as the DAV write paths expect it. */
export const davContext = (ctx: JmapContext): DavContext => ({ env: ctx.env, userId: ctx.auth.userId, email: ctx.auth.email, name: ctx.auth.user.name, timeZone: ctx.auth.user.timeZone ?? null, origin: ctx.origin });

/** Refuses a call for an account or a credential that has no calendar (address book), and a write without the right to write. */
export async function requireDav(ctx: JmapContext, kind: Kind, write = false): Promise<void> {
	const rights = await davRights(ctx, kind);
	// The older whole-login account (account id = user id) is the login itself.
	const own = ctx.accountMailboxId === undefined ? ctx.accountId === ctx.auth.userId : ctx.accountMailboxId === (await davAccountId(ctx));
	if (!rights.read || !own) throw new JmapError("accountNotSupportedByMethod");
	if (write && !rights.write) throw new JmapError("forbidden", "This credential may only read");
}

/** One object of a /set that cannot be done; the rest of the call goes on. */
export class SetFail extends Error {
	constructor(readonly type: string, readonly description?: string, readonly properties?: string[]) {
		super(description ?? type);
	}
	toError(): JmapSetError {
		return { type: this.type, ...(this.description ? { description: this.description } : {}), ...(this.properties ? { properties: this.properties } : {}) };
	}
}
export const invalid = (property: string, description: string) => new SetFail("invalidProperties", description, [property]);

/** The answer of a DAV write as a SetError, or nothing when it succeeded. */
export async function checkWrite(response: Response): Promise<void> {
	if (response.ok) return;
	if (response.status === 507) throw new SetFail("overQuota", "The storage is full");
	if (response.status === 413) throw new SetFail("tooLarge", "The object is too large");
	if (response.status === 412) throw new SetFail("serverFail", "It changed while being saved; try again");
	if (response.status === 404) throw new SetFail("notFound");
	const body = await response.text();
	const condition = /<(?:C|CR|D):([a-z-]+)\/?>(?!.*<\/D:error>.*<)/.exec(body.slice(body.indexOf("<D:error") + 8))?.[1] ?? "refused";
	throw new SetFail("invalidProperties", `The server refused it (${condition})`, []);
}

/** The same budget a DAV client's writes spend, so a looping client cannot fill the change log. */
export async function spendWrite(ctx: JmapContext): Promise<void> {
	const limiter = ctx.env.DAV_WRITE_RATE_LIMIT;
	if (!limiter) return;
	let allowed = true;
	try {
		allowed = (await limiter.limit({ key: `dav-write:${ctx.auth.userId}` })).success;
	} catch (error) {
		console.warn("DAV write limiter unavailable", error);
	}
	if (!allowed) throw new SetFail("rateLimit", "Too many changes; try again shortly");
}

/**
 * D1 allows 1000 queries in one Worker invocation, and going over ends the whole request with a 500 after part of it
 * has been saved (and mailed). So the writes and recipients of one JMAP request share a budget, counted in queries
 * as measured under workerd (up to 16 for one object written; 33 for one recipient and about 20 more for each write
 * that sends mail), with room left for the rest. Reads are NOT counted yet: a large CalendarEvent/get of events that
 * came as mail invitations, or many gets in one request, can still go over.
 */
const REQUEST_QUERY_BUDGET = 800;
export const WRITE_QUERIES = 17;
export const RECIPIENT_QUERIES = 33;
export const MAILING_QUERIES = 20;
// Keyed by `createdIds`: the one object every method call of a request shares.
const spent = new WeakMap<object, number>();

/** Refuses, before anything is stored, what would not fit in what is left of the request. */
export function spendQueries(ctx: JmapContext, queries: number): void {
	const total = (spent.get(ctx.createdIds) ?? 0) + queries;
	if (total > REQUEST_QUERY_BUDGET) throw new SetFail("rateLimit", "Too much for one request; send the rest in another one");
	spent.set(ctx.createdIds, total);
}

type SetArgs = { create?: Record<string, unknown>; update?: Record<string, unknown>; destroy?: unknown };

/** The create / update / destroy loop of a /set: each object succeeds or fails on its own. */
export async function runSet(
	ctx: JmapContext,
	args: Record<string, unknown>,
	state: () => Promise<string>,
	ops: { create(value: Record<string, unknown>): Promise<Record<string, unknown> & { id: string }>; update(id: string, patch: Record<string, unknown>): Promise<void>; destroy(id: string): Promise<void> },
): Promise<Record<string, unknown>> {
	const { create = {}, update = {}, destroy } = args as SetArgs;
	const destroyIds = Array.isArray(destroy) ? destroy.map(String) : [];
	if (Object.keys(create).length + Object.keys(update).length + destroyIds.length > LIMITS.maxObjectsInSet) throw new JmapError("requestTooLarge");
	const oldState = await state();
	if (typeof args.ifInState === "string" && args.ifInState !== oldState) throw new JmapError("stateMismatch");
	const created: Record<string, unknown> = {};
	const updated: Record<string, null> = {};
	const destroyed: string[] = [];
	const notCreated: Record<string, JmapSetError> = {};
	const notUpdated: Record<string, JmapSetError> = {};
	const notDestroyed: Record<string, JmapSetError> = {};
	const attempt = async (failures: Record<string, JmapSetError>, key: string, run: () => Promise<void>) => {
		try {
			await run();
		} catch (error) {
			// A refusal of the whole call (RFC 8620: a method error means nothing was changed), while that is still true.
			if (error instanceof JmapError && !Object.keys(created).length && !Object.keys(updated).length && !destroyed.length) throw error;
			if (error instanceof JmapError) failures[key] = { type: error.type, description: error.message };
			else if (error instanceof SetFail) failures[key] = error.toError();
			else {
				console.error("JMAP calendar/contacts write failed", error);
				failures[key] = { type: "serverFail" };
			}
		}
	};
	for (const [key, value] of Object.entries(create)) {
		await attempt(notCreated, key, async () => {
			spendQueries(ctx, WRITE_QUERIES);
			await spendWrite(ctx);
			const object = await ops.create(value as Record<string, unknown>);
			created[key] = object;
			ctx.createdIds[key] = object.id;
		});
	}
	for (const [id, patch] of Object.entries(update)) {
		await attempt(notUpdated, id, async () => {
			spendQueries(ctx, WRITE_QUERIES);
			await spendWrite(ctx);
			await ops.update(id, patch as Record<string, unknown>);
			updated[id] = null;
		});
	}
	for (const id of destroyIds) {
		await attempt(notDestroyed, id, async () => {
			spendQueries(ctx, WRITE_QUERIES);
			await spendWrite(ctx);
			await ops.destroy(id);
			destroyed.push(id);
		});
	}
	return { accountId: ctx.accountId, oldState, newState: await state(), created, updated, destroyed, notCreated, notUpdated, notDestroyed };
}

/** JMAP PatchObject (RFC 8620 §5.3): keys are JSON pointers without the leading slash, null removes. */
export function applyPatch(target: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
	const next = structuredClone(target);
	for (const [pointer, value] of Object.entries(patch)) {
		const path = pointer.split("/").map((part) => part.replace(/~1/g, "/").replace(/~0/g, "~"));
		if (path.some((part) => part === "__proto__" || part === "constructor" || part === "prototype")) throw invalid(pointer, "Bad property name");
		let node = next;
		for (const part of path.slice(0, -1)) {
			const child = node[part];
			if (!child || typeof child !== "object" || Array.isArray(child)) throw new SetFail("invalidPatch", `There is nothing at ${pointer}`);
			node = child as Record<string, unknown>;
		}
		const last = path[path.length - 1];
		if (value === null) delete node[last];
		else node[last] = value;
	}
	return next;
}

/** A value without what carries no information: `@type`, nulls, false, empty strings, arrays and objects; keys sorted. */
export function canonical(value: unknown, ignore: ReadonlySet<string> = new Set()): unknown {
	if (value === null || value === undefined || value === false || value === "") return undefined;
	if (Array.isArray(value)) {
		const items = value.map((item) => canonical(item, ignore)).filter((item) => item !== undefined);
		return items.length ? items : undefined;
	}
	if (typeof value !== "object") return value;
	const out: Record<string, unknown> = {};
	for (const key of Object.keys(value as object).sort()) {
		if (key === "@type" || ignore.has(key)) continue;
		const item = canonical((value as Record<string, unknown>)[key], ignore);
		if (item !== undefined) out[key] = item;
	}
	return Object.keys(out).length ? out : undefined;
}
export const same = (a: unknown, b: unknown, ignore?: ReadonlySet<string>) => JSON.stringify(canonical(a, ignore)) === JSON.stringify(canonical(b, ignore));

/** Only the asked-for properties, `id` always. */
export function pick(object: Record<string, unknown>, properties: unknown): Record<string, unknown> {
	if (!Array.isArray(properties)) return object;
	return Object.fromEntries(Object.entries(object).filter(([key]) => key === "id" || properties.includes(key)));
}

export function requestedIds(args: Record<string, unknown>): string[] | null {
	if (args.ids === null || args.ids === undefined) return null;
	if (!Array.isArray(args.ids)) throw new JmapError("invalidArguments", "ids");
	if (args.ids.length > LIMITS.maxObjectsInGet) throw new JmapError("requestTooLarge");
	return args.ids.map(String);
}

/** A /query's window over the full, ordered id list. */
export function page(ctx: JmapContext, args: Record<string, unknown>, ids: string[], queryState: string): Record<string, unknown> {
	let position = typeof args.position === "number" ? Math.trunc(args.position) : 0;
	if (position < 0) position = Math.max(0, ids.length + position);
	const limit = typeof args.limit === "number" && args.limit >= 0 ? Math.min(args.limit, 1000) : 1000;
	return { accountId: ctx.accountId, queryState, canCalculateChanges: false, position, total: ids.length, ids: ids.slice(position, position + limit) };
}

/** The state of a collection: the sync epoch and the newest change number of the DAV change log. */
export async function collectionState(ctx: JmapContext, collectionId: string): Promise<string> {
	const { epoch } = await ensureSyncState(ctx.env, collectionId);
	return `${epoch}:${await currentSeq(ctx.env, collectionId)}`;
}

/** /changes from the DAV change log. `live` says which of the changed objects are still there to be read. */
export async function collectionChanges(ctx: JmapContext, collectionId: string, args: Record<string, unknown>, live: (ids: string[]) => Promise<Set<string>>): Promise<Record<string, unknown>> {
	const since = String(args.sinceState ?? "");
	const [epoch, seqText] = since.split(":");
	const state = await ensureSyncState(ctx.env, collectionId);
	const from = Number(seqText);
	if (epoch !== state.epoch || !/^[0-9]+$/.test(seqText ?? "") || from < state.floor || from > (await currentSeq(ctx.env, collectionId))) throw new JmapError("cannotCalculateChanges");
	const limit = Math.min(typeof args.maxChanges === "number" && args.maxChanges > 0 ? args.maxChanges : 500, 500);
	const rows = await getDb(ctx.env)
		.select({ seq: davChanges.seq, key: davChanges.objectKey, type: davChanges.changeType })
		.from(davChanges)
		.where(and(eq(davChanges.collectionId, collectionId), gt(davChanges.seq, from)))
		.orderBy(asc(davChanges.seq))
		.limit(limit + 1);
	const window = rows.slice(0, limit);
	const seen = new Map<string, boolean>(); // id -> was created inside the window
	for (const row of window) seen.set(row.key, seen.get(row.key) || row.type === "created");
	const there = await live([...seen.keys()]);
	const created: string[] = [];
	const updated: string[] = [];
	const destroyed: string[] = [];
	for (const [id, isNew] of seen) {
		if (there.has(id)) (isNew ? created : updated).push(id);
		else if (!isNew) destroyed.push(id);
	}
	return { accountId: ctx.accountId, oldState: since, newState: `${state.epoch}:${window.length ? window[window.length - 1].seq : from}`, hasMoreChanges: rows.length > limit, created, updated, destroyed };
}
