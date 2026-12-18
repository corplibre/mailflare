import { joinIcsLines, formatIcsUtc } from "@/lib/calendar/ics";
import { addZonedDays, parseIcsDate, parseIcsDuration } from "@/lib/calendar/invite";
import { expandEvent } from "@/lib/calendar/rrule";
import { normalizeTimeZone } from "@/lib/time/utils";
import type { CalendarResource } from "./calendar-render";
import { firstProp, readComponent, type Component, type ContentLine } from "./content-lines";

/**
 * What a `calendar-data` request asked of the recurrence set (RFC 4791 sections 9.6.5 and 9.6.6):
 * `expand` returns one VEVENT per occurrence in the window, with times in UTC and no rule;
 * `limit` returns the master with the exceptions (RECURRENCE-ID rows) that fall in the window only.
 */
export type DataLimit = { mode: "expand" | "limit"; start: Date; end: Date };

/**
 * Occurrences one resource may expand to. A window is at most 400 days and the shortest rule Mailflare reads is daily,
 * so a series cannot come near this; the expansion budget running out (`exhausted`) is the only way to reach it.
 */
const MAX_INSTANCES = 2000;
const DAY_MS = 86_400_000;
const DROPPED_IN_INSTANCE = new Set(["DTSTART", "DTEND", "DURATION", "RRULE", "RDATE", "EXRULE", "EXDATE", "RECURRENCE-ID"]);

const linesOf = (component: Component): string[] => [`BEGIN:${component.name}`, ...component.props.map((property) => property.raw), ...component.children.flatMap(linesOf), `END:${component.name}`];
const ymd = (at: Date, zone: string) => new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(at).replace(/-/g, "");

type Times = { start: Date; end: Date; allDay: boolean };

/** The start and end of a VEVENT as instants; `fallback` is the length when the VEVENT states none. Null when its times cannot be read. */
function timesOf(event: Component, zone: string, fallback: number): Times | null {
	const startProperty = firstProp(event, "DTSTART");
	const start = startProperty && parseIcsDate(startProperty, zone);
	if (!start) return null;
	const endProperty = firstProp(event, "DTEND");
	const end = endProperty && parseIcsDate(endProperty, zone);
	const duration = parseIcsDuration(firstProp(event, "DURATION")?.value);
	const endsAt = end ? end.date : duration ? new Date(addZonedDays(start.date, duration.days, start.zone).getTime() + duration.ms) : new Date(start.date.getTime() + fallback);
	return { start: start.date, end: endsAt < start.date ? start.date : endsAt, allDay: start.allDay };
}

const overlaps = (times: Pick<Times, "start" | "end">, limit: DataLimit) => (times.end.getTime() === times.start.getTime() ? times.start >= limit.start && times.start < limit.end : times.start < limit.end && times.end > limit.start);

/** A property line made here: a date (`VALUE=DATE`) or a UTC date-time. */
function line(name: string, value: string, allDay: boolean): ContentLine {
	return { name, value, params: allDay ? { VALUE: "DATE" } : {}, raw: `${name}${allDay ? ";VALUE=DATE" : ""}:${value}` };
}

/** One occurrence as a VEVENT of its own: the series' properties without the rule, with its times in UTC (a date for an all-day event). */
function instance(source: Component, times: Times, recurrenceId: Date | null, zone: string): Component {
	const prop = (name: string, at: Date) => line(name, times.allDay ? ymd(at, zone) : formatIcsUtc(at), times.allDay);
	return { name: "VEVENT", children: [], props: [prop("DTSTART", times.start), prop("DTEND", times.end), ...(recurrenceId ? [prop("RECURRENCE-ID", recurrenceId)] : []), ...source.props.filter((property) => !DROPPED_IN_INSTANCE.has(property.name))] };
}

/**
 * The calendar object a client asked to have expanded or limited. `body` is what a plain GET serves; an object that cannot
 * be read as iCalendar is returned unchanged. Pure: the rows are only read for the master's rule and length.
 */
export function applyDataLimit(body: string, resource: CalendarResource, limit: DataLimit, userZone: string | null | undefined): string {
	const calendar = readComponent(body, "VCALENDAR");
	if (!calendar) return body;
	const zone = normalizeTimeZone(resource.master.timeZone ?? userZone);
	const events = calendar.children.filter((child) => child.name === "VEVENT");
	const series = events.find((event) => !firstProp(event, "RECURRENCE-ID"));
	const moved = new Map<number, Component>();
	for (const event of events) {
		const id = firstProp(event, "RECURRENCE-ID");
		const at = id && parseIcsDate(id, zone);
		if (at) moved.set(at.date.getTime(), event);
	}
	const length = resource.master.endsAt.getTime() - resource.master.startsAt.getTime();
	const header = calendar.props.map((property) => property.raw);

	if (limit.mode === "limit") {
		// The master is always kept; an exception stays when it, or the occurrence it replaces, is in the window.
		const kept = events.filter((event) => {
			const id = firstProp(event, "RECURRENCE-ID");
			if (!id) return true;
			const times = timesOf(event, zone, length);
			const original = parseIcsDate(id, zone);
			return !!(times && overlaps(times, limit)) || !!(original && overlaps({ start: original.date, end: new Date(original.date.getTime() + length) }, limit));
		});
		const timezones = calendar.children.filter((child) => child.name !== "VEVENT");
		return joinIcsLines(["BEGIN:VCALENDAR", ...header, ...timezones.flatMap(linesOf), ...kept.flatMap(linesOf), "END:VCALENDAR"]);
	}

	const out: Component[] = [];
	if (series) {
		const { starts } = expandEvent(resource.master, new Date(limit.start.getTime() - length), limit.end, MAX_INSTANCES);
		for (const at of starts) {
			if (moved.has(at.getTime())) continue;
			const times = { start: at, end: new Date(resource.master.allDay ? addZonedDays(at, Math.max(1, Math.round(length / DAY_MS)), zone).getTime() : at.getTime() + length), allDay: resource.master.allDay };
			// A single event is returned as itself; an occurrence of a series carries the instant it stands for.
			if (overlaps(times, limit)) out.push(instance(series, times, resource.master.repeat === "none" ? null : at, zone));
		}
	}
	for (const [id, event] of moved) {
		const times = timesOf(event, zone, length);
		if (times && overlaps(times, limit)) out.push(instance(event, times, new Date(id), zone));
	}
	out.sort((a, b) => (firstProp(a, "DTSTART")!.value < firstProp(b, "DTSTART")!.value ? -1 : 1));
	return joinIcsLines(["BEGIN:VCALENDAR", ...header, ...out.flatMap(linesOf), "END:VCALENDAR"]);
}
