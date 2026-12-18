import { addressBookCollectionId, etagFromSeq, etagSeqs } from "@/lib/dav/changes";
import { liveCardNames, listCards, loadCardBodies, loadCardMetaByNames, MAX_CARDS, type Card, type CardMeta } from "@/lib/dav/card-store";
import { deleteCard, putCard } from "@/lib/dav/card-write";
import { readComponent } from "@/lib/dav/content-lines";
import { ensureSeeded } from "@/lib/dav/contact-seed";
import { getDb } from "@/db";
import { directoryBookEntries, directoryEntries, directoryState } from "@/db/schema";
import { asc, inArray } from "drizzle-orm";
import { COMPANY_BOOK, listDirectoryBooks, listExtraBooks } from "@/lib/dav/directory";
import { foldKana } from "@/lib/dav/kana";
import { JmapError, unsupportedFilter } from "../errors";
import type { JmapContext, JmapMethodHandler } from "../types";
import { applyPatch, checkWrite, collectionChanges, collectionSettings, collectionState, davContext, invalid, page, pick, requestedIds, requireDav, runSet, SetFail } from "./common";
import { CARD_IGNORED, newCard, readCard, writeCard, type JsCard } from "./contact-convert";
import { toText } from "./lines";

/** JMAP Contacts (RFC 9610) over the user's one CardDAV address book: its id is "default" and it cannot be added to or removed. */

export const BOOK_ID = "default";

/**
 * The company directory lives outside the user's address book and keeps no change log, so its revision is part of the
 * state: `<book state>:d<rev>`. The extra books this login sees add `:b<id>.<stamp>` each, so losing or gaining one
 * changes the state too. A tenant without either keeps the plain book state.
 */
async function directorySuffix(ctx: JmapContext): Promise<string> {
	const [state] = await getDb(ctx.env).select({ rev: directoryState.rev }).from(directoryState).limit(1);
	const extra = (await listExtraBooks(ctx.env, ctx.auth.email)).map((book) => `:b${book.extra}.${book.stamp}`);
	return `${state ? `:d${state.rev}` : ""}${extra.join("")}`;
}

const stateOf = async (ctx: JmapContext) => `${await collectionState(ctx, addressBookCollectionId(ctx.auth.userId))}${await directorySuffix(ctx)}`;

/**
 * The address book's part of a client's `sinceState`. A state from another directory revision cannot be brought up to
 * date from the change log, so the client has to fetch everything again.
 */
async function bookStateSince(ctx: JmapContext, since: string): Promise<string> {
	const [epoch, seq, ...rest] = since.split(":");
	const suffix = rest.map((part) => `:${part}`).join("");
	if (suffix !== (await directorySuffix(ctx))) throw new JmapError("cannotCalculateChanges");
	return `${epoch}:${seq}`;
}

/** The access check, and the same seeding step a CardDAV read does, so both see the same cards. */
async function enter(ctx: JmapContext, write = false): Promise<void> {
	await requireDav(ctx, "contacts", write);
	await ensureSeeded(ctx.env, ctx.auth.userId);
}

// ---- AddressBook ----

export const addressBookGet: JmapMethodHandler = async (ctx, args) => {
	await enter(ctx);
	const ids = requestedIds(args)?.map((id) => (id.startsWith("#") ? ctx.createdIds[id.slice(1)] ?? id : id)) ?? null;
	const settings = await collectionSettings(ctx, addressBookCollectionId(ctx.auth.userId));
	const book = {
		id: BOOK_ID,
		name: settings?.displayName || "Contacts",
		description: settings?.description ?? null,
		sortOrder: settings?.sortOrder ?? 0,
		isDefault: true,
		isSubscribed: true,
		shareWith: null,
		myRights: { mayRead: true, mayWrite: true, mayShare: false, mayDelete: false },
	};
	// The company directory (company-wide and per-department books, pushed from the ledger) is read-only.
	const directory = (await listDirectoryBooks(ctx.env, ctx.auth.email)).map((entry, index) => ({
		id: entry.name,
		name: entry.displayName,
		description: null,
		sortOrder: index + 1,
		isDefault: false,
		isSubscribed: true,
		shareWith: null,
		myRights: { mayRead: true, mayWrite: false, mayShare: false, mayDelete: false },
	}));
	const books = [book, ...directory];
	const list = (ids ? books.filter((entry) => ids.includes(entry.id)) : books).map((entry) => pick(entry, args.properties));
	return { accountId: ctx.accountId, state: await stateOf(ctx), list, notFound: (ids ?? []).filter((id) => !books.some((entry) => entry.id === id)) };
};

export const addressBookSet: JmapMethodHandler = async (ctx, args) => {
	await enter(ctx, true);
	const fixed = () => new SetFail("forbidden", "This server has one address book per user; it cannot be added to or removed");
	return runSet(ctx, args, () => stateOf(ctx), {
		create: async () => {
			throw fixed();
		},
		update: async (id) => {
			if (id !== BOOK_ID) throw new SetFail("notFound");
			throw new SetFail("forbidden", "The address book's settings cannot be changed on this server");
		},
		destroy: async (id) => {
			throw id === BOOK_ID ? fixed() : new SetFail("notFound");
		},
	});
};

export const addressBookChanges: JmapMethodHandler = async (ctx, args) => {
	await enter(ctx);
	await bookStateSince(ctx, String(args.sinceState ?? ""));
	return { accountId: ctx.accountId, oldState: String(args.sinceState ?? ""), newState: await stateOf(ctx), hasMoreChanges: false, created: [], updated: [], destroyed: [] };
};

// ---- ContactCard ----

const allCards = (ctx: JmapContext) => listCards(ctx.env, ctx.auth.userId, MAX_CARDS);

/** The cards behind some ids, with their bodies. Only this user's cards can be found. */
async function loadCards(ctx: JmapContext, ids: string[]): Promise<Card[]> {
	const live = await liveCardNames(ctx.env, ctx.auth.userId, ids);
	const names = [...live.values()].map((card) => card.name);
	const metas: CardMeta[] = [];
	for (let i = 0; i < names.length; i += 80) metas.push(...(await loadCardMetaByNames(ctx.env, ctx.auth.userId, names.slice(i, i + 80))));
	const cards: Card[] = [];
	for (let i = 0; i < metas.length; i += 80) cards.push(...(await loadCardBodies(ctx.env, ctx.auth.userId, metas.slice(i, i + 80))));
	return cards;
}

/** A stored card's reading, family name first (五十音 order); "" when it has none. */
function storedReading(card: Card): string {
	const name = parsedCard(card)?.object.name as { components?: { kind: string; phonetic?: string }[] } | undefined;
	const read = (kind: string) => name?.components?.find((part) => part.kind === kind)?.phonetic ?? "";
	return [read("surname"), read("given2"), read("given")].filter(Boolean).join(" ");
}

function parsedCard(card: Card) {
	const component = readComponent(card.body, "VCARD");
	return component && { component, object: readCard(component) };
}

/** Directory cards are addressed as `d-<ledger id>`, an extra book's as `b-<book>_<id>`, so neither collides with a stored card's id. */
const DIRECTORY_ID = "d-";
const EXTRA_ID = "b-";
const isShared = (id: string) => id.startsWith(DIRECTORY_ID) || id.startsWith(EXTRA_ID);
type DirectoryCard = CardMeta & { body: string; books: string[]; reading: string };

const asCard = (row: { id: string; name: string; reading: string; email: string; size: number; updatedAt: Date; body: string }, id: string, books: string[]): DirectoryCard => ({
	id,
	name: `${row.id}.vcf`,
	uid: row.id,
	fn: row.name,
	reading: row.reading,
	emails: row.email ? [row.email.toLowerCase()] : [],
	version: "3.0" as const,
	size: row.size,
	updatedAt: row.updatedAt,
	body: row.body,
	books,
});

/** The read-only cards this login sees (all of them, or those among `ids`). */
async function directoryCards(ctx: JmapContext, ids?: string[]): Promise<DirectoryCard[]> {
	const books = await listDirectoryBooks(ctx.env, ctx.auth.email);
	if (!books.length) return [];
	const db = getDb(ctx.env);
	const out: DirectoryCard[] = [];

	const raw = ids?.filter((id) => id.startsWith(DIRECTORY_ID)).map((id) => id.slice(DIRECTORY_ID.length));
	if (books.some((book) => book.name === COMPANY_BOOK) && (!ids || raw?.length)) {
		// Picked out here, not in the query: D1 takes at most 100 bound values a statement.
		const asked = raw && new Set(raw);
		const rows = (await db.select().from(directoryEntries).orderBy(asc(directoryEntries.name))).filter((row) => !asked || asked.has(row.id));
		const byDepartment = new Map(books.filter((book) => book.departmentId).map((book) => [book.departmentId, book.name]));
		out.push(...rows.map((row) => asCard(row, `${DIRECTORY_ID}${row.id}`, [COMPANY_BOOK, ...(row.departmentId && byDepartment.has(row.departmentId) ? [byDepartment.get(row.departmentId) as string] : [])])));
	}

	// Only the books listed for this login are read, whatever the ids ask for.
	const visible = new Map(books.flatMap((book) => (book.extra && !book.empty ? [[book.extra, book.name] as const] : [])));
	const wanted = ids
		?.filter((id) => id.startsWith(EXTRA_ID) && id.includes("_"))
		.map((id) => ({ book: id.slice(EXTRA_ID.length, id.indexOf("_")), entry: id.slice(id.indexOf("_") + 1) }))
		.filter((pair) => visible.has(pair.book));
	if (visible.size && (!wanted || wanted.length)) {
		const asked = wanted && new Set(wanted.map((pair) => `${pair.book}_${pair.entry}`));
		const rows = (await db.select().from(directoryBookEntries).where(inArray(directoryBookEntries.bookId, [...visible.keys()])).orderBy(asc(directoryBookEntries.name))).filter((row) => !asked || asked.has(`${row.bookId}_${row.id}`));
		out.push(...rows.map((row) => asCard(row, `${EXTRA_ID}${row.bookId}_${row.id}`, [visible.get(row.bookId) as string])));
	}
	return out;
}

const cardObject = (card: Card, object: JsCard): JsCard => ({ ...object, id: card.id, uid: card.uid, addressBookIds: { [BOOK_ID]: true } });

export const contactCardGet: JmapMethodHandler = async (ctx, args) => {
	await enter(ctx);
	let ids = requestedIds(args);
	if (ids === null) {
		const all = await allCards(ctx);
		if (all.length > 200) throw new JmapError("requestTooLarge", "Ask for cards by id");
		ids = all.map((card) => card.id);
	}
	const byId = new Map((await loadCards(ctx, ids.filter((id) => !isShared(id)))).map((card) => [card.id, card]));
	const directory = new Map((await directoryCards(ctx, ids)).map((card) => [card.id, card]));
	const list: JsCard[] = [];
	for (const id of ids) {
		const card = byId.get(id);
		const parsed = card && parsedCard(card);
		if (card && parsed) list.push(pick(cardObject(card, parsed.object), args.properties));
		const entry = directory.get(id);
		const component = entry && readComponent(entry.body, "VCARD");
		if (entry && component) list.push(pick({ ...readCard(component), id: entry.id, uid: entry.uid, addressBookIds: Object.fromEntries(entry.books.map((book) => [book, true])) }, args.properties));
	}
	const found = new Set(list.map((card) => card.id));
	return { accountId: ctx.accountId, state: await stateOf(ctx), list, notFound: ids.filter((id) => !found.has(id)) };
};

type Condition = Record<string, unknown>;

type Candidate = CardMeta & { body?: string; books?: string[]; reading?: string };

const readingMatches = (card: Candidate, wanted: string) => !!card.reading && !!foldKana(wanted) && foldKana(card.reading).includes(foldKana(wanted));
/** What a card is ordered by: its reading when it has one (五十音 order), else its name. */
const sortKey = (card: Candidate) => foldKana(card.reading || card.fn);

function matcher(filter: unknown, depth = 0): { needsBody: boolean; test: (card: Candidate) => boolean } {
	if (filter === null || filter === undefined) return { needsBody: false, test: () => true };
	if (typeof filter !== "object" || depth > 5) throw unsupportedFilter("filter");
	const node = filter as Condition;
	if ("operator" in node) {
		const children = ((node.conditions ?? []) as unknown[]).map((child) => matcher(child, depth + 1));
		const needsBody = children.some((child) => child.needsBody);
		if (node.operator === "AND") return { needsBody, test: (c) => children.every((child) => child.test(c)) };
		if (node.operator === "OR") return { needsBody, test: (c) => children.some((child) => child.test(c)) };
		if (node.operator === "NOT") return { needsBody, test: (c) => !children.some((child) => child.test(c)) };
		throw unsupportedFilter(String(node.operator));
	}
	let needsBody = false;
	const tests = Object.entries(node).map(([key, value]): ((card: Candidate) => boolean) => {
		const wanted = String(value).toLowerCase();
		if (key === "inAddressBook") return (c) => (c.books ?? [BOOK_ID]).includes(String(value));
		if (key === "uid") return (c) => c.uid === value;
		if (key === "email") return (c) => c.emails.some((email) => email.includes(wanted));
		if (key === "name") needsBody = true;
		if (key === "name") return (c) => c.fn.toLowerCase().includes(wanted) || readingMatches(c, wanted);
		if (key === "text") {
			needsBody = true;
			// The values of the card's lines, unfolded; property names are not searched.
			return (c) => c.fn.toLowerCase().includes(wanted) || readingMatches(c, wanted) || (c.body ?? "").replace(/\r?\n[ \t]/g, "").split(/\r?\n/).some((row) => !/^(BEGIN|END|VERSION|UID|PHOTO|REV|PRODID)\b/i.test(row) && row.slice(row.indexOf(":") + 1).toLowerCase().includes(wanted));
		}
		throw unsupportedFilter(key);
	});
	return { needsBody, test: (c) => tests.every((test) => test(c)) };
}

export const contactCardQuery: JmapMethodHandler = async (ctx, args) => {
	await enter(ctx);
	if (args.anchor !== undefined && args.anchor !== null) throw new JmapError("invalidArguments", "anchor is not supported");
	const sort = (args.sort ?? []) as Array<{ property: string; isAscending?: boolean }>;
	if (sort.some((item) => !["name", "name/given", "name/surname"].includes(item.property))) throw new JmapError("unsupportedSort");
	const match = matcher(args.filter);
	let cards: Candidate[] = await allCards(ctx);
	// A reading is in the card's body, so ordering by it needs the bodies too.
	if (match.needsBody || sort.length) {
		const loaded: Card[] = [];
		for (let i = 0; i < cards.length; i += 80) loaded.push(...(await loadCardBodies(ctx.env, ctx.auth.userId, cards.slice(i, i + 80))));
		cards = loaded.map((card) => ({ ...card, reading: storedReading(card) }));
	}
	cards = [...cards, ...(await directoryCards(ctx))];
	const direction = sort[0]?.isAscending === false ? -1 : 1;
	const ids = cards.filter(match.test).sort((a, b) => direction * sortKey(a).localeCompare(sortKey(b), "ja") || a.id.localeCompare(b.id)).map((card) => card.id);
	return page(ctx, args, ids, await stateOf(ctx));
};

export const contactCardChanges: JmapMethodHandler = async (ctx, args) => {
	await enter(ctx);
	const since = String(args.sinceState ?? "");
	const bookSince = await bookStateSince(ctx, since);
	const result = await collectionChanges(ctx, addressBookCollectionId(ctx.auth.userId), { ...args, sinceState: bookSince }, async (ids) => new Set((await liveCardNames(ctx.env, ctx.auth.userId, ids)).keys()));
	return { ...result, oldState: since, newState: `${result.newState}${since.slice(bookSince.length)}` };
};

async function etagOf(ctx: JmapContext, card: Card): Promise<string> {
	const seqs = await etagSeqs(ctx.env, addressBookCollectionId(ctx.auth.userId), [card.id]);
	return etagFromSeq(seqs.get(card.id), card.updatedAt);
}

async function save(ctx: JmapContext, name: string, body: string, condition: Record<string, string>): Promise<void> {
	const request = new Request(`${ctx.origin}/dav/`, { method: "PUT", headers: { "Content-Type": "text/vcard; charset=utf-8", ...condition }, body });
	await checkWrite(await putCard(davContext(ctx), name, request));
}

const onDefault = (value: unknown) => {
	if (value === undefined) return;
	const ids = value && typeof value === "object" ? Object.entries(value as Record<string, boolean>).filter(([, on]) => on).map(([id]) => id) : [];
	if (ids.length !== 1 || ids[0] !== BOOK_ID) throw invalid("addressBookIds", "There is one address book");
};

export const contactCardSet: JmapMethodHandler = async (ctx, args) => {
	await enter(ctx, true);
	const load = async (id: string) => {
		const [card] = await loadCards(ctx, [id]);
		if (!card) throw new SetFail("notFound");
		const parsed = parsedCard(card);
		if (!parsed) throw new SetFail("serverFail", "The stored card cannot be read");
		return { card, ...parsed };
	};
	return runSet(ctx, args, () => stateOf(ctx), {
		create: async (value) => {
			const { addressBookIds, uid: givenUid, id: _id, ...rest } = value;
			onDefault(addressBookIds);
			const uid = typeof givenUid === "string" && givenUid ? givenUid : `urn:uuid:${crypto.randomUUID()}`;
			const empty = newCard(uid);
			const name = `${crypto.randomUUID()}.vcf`;
			await save(ctx, name, toText(writeCard(empty, {}, rest)), { "If-None-Match": "*" });
			const [meta] = await loadCardMetaByNames(ctx.env, ctx.auth.userId, [name]);
			const [card] = await loadCards(ctx, [meta.id]);
			return cardObject(card, parsedCard(card)!.object) as JsCard & { id: string };
		},
		update: async (id, patch) => {
			const { card, component, object } = await load(id);
			const condition = { "If-Match": await etagOf(ctx, card) };
			const before = cardObject(card, object);
			const after = applyPatch(before, patch);
			onDefault(after.addressBookIds);
			if (after.uid !== card.uid) throw invalid("uid", "The uid cannot change");
			for (const key of CARD_IGNORED) if (key !== "uid") delete after[key];
			await save(ctx, card.name, toText(writeCard(component, object, after)), condition);
		},
		destroy: async (id) => {
			const { card } = await load(id);
			const request = new Request(`${ctx.origin}/dav/`, { method: "DELETE", headers: { "If-Match": await etagOf(ctx, card) } });
			await checkWrite(await deleteCard(davContext(ctx), card.name, request));
		},
	});
};
