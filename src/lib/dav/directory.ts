import { and, eq, inArray, sql } from "drizzle-orm";
import { getDb } from "@/db";
import { directoryDepartments, directoryEntries, directoryState } from "@/db/schema";
import { sendDirectoryPush } from "@/lib/rex/directory-push";
import { directoryCard, type DirectoryPerson } from "./directory-card";

/**
 * The company directory as read-only CardDAV address books, a projection of an outside ledger (the source of truth).
 * A push replaces everything; nobody edits the rows; the books accept no writes. There is one book of the whole
 * company (`directory`) and one per department (`directory-<department id>`). Every user of the tenant sees every book
 * (the tenant's own database holds the rows, so another tenant's directory is out of reach by construction).
 */
export const COMPANY_BOOK = "directory";
export const DEPARTMENT_PREFIX = "directory-";
const ID_PATTERN = /^[A-Za-z0-9._~-]{1,100}$/;
const MAX_ENTRIES = 5000;
const MAX_DEPARTMENTS = 500;
const CHUNK = 10;
const ROWS_PER_INSERT = 7;

export type DirectoryPush = {
	rev: number;
	organization?: string;
	departments?: { id: string; name: string }[];
	entries: { id: string; name: string; reading?: string; extension?: string; departmentId?: string; phone?: string; email?: string; kind?: string }[];
};

export class DirectoryPushError extends Error {
	constructor(readonly status: number, message: string) {
		super(message);
	}
}

const text = (value: unknown, max: number) => (typeof value === "string" ? value.trim().slice(0, max) : "");

async function sha256(value: string): Promise<string> {
	return [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Check a push body and return it in normal form, or throw a 400 with the first problem. */
export function parseDirectoryPush(raw: unknown): Required<Omit<DirectoryPush, "entries" | "departments">> & { departments: { id: string; name: string }[]; entries: Required<DirectoryPush["entries"][number]>[] } {
	if (!raw || typeof raw !== "object") throw new DirectoryPushError(400, "Invalid request");
	const body = raw as Record<string, unknown>;
	if (!Number.isSafeInteger(body.rev) || (body.rev as number) < 0) throw new DirectoryPushError(400, "rev must be a non-negative integer");
	if (!Array.isArray(body.entries) || body.entries.length > MAX_ENTRIES) throw new DirectoryPushError(400, `entries must be a list of at most ${MAX_ENTRIES}`);
	const departmentsRaw = body.departments === undefined ? [] : body.departments;
	if (!Array.isArray(departmentsRaw) || departmentsRaw.length > MAX_DEPARTMENTS) throw new DirectoryPushError(400, `departments must be a list of at most ${MAX_DEPARTMENTS}`);
	const departments: { id: string; name: string }[] = [];
	const departmentIds = new Set<string>();
	for (const item of departmentsRaw as Record<string, unknown>[]) {
		const id = text(item?.id, 100);
		const name = text(item?.name, 100);
		if (!ID_PATTERN.test(id) || !name) throw new DirectoryPushError(400, "Each department needs an id (letters, digits, . _ ~ -) and a name");
		if (departmentIds.has(id)) throw new DirectoryPushError(400, `Duplicate department id ${id}`);
		departmentIds.add(id);
		departments.push({ id, name });
	}
	const seen = new Set<string>();
	const entries = (body.entries as Record<string, unknown>[]).map((item) => {
		const id = text(item?.id, 100);
		const name = text(item?.name, 150);
		if (!ID_PATTERN.test(id) || !name) throw new DirectoryPushError(400, "Each entry needs an id (letters, digits, . _ ~ -) and a name");
		if (seen.has(id)) throw new DirectoryPushError(400, `Duplicate entry id ${id}`);
		seen.add(id);
		const departmentId = text(item.departmentId, 100);
		// A person whose department the ledger did not list is in the company book only, not in a book that does not exist.
		return { id, name, reading: text(item.reading, 190), extension: text(item.extension, 32), departmentId: departmentIds.has(departmentId) ? departmentId : "", phone: text(item.phone, 40), email: text(item.email, 190), kind: text(item.kind, 32) || "person" };
	});
	return { rev: body.rev as number, organization: text(body.organization, 100), departments, entries };
}

/**
 * Replace the projection with the pushed snapshot. A push older than the one held is ignored (`applied: false`);
 * the same revision applies again, so a retry after a lost answer is harmless. An entry whose card did not change
 * keeps its row (and so its ETag), a person missing from the push is deleted.
 */
export async function applyDirectoryPush(env: CloudflareEnv, raw: unknown): Promise<{ applied: boolean; rev: number; entries: number; departments: number }> {
	const push = parseDirectoryPush(raw);
	const db = getDb(env);
	const [state] = await db.select().from(directoryState).where(eq(directoryState.id, "main")).limit(1);
	if (state && push.rev < state.rev) return { applied: false, rev: state.rev, entries: 0, departments: 0 };
	const names = new Map(push.departments.map((department) => [department.id, department.name]));
	const now = new Date();
	const rows = await Promise.all(
		push.entries.map(async (entry) => {
			const body = directoryCard({ id: entry.id, name: entry.name, reading: entry.reading, extension: entry.extension, departmentName: names.get(entry.departmentId), phone: entry.phone, email: entry.email, kind: entry.kind } satisfies DirectoryPerson, push.organization);
			return { id: entry.id, name: entry.name, reading: entry.reading, extension: entry.extension, departmentId: entry.departmentId, phone: entry.phone, email: entry.email, kind: entry.kind, body, etag: `"${(await sha256(body)).slice(0, 32)}"`, size: new TextEncoder().encode(body).byteLength };
		}),
	);
	const current = new Map((await db.select({ id: directoryEntries.id, etag: directoryEntries.etag }).from(directoryEntries)).map((row) => [row.id, row.etag]));
	const changed = rows.filter((row) => current.get(row.id) !== row.etag);
	const keep = rows.map((row) => row.id);
	// Changed people are updated one by one (few change at a time); new ones go in as multi-row inserts (12 bound values a row, and D1 allows 100 a statement).
	for (const row of changed.filter((candidate) => current.has(candidate.id))) await db.update(directoryEntries).set({ ...row, updatedAt: now }).where(eq(directoryEntries.id, row.id));
	const added = changed.filter((candidate) => !current.has(candidate.id));
	for (let index = 0; index < added.length; index += ROWS_PER_INSERT) await db.insert(directoryEntries).values(added.slice(index, index + ROWS_PER_INSERT).map((row) => ({ ...row, updatedAt: now })));
	const gone = [...current.keys()].filter((id) => !keep.includes(id));
	for (let index = 0; index < gone.length; index += 50) await db.delete(directoryEntries).where(inArray(directoryEntries.id, gone.slice(index, index + 50)));
	await db.delete(directoryDepartments);
	for (let index = 0; index < push.departments.length; index += CHUNK) {
		await db.insert(directoryDepartments).values(push.departments.slice(index, index + CHUNK).map((department) => ({ ...department, updatedAt: now })));
	}
	if (state) await db.update(directoryState).set({ rev: push.rev, updatedAt: now }).where(eq(directoryState.id, "main"));
	else await db.insert(directoryState).values({ id: "main", rev: push.rev, updatedAt: now });
	// Only a newer revision is announced (a retry of the same one changes no client's state). The directory is stored
	// either way; a push that fails leaves the devices to their periodic sync.
	if (!state || push.rev > state.rev) await sendDirectoryPush(env, push.rev).catch((error) => console.warn("Directory push failed", error));
	return { applied: true, rev: push.rev, entries: rows.length, departments: push.departments.length };
}

export type DirectoryBook = { name: string; displayName: string; /** "" for the whole company. */ departmentId: string };

/** The books of this tenant: the company book first (when there is anything in the directory), then one per department with someone in it. */
export async function listDirectoryBooks(env: CloudflareEnv): Promise<DirectoryBook[]> {
	const db = getDb(env);
	const total = await db.select({ n: sql<number>`count(*)` }).from(directoryEntries);
	if (!Number(total[0]?.n ?? 0)) return [];
	const departments = await db.select({ id: directoryDepartments.id, name: directoryDepartments.name }).from(directoryDepartments);
	const used = new Set((await db.selectDistinct({ id: directoryEntries.departmentId }).from(directoryEntries)).map((row) => row.id));
	return [
		{ name: COMPANY_BOOK, displayName: "全社の電話帳", departmentId: "" },
		...departments.filter((department) => used.has(department.id)).sort((a, b) => a.name.localeCompare(b.name, "ja")).map((department) => ({ name: `${DEPARTMENT_PREFIX}${department.id}`, displayName: `${department.name}の電話帳`, departmentId: department.id })),
	];
}

export async function findDirectoryBook(env: CloudflareEnv, name: string): Promise<DirectoryBook | null> {
	if (name !== COMPANY_BOOK && !name.startsWith(DEPARTMENT_PREFIX)) return null;
	return (await listDirectoryBooks(env)).find((book) => book.name === name) ?? null;
}

export type DirectoryMember = { name: string; etag: string; updatedAt: Date; size: number; body: string };

/** The cards of a book. A department book holds that department's people; the company book holds everyone. */
export async function listDirectoryMembers(env: CloudflareEnv, book: DirectoryBook, names?: string[]): Promise<DirectoryMember[]> {
	const db = getDb(env);
	const where = and(book.departmentId ? eq(directoryEntries.departmentId, book.departmentId) : undefined, names ? inArray(directoryEntries.id, names.map((name) => name.replace(/\.vcf$/, ""))) : undefined);
	const rows = await db.select({ id: directoryEntries.id, etag: directoryEntries.etag, updatedAt: directoryEntries.updatedAt, size: directoryEntries.size, body: directoryEntries.body }).from(directoryEntries).where(where);
	return rows.map((row) => ({ name: `${row.id}.vcf`, etag: row.etag, updatedAt: row.updatedAt, size: row.size, body: row.body }));
}

/** The book's CTag: it changes exactly when a card is added, removed or changed. */
export async function directoryCtag(members: DirectoryMember[], book: DirectoryBook): Promise<string> {
	return `dir-${(await sha256(`${book.name}\n${members.map((member) => `${member.name}${member.etag}`).sort().join("\n")}`)).slice(0, 24)}`;
}

