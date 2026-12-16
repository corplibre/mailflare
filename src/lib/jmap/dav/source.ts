import { and, eq, inArray } from "drizzle-orm";
import { calendarEvents, davCalendarObjects, domains, mailboxes, messages } from "@/db/schema";
import { getDb } from "@/db";
import { findInviteAttachment, MAX_INVITE_BYTES } from "@/lib/calendar/invite-attachment";
import { inviteEventId } from "@/lib/calendar/invite-store";
import { loadCalendarByIds, withOverrides, withStored } from "@/lib/dav/calendar-store";
import { renderCalendarObject, type CalendarResource } from "@/lib/dav/calendar-render";
import { firstProp, readComponent, type Component } from "@/lib/dav/content-lines";
import { getAttachmentForUser, listMessageAttachments } from "@/lib/email/attachments";
import type { JmapContext } from "../types";
import { line } from "./lines";

/** Where a calendar resource's iCalendar text comes from for JMAP, and which resources a UID or id names. */

export async function loadResources(ctx: JmapContext, ids: string[]): Promise<CalendarResource[]> {
	const userId = ctx.auth.userId;
	const found: CalendarResource[] = [];
	for (let i = 0; i < ids.length; i += 80) found.push(...(await loadCalendarByIds(ctx.env, userId, ids.slice(i, i + 80))));
	return withStored(ctx.env, userId, await withOverrides(ctx.env, userId, found));
}

/** Every event of the user with this UID: a stored one, a native one, or the one a mail invitation with this UID made. */
export async function idsForUid(ctx: JmapContext, uid: string): Promise<string[]> {
	const userId = ctx.auth.userId;
	const db = getDb(ctx.env);
	const stored = await db.select({ id: davCalendarObjects.id }).from(davCalendarObjects).where(and(eq(davCalendarObjects.userId, userId), eq(davCalendarObjects.uid, uid)));
	const candidates = [await inviteEventId(userId, uid), ...(uid.endsWith("@mailflare") ? [uid.slice(0, -"@mailflare".length)] : [])];
	const rows = await db.select({ id: calendarEvents.id }).from(calendarEvents).where(and(eq(calendarEvents.userId, userId), inArray(calendarEvents.id, [...candidates, ...stored.map((row) => row.id)])));
	return rows.map((row) => row.id);
}

/** The invitation as it arrived in the mail that made this event, or null. Only the user's own message is read. */
async function originalInvite(ctx: JmapContext, resource: CalendarResource): Promise<Component | null> {
	const messageId = resource.master.inviteMessageId;
	if (!messageId) return null;
	const [message] = await getDb(ctx.env).select({ userId: messages.userId }).from(messages).where(eq(messages.id, messageId)).limit(1);
	if (!message || message.userId !== ctx.auth.userId) return null;
	const attachment = findInviteAttachment(await listMessageAttachments(ctx.env, messageId));
	if (!attachment || attachment.size > MAX_INVITE_BYTES) return null;
	const found = await getAttachmentForUser(ctx.env, ctx.auth.user, messageId, attachment.id);
	return found ? readComponent(await found.object.text(), "VCALENDAR") : null;
}

export async function mailboxAddress(ctx: JmapContext, mailboxId: string): Promise<string | null> {
	const [row] = await getDb(ctx.env).select({ localPart: mailboxes.localPart, hostname: domains.hostname }).from(mailboxes).innerJoin(domains, eq(mailboxes.domainId, domains.id)).where(and(eq(mailboxes.id, mailboxId), eq(mailboxes.userId, ctx.auth.userId))).limit(1);
	return row ? `${row.localPart}@${row.hostname}`.toLowerCase() : null;
}

export type Source = { calendar: Component; uid: string; replyFallback: string | null };

/**
 * What CalDAV serves, plus the guests Mailflare keeps outside the iCalendar text: those of an invitation received by
 * mail (read from that mail) and those of an event made in the web app (the attendees column). With them in the object a
 * later write keeps them.
 */
export async function sourceOf(ctx: JmapContext, resource: CalendarResource): Promise<Source | null> {
	const calendar = readComponent(renderCalendarObject(resource, ctx.auth.user.timeZone ?? null), "VCALENDAR");
	const master = calendar?.children.find((child) => child.name === "VEVENT" && !firstProp(child, "RECURRENCE-ID"));
	if (!calendar || !master) return null;
	const row = resource.master;
	const invite = await originalInvite(ctx, resource);
	const invited = invite?.children.find((child) => child.name === "VEVENT" && !firstProp(child, "RECURRENCE-ID"));
	const uid = (invited && firstProp(invited, "UID")?.value.trim()) || resource.uid;
	const has = (name: string) => master.props.some((property) => property.name === name);
	if (!has("ORGANIZER")) {
		if (invited) {
			const kept = invited.props.filter((property) => property.name === "ORGANIZER" || (property.name === "ATTENDEE" && !has("ATTENDEE")));
			master.props = [...master.props.filter((property) => !(kept.some((other) => other.name === "ATTENDEE") && property.name === "ATTENDEE")), ...kept];
		} else {
			let guests: string[] = [];
			let responses: Record<string, string> = {};
			try {
				guests = JSON.parse(row.attendees || "[]") as string[];
				responses = JSON.parse(row.attendeeResponses || "{}") as Record<string, string>;
			} catch { /* none */ }
			const organizer = (row.mailboxId && (await mailboxAddress(ctx, row.mailboxId))) || null;
			if (organizer && guests.length) {
				master.props = master.props.filter((property) => property.name !== "ATTENDEE");
				master.props.push(line("ORGANIZER", `mailto:${organizer}`), ...guests.filter((guest) => guest.toLowerCase() !== organizer).map((guest) => line("ATTENDEE", `mailto:${guest}`, { PARTSTAT: (responses[guest.toLowerCase()] ?? "needs-action").toUpperCase() })));
			}
		}
	}
	// The user's own answer to a mail invitation lives in the row's status.
	if (invite && row.responseStatus && row.responseStatus !== "cancelled") {
		const own = row.mailboxId ? await mailboxAddress(ctx, row.mailboxId) : null;
		master.props = master.props.map((property) =>
			property.name === "ATTENDEE" && own && property.value.replace(/^mailto:/i, "").toLowerCase() === own
				? line("ATTENDEE", property.value, { ...property.params, PARTSTAT: row.responseStatus!.toUpperCase() })
				: property,
		);
	}
	return { calendar, uid, replyFallback: row.inviteSender ?? null };
}
