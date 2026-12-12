import type { MailboxRef, SystemRole } from "./types";

/**
 * JMAP Mailbox ids encode Mailflare's model: a top-level Mailbox per Mailflare
 * mailbox (all its mail), system children keyed by status, and one child per
 * user folder. Ids are stable strings so clients can cache them.
 *
 * RFC 8620 §1.2 allows only A-Z a-z 0-9 "-" "_" in an Id. Mailflare's own ids are `<prefix>_<nanoid>` with
 * a fixed-length nanoid, so a composite id stays unambiguous when the mailbox id is read by length:
 *   account  mbx_X            role  mbx_X-r-inbox            folder  mbx_X-f-fld_Y
 *   identity mbx_X-i-<base64url(address)>
 *   blob     att-<id> | msg-<id> | up-<id>
 * Earlier versions joined the parts with "~". Those ids are still understood (clients cache ids, and a draft may
 * name a blob from before the change) but are no longer produced, except for a mailbox id of a shape this
 * scheme cannot parse, which keeps the old form rather than becoming ambiguous.
 */
const LEGACY_SEP = "~";
const MAILBOX_ID = /^mbx_[A-Za-z0-9_-]{21}$/;
const MAILBOX_PREFIX = /^(mbx_[A-Za-z0-9_-]{21})(?:-(r|f|i)-(.+))?$/;
export const SYSTEM_ROLES: SystemRole[] = ["inbox", "sent", "drafts", "archive", "junk", "trash"];

export function encodeMailboxRef(ref: MailboxRef): string {
	const modern = MAILBOX_ID.test(ref.mailboxId);
	if (ref.kind === "account") return ref.mailboxId;
	if (ref.kind === "role") return `${ref.mailboxId}${modern ? "-r-" : `${LEGACY_SEP}`}${ref.role}`;
	return modern ? `${ref.mailboxId}-f-${ref.folderId}` : `${ref.mailboxId}${LEGACY_SEP}f${LEGACY_SEP}${ref.folderId}`;
}

function decodeLegacyMailboxRef(id: string): MailboxRef | null {
	const parts = id.split(LEGACY_SEP);
	if (parts.length === 1 && parts[0]) return { kind: "account", mailboxId: parts[0] };
	if (parts.length === 2 && (SYSTEM_ROLES as string[]).includes(parts[1])) {
		return { kind: "role", mailboxId: parts[0], role: parts[1] as SystemRole };
	}
	if (parts.length === 3 && parts[1] === "f" && parts[2]) return { kind: "folder", mailboxId: parts[0], folderId: parts[2] };
	return null;
}

export function decodeMailboxRef(id: string): MailboxRef | null {
	const modern = MAILBOX_PREFIX.exec(id);
	if (modern) {
		const [, mailboxId, kind, rest] = modern;
		if (!kind) return { kind: "account", mailboxId };
		if (kind === "r" && (SYSTEM_ROLES as string[]).includes(rest)) return { kind: "role", mailboxId, role: rest as SystemRole };
		if (kind === "f") return { kind: "folder", mailboxId, folderId: rest };
		return null;
	}
	return decodeLegacyMailboxRef(id);
}

/** Blob ids name either a stored attachment, a message's raw MIME, or a client upload. */
export function attachmentBlobId(attachmentId: string): string {
	return `att-${attachmentId}`;
}
export function messageBlobId(messageId: string): string {
	return `msg-${messageId}`;
}
export function uploadBlobId(uploadId: string): string {
	return `up-${uploadId}`;
}
export function decodeBlobId(blobId: string): { kind: "att" | "msg" | "up"; id: string } | null {
	const legacy = blobId.indexOf(LEGACY_SEP);
	const index = legacy >= 0 ? legacy : blobId.indexOf("-");
	if (index < 0) return null;
	const kind = blobId.slice(0, index);
	const id = blobId.slice(index + 1);
	if (!id || (kind !== "att" && kind !== "msg" && kind !== "up")) return null;
	return { kind, id };
}

/**
 * A thread is keyed by the first message's Message-ID (`<x@host>`), which has characters a JMAP Id cannot carry.
 * Keys that already are valid ids (Mailflare's own `msg_…`) pass through; the others travel base64url-encoded
 * behind a "thr-" marker, which no key Mailflare makes itself starts with.
 */
const THREAD_MARKER = "thr-";
export function encodeThreadId(key: string): string {
	return /^[A-Za-z0-9_][A-Za-z0-9_-]{0,200}$/.test(key) && !key.startsWith(THREAD_MARKER) ? key : `${THREAD_MARKER}${base64Url(key)}`;
}
export function decodeThreadId(id: string): string {
	if (!id.startsWith(THREAD_MARKER)) return id;
	return fromBase64Url(id.slice(THREAD_MARKER.length)) ?? id;
}

const base64Url = (value: string) => btoa(String.fromCharCode(...new TextEncoder().encode(value))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
function fromBase64Url(value: string): string | null {
	try {
		const bytes = Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), (char) => char.charCodeAt(0));
		return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch {
		return null;
	}
}

export function identityId(mailboxId: string, address: string): string {
	if (!MAILBOX_ID.test(mailboxId)) return `${mailboxId}${LEGACY_SEP}${address.toLowerCase()}`;
	return `${mailboxId}-i-${base64Url(address.toLowerCase())}`;
}
export function decodeIdentityId(id: string): { mailboxId: string; address: string } | null {
	const modern = MAILBOX_PREFIX.exec(id);
	if (modern && modern[2] === "i") {
		const address = fromBase64Url(modern[3]);
		return address ? { mailboxId: modern[1], address } : null;
	}
	const index = id.indexOf(LEGACY_SEP);
	if (index < 0) return null;
	return { mailboxId: id.slice(0, index), address: id.slice(index + 1) };
}

/** Status/folder predicate for each system role, as a plain description the query layer turns into SQL. */
export function roleToStatus(role: SystemRole): string {
	switch (role) {
		case "inbox":
			return "received";
		case "sent":
			return "sent";
		case "drafts":
			return "draft";
		case "archive":
			return "archived";
		case "junk":
			return "spam";
		case "trash":
			return "trash";
	}
}
export function statusToRole(status: string): SystemRole | null {
	switch (status) {
		case "received":
			return "inbox";
		case "sent":
		case "queued":
		case "failed":
			return "sent";
		case "draft":
			return "drafts";
		case "archived":
			return "archive";
		case "spam":
			return "junk";
		case "trash":
			return "trash";
		default:
			return null;
	}
}
