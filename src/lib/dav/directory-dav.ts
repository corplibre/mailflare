import { memberProperties, type DavContext, type Member } from "./collections";
import { BASE_HEADERS, collection, el, etagListed, href, NS, precondition, readXmlBody, selectProps, text, wantedProps, XML_HEADERS, type Property } from "./common";
import { directoryCtag, findDirectoryBook, listDirectoryBooks, listDirectoryMembers, type DirectoryBook, type DirectoryMember } from "./directory";
import type { DavElement } from "./xml";
import { escapeXml, multistatus, type DavResponse } from "./xml-writer";

/**
 * The directory books as WebDAV resources under `/dav/addressbooks/<user>/<book>/`. Read-only: only PROPFIND, REPORT
 * (multiget and an unfiltered query), GET and HEAD are served. There is no sync-collection report: clients compare the
 * CTag and the ETags, which is what a book of a few thousand small cards needs.
 */
const MEMBER_NAME = /^[A-Za-z0-9._~-]{1,104}\.vcf$/;
const PRIVILEGES = ["read", "read-current-user-privilege-set"];

export type DirectoryTarget = { book: string; member?: string };

/** `/dav/addressbooks/<userId>/directory…/` or one of its cards; null for any other path. */
export function locateDirectory(pathname: string, userId: string): DirectoryTarget | null {
	let segments: string[];
	try {
		segments = pathname.split("/").filter(Boolean).map(decodeURIComponent);
	} catch {
		return null;
	}
	if (segments[0] !== "dav" || segments[1] !== "addressbooks" || segments[2] !== userId || (segments.length !== 4 && segments.length !== 5)) return null;
	if (segments[3] !== "directory" && !segments[3].startsWith("directory-") && !segments[3].startsWith("book-")) return null;
	return { book: segments[3], member: segments[4] };
}

const bookPath = (ctx: DavContext, book: string) => `/dav/addressbooks/${ctx.userId}/${book}/`;
const asMember = (member: DirectoryMember): Member => ({ name: member.name, etag: member.etag, lastModified: member.updatedAt, contentType: "text/vcard; charset=utf-8", size: member.size, body: () => member.body });

function bookProperties(ctx: DavContext, book: DirectoryBook, members: () => Promise<DirectoryMember[]>): Property[] {
	const principal = `/dav/principals/${ctx.userId}/`;
	const ctag = async () => escapeXml(await directoryCtag(await members(), book));
	return [
		{ ns: NS.dav, name: "resourcetype", value: () => collection(el(NS.carddav, "addressbook")) },
		{ ns: NS.dav, name: "displayname", value: () => el(NS.dav, "displayname", escapeXml(book.displayName)) },
		{ ns: NS.dav, name: "owner", value: () => el(NS.dav, "owner", href(principal)) },
		{ ns: NS.dav, name: "current-user-principal", value: () => el(NS.dav, "current-user-principal", href(principal)) },
		{ ns: NS.dav, name: "current-user-privilege-set", value: () => el(NS.dav, "current-user-privilege-set", PRIVILEGES.map((name) => `<D:privilege><D:${name}/></D:privilege>`).join("")) },
		{ ns: NS.dav, name: "supported-report-set", value: () => el(NS.dav, "supported-report-set", [`<CR:addressbook-multiget/>`, `<CR:addressbook-query/>`].map((report) => `<D:supported-report><D:report>${report}</D:report></D:supported-report>`).join("")) },
		{ ns: NS.cs, name: "getctag", value: async () => el(NS.cs, "getctag", await ctag()) },
		{ ns: NS.carddav, name: "supported-address-data", value: () => el(NS.carddav, "supported-address-data", `<CR:address-data-type content-type="text/vcard" version="3.0"/>`) },
		{ ns: NS.carddav, name: "addressbook-description", value: () => el(NS.carddav, "addressbook-description", escapeXml(book.departmentId || book.extra ? `${book.displayName}（読み取り専用）` : "会社の電話帳（読み取り専用）")) },
	];
}

const memberResponse = (ctx: DavContext, book: string, member: DirectoryMember, wanted: DavElement | undefined) => selectProps(wanted, { href: bookPath(ctx, book) + member.name, props: memberProperties("addressbooks", asMember(member)) });

/** The books as extra children of the address book home (PROPFIND Depth 1), none when the tenant has no directory. */
export async function directoryHomeResponses(ctx: DavContext, wanted: DavElement | undefined): Promise<DavResponse[]> {
	const out: DavResponse[] = [];
	for (const book of await listDirectoryBooks(ctx.env, ctx.email)) {
		const cached: { value?: Promise<DirectoryMember[]> } = {};
		const members = () => (cached.value ??= listDirectoryMembers(ctx.env, book));
		out.push(await selectProps(wanted, { href: bookPath(ctx, book.name), props: bookProperties(ctx, book, members) }));
	}
	return out;
}

const readOnly = () => text(403, "The company directory is read-only", { Allow: "OPTIONS, PROPFIND, REPORT, GET, HEAD" });

/** PROPFIND, REPORT, GET and HEAD of a directory book or card; every write is a 403. */
export async function handleDirectory(request: Request, ctx: DavContext, target: DirectoryTarget): Promise<Response> {
	const book = await findDirectoryBook(ctx.env, target.book, ctx.email);
	if (!book) return text(404, "Not found");
	if (target.member !== undefined && !MEMBER_NAME.test(target.member)) return text(400, "Invalid resource name");
	const method = request.method;
	if (!["PROPFIND", "REPORT", "GET", "HEAD"].includes(method)) return readOnly();
	const cached: { value?: Promise<DirectoryMember[]> } = {};
	const members = () => (cached.value ??= listDirectoryMembers(ctx.env, book));

	if (method === "GET" || method === "HEAD") {
		if (target.member === undefined) return text(405, "Method not allowed", { Allow: "OPTIONS, PROPFIND, REPORT" });
		const [member] = await listDirectoryMembers(ctx.env, book, [target.member]);
		if (!member) return text(404, "Not found");
		const headers = { ...BASE_HEADERS, ETag: member.etag, "Last-Modified": member.updatedAt.toUTCString() };
		const ifNoneMatch = request.headers.get("If-None-Match");
		if (ifNoneMatch && etagListed(ifNoneMatch, member.etag)) return new Response(null, { status: 304, headers });
		return new Response(method === "HEAD" ? null : member.body, { status: 200, headers: { ...headers, "Content-Type": "text/vcard; charset=utf-8", "Content-Length": String(member.size) } });
	}

	if (method === "REPORT") {
		if (target.member !== undefined) return text(405, "Method not allowed", { Allow: "OPTIONS, PROPFIND, GET, HEAD" });
		const root = await readXmlBody(request);
		if (root instanceof Response) return root;
		if (!root) return text(400, "A REPORT needs a request body");
		const wanted = wantedProps(root);
		if (root.ns === NS.carddav && root.name === "addressbook-multiget") {
			const names: string[] = [];
			for (const child of root.children.filter((c) => c.ns === NS.dav && c.name === "href")) {
				const last = decodeURIComponentSafe(child.text.trim().split("/").filter(Boolean).pop() ?? "");
				names.push(MEMBER_NAME.test(last) ? last : "");
			}
			if (names.length > 500) return precondition(403, "number-of-matches-within-limits");
			const found = new Map((await listDirectoryMembers(ctx.env, book, names.filter(Boolean))).map((member) => [member.name, member]));
			const responses: DavResponse[] = [];
			for (const [index, raw] of root.children.filter((c) => c.ns === NS.dav && c.name === "href").entries()) {
				const member = found.get(names[index]);
				responses.push(member ? await memberResponse(ctx, target.book, member, wanted) : { href: raw.text.trim(), status: 404 });
			}
			return new Response(multistatus(responses), { status: 207, headers: XML_HEADERS });
		}
		if (root.ns === NS.carddav && root.name === "addressbook-query") {
			// Only the unfiltered query is served (every card): a filter would need to be applied, and clients sync with multiget.
			if (root.children.some((child) => child.ns === NS.carddav && child.name === "filter" && child.children.length)) return precondition(403, "supported-filter", "CR");
			const all = await members();
			return new Response(multistatus(await Promise.all(all.map((member) => memberResponse(ctx, target.book, member, wanted)))), { status: 207, headers: XML_HEADERS });
		}
		return precondition(403, "supported-report");
	}

	// PROPFIND
	const depth = request.headers.get("Depth")?.trim().toLowerCase();
	if (depth === undefined || depth === "infinity") return precondition(403, "propfind-finite-depth");
	if (depth !== "0" && depth !== "1") return text(400, "Invalid Depth header");
	const parsed = await readXmlBody(request);
	if (parsed instanceof Response) return parsed;
	if (parsed && (parsed.ns !== NS.dav || parsed.name !== "propfind")) return text(400, "Not a PROPFIND request");
	const wanted = parsed ? wantedProps(parsed) : undefined;
	if (target.member !== undefined) {
		const [member] = await listDirectoryMembers(ctx.env, book, [target.member]);
		if (!member) return text(404, "Not found");
		return new Response(multistatus([await memberResponse(ctx, target.book, member, wanted)]), { status: 207, headers: XML_HEADERS });
	}
	const responses = [await selectProps(wanted, { href: bookPath(ctx, target.book), props: bookProperties(ctx, book, members) })];
	if (depth === "1") for (const member of await members()) responses.push(await memberResponse(ctx, target.book, member, wanted));
	return new Response(multistatus(responses), { status: 207, headers: XML_HEADERS });
}

function decodeURIComponentSafe(value: string): string {
	try {
		return decodeURIComponent(value);
	} catch {
		return "";
	}
}
