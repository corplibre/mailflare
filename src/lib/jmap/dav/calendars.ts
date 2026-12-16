import { and, inArray } from "drizzle-orm";
import { calendarEvents } from "@/db/schema";
import { calendarCollectionId, etagFromSeq, etagSeqs } from "@/lib/dav/changes";
import { findCalendarByName, listCalendar, loadCalendarByIds, MAX_LISTED, occursInRange, overlapsRange, withOverrides } from "@/lib/dav/calendar-store";
import { resourceUpdatedAt, type CalendarResource } from "@/lib/dav/calendar-render";
import { deleteCalendarResource, putCalendarResource } from "@/lib/dav/calendar-write";
import { firstProp, readComponent, type Component } from "@/lib/dav/content-lines";
import { userAddresses } from "@/lib/dav/handler";
import { readBlob } from "../blobs";
import { isValidTimeZone } from "./zones";
import { JmapError, unsupportedFilter } from "../errors";
import type { JmapContext, JmapMethodHandler } from "../types";
import { applyPatch, checkWrite, collectionChanges, collectionSettings, collectionState, davContext, davRights, invalid, page, pick, requestedIds, requireDav, runSet, SetFail } from "./common";
import { durationMs, instantOf, newCalendar, parseLocal, readEvent, writeEvent, type JsEvent } from "./event-convert";
import { line, toText } from "./lines";
import { authorize, deliver, plan, timesMoved, type Plan } from "./schedule";
import { idsForUid, loadResources, mailboxAddress, sourceOf } from "./source";

/** JMAP Calendars over the user's one CalDAV calendar: its id is "default" and it cannot be added to or removed. */

export const CALENDAR_ID = "default";

const zoneOf = (ctx: JmapContext, args: Record<string, unknown>): string => {
	if (typeof args.timeZone === "string") {
		if (!isValidTimeZone(args.timeZone)) throw new JmapError("invalidArguments", `Invalid timeZone "${args.timeZone}"`);
		return args.timeZone;
	}
	const own = ctx.auth.user.timeZone;
	return own && isValidTimeZone(own) ? own : "Etc/UTC";
};

const stateOf = (ctx: JmapContext) => collectionState(ctx, calendarCollectionId(ctx.auth.userId));

// ---- Calendar ----

async function calendarObject(ctx: JmapContext): Promise<Record<string, unknown>> {
	const settings = await collectionSettings(ctx, calendarCollectionId(ctx.auth.userId));
	const rights = { mayReadFreeBusy: true, mayReadItems: true, mayWriteAll: true, mayWriteOwn: true, mayUpdatePrivate: false, mayRSVP: false, mayShare: false, mayDelete: false };
	return {
		id: CALENDAR_ID,
		name: settings?.displayName || "Mailflare",
		description: settings?.description ?? null,
		color: settings?.color ?? null,
		sortOrder: settings?.sortOrder ?? 0,
		isSubscribed: true,
		isVisible: true,
		isDefault: true,
		includeInAvailability: "all",
		defaultAlertsWithTime: null,
		defaultAlertsWithoutTime: null,
		timeZone: null,
		shareWith: null,
		myRights: rights,
	};
}

export const calendarGet: JmapMethodHandler = async (ctx, args) => {
	await requireDav(ctx, "calendars");
	const ids = requestedIds(args)?.map((id) => (id.startsWith("#") ? ctx.createdIds[id.slice(1)] ?? id : id)) ?? null;
	const list = !ids || ids.includes(CALENDAR_ID) ? [pick(await calendarObject(ctx), args.properties)] : [];
	return { accountId: ctx.accountId, state: await stateOf(ctx), list, notFound: (ids ?? []).filter((id) => id !== CALENDAR_ID) };
};

export const calendarSet: JmapMethodHandler = async (ctx, args) => {
	await requireDav(ctx, "calendars", true);
	const fixed = () => new SetFail("forbidden", "This server has one calendar per user; it cannot be added to or removed");
	return runSet(ctx, args, () => stateOf(ctx), {
		create: async () => {
			throw fixed();
		},
		// Nothing on this server changes the calendar's name or colour (CalDAV does not serve PROPPATCH either).
		update: async (id) => {
			if (id !== CALENDAR_ID) throw new SetFail("notFound");
			throw new SetFail("forbidden", "The calendar's settings cannot be changed on this server");
		},
		destroy: async (id) => {
			throw id === CALENDAR_ID ? fixed() : new SetFail("notFound");
		},
	});
};

export const calendarChanges: JmapMethodHandler = async (ctx, args) => {
	await requireDav(ctx, "calendars");
	// The one calendar never comes or goes; its events have their own /changes.
	const state = await stateOf(ctx);
	return { accountId: ctx.accountId, oldState: String(args.sinceState ?? ""), newState: state, hasMoreChanges: false, created: [], updated: [], destroyed: [] };
};

// ---- CalendarEvent ----

const LIMIT_ALL = 200;

async function eventObject(ctx: JmapContext, resource: CalendarResource, zone: string, own: Set<string>): Promise<JsEvent | null> {
	const source = await sourceOf(ctx, resource);
	if (!source) return null;
	const event = readEvent(source.calendar);
	const start = instantOf(parseLocal(event.start, "start"), event.timeZone as string | null, zone);
	const organizer = String(event.organizerCalendarAddress ?? "").replace(/^mailto:/, "").toLowerCase();
	return {
		...event,
		id: resource.id,
		uid: source.uid,
		calendarIds: { [CALENDAR_ID]: true },
		isDraft: false,
		isOrigin: !organizer || own.has(organizer),
		utcStart: utc(start),
		utcEnd: utc(new Date(start.getTime() + durationMs(event.duration))),
		updated: utc(resourceUpdatedAt(resource)),
		created: utc(resource.master.createdAt),
	};
}

const utc = (value: Date) => value.toISOString().replace(/\.\d{3}Z$/, "Z");

const ownAddressSet = async (ctx: JmapContext) => new Set((await userAddresses(ctx.env, ctx.auth.user)).map((address) => address.toLowerCase()));

export const calendarEventGet: JmapMethodHandler = async (ctx, args) => {
	await requireDav(ctx, "calendars");
	const zone = zoneOf(ctx, args);
	const ids = requestedIds(args);
	let wanted = ids;
	if (wanted === null) {
		const all = await listCalendar(ctx.env, ctx.auth.userId, LIMIT_ALL);
		if (all.length > LIMIT_ALL) throw new JmapError("requestTooLarge", "Ask for events by id");
		wanted = all.map((resource) => resource.id);
	}
	const resources = await loadResources(ctx, wanted);
	const own = await ownAddressSet(ctx);
	const list: JsEvent[] = [];
	for (const resource of resources) {
		const event = await eventObject(ctx, resource, zone, own);
		if (event) list.push(pick(event, args.properties));
	}
	const found = new Set(list.map((event) => event.id));
	return { accountId: ctx.accountId, state: await stateOf(ctx), list, notFound: (ids ?? []).filter((id) => !found.has(id)) };
};

type Condition = Record<string, unknown>;

function matcher(filter: unknown, zone: string, depth = 0): (resource: CalendarResource) => boolean {
	if (filter === null || filter === undefined) return () => true;
	if (typeof filter !== "object" || depth > 5) throw unsupportedFilter("filter");
	const node = filter as Condition;
	if ("operator" in node) {
		const conditions = (node.conditions as unknown[] | undefined ?? []).map((child) => matcher(child, zone, depth + 1));
		if (node.operator === "AND") return (r) => conditions.every((c) => c(r));
		if (node.operator === "OR") return (r) => conditions.some((c) => c(r));
		if (node.operator === "NOT") return (r) => !conditions.some((c) => c(r));
		throw unsupportedFilter(String(node.operator));
	}
	const tests: Array<(resource: CalendarResource) => boolean> = [];
	const { after, before, inCalendar, inCalendars, uid, text, title, description, location, ...rest } = node;
	const unknown = Object.keys(rest)[0];
	if (unknown) throw unsupportedFilter(unknown);
	if (inCalendar !== undefined) tests.push(() => inCalendar === CALENDAR_ID);
	if (inCalendars !== undefined) tests.push(() => Array.isArray(inCalendars) && inCalendars.includes(CALENDAR_ID));
	// A UID filter at the top chooses the rows (idsForUid); below an operator it matches the served UID.
	if (uid !== undefined && depth > 0) tests.push((r) => r.uid === uid);
	const contains = (needle: unknown, fields: (r: CalendarResource) => (string | null | undefined)[]) => {
		const wanted = String(needle).toLowerCase();
		tests.push((r) => [r.master, ...r.overrides].some((row) => fields({ ...r, master: row }).some((value) => value?.toLowerCase().includes(wanted))));
	};
	if (text !== undefined) contains(text, (r) => [r.master.title, r.master.description, r.master.location, r.master.attendees]);
	if (title !== undefined) contains(title, (r) => [r.master.title]);
	if (description !== undefined) contains(description, (r) => [r.master.description]);
	if (location !== undefined) contains(location, (r) => [r.master.location]);
	if (after !== undefined || before !== undefined) {
		const from = after === undefined ? new Date(Date.UTC(1900, 0, 1)) : instantOf(parseLocal(after, "after"), zone, zone);
		const to = before === undefined ? new Date(Date.UTC(2200, 0, 1)) : instantOf(parseLocal(before, "before"), zone, zone);
		tests.push((r) => {
			const { match, exhausted } = occursInRange(r, from, to);
			return match || exhausted;
		});
	}
	return (r) => tests.every((test) => test(r));
}

/** The time range every match must be in, when the filter has one at the top or under AND, to narrow the SQL. */
function bounds(filter: unknown, zone: string): { after?: Date; before?: Date } {
	const node = filter as Condition | null | undefined;
	if (!node) return {};
	if (node.operator === "AND") return (node.conditions as unknown[]).reduce<{ after?: Date; before?: Date }>((all, child) => ({ ...all, ...bounds(child, zone) }), {});
	if (node.operator) return {};
	const at = (value: unknown) => (value === undefined ? undefined : instantOf(parseLocal(value, "filter"), zone, zone));
	return { ...(node.after !== undefined ? { after: at(node.after) } : {}), ...(node.before !== undefined ? { before: at(node.before) } : {}) };
}

const uidOf = (filter: unknown) => (typeof (filter as Condition | null)?.uid === "string" ? String((filter as Condition).uid) : null);

export const calendarEventQuery: JmapMethodHandler = async (ctx, args) => {
	await requireDav(ctx, "calendars");
	if (args.expandRecurrences) throw new JmapError("invalidArguments", "expandRecurrences is not supported");
	if (args.anchor !== undefined && args.anchor !== null) throw new JmapError("invalidArguments", "anchor is not supported");
	const zone = zoneOf(ctx, args);
	let matches: (resource: CalendarResource) => boolean;
	let range: { after?: Date; before?: Date };
	try {
		matches = matcher(args.filter, zone);
		range = bounds(args.filter, zone);
	} catch (error) {
		if (error instanceof SetFail) throw new JmapError("invalidArguments", error.description ?? "filter");
		throw error;
	}
	const sort = (args.sort ?? []) as Array<{ property: string; isAscending?: boolean }>;
	if (sort.some((item) => !["start", "uid"].includes(item.property))) throw new JmapError("unsupportedSort");
	const where = range.after || range.before ? overlapsRange(range.after ?? new Date(Date.UTC(1900, 0, 1)), range.before ?? new Date(Date.UTC(2200, 0, 1))) : undefined;
	// Asked by UID (to answer an invitation), an unanswered or declined event is found too; a listing shows the calendar.
	const uid = uidOf(args.filter);
	const rows = uid === null ? await listCalendar(ctx.env, ctx.auth.userId, MAX_LISTED, where) : await loadCalendarByIds(ctx.env, ctx.auth.userId, await idsForUid(ctx, uid));
	if (rows.length > MAX_LISTED) throw new JmapError("requestTooLarge", "Too many events; narrow the time range");
	const resources = (await withOverrides(ctx.env, ctx.auth.userId, rows)).filter(matches);
	const first = sort[0] ?? { property: "start" };
	const direction = first.isAscending === false ? -1 : 1;
	resources.sort((a, b) => direction * (first.property === "uid" ? a.uid.localeCompare(b.uid) : a.master.startsAt.getTime() - b.master.startsAt.getTime()) || a.id.localeCompare(b.id));
	return page(ctx, args, resources.map((resource) => resource.id), await stateOf(ctx));
};

export const calendarEventChanges: JmapMethodHandler = async (ctx, args) => {
	await requireDav(ctx, "calendars");
	return collectionChanges(ctx, calendarCollectionId(ctx.auth.userId), args, async (ids) => {
		const live = new Set<string>();
		for (let i = 0; i < ids.length; i += 80) for (const r of await listCalendar(ctx.env, ctx.auth.userId, 80, and(inArray(calendarEvents.id, ids.slice(i, i + 80))))) live.add(r.id);
		return live;
	});
};

/** The ETag CalDAV would give for the resource now, so a write made from a stale read is refused. */
async function etagOf(ctx: JmapContext, resource: CalendarResource): Promise<string> {
	const seqs = await etagSeqs(ctx.env, calendarCollectionId(ctx.auth.userId), [resource.id]);
	return etagFromSeq(seqs.get(resource.id), resource.master.updatedAt);
}

async function save(ctx: JmapContext, name: string, body: string, condition: Record<string, string>): Promise<void> {
	const request = new Request(`${ctx.origin}/dav/`, { method: "PUT", headers: { "Content-Type": "text/calendar; charset=utf-8", ...condition }, body });
	await checkWrite(await putCalendarResource(davContext(ctx), name, request, () => userAddresses(ctx.env, ctx.auth.user)));
}

const onDefault = (value: unknown) => {
	if (value === undefined) return;
	const ids = value && typeof value === "object" ? Object.entries(value as Record<string, boolean>).filter(([, on]) => on).map(([id]) => id) : [];
	if (ids.length !== 1 || ids[0] !== CALENDAR_ID) throw invalid("calendarIds", "There is one calendar");
};

/**
 * Stores the delivery notes. The event is saved and the mail has left by now, so a failure here is only logged:
 * reporting the write as failed would make the client retry it, duplicating the event and the invitations.
 */
async function recordDelivery(ctx: JmapContext, id: string, name: string, calendar: Component): Promise<void> {
	try {
		const [fresh] = await loadResources(ctx, [id]);
		if (fresh) await save(ctx, name, toText(calendar), { "If-Match": await etagOf(ctx, fresh) });
	} catch (error) {
		console.warn("JMAP calendar delivery status not stored:", error instanceof Error ? error.message : error);
	}
}

/** Note on each guest whether the mail left: SCHEDULE-STATUS, as CalDAV scheduling records it (RFC 6638 3.2.9). */
function noteDelivery(calendar: Component, mail: Plan, failed: string[]): void {
	if (mail.kind !== "request") return;
	for (const event of calendar.children.filter((child) => child.name === "VEVENT")) {
		event.props = event.props.map((property) => {
			const address = property.value.replace(/^mailto:/i, "").toLowerCase();
			return property.name === "ATTENDEE" && mail.to.includes(address) ? line("ATTENDEE", property.value, { ...property.params, "SCHEDULE-STATUS": failed.includes(address) ? "5.1" : "1.1" }) : property;
		});
	}
}

export const calendarEventSet: JmapMethodHandler = async (ctx, args) => {
	await requireDav(ctx, "calendars", true);
	const own = await ownAddressSet(ctx);
	const zone = zoneOf(ctx, {});
	const scheduling = args.sendSchedulingMessages === true;
	const sender = scheduling ? await mailboxAddress(ctx, ctx.accountMailboxId ?? ctx.accountId) : null;
	/** The mail this write calls for, checked before anything is stored. */
	const planned = async (before: JsEvent | null, after: JsEvent | null, fallback: string | null) => {
		const mail = scheduling ? plan(before, after, own, fallback) : null;
		if (mail) await authorize(ctx, mail, sender);
		return mail;
	};
	const load = async (id: string) => {
		const [resource] = await loadResources(ctx, [id]);
		if (!resource) throw new SetFail("notFound");
		const source = await sourceOf(ctx, resource);
		if (!source) throw new SetFail("serverFail", "The stored event cannot be read");
		return { resource, source, current: readEvent(source.calendar) };
	};
	const reply = async (mail: Plan, calendar: Component, event: JsEvent, uid?: string) => {
		// The answer goes out before it is recorded, so a failed send is reported and can be tried again.
		if ((await deliver(ctx, mail, calendar, event, undefined, uid)).length) throw new SetFail("serverFail", "The reply could not be sent; nothing was changed");
	};
	return runSet(ctx, args, () => stateOf(ctx), {
		create: async (value) => {
			const { calendarIds, uid: givenUid, id: _id, ...event } = value;
			onDefault(calendarIds);
			const uid = typeof givenUid === "string" && givenUid ? givenUid : crypto.randomUUID();
			const wanted: JsEvent = { "@type": "Event", ...event };
			if (typeof wanted.start !== "string") throw invalid("start", "An event needs a start");
			const written = writeEvent(newCalendar(uid), {}, wanted);
			const mail = await planned(null, readEvent(written), null);
			const name = `${crypto.randomUUID()}.ics`;
			if (mail?.kind === "reply") await reply(mail, written, wanted);
			await save(ctx, name, toText(written), { "If-None-Match": "*" });
			const stored = await findCalendarByName(ctx.env, ctx.auth.userId, name);
			if (!stored) throw new SetFail("serverFail", "The event was not stored");
			const failed = mail && mail.kind !== "reply" ? await deliver(ctx, mail, written, wanted) : [];
			if (mail?.kind === "request") {
				noteDelivery(written, mail, failed);
				await recordDelivery(ctx, stored.id, name, written);
			}
			const [resource] = await loadResources(ctx, [stored.id]);
			const object = (await eventObject(ctx, resource, zone, own)) as JsEvent & { id: string };
			return failed.length ? { ...object, schedulingFailed: failed } : object;
		},
		update: async (id, patch) => {
			// Without a change there is nothing to say; a client also uses this to ask whether occurrence ids are supported.
			if (!patch || typeof patch !== "object" || !Object.keys(patch).length) throw new SetFail("invalidProperties", "Nothing to change", []);
			const { resource, source, current } = await load(id);
			const condition = { "If-Match": await etagOf(ctx, resource) };
			const before: JsEvent = { ...current, calendarIds: { [CALENDAR_ID]: true }, uid: source.uid };
			for (const pointer of Object.keys(patch)) {
				// JSCalendar clients patch into overrides that do not exist yet.
				const [key, occurrence, deeper] = pointer.split("/");
				if (key !== "recurrenceOverrides" || occurrence === undefined) continue;
				const overrides = (before.recurrenceOverrides ??= {}) as Record<string, unknown>;
				if (deeper !== undefined) overrides[occurrence] ??= {};
			}
			const after = applyPatch(before, patch);
			onDefault(after.calendarIds);
			if (after.uid !== source.uid) throw invalid("uid", "The uid cannot change");
			const organizing = !current.organizerCalendarAddress || own.has(String(current.organizerCalendarAddress).replace(/^mailto:/i, "").toLowerCase());
			// A moved meeting needs a higher SEQUENCE, or the guests' calendars keep the old time.
			if (organizing && current.participants && timesMoved(current, after)) after.sequence = (Number(current.sequence) || 0) + 1;
			const written = writeEvent(source.calendar, current, after);
			const next = readEvent(written);
			const mail = await planned(current, next, source.replyFallback);
			if (mail?.kind === "reply") await reply(mail, source.calendar, current, source.uid);
			await save(ctx, resource.name, toText(written), condition);
			if (mail && mail.kind !== "reply") {
				const failed = await deliver(ctx, mail, written, next, source.calendar);
				noteDelivery(written, mail, failed);
				if (mail.kind === "request") await recordDelivery(ctx, id, resource.name, written);
			}
		},
		destroy: async (id) => {
			const { resource, source, current } = await load(id);
			const mail = await planned(current, null, source.replyFallback);
			if (mail?.kind === "reply") await reply(mail, source.calendar, current, source.uid);
			const request = new Request(`${ctx.origin}/dav/`, { method: "DELETE", headers: { "If-Match": await etagOf(ctx, resource) } });
			await checkWrite(await deleteCalendarResource(davContext(ctx), resource.name, request));
			if (mail && mail.kind !== "reply") {
				const failed = await deliver(ctx, mail, source.calendar, current);
				if (failed.length) console.warn(`Calendar cancellation not delivered to ${failed.length} guest(s)`);
			}
		},
	});
};

/** CalendarEvent/parse: the events in an uploaded file or a mail attachment the login can read. Nothing is stored. */
export const calendarEventParse: JmapMethodHandler = async (ctx, args) => {
	if (!(await davRights(ctx, "calendars")).read) throw new JmapError("accountNotSupportedByMethod");
	const blobIds = Array.isArray(args.blobIds) ? args.blobIds.map(String) : [];
	if (blobIds.length > 10) throw new JmapError("requestTooLarge");
	const parsedEvents: Record<string, JsEvent[]> = {};
	const notFound: string[] = [];
	const notParsable: string[] = [];
	for (const blobId of blobIds) {
		const blob = await readBlob(ctx, blobId);
		if (!blob) notFound.push(blobId);
		else {
			const text = blob.size > 1024 * 1024 ? null : await new Response(blob.body).text();
			const calendar = text === null ? null : readComponent(text, "VCALENDAR");
			const events = calendar?.children.filter((child) => child.name === "VEVENT") ?? [];
			const uids = [...new Set(events.map((event) => firstProp(event, "UID")?.value.trim()).filter((uid): uid is string => !!uid))].slice(0, 200);
			if (!calendar || !uids.length) notParsable.push(blobId);
			else parsedEvents[blobId] = uids.map((uid) => ({ ...readEvent({ ...calendar, children: events.filter((event) => firstProp(event, "UID")?.value.trim() === uid) }), uid }));
		}
	}
	return { accountId: ctx.accountId, parsed: Object.keys(parsedEvents).length ? parsedEvents : null, notFound: notFound.length ? notFound : null, notParsable: notParsable.length ? notParsable : null };
};
