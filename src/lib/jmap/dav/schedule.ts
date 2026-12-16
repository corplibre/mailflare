import { buildReplyIcs, buildReplyText, parseInvite, type InviteResponse } from "@/lib/calendar/invite";
import { hasScope } from "@/lib/api/key-auth";
import { firstProp, type Component } from "@/lib/dav/content-lines";
import { assertInviteesAllowed } from "@/lib/deliverability/suppression";
import { sendEmail } from "@/lib/email/send";
import { JmapError } from "../errors";
import type { JmapContext } from "../types";
import type { JsEvent } from "./event-convert";
import { MAILING_QUERIES, RECIPIENT_QUERIES, spendQueries } from "./common";
import { clone, line, toText } from "./lines";

/** More than this in one write would not fit in the D1 queries one request may make. */
export const MAX_RECIPIENTS = 20;

/**
 * iTIP (RFC 5546) over mail (iMIP, RFC 6047) for CalendarEvent/set with `sendSchedulingMessages`, as a CalDAV server with
 * scheduling does for its clients: the organizer's writes send REQUEST and CANCEL, an attendee's answer sends REPLY.
 * The mail goes out through the ordinary send path (suppression list, quotas, the Sent folder).
 */

export type Plan =
	| { kind: "request"; from: string; to: string[]; cancel: string[] }
	| { kind: "cancel"; from: string; to: string[] }
	| { kind: "reply"; from: string; to: string; status: InviteResponse };

type Person = { address: string; status: string; name: string };

const people = (event: JsEvent): Person[] =>
	Object.values((event.participants ?? {}) as Record<string, Record<string, unknown>>).map((participant) => ({
		address: String(participant.calendarAddress ?? participant.email ?? "").replace(/^mailto:/i, "").toLowerCase(),
		status: String(participant.participationStatus ?? "needs-action"),
		name: String(participant.name ?? ""),
	}));

const organizerOf = (event: JsEvent): string => {
	const owner = Object.values((event.participants ?? {}) as Record<string, Record<string, unknown>>).find((participant) => (participant.roles as Record<string, boolean> | undefined)?.owner);
	return String(event.organizerCalendarAddress ?? owner?.calendarAddress ?? owner?.email ?? "").replace(/^mailto:/i, "").toLowerCase();
};

const TIMES = ["start", "duration", "timeZone", "showWithoutTime", "recurrenceRule", "recurrenceRules"];
const CONTENT = [...TIMES, "title", "description", "locations", "virtualLocations", "recurrenceOverrides", "status"];
const differs = (a: JsEvent, b: JsEvent, keys: string[]) => keys.some((key) => JSON.stringify(a[key] ?? null) !== JSON.stringify(b[key] ?? null));

export const timesMoved = (before: JsEvent, after: JsEvent) => differs(before, after, TIMES);

const domainOf = (address: string) => address.slice(address.indexOf("@") + 1);

/**
 * What mail a write calls for; null when none. `before` is null on create, `after` null on destroy. `own` are the user's
 * addresses, `sender` the account's address. `replyFallback` is who sent the invitation.
 */
export function plan(before: JsEvent | null, after: JsEvent | null, own: Set<string>, replyFallback: string | null): Plan | null {
	const event = after ?? before!;
	const organizer = organizerOf(event) || (before ? organizerOf(before) : "");
	if (!organizer) return null;
	if (!own.has(organizer)) {
		// An attendee: only the answer travels. The organizer's address is written by the sender of the invitation, so it is
		// used only when it is on that sender's domain.
		const mine = (e: JsEvent | null) => (e ? people(e).find((person) => own.has(person.address)) : undefined);
		const old = mine(before);
		const next = after ? mine(after) : old && { ...old, status: "declined" };
		if (!next || !["accepted", "tentative", "declined"].includes(next.status)) return null;
		if (after && old?.status === next.status) return null;
		if (after && before && differs(before, after, ["recurrenceOverrides"])) throw new JmapError("forbidden", "Answering a single occurrence is not supported; answer the series");
		const fallback = replyFallback?.toLowerCase() ?? "";
		const to = fallback && domainOf(organizer) !== domainOf(fallback) ? fallback : organizer;
		return { kind: "reply", from: next.address, to, status: next.status as InviteResponse };
	}
	const others = (e: JsEvent | null) => (e ? people(e).filter((person) => person.address && !own.has(person.address)).map((person) => person.address) : []);
	const had = others(before);
	const has = others(after);
	if (!after) return had.length ? { kind: "cancel", from: organizer, to: had } : null;
	const cancel = had.filter((address) => !has.includes(address));
	const invite = !before || differs(before, after, CONTENT) || after.status === "cancelled" ? has : has.filter((address) => !had.includes(address));
	return invite.length || cancel.length ? { kind: "request", from: organizer, to: invite, cancel } : null;
}

/** The checks that must pass before anything is stored. */
export async function authorize(ctx: JmapContext, mail: Plan, sender: string | null): Promise<void> {
	const mailboxId = ctx.accountMailboxId ?? ctx.accountId;
	const personKey = ctx.auth.keyKind === "device" || ctx.auth.keyKind === "app";
	if (!personKey && !hasScope(ctx.auth.scopes, "send")) throw new JmapError("forbidden", "Sending invitations requires mail send permission");
	if (!sender || mail.from !== sender) throw new JmapError("forbidden", "Invitations are sent only from this account's own address");
	const to = mail.kind === "reply" ? [mail.to] : [...mail.to, ...(mail.kind === "request" ? mail.cancel : [])];
	if (to.length > MAX_RECIPIENTS) throw new JmapError("forbidden", `Too many participants to send to (at most ${MAX_RECIPIENTS} at once)`);
	try {
		await assertInviteesAllowed(ctx.env, { userId: ctx.auth.userId, mailboxId, from: mail.from, attendees: to });
	} catch (error) {
		throw new JmapError("forbidden", error instanceof Error ? error.message : "These recipients cannot be mailed");
	}
	spendQueries(ctx, MAILING_QUERIES + to.length * RECIPIENT_QUERIES);
}

/** The object as it is mailed: with METHOD, without the organizer's own reminders and delivery notes. */
function itipBody(calendar: Component, method: "REQUEST" | "CANCEL", only?: string[]): string {
	const copy = clone(calendar);
	copy.props = [...copy.props.filter((property) => property.name !== "METHOD"), line("METHOD", method)];
	for (const event of copy.children.filter((child) => child.name === "VEVENT")) {
		event.children = event.children.filter((child) => child.name !== "VALARM");
		event.props = event.props
			.filter((property) => !(only && property.name === "ATTENDEE" && !only.includes(property.value.replace(/^mailto:/i, "").toLowerCase())))
			.map((property) => {
				if (property.name !== "ATTENDEE" || !("SCHEDULE-STATUS" in property.params)) return property;
				const { "SCHEDULE-STATUS": _drop, ...params } = property.params;
				return line("ATTENDEE", property.value, params);
			});
		if (method === "CANCEL") {
			const sequence = Number(firstProp(event, "SEQUENCE")?.value) || 0;
			event.props = [...event.props.filter((property) => property.name !== "STATUS" && property.name !== "SEQUENCE"), line("STATUS", "CANCELLED"), line("SEQUENCE", String(sequence + 1))];
		}
	}
	return toText(copy);
}

const bytes = (value: string) => new TextEncoder().encode(value).buffer as ArrayBuffer;
const oneLine = (value: string) => value.replace(/\s+/g, " ").trim().slice(0, 200);

/**
 * Sends the mail of a plan and returns the addresses that could not be reached. `calendar` is the object after the write
 * (before it, for a removal), `previous` the one before an update, mailed to guests who were taken off.
 */
export async function deliver(ctx: JmapContext, mail: Plan, calendar: Component, event: JsEvent, previous?: Component, uid?: string): Promise<string[]> {
	const mailboxId = ctx.accountMailboxId ?? ctx.accountId;
	const title = oneLine(String(event.title ?? "")) || "(no title)";
	const send = (to: string, subject: string, text: string, method: string, ics: string) =>
		sendEmail(ctx.env, { userId: ctx.auth.userId, mailboxId, from: mail.from, to: [to], subject, text, attachments: [{ filename: method === "REPLY" ? "reply.ics" : "invite.ics", type: `text/calendar; method=${method}; charset=utf-8`, content: bytes(ics) }] });
	const jobs: { to: string; run: () => Promise<unknown> }[] = [];
	if (mail.kind === "reply") {
		const invite = parseInvite(toText(calendar), { timeZone: ctx.auth.user.timeZone ?? "UTC" });
		if (!invite) return [mail.to];
		// The organizer knows the event by the UID of their invitation, which is not always the one it is stored under.
		if (uid) invite.uid = uid;
		const verb = { accepted: "Accepted", tentative: "Tentatively accepted", declined: "Declined" }[mail.status];
		jobs.push({ to: mail.to, run: () => send(mail.to, `${verb}: ${title}`, buildReplyText(mail.from, verb.toLowerCase(), title), "REPLY", buildReplyIcs(invite, mail.from, mail.status)) });
	} else {
		if (mail.kind === "request") {
			const body = itipBody(calendar, "REQUEST");
			for (const to of mail.to) jobs.push({ to, run: () => send(to, `Invitation: ${title}`, String(event.description ?? "") || `You are invited to ${title}.`, "REQUEST", body) });
		}
		const cancelled = mail.kind === "cancel" ? mail.to : mail.cancel;
		if (cancelled.length) {
			const body = itipBody(previous ?? calendar, "CANCEL", cancelled);
			for (const to of cancelled) jobs.push({ to, run: () => send(to, `Cancelled: ${title}`, `${title} was cancelled.`, "CANCEL", body) });
		}
	}
	const failed: string[] = [];
	// A few at a time: a large guest list must not open a hundred sends at once.
	const results: PromiseSettledResult<unknown>[] = [];
	for (let start = 0; start < jobs.length; start += 5) results.push(...(await Promise.allSettled(jobs.slice(start, start + 5).map((job) => job.run()))));
	results.forEach((result, index) => {
		if (result.status !== "rejected") return;
		failed.push(jobs[index].to);
		console.warn("JMAP calendar scheduling mail failed:", result.reason instanceof Error ? result.reason.message : result.reason);
	});
	return failed;
}
