// Downloads one tenant's database and files through the operator API.
//
//   OPERATOR_URL=https://operator.example.com OPERATOR_TOKEN=… node scripts/tenant-export.mjs <tenant id> <empty directory>
import { createWriteStream } from "node:fs";
import { mkdir, readdir } from "node:fs/promises";
import { dirname, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const [tenantId, target] = process.argv.slice(2);
const { OPERATOR_URL, OPERATOR_TOKEN } = process.env;
if (!tenantId || !target || !OPERATOR_URL || !OPERATOR_TOKEN) throw new Error("Usage: OPERATOR_URL=… OPERATOR_TOKEN=… node scripts/tenant-export.mjs <tenant id> <empty directory>");

const directory = resolve(target);
await mkdir(directory, { recursive: true, mode: 0o700 });
if ((await readdir(directory)).length) throw new Error(`${directory} is not empty`);

async function get(path) {
	const response = await fetch(new URL(`/tenants/${encodeURIComponent(tenantId)}${path}`, OPERATOR_URL), { headers: { authorization: `Bearer ${OPERATOR_TOKEN}` }, redirect: "error" });
	if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`);
	return response;
}

async function save(path, file) {
	await mkdir(dirname(file), { recursive: true, mode: 0o700 });
	await pipeline(Readable.fromWeb((await get(path)).body), createWriteStream(file, { flags: "wx", mode: 0o600 }));
}

await save("/database", resolve(directory, "database.json"));
let count = 0;
let cursor = "";
do {
	const page = await (await get(`/files${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`)).json();
	for (const { key } of page.files) {
		const file = resolve(directory, "files", key);
		if (!file.startsWith(resolve(directory, "files") + sep)) throw new Error(`Refusing to write outside the directory: ${key}`);
		await save(`/files/${encodeURIComponent(key)}`, file);
		count += 1;
	}
	cursor = page.cursor;
} while (cursor);
console.log(`Saved the database and ${count} files to ${directory}`);
