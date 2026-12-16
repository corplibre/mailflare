import { and, asc, eq, or, sql } from "drizzle-orm";
import { getDb } from "@/db";
import { davCards, davCollections, directoryEntries, users } from "@/db/schema";
import { recurrenceRule } from "@/lib/calendar/feed";
import { parseExcludedOccurrences } from "@/lib/calendar/recurrence";
import { unescapeText } from "@/lib/calendar/invite";
import { listAccounts } from "./accounts";
import { addressBookCollectionId, calendarCollectionId, currentSeq } from "@/lib/dav/changes";
import { loadCalendarByIds, listCalendar, occursInRange, overlapsRange, withOverrides, MAX_LISTED } from "@/lib/dav/calendar-store";
import type { CalendarResource } from "@/lib/dav/calendar-render";
import { readComponent, type Component } from "@/lib/dav/content-lines";
import { COMPANY_BOOK, DEPARTMENT_PREFIX, listDirectoryBooks } from "@/lib/dav/directory";
import { ensureSeeded } from "@/lib/dav/contact-seed";
import { isPersonalAccount } from "./accounts";
import { JmapError, invalidArguments } from "./errors";
import type { JmapContext, JmapMethodHandler } from "./types";

export const CAPABILITY_CALENDARS = "urn:ietf:params:jmap:calendars";
export const CAPABILITY_CONTACTS = "urn:ietf:params:jmap:contacts";
/** What the session advertises for the account that carries calendars and contacts (RFC 9610 / JMAP Calendars). */
export const CALENDAR_ACCOUNT_CAPABILITY = { maxCalendars: 1, maySetAcl: false, mayCreateCalendar: false, maxCalendarsPerEvent: 1, minDateTime: "0001-01-01T00:00:00", maxDateTime: "9999-12-31T23:59:59", maxExpandedQueryDuration: "P0D", maxParticipantsPerEvent: 100, mayCreateAccount: false };
export const CONTACTS_ACCOUNT_CAPABILITY = { maxAddressBooks: 1, maxAddressBooksPerCard: 1, mayCreateAddressBook: false };

/** The one calendar and the one personal address book of a login (the DAV collections have the same shape). */
export const DEFAULT_CALENDAR = "default";
export const DEFAULT_BOOK = "default";
const CARD_PREFIX = "c-";
const DIRECTORY_PREFIX = "d-";

/**
 * Calendars and contacts belong to the login, not to a mailbox, so they hang off the account the session names as
 * primary (the login's own first mailbox). Any other account answers `accountNotSupportedByMethod`.
 */
export async function groupwareUserId(ctx: JmapContext): Promise<string> {
	if (!ctx.accountMailboxId) return ctx.auth.userId;
	const accounts = await listAccounts(ctx);
	const first = accounts[0];
	if (!first || first.id !== ctx.accountMailboxId || !isPersonalAccount(ctx, first)) throw new JmapError("accountNotSupportedByMethod");
	return ctx.auth.userId;
}

const pick = (object: Record<string, unknown>, properties: unknown): Record<string, unknown> => {
	if (!Array.isArray(properties)) return object;
	const wanted = new Set<string>(["id", ...properties.filter((p): p is string => typeof p === "string")]);
	return Object.fromEntries(Object.entries(object).filter(([key]) => wanted.has(key)));
};

// ---------- time ----------

const pad = (n: number) => String(n).padStart(2, "0");

/** The wall-clock time of an instant in a zone, as a JSCalendar LocalDateTime. */
export function localDateTime(value: Date, timeZone: string): string {
	const parts = new Intl.DateTimeFormat("en-CA", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(value);
	const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "00";
	return `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}:${get("second")}`;
}

/** The instant a wall-clock time has in a zone (the earlier one across a daylight-saving fold). */
export function instantOf(local: string, timeZone: string): Date {
	const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})/.exec(local);
	if (!match) return new Date(NaN);
	const asUtc = Date.UTC(+match[1], +match[2] - 1, +match[3], +match[4], +match[5], +match[6]);
	let guess = asUtc;
	for (let i = 0; i < 3; i += 1) {
		const shown = localDateTime(new Date(guess), timeZone);
		const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})/.exec(shown)!;
		const diff = asUtc - Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
		if (diff === 0) break;
		guess += diff;
	}
	return new Date(guess);
}

const validZone = (zone: string | null | undefined): string | null => {
	if (!zone) return null;
	try {
		new Intl.DateTimeFormat("en", { timeZone: zone });
		return zone;
	} catch {
		return null;
	}
};

function isoDuration(ms: number): string {
	let seconds = Math.max(0, Math.round(ms / 1000));
	const days = Math.floor(seconds / 86400);
	seconds -= days * 86400;
	const hours = Math.floor(seconds / 3600);
	seconds -= hours * 3600;
	const minutes = Math.floor(seconds / 60);
	seconds -= minutes * 60;
	let out = "P";
	if (days) out += `${days}D`;
	if (hours || minutes || seconds || !days) out += `T${hours ? `${hours}H` : ""}${minutes ? `${minutes}M` : ""}${seconds || (!hours && !minutes) ? `${seconds}S` : ""}`;
	return out;
}

// ---------- calendar ----------

const DAYS: Record<string, string> = { SU: "su", MO: "mo", TU: "tu", WE: "we", TH: "th", FR: "fr", SA: "sa" };
const FREQ: Record<string, string> = { DAILY: "daily", WEEKLY: "weekly", MONTHLY: "monthly", YEARLY: "yearly", HOURLY: "hourly", MINUTELY: "minutely", SECONDLY: "secondly" };

/** An RFC 5545 RRULE value as a JSCalendar RecurrenceRule (RFC 8984 4.3.3); `zone` makes UNTIL a local time. */
export function rruleToJs(rrule: string, zone: string | null): Record<string, unknown> | null {
	const parts = new Map<string, string>();
	for (const piece of rrule.replace(/^RRULE:/i, "").split(";")) {
		const at = piece.indexOf("=");
		if (at > 0) parts.set(piece.slice(0, at).toUpperCase(), piece.slice(at + 1));
	}
	const frequency = FREQ[parts.get("FREQ") ?? ""];
	if (!frequency) return null;
	const rule: Record<string, unknown> = { "@type": "RecurrenceRule", frequency };
	const interval = Number(parts.get("INTERVAL"));
	if (Number.isInteger(interval) && interval > 1) rule.interval = interval;
	const byDay = parts.get("BYDAY");
	if (byDay) {
		const days = byDay.split(",").flatMap((token) => {
			const m = /^([+-]?\d{1,2})?(SU|MO|TU|WE|TH|FR|SA)$/i.exec(token.trim());
			return m ? [{ "@type": "NDay", day: DAYS[m[2].toUpperCase()], ...(m[1] ? { nthOfPeriod: Number(m[1]) } : {}) }] : [];
		});
		if (days.length) rule.byDay = days;
	}
	const ints = (key: string) => (parts.get(key) ?? "").split(",").filter((token) => token.trim() !== "").map(Number).filter((n) => Number.isInteger(n));
	if (ints("BYMONTHDAY").length) rule.byMonthDay = ints("BYMONTHDAY");
	if (ints("BYMONTH").length) rule.byMonth = ints("BYMONTH").map(String);
	if (ints("BYSETPOS").length) rule.bySetPosition = ints("BYSETPOS");
	const count = Number(parts.get("COUNT"));
	if (Number.isInteger(count) && count > 0) rule.count = count;
	const until = parts.get("UNTIL");
	if (until) {
		const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})Z?)?$/.exec(until);
		if (m) {
			const z = until.endsWith("Z");
			const when = m[4] ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6])) : null;
			rule.until = when ? (z && zone ? localDateTime(when, zone) : `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}`) : `${m[1]}-${m[2]}-${m[3]}T23:59:59`;
		}
	}
	return rule;
}

function parseAttendees(value: string): string[] {
	try {
		const parsed: unknown = JSON.parse(value);
		return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string" && item.includes("@")) : [];
	} catch {
		return [];
	}
}

/** One CalendarEvent (RFC 8984 Event with the JMAP Calendars properties) from a Mailflare event resource. */
export function toCalendarEvent(resource: CalendarResource, defaultZone: string | null): Record<string, unknown> {
	const { master, overrides, uid } = resource;
	const allDay = !!master.allDay;
	const zone = validZone(master.timeZone) ?? (allDay ? validZone(defaultZone) : null);
	const shown = zone ?? "UTC";
	const event: Record<string, unknown> = {
		"@type": "Event",
		id: master.id,
		uid,
		calendarIds: { [DEFAULT_CALENDAR]: true },
		isOrigin: true,
		title: master.title,
		description: master.description,
		descriptionContentType: "text/plain",
		start: localDateTime(master.startsAt, shown),
		duration: isoDuration(master.endsAt.getTime() - master.startsAt.getTime()),
		timeZone: zone ?? "Etc/UTC",
		showWithoutTime: allDay,
		utcStart: master.startsAt.toISOString().replace(/\.\d{3}Z$/, "Z"),
		utcEnd: master.endsAt.toISOString().replace(/\.\d{3}Z$/, "Z"),
		status: master.responseStatus === "tentative" ? "tentative" : "confirmed",
		freeBusyStatus: "busy",
		sequence: master.eventSequence ?? 0,
		created: master.createdAt.toISOString().replace(/\.\d{3}Z$/, "Z"),
		updated: master.updatedAt.toISOString().replace(/\.\d{3}Z$/, "Z"),
		color: null,
	};
	if (master.location) event.locations = { l1: { "@type": "Location", name: master.location } };
	const addresses = parseAttendees(master.attendees);
	if (addresses.length) {
		event.participants = Object.fromEntries(addresses.map((address, index) => [`p${index + 1}`, { "@type": "Participant", email: address, sendTo: { imip: `mailto:${address}` }, roles: { attendee: true }, participationStatus: "needs-action" }]));
	}
	if (master.reminderMinutes !== null && master.reminderMinutes !== undefined) {
		event.alerts = { a1: { "@type": "Alert", action: "display", trigger: { "@type": "OffsetTrigger", offset: master.reminderMinutes ? `-PT${master.reminderMinutes}M` : "PT0S", relativeTo: "start" } } };
	}
	const rrule = recurrenceRule({ ...master, id: master.id, repeat: master.repeat, rrule: master.rrule } as never, zone);
	const rule = rrule ? rruleToJs(rrule, zone) : null;
	if (rule) {
		event.recurrenceRule = rule;
		const patches: Record<string, unknown> = {};
		for (const excluded of parseExcludedOccurrences(master.excludedOccurrences)) patches[localDateTime(new Date(excluded), shown)] = { excluded: true };
		for (const row of overrides) {
			if (!row.recurrenceId) continue;
			patches[localDateTime(row.recurrenceId, shown)] = {
				title: row.title,
				start: localDateTime(row.startsAt, shown),
				duration: isoDuration(row.endsAt.getTime() - row.startsAt.getTime()),
				...(row.location ? { "locations/l1": { "@type": "Location", name: row.location } } : {}),
			};
		}
		if (Object.keys(patches).length) event.recurrenceOverrides = patches;
	}
	return event;
}

async function userZone(ctx: JmapContext, userId: string): Promise<string | null> {
	const [row] = await getDb(ctx.env).select({ zone: users.timeZone }).from(users).where(eq(users.id, userId)).limit(1);
	return validZone(row?.zone ?? null);
}

async function calendarState(ctx: JmapContext, userId: string): Promise<string> {
	return `cal-${await currentSeq(ctx.env, calendarCollectionId(userId))}`;
}

export const calendarGet: JmapMethodHandler = async (ctx, args) => {
	const userId = await groupwareUserId(ctx);
	const [collection] = await getDb(ctx.env).select().from(davCollections).where(and(eq(davCollections.userId, userId), eq(davCollections.kind, "calendar"))).limit(1);
	const calendar = {
		id: DEFAULT_CALENDAR,
		name: collection?.displayName || "Calendar",
		description: collection?.description ?? null,
		color: collection?.color ? collection.color.slice(0, 7) : null,
		sortOrder: collection?.sortOrder ?? 0,
		isSubscribed: true,
		isVisible: true,
		isDefault: true,
		myRights: { mayReadFreeBusy: true, mayReadItems: true, mayWriteAll: false, mayWriteOwn: false, mayUpdatePrivate: false, mayRSVP: false, mayAdmin: false, mayDelete: false },
		shareWith: null,
		defaultAlertsWithTime: null,
		defaultAlertsWithoutTime: null,
	};
	const ids = args.ids;
	const list = Array.isArray(ids) ? (ids.includes(DEFAULT_CALENDAR) ? [calendar] : []) : [calendar];
	const notFound = Array.isArray(ids) ? ids.filter((id) => id !== DEFAULT_CALENDAR) : [];
	return { accountId: ctx.accountId, state: await calendarState(ctx, userId), list: list.map((item) => pick(item, args.properties)), notFound };
};

export const calendarEventGet: JmapMethodHandler = async (ctx, args) => {
	const userId = await groupwareUserId(ctx);
	const ids = Array.isArray(args.ids) ? args.ids.filter((id): id is string => typeof id === "string") : null;
	const zone = validZone(typeof args.timeZone === "string" ? args.timeZone : null) ?? (await userZone(ctx, userId));
	let resources: CalendarResource[];
	if (ids) {
		if (ids.length > 200) throw new JmapError("requestTooLarge", "Too many ids");
		resources = await loadCalendarByIds(ctx.env, userId, ids);
	} else {
		resources = await withOverrides(ctx.env, userId, (await listCalendar(ctx.env, userId, 200)).slice(0, 200));
	}
	const list = resources.map((resource) => pick(toCalendarEvent(resource, zone), args.properties));
	const found = new Set(resources.map((resource) => resource.id));
	return { accountId: ctx.accountId, state: await calendarState(ctx, userId), list, notFound: ids ? ids.filter((id) => !found.has(id)) : [] };
};

const filterString = (filter: Record<string, unknown>, key: string): string | undefined => (typeof filter[key] === "string" ? (filter[key] as string) : undefined);

function checkEventFilter(filter: unknown): Record<string, unknown> {
	if (filter === undefined || filter === null) return {};
	if (typeof filter !== "object" || Array.isArray(filter)) throw invalidArguments("filter must be an object");
	const f = filter as Record<string, unknown>;
	if ("operator" in f) {
		// AND of plain conditions (what the app builds); anything else is refused rather than ignored.
		if (f.operator !== "AND" || !Array.isArray(f.conditions)) throw new JmapError("unsupportedFilter", "Only AND filters are supported");
		return f.conditions.reduce<Record<string, unknown>>((merged, condition) => ({ ...merged, ...checkEventFilter(condition) }), {});
	}
	for (const key of Object.keys(f)) if (!["inCalendars", "after", "before", "uid", "text"].includes(key)) throw new JmapError("unsupportedFilter", `Unsupported filter condition ${key}`);
	return f;
}

export const calendarEventQuery: JmapMethodHandler = async (ctx, args) => {
	const userId = await groupwareUserId(ctx);
	const filter = checkEventFilter(args.filter);
	const zone = validZone(typeof args.timeZone === "string" ? args.timeZone : null) ?? (await userZone(ctx, userId)) ?? "UTC";
	const inCalendars = filter.inCalendars;
	const state = await calendarState(ctx, userId);
	const empty = { accountId: ctx.accountId, queryState: state, canCalculateChanges: false, position: 0, ids: [] as string[], total: 0 };
	if (Array.isArray(inCalendars) && !inCalendars.includes(DEFAULT_CALENDAR)) return empty;
	const after = filterString(filter, "after");
	const before = filterString(filter, "before");
	const uid = filterString(filter, "uid");
	const start = after ? instantOf(after, zone) : null;
	const end = before ? instantOf(before, zone) : null;
	const where = start && end ? overlapsRange(start, end) : undefined;
	let resources = await withOverrides(ctx.env, userId, (await listCalendar(ctx.env, userId, MAX_LISTED, where)).slice(0, MAX_LISTED));
	if (uid) resources = resources.filter((resource) => resource.uid === uid);
	if (start || end) {
		resources = resources.filter((resource) => {
			if (start && end) return occursInRange(resource, start, end).match;
			if (start) return resource.master.repeat !== "none" || resource.master.endsAt > start;
			return resource.master.startsAt < end!;
		});
	}
	resources.sort((a, b) => a.master.startsAt.getTime() - b.master.startsAt.getTime() || a.id.localeCompare(b.id));
	const position = Math.max(0, Number(args.position ?? 0) || 0);
	const limit = typeof args.limit === "number" ? Math.min(Math.max(0, args.limit), 250) : 250;
	const ids = resources.slice(position, position + limit).map((resource) => resource.id);
	return { accountId: ctx.accountId, queryState: state, canCalculateChanges: false, position, ids, total: resources.length };
};

/** No change log is kept for JMAP clients: a client asking for changes since a state refetches (RFC 8620 5.2). */
export const cannotCalculateChanges: JmapMethodHandler = async () => ({ type: "cannotCalculateChanges" });

/** Writes arrive with M2/M4; until then the calendar and the books answer `forbidden` per object. */
const readOnlySet = (type: "CalendarEvent" | "ContactCard"): JmapMethodHandler => async (ctx, args) => {
	await groupwareUserId(ctx);
	const rejected = (id: string) => [id, { type: "forbidden", description: `${type} is read-only in this version` }] as const;
	const create = args.create && typeof args.create === "object" ? Object.keys(args.create as object) : [];
	const update = args.update && typeof args.update === "object" ? Object.keys(args.update as object) : [];
	const destroy = Array.isArray(args.destroy) ? (args.destroy as string[]) : [];
	// An empty update is the app's probe for synthetic-id support: answer it as "nothing to do".
	return {
		accountId: ctx.accountId,
		oldState: null,
		newState: "ro",
		notCreated: Object.fromEntries(create.map(rejected)),
		notUpdated: Object.fromEntries(update.map(rejected)),
		notDestroyed: Object.fromEntries(destroy.map(rejected)),
	};
};
export const calendarEventSet = readOnlySet("CalendarEvent");
export const contactCardSet = readOnlySet("ContactCard");

// ---------- contacts ----------

const BOOK_RIGHTS_READ = { mayRead: true, mayWrite: false, mayShare: false, mayDelete: false };

async function contactsState(ctx: JmapContext, userId: string): Promise<string> {
	const rev = await getDb(ctx.env).select({ n: sql<number>`coalesce(max(${directoryEntries.updatedAt}), 0)` }).from(directoryEntries);
	return `card-${await currentSeq(ctx.env, addressBookCollectionId(userId))}-${Number(rev[0]?.n ?? 0)}`;
}

export const addressBookGet: JmapMethodHandler = async (ctx, args) => {
	const userId = await groupwareUserId(ctx);
	await ensureSeeded(ctx.env, userId);
	const [collection] = await getDb(ctx.env).select().from(davCollections).where(and(eq(davCollections.userId, userId), eq(davCollections.kind, "addressbook"))).limit(1);
	const books: Record<string, unknown>[] = [
		{ id: DEFAULT_BOOK, name: collection?.displayName || "Contacts", description: collection?.description ?? null, sortOrder: 0, isDefault: true, isSubscribed: true, myRights: BOOK_RIGHTS_READ, shareWith: null },
	];
	let order = 1;
	for (const book of await listDirectoryBooks(ctx.env)) {
		books.push({ id: book.name, name: book.displayName, description: null, sortOrder: order++, isDefault: false, isSubscribed: true, myRights: BOOK_RIGHTS_READ, shareWith: null });
	}
	const ids = Array.isArray(args.ids) ? args.ids.filter((id): id is string => typeof id === "string") : null;
	const list = (ids ? books.filter((book) => ids.includes(book.id as string)) : books).map((book) => pick(book, args.properties));
	return { accountId: ctx.accountId, state: await contactsState(ctx, userId), list, notFound: ids ? ids.filter((id) => !books.some((book) => book.id === id)) : [] };
};

const NAME_PARTS = ["surname", "given", "given2", "title", "credential"] as const;
const text = (value: string) => unescapeText(value).trim();
const unquoteType = (params: Record<string, string>): string[] => (params.TYPE ?? params.type ?? "").split(",").map((t) => t.trim().toLowerCase()).filter(Boolean);

/** A vCard as a JSContact Card (RFC 9553) with the JMAP Contacts `addressBookIds`. */
export function vcardToContact(body: string, id: string, uid: string, books: string[], updated: Date, created = updated): Record<string, unknown> | null {
	const card: Component | null = readComponent(body, "VCARD");
	if (!card) return null;
	const nameOf = (name: string) => name.slice(name.indexOf(".") + 1).toUpperCase();
	const all = (name: string) => card.props.filter((property) => nameOf(property.name) === name);
	const out: Record<string, unknown> = {
		"@type": "Card",
		version: "1.0",
		id,
		uid,
		addressBookIds: Object.fromEntries(books.map((book) => [book, true])),
		kind: all("KIND")[0]?.value.trim().toLowerCase() === "group" ? "group" : "individual",
		created: created.toISOString().replace(/\.\d{3}Z$/, "Z"),
		updated: updated.toISOString().replace(/\.\d{3}Z$/, "Z"),
	};
	const full = text(all("FN")[0]?.value ?? "");
	const n = all("N")[0]?.value;
	const components: Record<string, string>[] = [];
	if (n) {
		const pieces = n.split(";");
		// vCard N is family;given;additional;prefix;suffix.
		const order: [number, string][] = [[3, "title"], [1, "given"], [2, "given2"], [0, "surname"], [4, "credential"]];
		for (const [at, kind] of order) {
			const value = text(pieces[at] ?? "");
			if (value && (NAME_PARTS as readonly string[]).includes(kind)) components.push({ "@type": "NameComponent", kind, value });
		}
	}
	if (full || components.length) out.name = { "@type": "Name", ...(components.length ? { components, isOrdered: true } : {}), ...(full ? { full } : {}) };
	const emails = all("EMAIL");
	if (emails.length) {
		out.emails = Object.fromEntries(emails.map((property, index) => {
			const types = unquoteType(property.params);
			return [`e${index + 1}`, { "@type": "EmailAddress", address: property.value.trim().replace(/^mailto:/i, ""), ...(types.length ? { contexts: Object.fromEntries(types.filter((t) => ["work", "home"].includes(t)).map((t) => [t === "home" ? "private" : t, true])) } : {}), ...(types.includes("pref") ? { pref: 1 } : {}) }];
		}));
	}
	const phones = all("TEL");
	if (phones.length) {
		out.phones = Object.fromEntries(phones.map((property, index) => {
			const types = unquoteType(property.params);
			const features = Object.fromEntries(types.filter((t) => ["voice", "fax", "cell", "text", "video", "pager"].includes(t)).map((t) => [t === "cell" ? "mobile" : t, true]));
			const contexts = Object.fromEntries(types.filter((t) => ["work", "home"].includes(t)).map((t) => [t === "home" ? "private" : t, true]));
			return [`p${index + 1}`, { "@type": "Phone", number: property.value.trim().replace(/^tel:/i, ""), ...(Object.keys(features).length ? { features } : {}), ...(Object.keys(contexts).length ? { contexts } : {}) }];
		}));
	}
	const orgs = all("ORG");
	if (orgs.length) {
		out.organizations = Object.fromEntries(orgs.map((property, index) => {
			const [name, ...units] = property.value.split(";").map(text);
			return [`o${index + 1}`, { "@type": "Organization", ...(name ? { name } : {}), ...(units.filter(Boolean).length ? { units: units.filter(Boolean).map((unit) => ({ "@type": "OrgUnit", name: unit })) } : {}) }];
		}));
	}
	const titles = [...all("TITLE").map((p) => ["title", p] as const), ...all("ROLE").map((p) => ["role", p] as const)];
	if (titles.length) out.titles = Object.fromEntries(titles.map(([kind, property], index) => [`t${index + 1}`, { "@type": "Title", name: text(property.value), kind }]));
	const notes = all("NOTE");
	if (notes.length) out.notes = Object.fromEntries(notes.map((property, index) => [`n${index + 1}`, { "@type": "Note", note: text(property.value) }]));
	const nick = all("NICKNAME");
	if (nick.length) out.nicknames = Object.fromEntries(nick.map((property, index) => [`k${index + 1}`, { "@type": "Nickname", name: text(property.value) }]));
	const adr = all("ADR");
	if (adr.length) {
		out.addresses = Object.fromEntries(adr.map((property, index) => {
			const [, , street, locality, region, postcode, country] = property.value.split(";").map(text);
			const components: Record<string, string>[] = [];
			const add = (kind: string, value?: string) => value && components.push({ "@type": "AddressComponent", kind, value });
			add("name", street);
			add("locality", locality);
			add("region", region);
			add("postcode", postcode);
			add("country", country);
			return [`a${index + 1}`, { "@type": "Address", components, isOrdered: false }];
		}));
	}
	return out;
}

type CardSource = { id: string; uid: string; books: string[]; body: string; updatedAt: Date; createdAt: Date };

async function ownCards(ctx: JmapContext, userId: string, ids?: string[]): Promise<CardSource[]> {
	const where = and(eq(davCards.userId, userId), eq(davCards.collectionId, addressBookCollectionId(userId)), ids ? or(...ids.map((id) => eq(davCards.id, id))) : undefined);
	const rows = await getDb(ctx.env).select({ id: davCards.id, uid: davCards.uid, body: davCards.body, updatedAt: davCards.updatedAt, createdAt: davCards.createdAt }).from(davCards).where(where).orderBy(asc(davCards.name));
	return rows.map((row) => ({ ...row, id: `${CARD_PREFIX}${row.id}`, books: [DEFAULT_BOOK] }));
}

async function directoryCards(ctx: JmapContext, ids?: string[]): Promise<CardSource[]> {
	const books = await listDirectoryBooks(ctx.env);
	if (!books.length) return [];
	const rows = await getDb(ctx.env).select({ id: directoryEntries.id, departmentId: directoryEntries.departmentId, body: directoryEntries.body, updatedAt: directoryEntries.updatedAt }).from(directoryEntries).where(ids ? or(...ids.map((id) => eq(directoryEntries.id, id))) : undefined).orderBy(asc(directoryEntries.name));
	const deptBook = new Map(books.filter((book) => book.departmentId).map((book) => [book.departmentId, book.name]));
	return rows.map((row) => ({ id: `${DIRECTORY_PREFIX}${row.id}`, uid: row.id, body: row.body, updatedAt: row.updatedAt, createdAt: row.updatedAt, books: [COMPANY_BOOK, ...(row.departmentId && deptBook.has(row.departmentId) ? [deptBook.get(row.departmentId)!] : [])] }));
}

async function cardsByIds(ctx: JmapContext, userId: string, ids: string[]): Promise<CardSource[]> {
	const own = ids.filter((id) => id.startsWith(CARD_PREFIX)).map((id) => id.slice(CARD_PREFIX.length));
	const directory = ids.filter((id) => id.startsWith(DIRECTORY_PREFIX)).map((id) => id.slice(DIRECTORY_PREFIX.length));
	const out: CardSource[] = [];
	if (own.length) out.push(...(await ownCards(ctx, userId, own)));
	if (directory.length) out.push(...(await directoryCards(ctx, directory)));
	return out;
}

export const contactCardGet: JmapMethodHandler = async (ctx, args) => {
	const userId = await groupwareUserId(ctx);
	const ids = Array.isArray(args.ids) ? args.ids.filter((id): id is string => typeof id === "string") : null;
	if (ids && ids.length > 200) throw new JmapError("requestTooLarge", "Too many ids");
	await ensureSeeded(ctx.env, userId);
	const sources = ids ? await cardsByIds(ctx, userId, ids) : [...(await ownCards(ctx, userId)), ...(await directoryCards(ctx))].slice(0, 200);
	const list: Record<string, unknown>[] = [];
	const found = new Set<string>();
	for (const source of sources) {
		const card = vcardToContact(source.body, source.id, source.uid, source.books, source.updatedAt, source.createdAt);
		if (!card) continue;
		found.add(source.id);
		list.push(pick(card, args.properties));
	}
	return { accountId: ctx.accountId, state: await contactsState(ctx, userId), list, notFound: ids ? ids.filter((id) => !found.has(id)) : [] };
};

export const contactCardQuery: JmapMethodHandler = async (ctx, args) => {
	const userId = await groupwareUserId(ctx);
	await ensureSeeded(ctx.env, userId);
	const filter = (args.filter ?? {}) as Record<string, unknown>;
	if (typeof filter !== "object" || Array.isArray(filter) || "operator" in filter) throw new JmapError("unsupportedFilter", "Only plain filters are supported");
	for (const key of Object.keys(filter)) if (!["inAddressBook", "text", "uid"].includes(key)) throw new JmapError("unsupportedFilter", `Unsupported filter condition ${key}`);
	const inBook = typeof filter.inAddressBook === "string" ? filter.inAddressBook : null;
	const needle = typeof filter.text === "string" ? filter.text.trim().toLowerCase() : "";
	let sources: CardSource[] = [];
	if (!inBook || inBook === DEFAULT_BOOK) sources.push(...(await ownCards(ctx, userId)));
	if (!inBook || inBook === COMPANY_BOOK || inBook.startsWith(DEPARTMENT_PREFIX)) sources.push(...(await directoryCards(ctx)).filter((source) => !inBook || source.books.includes(inBook)));
	if (typeof filter.uid === "string") sources = sources.filter((source) => source.uid === filter.uid);
	if (needle) sources = sources.filter((source) => source.body.toLowerCase().includes(needle));
	const position = Math.max(0, Number(args.position ?? 0) || 0);
	const limit = typeof args.limit === "number" ? Math.min(Math.max(0, args.limit), 250) : 250;
	return { accountId: ctx.accountId, queryState: await contactsState(ctx, userId), canCalculateChanges: false, position, ids: sources.slice(position, position + limit).map((source) => source.id), total: sources.length };
};

export const GROUPWARE_METHODS: Record<string, JmapMethodHandler> = {
	"Calendar/get": calendarGet,
	"Calendar/changes": cannotCalculateChanges,
	"CalendarEvent/get": calendarEventGet,
	"CalendarEvent/query": calendarEventQuery,
	"CalendarEvent/changes": cannotCalculateChanges,
	"CalendarEvent/queryChanges": cannotCalculateChanges,
	"CalendarEvent/set": calendarEventSet,
	"AddressBook/get": addressBookGet,
	"AddressBook/changes": cannotCalculateChanges,
	"ContactCard/get": contactCardGet,
	"ContactCard/query": contactCardQuery,
	"ContactCard/changes": cannotCalculateChanges,
	"ContactCard/queryChanges": cannotCalculateChanges,
	"ContactCard/set": contactCardSet,
};
