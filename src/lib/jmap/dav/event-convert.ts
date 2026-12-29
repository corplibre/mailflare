import { escapeIcsText, formatIcsUtc } from "@/lib/calendar/ics";
import { parseIcsDuration, resolveIcsTimeZone, unescapeText } from "@/lib/calendar/invite";
import { parseRrule } from "@/lib/calendar/rrule";
import { buildVtimezone } from "@/lib/calendar/vtimezone";
import { firstProp, readComponent, type Component, type ContentLine } from "@/lib/dav/content-lines";
import { dateFromZonedFields, zonedDateFields } from "@/lib/time/utils";
import { applyPatch, invalid, same } from "./common";
import { clone, line, replaceProps, splitText } from "./lines";

/**
 * iCalendar <-> JSCalendar. Reading covers what JMAP clients show and edit. Writing rewrites only the iCalendar
 * properties behind the JSCalendar properties that actually changed, on the object as CalDAV serves it, so anything
 * this file does not know stays as it was.
 */

export type JsEvent = Record<string, unknown>;

const DAY = 86_400_000;
const UTC_ZONES = new Set(["Etc/UTC", "UTC", "Etc/GMT", "GMT"]);
const WEEKDAYS = ["su", "mo", "tu", "we", "th", "fr", "sa"];

// ---- times ----

const localText = (wall: Date) => wall.toISOString().slice(0, 19);

export function parseLocal(value: unknown, property: string): Date {
	const match = typeof value === "string" ? /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)$/.exec(value) : null;
	const wall = match ? new Date(Date.UTC(+match[1], +match[2] - 1, +match[3], +match[4], +match[5], +match[6])) : null;
	if (!wall || localText(wall) !== value) throw invalid(property, "Not a local date-time");
	return wall;
}

/** The instant of a wall-clock time; floating times are read in `fallback`. */
export const instantOf = (wall: Date, zone: string | null | undefined, fallback: string) => dateFromZonedFields(wall, zone || fallback);

type Time = { wall: Date; zone: string | null; allDay: boolean };

/** A DATE or DATE-TIME property as wall-clock fields and a zone (null: floating). */
function readTime(property: ContentLine): Time | null {
	const match = /^(\d{4})(\d\d)(\d\d)(?:T(\d\d)(\d\d)(\d\d)(Z?))?$/.exec(property.value.trim().split(",")[0]);
	if (!match) return null;
	const [, y, mo, d, h, mi, s, z] = match;
	const wall = new Date(Date.UTC(+y, +mo - 1, +d, +(h ?? 0), +(mi ?? 0), +(s ?? 0)));
	return { wall, allDay: h === undefined, zone: h === undefined ? null : z ? "Etc/UTC" : resolveIcsTimeZone(property.params.TZID) };
}

const compactWall = (wall: Date) => localText(wall).replace(/[-:]/g, "");

/** A time property for wall-clock fields in a zone. */
function timeLine(name: string, time: Time): ContentLine {
	if (time.allDay) return line(name, compactWall(time.wall).slice(0, 8), { VALUE: "DATE" });
	if (time.zone && UTC_ZONES.has(time.zone)) return line(name, `${compactWall(time.wall)}Z`);
	return line(name, compactWall(time.wall), { TZID: time.zone ?? undefined });
}

/** The wall clock of `time` seen in another zone (used when a RECURRENCE-ID or EXDATE names a different zone). */
function wallIn(time: Time, zone: string | null): Date {
	if (time.allDay || !time.zone || !zone || time.zone === zone) return time.wall;
	return zonedDateFields(dateFromZonedFields(time.wall, time.zone), zone);
}

export function durationText(ms: number): string {
	if (ms <= 0) return "PT0S";
	const days = Math.floor(ms / DAY);
	const hours = Math.floor((ms % DAY) / 3_600_000);
	const minutes = Math.floor((ms % 3_600_000) / 60_000);
	const seconds = Math.floor((ms % 60_000) / 1000);
	const time = `${hours ? `${hours}H` : ""}${minutes ? `${minutes}M` : ""}${seconds ? `${seconds}S` : ""}`;
	return `P${days ? `${days}D` : ""}${time ? `T${time}` : ""}`;
}

export function durationMs(value: unknown): number {
	const match = typeof value === "string" ? /^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(value) : null;
	if (!match || value === "P" || (value as string).endsWith("T")) throw invalid("duration", "Not a duration");
	const [, w, d, h, m, s] = match;
	const ms = ((+(w ?? 0) * 7 + +(d ?? 0)) * 86400 + +(h ?? 0) * 3600 + +(m ?? 0) * 60 + +(s ?? 0)) * 1000;
	if (ms > 3660 * DAY) throw invalid("duration", "Too long");
	return ms;
}

// ---- reading ----

const text = (component: Component, name: string) => {
	const property = firstProp(component, name);
	return property ? unescapeText(property.value) : undefined;
};

function participantId(address: string): string {
	let hash = 0x811c9dc5;
	for (const char of address) hash = Math.imul(hash ^ char.codePointAt(0)!, 0x01000193) >>> 0;
	return `p${hash.toString(16)}`;
}

const addressOf = (value: string) => value.replace(/^mailto:/i, "").trim();

function readParticipants(event: Component): { participants: Record<string, Record<string, unknown>>; organizer: string | null } {
	const participants: Record<string, Record<string, unknown>> = {};
	const organizer = firstProp(event, "ORGANIZER");
	const base = (property: ContentLine) => {
		const email = addressOf(property.value);
		const id = participantId(email.toLowerCase());
		participants[id] ??= { "@type": "Participant", ...(property.params.CN ? { name: property.params.CN } : {}), email, calendarAddress: `mailto:${email}`, sendTo: { imip: `mailto:${email}` }, roles: {} };
		return participants[id];
	};
	for (const property of event.props) {
		if (property.name !== "ATTENDEE" || !/^mailto:/i.test(property.value)) continue;
		const participant = base(property);
		const { ROLE, PARTSTAT, RSVP, CUTYPE } = property.params;
		const roles = participant.roles as Record<string, boolean>;
		roles.attendee = true;
		if (ROLE?.toUpperCase() === "CHAIR") roles.chair = true;
		if (ROLE?.toUpperCase() === "OPT-PARTICIPANT") roles.optional = true;
		participant.participationStatus = (PARTSTAT ?? "NEEDS-ACTION").toLowerCase();
		if (RSVP?.toUpperCase() === "TRUE") participant.expectReply = true;
		if (CUTYPE) participant.kind = CUTYPE.toLowerCase();
		if (property.params["SCHEDULE-STATUS"]) participant.scheduleStatus = property.params["SCHEDULE-STATUS"].split(",");
	}
	if (organizer && /^mailto:/i.test(organizer.value)) {
		const participant = base(organizer);
		(participant.roles as Record<string, boolean>).owner = true;
		participant.participationStatus ??= "accepted";
	}
	return { participants, organizer: organizer && /^mailto:/i.test(organizer.value) ? `mailto:${addressOf(organizer.value)}` : null };
}

function readAlerts(event: Component): Record<string, unknown> {
	const alerts: Record<string, unknown> = {};
	event.children.filter((child) => child.name === "VALARM").forEach((alarm, index) => {
		const trigger = firstProp(alarm, "TRIGGER");
		if (!trigger) return;
		const absolute = trigger.params.VALUE?.toUpperCase() === "DATE-TIME";
		const at = absolute ? readTime(trigger) : null;
		const acknowledged = firstProp(alarm, "ACKNOWLEDGED");
		const ack = acknowledged ? readTime(acknowledged) : null;
		alerts[firstProp(alarm, "UID")?.value.replace(/[^A-Za-z0-9_-]/g, "") || `a${index + 1}`] = {
			"@type": "Alert",
			trigger: at
				? { "@type": "AbsoluteTrigger", when: `${localText(at.wall)}Z` }
				: { "@type": "OffsetTrigger", offset: trigger.value.trim().replace(/^\+/, ""), relativeTo: trigger.params.RELATED?.toUpperCase() === "END" ? "end" : "start" },
			action: firstProp(alarm, "ACTION")?.value.toUpperCase() === "EMAIL" ? "email" : "display",
			...(ack ? { acknowledged: `${localText(ack.wall)}Z` } : {}),
		};
	});
	return alerts;
}

function readRule(value: string, zone: string | null, allDay: boolean): Record<string, unknown> {
	const parts = new Map(value.split(";").map((part) => [part.slice(0, part.indexOf("=")).toUpperCase(), part.slice(part.indexOf("=") + 1)]));
	const numbers = (key: string) => parts.get(key)?.split(",").map(Number);
	const rule: Record<string, unknown> = { "@type": "RecurrenceRule", frequency: (parts.get("FREQ") ?? "").toLowerCase() };
	if (parts.has("INTERVAL")) rule.interval = Number(parts.get("INTERVAL"));
	if (parts.has("COUNT")) rule.count = Number(parts.get("COUNT"));
	const until = parts.get("UNTIL");
	if (until) {
		const time = readTime(line("UNTIL", until));
		if (time) rule.until = time.allDay ? `${localText(time.wall).slice(0, 10)}T${allDay ? "00:00:00" : "23:59:59"}` : localText(wallIn(time, zone));
	}
	const byDay = parts.get("BYDAY")?.split(",").flatMap((item) => {
		const match = /^([+-]?\d+)?(SU|MO|TU|WE|TH|FR|SA)$/i.exec(item);
		return match ? [{ "@type": "NDay", day: match[2].toLowerCase(), ...(match[1] ? { nthOfPeriod: Number(match[1]) } : {}) }] : [];
	});
	if (byDay?.length) rule.byDay = byDay;
	if (parts.has("BYMONTHDAY")) rule.byMonthDay = numbers("BYMONTHDAY");
	if (parts.has("BYMONTH")) rule.byMonth = parts.get("BYMONTH")!.split(",");
	if (parts.has("BYYEARDAY")) rule.byYearDay = numbers("BYYEARDAY");
	if (parts.has("BYWEEKNO")) rule.byWeekNo = numbers("BYWEEKNO");
	if (parts.has("BYHOUR")) rule.byHour = numbers("BYHOUR");
	if (parts.has("BYMINUTE")) rule.byMinute = numbers("BYMINUTE");
	if (parts.has("BYSECOND")) rule.bySecond = numbers("BYSECOND");
	if (parts.has("BYSETPOS")) rule.bySetPosition = numbers("BYSETPOS");
	if (parts.has("WKST")) rule.firstDayOfWeek = parts.get("WKST")!.toLowerCase();
	return rule;
}

/** One VEVENT as the properties of a JSCalendar Event, without its recurrence. */
function readVevent(event: Component): JsEvent {
	const dtstart = firstProp(event, "DTSTART");
	const start = (dtstart && readTime(dtstart)) || { wall: new Date(0), zone: "Etc/UTC", allDay: false };
	const dtend = firstProp(event, "DTEND");
	const end = dtend ? readTime(dtend) : null;
	const duration = parseIcsDuration(firstProp(event, "DURATION")?.value);
	const length = end ? wallIn(end, start.zone).getTime() - start.wall.getTime() : duration ? duration.days * DAY + duration.ms : start.allDay ? DAY : 0;
	const object: JsEvent = {
		"@type": "Event",
		title: text(event, "SUMMARY") ?? "",
		start: localText(start.wall),
		timeZone: start.zone,
		showWithoutTime: start.allDay,
		duration: durationText(length),
		sequence: Number(firstProp(event, "SEQUENCE")?.value) || 0,
		freeBusyStatus: firstProp(event, "TRANSP")?.value.toUpperCase() === "TRANSPARENT" ? "free" : "busy",
		useDefaultAlerts: false,
	};
	const description = text(event, "DESCRIPTION");
	if (description) Object.assign(object, { description, descriptionContentType: "text/plain" });
	const status = firstProp(event, "STATUS")?.value.toLowerCase();
	if (status) object.status = status;
	const klass = firstProp(event, "CLASS")?.value.toUpperCase();
	if (klass) object.privacy = klass === "PUBLIC" ? "public" : klass === "CONFIDENTIAL" ? "secret" : "private";
	const priority = Number(firstProp(event, "PRIORITY")?.value);
	if (priority) object.priority = priority;
	const color = firstProp(event, "COLOR")?.value;
	if (color) object.color = color;
	const keywords = event.props.filter((property) => property.name === "CATEGORIES").flatMap((property) => splitText(property.value, ",")).filter(Boolean);
	if (keywords.length) object.keywords = Object.fromEntries(keywords.map((keyword) => [keyword, true]));
	const location = text(event, "LOCATION");
	if (location) object.locations = { "loc-1": { "@type": "Location", name: location } };
	const conferences = event.props.filter((property) => property.name === "CONFERENCE");
	if (conferences.length) object.virtualLocations = Object.fromEntries(conferences.map((property, i) => [`vloc-${i + 1}`, { "@type": "VirtualLocation", uri: property.value, ...(property.params.LABEL ? { name: property.params.LABEL } : {}) }]));
	const { participants, organizer } = readParticipants(event);
	if (Object.keys(participants).length) object.participants = participants;
	if (organizer) Object.assign(object, { organizerCalendarAddress: organizer, replyTo: { imip: organizer } });
	const alerts = readAlerts(event);
	if (Object.keys(alerts).length) object.alerts = alerts;
	return object;
}

/** Properties an override of one occurrence may differ in. */
const OVERRIDABLE = ["title", "description", "descriptionContentType", "start", "duration", "timeZone", "showWithoutTime", "status", "freeBusyStatus", "privacy", "priority", "color", "keywords", "locations", "virtualLocations", "participants", "alerts"];

/** The master as it stands at one occurrence. */
function instance(master: JsEvent, recurrenceId: string): JsEvent {
	const object: JsEvent = {};
	for (const key of OVERRIDABLE) if (master[key] !== undefined && master[key] !== null) object[key] = master[key];
	object.start = recurrenceId;
	return object;
}

function difference(base: JsEvent, other: JsEvent): JsEvent {
	const patch: JsEvent = {};
	for (const key of OVERRIDABLE) if (!same(base[key], other[key])) patch[key] = other[key] ?? null;
	return patch;
}

type Parts = { master: Component; overrides: Map<string, Component> };

/** The master VEVENT and the overrides by the local time of the occurrence they replace. */
function parts(calendar: Component): Parts {
	const events = calendar.children.filter((child) => child.name === "VEVENT");
	const master = events.find((event) => !firstProp(event, "RECURRENCE-ID")) ?? events[0];
	const start = firstProp(master, "DTSTART");
	const zone = (start && readTime(start)?.zone) ?? null;
	const overrides = new Map<string, Component>();
	for (const event of events) {
		if (event === master) continue;
		const id = firstProp(event, "RECURRENCE-ID");
		const time = id && readTime(id);
		if (time) overrides.set(localText(wallIn(time, zone)), event);
	}
	return { master, overrides };
}

export function readEvent(calendar: Component): JsEvent {
	const { master, overrides } = parts(calendar);
	const object = readVevent(master);
	const dtstart = firstProp(master, "DTSTART");
	const start = dtstart ? readTime(dtstart) : null;
	const rrule = firstProp(master, "RRULE");
	if (rrule) object.recurrenceRule = readRule(rrule.value, start?.zone ?? null, !!start?.allDay);
	const changes: Record<string, JsEvent> = {};
	for (const property of master.props) {
		if (property.name !== "EXDATE") continue;
		for (const value of property.value.split(",")) {
			const time = readTime({ ...property, value });
			if (time) changes[localText(wallIn(time, start?.zone ?? null))] = { excluded: true };
		}
	}
	for (const [id, override] of overrides) changes[id] = difference(instance(object, id), readVevent(override));
	if (Object.keys(changes).length) object.recurrenceOverrides = changes;
	return object;
}

// ---- writing ----

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

function stringOf(value: unknown, property: string, max = 100_000): string {
	if (value === null || value === undefined) return "";
	if (typeof value !== "string" || value.length > max) throw invalid(property, "Not a string, or too long");
	return value;
}

const oneOf = <T extends string>(value: unknown, allowed: Record<T, string>, property: string): string => {
	if (typeof value !== "string" || !(value in allowed)) throw invalid(property, "Unknown value");
	return allowed[value as T];
};

function entries(value: unknown, property: string, max: number): [string, Record<string, unknown>][] {
	if (value === null || value === undefined) return [];
	if (!isObject(value) || Object.keys(value).length > max || !Object.values(value).every(isObject)) throw invalid(property, "Not a supported map");
	return Object.entries(value) as [string, Record<string, unknown>][];
}

export function ruleText(value: unknown, zone: string | null, allDay: boolean): string {
	if (!isObject(value)) throw invalid("recurrenceRule", "Not a rule");
	const known = ["@type", "frequency", "interval", "count", "until", "byDay", "byMonthDay", "byMonth", "bySetPosition", "firstDayOfWeek", "rscale", "skip"];
	const unknown = Object.keys(value).find((key) => value[key] !== null && value[key] !== undefined && !known.includes(key));
	if (unknown || (value.rscale && value.rscale !== "gregorian") || (value.skip && value.skip !== "omit")) throw invalid("recurrenceRule", "This kind of repeat is not supported");
	const list = (key: string) => (Array.isArray(value[key]) && (value[key] as unknown[]).length ? (value[key] as unknown[]).join(",") : null);
	const out = [`FREQ=${String(value.frequency ?? "").toUpperCase()}`];
	if (value.interval && value.interval !== 1) out.push(`INTERVAL=${value.interval}`);
	if (value.count) out.push(`COUNT=${value.count}`);
	if (value.until) {
		const wall = parseLocal(value.until, "recurrenceRule");
		out.push(`UNTIL=${allDay ? compactWall(wall).slice(0, 8) : zone ? formatIcsUtc(dateFromZonedFields(wall, zone)) : compactWall(wall)}`);
	}
	if (Array.isArray(value.byDay) && value.byDay.length) out.push(`BYDAY=${value.byDay.map((item: { day?: string; nthOfPeriod?: number }) => `${item.nthOfPeriod || ""}${String(item.day).toUpperCase()}`).join(",")}`);
	if (list("byMonthDay")) out.push(`BYMONTHDAY=${list("byMonthDay")}`);
	if (list("byMonth")) out.push(`BYMONTH=${list("byMonth")}`);
	if (list("bySetPosition")) out.push(`BYSETPOS=${list("bySetPosition")}`);
	if (value.firstDayOfWeek && WEEKDAYS.includes(String(value.firstDayOfWeek))) out.push(`WKST=${String(value.firstDayOfWeek).toUpperCase()}`);
	const rule = out.join(";");
	if (!parseRrule(rule, zone)) throw invalid("recurrenceRule", "This kind of repeat is not supported");
	return rule;
}

function writeAlarms(event: Component, value: unknown): void {
	const current = readAlerts(event);
	const alarms = event.children.filter((child) => child.name === "VALARM");
	const byId = new Map(Object.keys(current).map((id, i) => [id, alarms[i]]));
	const next = entries(value, "alerts", 20).map(([id, alert]) => {
		if (byId.has(id) && same(current[id], alert)) return byId.get(id)!;
		const trigger = alert.trigger;
		if (!isObject(trigger)) throw invalid("alerts", "No trigger");
		if (alert.action !== undefined && alert.action !== "display") throw invalid("alerts", "Only display alerts are supported");
		let property: ContentLine;
		if (trigger["@type"] === "AbsoluteTrigger") {
			property = line("TRIGGER", `${compactWall(parseLocal(String(trigger.when).replace(/Z$/, ""), "alerts"))}Z`, { VALUE: "DATE-TIME" });
		} else {
			const offset = String(trigger.offset ?? "");
			if (!/^[+-]?P(\d+W|(\d+D)?(T(\d+H)?(\d+M)?(\d+S)?)?)$/.test(offset) || !/\d/.test(offset)) throw invalid("alerts", "Bad offset");
			property = line("TRIGGER", offset, { RELATED: trigger.relativeTo === "end" ? "END" : undefined });
		}
		const ack = typeof alert.acknowledged === "string" ? [line("ACKNOWLEDGED", `${compactWall(parseLocal(alert.acknowledged.replace(/(\.\d+)?Z$/, ""), "alerts"))}Z`)] : [];
		return {
			name: "VALARM",
			props: [line("ACTION", "DISPLAY"), line("DESCRIPTION", escapeIcsText(firstProp(event, "SUMMARY") ? unescapeText(firstProp(event, "SUMMARY")!.value) : "Reminder")), line("UID", id.replace(/[^A-Za-z0-9_-]/g, "") || crypto.randomUUID()), property, ...ack],
			children: [],
		};
	});
	event.children = [...event.children.filter((child) => child.name !== "VALARM"), ...next];
}

const participantAddress = (participant: Record<string, unknown>) =>
	addressOf(String(participant.calendarAddress ?? (participant.sendTo as Record<string, string> | undefined)?.imip ?? participant.email ?? "")).toLowerCase();

function writeParticipants(event: Component, value: unknown, organizerAddress: unknown): void {
	const people = entries(value, "participants", 200).map(([, participant]) => participant);
	const lines: ContentLine[] = [];
	if (people.length) {
		const old = new Map(event.props.filter((property) => property.name === "ATTENDEE" || property.name === "ORGANIZER").map((property) => [`${property.name} ${addressOf(property.value).toLowerCase()}`, property]));
		const owner = people.find((participant) => (participant.roles as Record<string, boolean> | undefined)?.owner);
		const organizer = addressOf(String(organizerAddress ?? (owner ? participantAddress(owner) : ""))).toLowerCase();
		if (!organizer) throw invalid("participants", "An event with participants needs an organizer");
		const organizing = people.find((participant) => participantAddress(participant) === organizer);
		const name = stringOf(organizing?.name, "participants", 200) || old.get(`ORGANIZER ${organizer}`)?.params.CN;
		lines.push(line("ORGANIZER", `mailto:${organizer}`, { CN: name }));
		for (const participant of people) {
			const email = participantAddress(participant);
			if (!/^[^\s<>",;:@]+@[^\s<>",;:@]+$/.test(email)) throw invalid("participants", "Each participant needs a mail address");
			const roles = (participant.roles ?? {}) as Record<string, boolean>;
			if (email === organizer && !roles.attendee) continue;
			const params = { ...old.get(`ATTENDEE ${email}`)?.params };
			const status = String(participant.participationStatus ?? "needs-action").toUpperCase();
			if (!["NEEDS-ACTION", "ACCEPTED", "DECLINED", "TENTATIVE", "DELEGATED"].includes(status)) throw invalid("participants", "Unknown participation status");
			Object.assign(params, {
				CN: stringOf(participant.name, "participants", 200) || undefined,
				PARTSTAT: status,
				ROLE: roles.chair ? "CHAIR" : roles.optional ? "OPT-PARTICIPANT" : "REQ-PARTICIPANT",
				RSVP: participant.expectReply ? "TRUE" : undefined,
				CUTYPE: typeof participant.kind === "string" ? participant.kind.toUpperCase().replace(/[^A-Z-]/g, "") : undefined,
			});
			lines.push(line("ATTENDEE", `mailto:${email}`, params));
		}
	}
	replaceProps(event, ["ORGANIZER", "ATTENDEE"], lines);
}

/** Rewrite the properties behind `keys` on one VEVENT from `next`. */
function writeVevent(event: Component, next: JsEvent, keys: Set<string>): void {
	const one = (name: string, value: string, params?: Record<string, string>) => replaceProps(event, [name], value ? [line(name, value, params)] : []);
	if (keys.has("title")) one("SUMMARY", escapeIcsText(stringOf(next.title, "title", 2000)));
	if (keys.has("descriptionContentType") && next.descriptionContentType && next.descriptionContentType !== "text/plain") throw invalid("descriptionContentType", "Only plain text descriptions are supported");
	if (keys.has("description")) one("DESCRIPTION", escapeIcsText(stringOf(next.description, "description")));
	if (["start", "duration", "timeZone", "showWithoutTime"].some((key) => keys.has(key))) {
		const allDay = next.showWithoutTime === true;
		const zone = allDay ? null : next.timeZone === null || next.timeZone === undefined ? null : resolveIcsTimeZone(String(next.timeZone));
		if (!allDay && next.timeZone && !zone) throw invalid("timeZone", "Unknown time zone");
		const start = parseLocal(next.start, "start");
		const length = durationMs(next.duration ?? (allDay ? "P1D" : "PT0S"));
		if (allDay && (start.getTime() % DAY || length % DAY)) throw invalid("start", "An all-day event starts at midnight and lasts whole days");
		replaceProps(event, ["DTSTART", "DTEND", "DURATION"], [
			timeLine("DTSTART", { wall: start, zone, allDay }),
			timeLine("DTEND", { wall: new Date(start.getTime() + (allDay ? Math.max(length, DAY) : length)), zone, allDay }),
		]);
	}
	if (keys.has("status")) one("STATUS", next.status ? oneOf(next.status, { confirmed: "CONFIRMED", tentative: "TENTATIVE", cancelled: "CANCELLED" }, "status") : "");
	if (keys.has("freeBusyStatus")) one("TRANSP", next.freeBusyStatus === "free" ? "TRANSPARENT" : "");
	if (keys.has("privacy")) one("CLASS", next.privacy ? oneOf(next.privacy, { public: "PUBLIC", private: "PRIVATE", secret: "CONFIDENTIAL" }, "privacy") : "");
	if (keys.has("sequence")) one("SEQUENCE", String(Math.max(0, Math.trunc(Number(next.sequence)) || 0)));
	if (keys.has("priority")) one("PRIORITY", next.priority ? String(Math.min(9, Math.max(0, Math.trunc(Number(next.priority)) || 0))) : "");
	if (keys.has("color")) one("COLOR", stringOf(next.color, "color", 40).replace(/[^#A-Za-z0-9]/g, ""));
	if (keys.has("keywords")) one("CATEGORIES", isObject(next.keywords) ? Object.keys(next.keywords).map(escapeIcsText).join(",") : "");
	if (keys.has("locations")) {
		const locations = entries(next.locations, "locations", 1);
		if (locations.some(([, location]) => Object.keys(location).some((key) => !["@type", "name"].includes(key)) || !location.name)) throw invalid("locations", "Only a location name is supported");
		one("LOCATION", locations.length ? escapeIcsText(stringOf(locations[0][1].name, "locations", 2000)) : "");
	}
	if (keys.has("virtualLocations")) {
		replaceProps(event, ["CONFERENCE"], entries(next.virtualLocations, "virtualLocations", 10).map(([, location]) => {
			const uri = stringOf(location.uri, "virtualLocations", 2000);
			if (!/^[a-z][a-z0-9+.-]*:\S+$/i.test(uri)) throw invalid("virtualLocations", "Not a link");
			return line("CONFERENCE", uri, { VALUE: "URI", LABEL: stringOf(location.name, "virtualLocations", 200) || undefined });
		}));
	}
	if (keys.has("participants") || keys.has("organizerCalendarAddress")) writeParticipants(event, next.participants, next.organizerCalendarAddress);
	if (keys.has("alerts")) writeAlarms(event, next.alerts);
}

/** JSCalendar properties a client may set. Anything else that differs from what is stored is refused, not dropped. */
const WRITABLE = new Set([...OVERRIDABLE, "@type", "recurrenceRule", "recurrenceRules", "recurrenceOverrides", "organizerCalendarAddress", "useDefaultAlerts", "sequence"]);
/** Set by the server or derived; a client echoing them back changes nothing. */
export const IGNORED = new Set(["id", "calendarIds", "uid", "replyTo", "utcStart", "utcEnd", "isOrigin", "isDraft", "created", "updated"]);

/** Properties of `next` that differ from `current`, refusing any this server cannot keep. */
export function changedKeys(current: JsEvent, next: JsEvent): Set<string> {
	const changed = new Set<string>();
	for (const key of new Set([...Object.keys(current), ...Object.keys(next)])) {
		if (IGNORED.has(key) || same(current[key], next[key])) continue;
		if (!WRITABLE.has(key)) throw invalid(key, "This property is not supported");
		changed.add(key);
	}
	return changed;
}

const zoneYear = (component: Component) => Number(firstProp(component, "DTSTART")?.value.slice(0, 4)) || new Date().getUTCFullYear();

/** Every TZID in use gets a VTIMEZONE. */
function addTimeZones(calendar: Component): void {
	const have = new Set(calendar.children.filter((child) => child.name === "VTIMEZONE").map((child) => firstProp(child, "TZID")?.value));
	for (const event of calendar.children.filter((child) => child.name === "VEVENT")) {
		for (const property of event.props) {
			const zone = property.params.TZID;
			if (!zone || have.has(zone) || !resolveIcsTimeZone(zone)) continue;
			have.add(zone);
			const built = readComponent(["BEGIN:VCALENDAR", ...buildVtimezone(zone, zoneYear(event)), "END:VCALENDAR"].join("\r\n"), "VCALENDAR");
			calendar.children.unshift(...(built?.children ?? []));
		}
	}
}

/**
 * The calendar object with `next` written into it. `calendar` is what CalDAV serves now (or a new empty VEVENT) and is
 * not modified.
 */
export function writeEvent(calendar: Component, current: JsEvent, next: JsEvent): Component {
	const result = clone(calendar);
	const { master, overrides } = parts(result);
	if (next["@type"] !== undefined && next["@type"] !== "Event") throw invalid("@type", "Only events are supported (no tasks)");
	const changed = changedKeys(current, next);
	for (const key of ["excludedRecurrenceRule", "excludedRecurrenceRules"]) if (changed.has(key)) throw invalid(key, "Not supported");
	writeVevent(master, next, changed);
	const dtstart = firstProp(master, "DTSTART");
	const start = dtstart ? readTime(dtstart) : null;
	if (!start) throw invalid("start", "An event needs a start");

	if (changed.has("recurrenceRule") || changed.has("recurrenceRules")) {
		let rule = next.recurrenceRule;
		if (changed.has("recurrenceRules")) {
			const list = next.recurrenceRules as unknown[] | null | undefined;
			if (list && list.length > 1) throw invalid("recurrenceRules", "One rule only");
			rule = list?.[0] ?? null;
		}
		replaceProps(master, ["RRULE"], rule ? [line("RRULE", ruleText(rule, start.zone, start.allDay))] : []);
	}

	const repeats = !!firstProp(master, "RRULE");
	const wanted = entries(repeats ? next.recurrenceOverrides : null, "recurrenceOverrides", 1000);
	const touched = !same(current.recurrenceOverrides, next.recurrenceOverrides) || (overrides.size > 0 && changed.size > 0) || !repeats;
	if (touched) {
		const after = readVevent(master);
		const excluded: string[] = [];
		const events: Component[] = [];
		for (const [id, patch] of wanted) {
			const at = parseLocal(id, "recurrenceOverrides");
			if (patch.excluded === true) {
				excluded.push(id);
				continue;
			}
			const existing = overrides.get(id);
			const base = existing ?? clone(master);
			if (!existing) {
				base.props = base.props.filter((property) => !["RRULE", "EXDATE", "RDATE", "DTSTART", "DTEND", "DURATION"].includes(property.name));
				base.props.push(timeLine("RECURRENCE-ID", { ...start, wall: at }));
			}
			const target = applyPatch(instance(after, id), patch);
			const have = existing ? readVevent(existing) : instance(after, id);
			const keys = new Set(OVERRIDABLE.filter((key) => !same(have[key], target[key])));
			// A client names the organizer in an override of a meeting; only the series' own organizer is accepted.
			const sameOrganizer = same(target.organizerCalendarAddress, after.organizerCalendarAddress);
			const unknown = Object.keys(target).find((key) => !OVERRIDABLE.includes(key) && key !== "@type" && key !== "sequence" && !(key === "organizerCalendarAddress" && sameOrganizer) && !IGNORED.has(key));
			if (unknown) throw invalid("recurrenceOverrides", `An occurrence cannot change ${unknown}`);
			// It also sends the occurrence's sequence. It never ranks below the series.
			if (target.sequence !== undefined && target.sequence !== null) {
				target.sequence = Math.max(Number(target.sequence) || 0, Number(after.sequence) || 0);
				if (!same(have.sequence, target.sequence)) keys.add("sequence");
			}
			if (!existing) for (const key of ["start", "duration", "timeZone", "showWithoutTime"]) keys.add(key);
			writeVevent(base, target, keys);
			events.push(base);
		}
		replaceProps(master, ["EXDATE"], excluded.sort().map((id) => timeLine("EXDATE", { ...start, wall: parseLocal(id, "recurrenceOverrides") })));
		result.children = [...result.children.filter((child) => child.name !== "VEVENT"), master, ...events];
	}

	const now = formatIcsUtc(new Date());
	for (const event of result.children.filter((child) => child.name === "VEVENT")) {
		replaceProps(event, ["DTSTAMP"], [line("DTSTAMP", now)]);
		replaceProps(event, ["LAST-MODIFIED"], [line("LAST-MODIFIED", now)]);
	}
	addTimeZones(result);
	return result;
}

/** An empty object to create into. */
export function newCalendar(uid: string): Component {
	return {
		name: "VCALENDAR",
		props: [line("VERSION", "2.0"), line("PRODID", "-//Mailflare//JMAP//EN")],
		children: [{ name: "VEVENT", props: [line("UID", escapeIcsText(uid))], children: [] }],
	};
}
