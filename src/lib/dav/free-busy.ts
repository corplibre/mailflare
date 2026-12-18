import { inArray } from "drizzle-orm";
import { calendarEventOverrides } from "@/db/schema";
import { getDb } from "@/db";
import { isOffCalendarResponse } from "@/lib/calendar/response-status";
import { expandEvent } from "@/lib/calendar/rrule";
import { renderCalendarObject, type CalendarResource } from "./calendar-render";
import { CALENDAR_CHUNK, listCalendar, overlapsRange, withOverrides, withStored } from "./calendar-store";
import { firstProp, readComponent } from "./content-lines";

type Env = Pick<CloudflareEnv, "DB">;

/** Longest window a free/busy question may span (JMAP `getAvailability` and CalDAV `free-busy-query` alike). */
export const MAX_FREE_BUSY_WINDOW_MS = 400 * 86_400_000;

/** A busy stretch in epoch milliseconds; `tentative` ones are what CalDAV calls BUSY-TENTATIVE. */
export type BusyPeriod = { start: number; end: number; busyStatus: "confirmed" | "tentative" };

/** STATUS and TRANSP of the VEVENT standing for a row, from what CalDAV serves for the resource. */
function marks(userZone: string | null, resource: CalendarResource) {
	const calendar = resource.stored ? readComponent(renderCalendarObject(resource, userZone), "VCALENDAR") : null;
	const events = calendar?.children.filter((child) => child.name === "VEVENT") ?? [];
	const master = events.find((event) => !firstProp(event, "RECURRENCE-ID"));
	const value = (name: string) => (master ? firstProp(master, name)?.value.toUpperCase() : undefined);
	return { free: value("TRANSP") === "TRANSPARENT", tentative: value("STATUS") === "TENTATIVE" };
}

/**
 * The busy periods of one user in [from, to). Declined, cancelled and unanswered events are not on the calendar;
 * TRANSP:TRANSPARENT ones are free time. Overlapping periods are merged so event boundaries do not show.
 */
export async function busyPeriods(env: Env, userId: string, userZone: string | null, from: Date, to: Date): Promise<BusyPeriod[]> {
	const found = await listCalendar(env, userId, 5000, overlapsRange(from, to));
	// Rather than answer "free" for what was not read.
	if (found.length > 5000) return [{ start: from.getTime(), end: to.getTime(), busyStatus: "confirmed" }];
	const resources = await withOverrides(env, userId, found);
	const moved = new Map<string, Map<number, { startsAt: Date; endsAt: Date }>>();
	const ids = resources.map((resource) => resource.id);
	for (let i = 0; i < ids.length; i += 80) {
		for (const row of await getDb(env).select().from(calendarEventOverrides).where(inArray(calendarEventOverrides.eventId, ids.slice(i, i + 80)))) {
			const list = moved.get(row.eventId) ?? new Map();
			list.set(row.occurrenceMs, row);
			moved.set(row.eventId, list);
		}
	}
	const periods: BusyPeriod[] = [];
	const add = (start: Date, end: Date, tentative: boolean) => {
		if (start < to && end > from) periods.push({ start: Math.max(start.getTime(), from.getTime()), end: Math.min(end.getTime(), to.getTime()), busyStatus: tentative ? "tentative" : "confirmed" });
	};
	for (let i = 0; i < resources.length; i += CALENDAR_CHUNK) {
		for (const resource of await withStored(env, userId, resources.slice(i, i + CALENDAR_CHUNK))) {
			const { free, tentative } = marks(userZone, resource);
			resource.stored = undefined;
			const master = resource.master;
			const duration = master.endsAt.getTime() - master.startsAt.getTime();
			const overrides = moved.get(master.id);
			const unsure = tentative || master.responseStatus === "tentative";
			if (!free) {
				const { starts, exhausted } = expandEvent(master, new Date(from.getTime() - duration), to, 2000);
				if (exhausted) add(from, to, false);
				for (const at of starts) {
					const override = overrides?.get(at.getTime());
					add(override?.startsAt ?? at, override?.endsAt ?? new Date(at.getTime() + duration), unsure);
				}
				// Extra occurrences and ones moved into the window from outside it.
				for (const override of overrides?.values() ?? []) add(override.startsAt, override.endsAt, unsure);
			}
			for (const row of resource.overrides) if (!free && !isOffCalendarResponse(row.responseStatus)) add(row.startsAt, row.endsAt, row.responseStatus === "tentative");
		}
	}
	const merged: BusyPeriod[] = [];
	for (const status of ["confirmed", "tentative"] as const) {
		let last: BusyPeriod | null = null;
		for (const period of periods.filter((p) => p.busyStatus === status && p.end > p.start).sort((a, b) => a.start - b.start)) {
			if (last && period.start <= last.end) last.end = Math.max(last.end, period.end);
			else merged.push((last = { ...period }));
		}
	}
	return merged.sort((a, b) => a.start - b.start);
}

