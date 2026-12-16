import { foldIcsLine } from "@/lib/calendar/ics";
import { parseProperty } from "@/lib/calendar/invite";
import type { Component, ContentLine } from "@/lib/dav/content-lines";

/**
 * Small helpers for editing an iCalendar or vCard component tree. An edit replaces only the lines of the properties it
 * changes; every other line is written back as it was read, so what another client stored is not lost.
 */

const quote = (value: string) => (/[;:,]/.test(value) ? `"${value.replace(/"/g, "")}"` : value.replace(/["\r\n]/g, ""));

/** A content line. `value` must already be escaped for its type; line breaks are refused by removing them. */
export function line(name: string, value: string, params: Record<string, string | undefined> = {}): ContentLine {
	const head = Object.entries(params).flatMap(([key, v]) => (v === undefined || v === "" ? [] : [`;${key}=${quote(v)}`])).join("");
	const raw = `${name}${head}:${value.replace(/[\u0000-\u0008\u000a-\u001f\u007f]/g, "")}`;
	return { ...parseProperty(raw)!, raw };
}

export const clone = (component: Component): Component => ({ name: component.name, props: [...component.props], children: component.children.map(clone) });

/** Replace every property named in `names` with `next`, at the place of the first one (else at the end). */
export function replaceProps(component: Component, names: string[], next: ContentLine[]): void {
	const at = component.props.findIndex((property) => names.includes(property.name));
	const rest = component.props.filter((property) => !names.includes(property.name));
	const index = at < 0 ? rest.length : Math.min(at, rest.length);
	rest.splice(index, 0, ...next);
	component.props = rest;
}

const serialize = (component: Component): string[] => [`BEGIN:${component.name}`, ...component.props.map((property) => property.raw), ...component.children.flatMap(serialize), `END:${component.name}`];

export const toText = (component: Component) => `${serialize(component).map(foldIcsLine).join("\r\n")}\r\n`;

/** Splits a TEXT value on a separator that is not escaped, and unescapes each part. */
export function splitText(value: string, separator: ";" | ","): string[] {
	const parts = [""];
	for (let i = 0; i < value.length; i++) {
		if (value[i] === "\\" && i + 1 < value.length) {
			const next = value[++i];
			parts[parts.length - 1] += next === "n" || next === "N" ? "\n" : next;
		} else if (value[i] === separator) parts.push("");
		else parts[parts.length - 1] += value[i];
	}
	return parts;
}
