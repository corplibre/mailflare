import { firstProp, type Component, type ContentLine } from "@/lib/dav/content-lines";
import { unescapeText } from "@/lib/calendar/invite";
import { escapeText } from "@/lib/dav/card-edit";
import { invalid, same } from "./common";
import { clone, line, replaceProps, splitText } from "./lines";

/**
 * vCard 3.0 / 4.0 <-> JSContact (RFC 9553). As with events, only the vCard properties behind a JSContact property that
 * changed are rewritten; photos, keys, extensions and anything else stay as they were.
 */

export type JsCard = Record<string, unknown>;
type Entry = Record<string, unknown>;

const text = (property: ContentLine) => unescapeText(property.value);
const types = (property: ContentLine) => (property.params.TYPE ?? "").toLowerCase().split(",").map((type) => type.replace(/"/g, "")).filter(Boolean);
const compact = (object: Entry): Entry => Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined && value !== "" && !(value && typeof value === "object" && !Object.keys(value).length)));
const flags = (names: string[]) => Object.fromEntries(names.map((name) => [name, true]));

const NAME_KINDS = ["surname", "given", "given2", "title", "generation"] as const;
const ADDRESS_KINDS = ["postOfficeBox", "apartment", "name", "locality", "region", "postcode", "country"] as const;
/** How a name part is read (ふりがな): the vCard extension Android (DAVx5) and Apple contacts use. */
const PHONETIC_PROPS = { surname: "X-PHONETIC-LAST-NAME", given: "X-PHONETIC-FIRST-NAME", given2: "X-PHONETIC-MIDDLE-NAME" } as const;
const PHONE_FEATURES: Record<string, string> = { cell: "mobile", mobile: "mobile", voice: "voice", fax: "fax", pager: "pager", text: "text", video: "video", textphone: "textphone" };

const contexts = (property: ContentLine) => {
	const found = types(property).flatMap((type) => (type === "home" ? ["private"] : type === "work" ? ["work"] : []));
	return found.length ? flags(found) : undefined;
};

/** Properties of one name, keyed `<prefix><n>`; groups (`item1.EMAIL`) are matched by the property name. */
const named = (card: Component, name: string) => card.props.filter((property) => baseName(property) === name);
const baseName = (property: ContentLine) => property.name.slice(property.name.indexOf(".") + 1);
const keyed = (card: Component, name: string, prefix: string, read: (property: ContentLine) => Entry | null): Record<string, Entry> =>
	Object.fromEntries(named(card, name).flatMap((property, i) => {
		const entry = read(property);
		return entry ? [[`${prefix}${i + 1}`, compact(entry)] as const] : [];
	}));

const label = (card: Component, property: ContentLine) => {
	const dot = property.name.indexOf(".");
	if (dot < 0) return undefined;
	const found = card.props.find((other) => other.name === `${property.name.slice(0, dot)}.X-ABLABEL`);
	return found ? text(found).replace(/^_\$!<(.*)>!\$_$/, "$1") : undefined;
};

function partialDate(value: string): Entry | null {
	const match = /^(\d{4}|--)-?(\d\d)-?(\d\d)/.exec(value.trim());
	if (!match) return null;
	const [, year, month, day] = match;
	return compact({ "@type": "PartialDate", year: year === "--" ? undefined : Number(year), month: Number(month), day: Number(day) });
}

export function readCard(card: Component): JsCard {
	const result: JsCard = { "@type": "Card", version: "1.0" };
	const set = (key: string, value: unknown) => {
		if (value === undefined || value === "" || (value && typeof value === "object" && !Object.keys(value).length)) return;
		result[key] = value;
	};
	set("uid", firstProp(card, "UID") && text(firstProp(card, "UID")!));
	const kind = (firstProp(card, "KIND") ?? firstProp(card, "X-ADDRESSBOOKSERVER-KIND"))?.value.toLowerCase();
	set("kind", kind);
	const n = named(card, "N")[0];
	const components = n ? splitText(n.value, ";").flatMap((value, i) => (NAME_KINDS[i] ? value.split(",").filter(Boolean).map((part) => ({ kind: NAME_KINDS[i], value: part })) : [])) : [];
	for (const [kind, property] of Object.entries(PHONETIC_PROPS)) {
		const found = named(card, property)[0];
		const phonetic = found ? text(found).trim() : "";
		if (!phonetic) continue;
		// A reading without its written part keeps an empty part to sit on, so saving the name does not lose it.
		const at = components.findIndex((component) => component.kind === kind);
		if (at < 0) components.push({ kind: kind as (typeof NAME_KINDS)[number], value: "", phonetic } as (typeof components)[number]);
		else components[at] = { ...components[at], phonetic } as (typeof components)[number];
	}
	const order = ["title", "given", "given2", "surname", "generation"];
	components.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
	const fn = named(card, "FN")[0];
	set("name", compact({ components: components.length ? components : undefined, isOrdered: components.length ? true : undefined, full: fn ? text(fn) : undefined }));
	set("nicknames", keyed(card, "NICKNAME", "n", (p) => ({ name: text(p) })));
	set("emails", keyed(card, "EMAIL", "e", (p) => ({ address: text(p), contexts: contexts(p), pref: types(p).includes("pref") || p.params.PREF === "1" ? 1 : undefined, label: label(card, p) })));
	set("phones", keyed(card, "TEL", "p", (p) => ({ number: text(p).replace(/^tel:/i, ""), contexts: contexts(p), features: flags([...new Set(types(p).flatMap((t) => PHONE_FEATURES[t] ?? []))]), label: label(card, p) })));
	set("addresses", keyed(card, "ADR", "a", (p) => {
		const parts = splitText(p.value, ";");
		return { components: parts.flatMap((value, i) => (value && ADDRESS_KINDS[i] ? [{ kind: ADDRESS_KINDS[i], value }] : [])), isOrdered: true, full: p.params.LABEL, contexts: contexts(p) };
	}));
	set("organizations", keyed(card, "ORG", "o", (p) => {
		const [name, ...units] = splitText(p.value, ";");
		return { name, units: units.filter(Boolean).map((unit) => ({ name: unit })) };
	}));
	set("titles", { ...keyed(card, "TITLE", "t", (p) => ({ name: text(p), kind: "title" })), ...keyed(card, "ROLE", "r", (p) => ({ name: text(p), kind: "role" })) });
	const birth = keyed(card, "BDAY", "an", (p) => {
		const date = partialDate(p.value);
		return date ? { kind: "birth", date } : null;
	});
	const wedding = keyed(card, "ANNIVERSARY", "aw", (p) => {
		const date = partialDate(p.value);
		return date ? { kind: "wedding", date } : null;
	});
	set("anniversaries", { ...birth, ...wedding });
	set("notes", keyed(card, "NOTE", "n", (p) => ({ note: text(p) })));
	set("onlineServices", keyed(card, "URL", "os", (p) => ({ uri: p.value.trim(), label: label(card, p) })));
	set("media", keyed(card, "PHOTO", "m", (p) => {
		const value = p.value.trim();
		if (/^(https?|data):/i.test(value)) return { kind: "photo", uri: value, mediaType: /^data:([^;,]+)/i.exec(value)?.[1] };
		if (!["b", "base64"].includes((p.params.ENCODING ?? "").toLowerCase())) return null;
		const type = `image/${(p.params.TYPE ?? "jpeg").toLowerCase().replace(/^image\//, "")}`;
		return { kind: "photo", uri: `data:${type};base64,${value}`, mediaType: type };
	}));
	const categories = named(card, "CATEGORIES").flatMap((p) => splitText(p.value, ",")).filter(Boolean);
	set("keywords", categories.length ? flags(categories) : undefined);
	const members = [...named(card, "MEMBER"), ...named(card, "X-ADDRESSBOOKSERVER-MEMBER")].map((p) => p.value.trim());
	set("members", members.length ? flags(members) : undefined);
	const rev = firstProp(card, "REV")?.value;
	set("updated", rev && /^\d{8}T\d{6}Z$/.test(rev) ? `${rev.slice(0, 4)}-${rev.slice(4, 6)}-${rev.slice(6, 11)}:${rev.slice(11, 13)}:${rev.slice(13)}` : undefined);
	return result;
}

// ---- writing ----

const isObject = (value: unknown): value is Entry => !!value && typeof value === "object" && !Array.isArray(value);

function str(value: unknown, property: string, max = 10_000): string {
	if (value === undefined || value === null) return "";
	if (typeof value !== "string" || value.length > max) throw invalid(property, "Not a string, or too long");
	return value;
}

/** The entries of a JSContact map, refusing members this server cannot store in a vCard. */
function items(value: unknown, property: string, allowed: string[]): [string, Entry][] {
	if (value === undefined || value === null) return [];
	if (!isObject(value) || Object.keys(value).length > 100) throw invalid(property, "Not a supported map");
	return Object.entries(value).map(([key, entry]) => {
		if (!isObject(entry)) throw invalid(property, "Not a supported entry");
		const unknown = Object.keys(entry).find((name) => name !== "@type" && entry[name] !== null && !allowed.includes(name));
		if (unknown) throw invalid(property, `${unknown} is not supported`);
		return [key, entry];
	});
}

const contextTypes = (value: unknown) => (isObject(value) ? Object.keys(value).flatMap((context) => (context === "private" ? ["HOME"] : context === "work" ? ["WORK"] : [])) : []);
const typeParam = (list: string[]) => ({ TYPE: list.length ? list.join(",") : undefined });

/**
 * Write the entries of one JSContact map as vCard lines. `names` are the vCard properties behind the map with the key
 * prefix readCard gives each. An entry that reads the same as before keeps its line (so every parameter and group it
 * has); a line readCard could not read is left alone.
 */
function writeMap(card: Component, names: [name: string, prefix: string][], current: unknown, next: Record<string, Entry> | undefined, make: (entry: Entry) => ContentLine): void {
	const previous = (current ?? {}) as Record<string, Entry>;
	const byKey = new Map<string, ContentLine>();
	for (const [name, prefix] of names) named(card, name).forEach((property, i) => {
		if (previous[`${prefix}${i + 1}`]) byKey.set(`${prefix}${i + 1}`, property);
	});
	const replaced = new Set(byKey.values());
	const written = Object.entries(next ?? {}).map(([key, entry]) => {
		const old = byKey.get(key);
		return old && same(previous[key], entry) ? old : make(entry);
	});
	const orphaned = new Set([...replaced].filter((property) => !written.includes(property) && property.name.includes(".")).map((property) => property.name.split(".")[0]));
	const at = card.props.findIndex((property) => replaced.has(property));
	const rest = card.props.filter((property) => !replaced.has(property) && !(property.name.endsWith(".X-ABLABEL") && orphaned.has(property.name.split(".")[0])));
	rest.splice(at < 0 ? rest.length : Math.min(at, rest.length), 0, ...written);
	card.props = rest;
}

function writeName(card: Component, name: unknown): void {
	if (name !== undefined && name !== null && !isObject(name)) throw invalid("name", "Not a name");
	const value = (name ?? {}) as Entry;
	const components = (Array.isArray(value.components) ? value.components : []) as { kind?: string; value?: string; phonetic?: string }[];
	const unknown = components.find((part) => part.kind !== "separator" && !(NAME_KINDS as readonly string[]).includes(part.kind ?? ""));
	if (unknown) throw invalid("name", `The name part ${unknown.kind} is not supported`);
	const part = (kind: string) => components.filter((c) => c.kind === kind).map((c) => escapeText(str(c.value, "name", 500))).filter(Boolean).join(",");
	replaceProps(card, ["N"], components.length ? [line("N", NAME_KINDS.map(part).join(";"))] : [line("N", ";;;;")]);
	// The readings are the ones the new name carries: a part sent without one has none any more.
	for (const [kind, property] of Object.entries(PHONETIC_PROPS)) {
		const phonetic = str(components.find((c) => c.kind === kind && c.phonetic)?.phonetic, "name", 500).trim();
		replaceProps(card, [property], phonetic ? [line(property, escapeText(phonetic))] : []);
	}
}

/** FN is mandatory: the full name, else the parts, else the organization or the first address. */
function fullName(next: JsCard): string {
	const name = next.name as Entry | undefined;
	if (typeof name?.full === "string" && name.full.trim()) return name.full.trim();
	const parts = ((name?.components ?? []) as { kind: string; value: string }[]).filter((c) => c.kind !== "separator").map((c) => c.value).filter(Boolean).join(" ").trim();
	const first = (map: unknown, key: string) => (isObject(map) ? String((Object.values(map)[0] as Entry | undefined)?.[key] ?? "") : "");
	return parts || first(next.organizations, "name") || first(next.emails, "address") || first(next.phones, "number") || "(no name)";
}

const dateText = (value: unknown) => {
	if (!isObject(value)) throw invalid("anniversaries", "Not a date");
	const two = (n: unknown) => String(n).padStart(2, "0");
	const { year, month, day } = value as { year?: number; month?: number; day?: number };
	if (!month || !day || month > 12 || day > 31) throw invalid("anniversaries", "A month and a day are needed");
	return year ? `${String(year).padStart(4, "0")}-${two(month)}-${two(day)}` : `--${two(month)}${two(day)}`;
};

const WRITABLE = ["kind", "name", "nicknames", "emails", "phones", "addresses", "organizations", "titles", "anniversaries", "notes", "onlineServices", "media", "keywords", "members"];
export const CARD_IGNORED = new Set(["@type", "version", "id", "addressBookIds", "uid", "updated", "created"]);

/** `card` is the parsed vCard now; a copy with `next` written into it. */
export function writeCard(card: Component, current: JsCard, next: JsCard): Component {
	const result = clone(card);
	const changed = new Set([...new Set([...Object.keys(current), ...Object.keys(next)])].filter((key) => !CARD_IGNORED.has(key) && !same(current[key], next[key])));
	for (const key of changed) if (!WRITABLE.includes(key)) throw invalid(key, "This property is not supported");
	const v4 = firstProp(result, "VERSION")?.value.trim() === "4.0";
	const map = (key: string) => next[key] as Record<string, Entry> | undefined;

	if (changed.has("kind")) replaceProps(result, ["KIND", "X-ADDRESSBOOKSERVER-KIND"], next.kind ? [line(v4 ? "KIND" : "X-ADDRESSBOOKSERVER-KIND", str(next.kind, "kind", 40).toLowerCase().replace(/[^a-z-]/g, ""))] : []);
	if (changed.has("name")) writeName(result, next.name);
	if (changed.has("nicknames")) {
		items(next.nicknames, "nicknames", ["name"]);
		writeMap(result, [["NICKNAME", "n"]], current.nicknames, map("nicknames"), (e) => line("NICKNAME", escapeText(str(e.name, "nicknames"))));
	}
	if (changed.has("emails")) {
		items(next.emails, "emails", ["address", "contexts", "pref", "label"]);
		writeMap(result, [["EMAIL", "e"]], current.emails, map("emails"), (e) => line("EMAIL", escapeText(str(e.address, "emails", 320)), typeParam([...contextTypes(e.contexts), ...(e.pref === 1 ? ["PREF"] : [])])));
	}
	if (changed.has("phones")) {
		items(next.phones, "phones", ["number", "contexts", "features", "label", "pref"]);
		writeMap(result, [["TEL", "p"]], current.phones, map("phones"), (e) => {
			const features = isObject(e.features) ? Object.keys(e.features).map((f) => (f === "mobile" ? "CELL" : f.toUpperCase().replace(/[^A-Z-]/g, ""))) : [];
			return line("TEL", escapeText(str(e.number, "phones", 100)), typeParam([...contextTypes(e.contexts), ...features]));
		});
	}
	if (changed.has("addresses")) {
		items(next.addresses, "addresses", ["components", "isOrdered", "full", "contexts", "defaultSeparator", "countryCode"]);
		writeMap(result, [["ADR", "a"]], current.addresses, map("addresses"), (e) => {
			const components = (Array.isArray(e.components) ? e.components : []) as { kind: string; value: string }[];
			// The seven fields of ADR; the finer street parts of JSContact go into the street field.
			const slot: Record<string, number> = { postOfficeBox: 0, apartment: 1, room: 1, floor: 1, building: 1, name: 2, number: 2, block: 2, direction: 2, landmark: 2, subdistrict: 2, district: 2, locality: 3, region: 4, postcode: 5, country: 6 };
			const fields: string[][] = [[], [], [], [], [], [], []];
			for (const component of components) {
				if (component.kind === "separator") continue;
				if (slot[component.kind] === undefined) throw invalid("addresses", `The address part ${component.kind} is not supported`);
				fields[slot[component.kind]].push(str(component.value, "addresses", 500));
			}
			if (!components.length && e.full) fields[2].push(str(e.full, "addresses", 1000));
			return line("ADR", fields.map((values) => escapeText(values.join(" "))).join(";"), typeParam(contextTypes(e.contexts)));
		});
	}
	if (changed.has("organizations")) {
		items(next.organizations, "organizations", ["name", "units"]);
		writeMap(result, [["ORG", "o"]], current.organizations, map("organizations"), (e) => line("ORG", [str(e.name, "organizations"), ...((e.units ?? []) as { name?: string }[]).map((u) => str(u.name, "organizations"))].map(escapeText).join(";")));
	}
	if (changed.has("titles")) {
		items(next.titles, "titles", ["name", "kind", "organizationId"]);
		writeMap(result, [["TITLE", "t"], ["ROLE", "r"]], current.titles, map("titles"), (e) => line(e.kind === "role" ? "ROLE" : "TITLE", escapeText(str(e.name, "titles"))));
	}
	if (changed.has("anniversaries")) {
		items(next.anniversaries, "anniversaries", ["kind", "date"]);
		writeMap(result, [["BDAY", "an"], ["ANNIVERSARY", "aw"]], current.anniversaries, map("anniversaries"), (e) => {
			if (e.kind !== "birth" && e.kind !== "wedding") throw invalid("anniversaries", "Only birthdays and wedding days are supported");
			return line(e.kind === "birth" ? "BDAY" : "ANNIVERSARY", dateText(e.date));
		});
	}
	if (changed.has("notes")) {
		items(next.notes, "notes", ["note"]);
		writeMap(result, [["NOTE", "n"]], current.notes, map("notes"), (e) => line("NOTE", escapeText(str(e.note, "notes"))));
	}
	if (changed.has("onlineServices")) {
		items(next.onlineServices, "onlineServices", ["uri", "label"]);
		writeMap(result, [["URL", "os"]], current.onlineServices, map("onlineServices"), (e) => line("URL", str(e.uri, "onlineServices", 2000).replace(/\s/g, "")));
	}
	if (changed.has("media")) {
		items(next.media, "media", ["kind", "uri", "mediaType", "pref", "label", "contexts"]);
		writeMap(result, [["PHOTO", "m"]], current.media, map("media"), (e) => {
			const uri = str(e.uri, "media", 700_000);
			if (e.kind !== "photo" || !/^(https:|data:image\/[a-z+]+;base64,)/i.test(uri)) throw invalid("media", "Only a photo given as a data: or https: link is supported");
			const data = /^data:image\/([a-z+]+);base64,(.*)$/i.exec(uri);
			return !v4 && data ? line("PHOTO", data[2], { ENCODING: "b", TYPE: data[1].toUpperCase() }) : line("PHOTO", uri, { VALUE: "URI" });
		});
	}
	if (changed.has("keywords")) replaceProps(result, ["CATEGORIES"], isObject(next.keywords) && Object.keys(next.keywords).length ? [line("CATEGORIES", Object.keys(next.keywords).map(escapeText).join(","))] : []);
	if (changed.has("members")) {
		const name = v4 ? "MEMBER" : "X-ADDRESSBOOKSERVER-MEMBER";
		replaceProps(result, ["MEMBER", "X-ADDRESSBOOKSERVER-MEMBER"], isObject(next.members) ? Object.keys(next.members).map((uid) => line(name, uid.replace(/\s/g, ""))) : []);
	}
	if (changed.has("name") || !firstProp(result, "FN")) replaceProps(result, ["FN"], [line("FN", escapeText(fullName(next)))]);
	replaceProps(result, ["REV"], [line("REV", new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, ""))]);
	return result;
}

export function newCard(uid: string): Component {
	return { name: "VCARD", props: [line("VERSION", "3.0"), line("UID", escapeText(uid))], children: [] };
}
