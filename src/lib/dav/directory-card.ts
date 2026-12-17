/** One person of the company directory as a vCard 3.0, the form Android's contacts and DAVx5 read best. */
export type DirectoryPerson = {
	id: string;
	name: string;
	/** How the name is read (kana). */
	reading?: string;
	/** The internal number (digits only). */
	extension?: string;
	/** The department's display name, shown as the card's organization unit. */
	departmentName?: string;
	/** The outside number, in international form. */
	phone?: string;
	email?: string;
	kind?: string;
};

const escapeValue = (value: string) => value.replace(/\\/g, "\\\\").replace(/\r?\n/g, "\\n").replace(/,/g, "\\,").replace(/;/g, "\\;");

/** RFC 6350 line folding at 75 octets, never inside a UTF-8 character. */
export function foldLine(line: string): string {
	const encoder = new TextEncoder();
	if (encoder.encode(line).byteLength <= 75) return line;
	const out: string[] = [];
	let current = "";
	let octets = 0;
	let limit = 75;
	for (const char of line) {
		const size = encoder.encode(char).byteLength;
		if (octets + size > limit) {
			out.push(current);
			current = "";
			octets = 0;
			limit = 74;
		}
		current += char;
		octets += size;
	}
	if (current) out.push(current);
	return out.join("\r\n ");
}

export function directoryCard(person: DirectoryPerson, organization: string): string {
	const lines = ["BEGIN:VCARD", "VERSION:3.0", `UID:${escapeValue(person.id)}`, `FN:${escapeValue(person.name)}`, `N:${escapeValue(person.name)};;;;`];
	// The whole name is in the family-name field, so its reading is the family name's. SORT-STRING is vCard 3.0's sort key.
	if (person.reading) lines.push(`X-PHONETIC-LAST-NAME:${escapeValue(person.reading)}`, `SORT-STRING:${escapeValue(person.reading)}`);
	if (organization || person.departmentName) lines.push(`ORG:${escapeValue(organization)}${person.departmentName ? `;${escapeValue(person.departmentName)}` : ""}`);
	if (person.extension) {
		lines.push(`TEL;TYPE=WORK,VOICE:${person.extension}`);
		lines.push(`X-LIBRE-EXTENSION:${person.extension}`);
	}
	if (person.phone) lines.push(`TEL;TYPE=WORK:${person.phone}`);
	if (person.email) lines.push(`EMAIL;TYPE=INTERNET,WORK:${person.email}`);
	if (person.kind) lines.push(`X-LIBRE-KIND:${escapeValue(person.kind)}`);
	lines.push("END:VCARD");
	return `${lines.map(foldLine).join("\r\n")}\r\n`;
}
