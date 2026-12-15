// Downloads one tenant's database and files through the operator API.
//
//   OPERATOR_URL=https://operator.example.com OPERATOR_TOKEN=… node scripts/tenant-export.mjs <tenant id> <empty directory>
import { createWriteStream } from "node:fs";
import { mkdir, readdir, writeFile } from "node:fs/promises";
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
	const response = await get(path);
	await pipeline(Readable.fromWeb(response.body), createWriteStream(file, { flags: "wx", mode: 0o600 }));
	return response.headers.get("content-type");
}

await save("/database", resolve(directory, "database.json"));
// The content type of each file, which the directory cannot hold.
const types = {};
let count = 0;
let cursor = "";
do {
	const page = await (await get(`/files${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`)).json();
	for (const { key } of page.files) {
		const file = resolve(directory, "files", key);
		if (!file.startsWith(resolve(directory, "files") + sep)) throw new Error(`Refusing to write outside the directory: ${key}`);
		types[key] = await save(`/files/${encodeURIComponent(key)}`, file);
		count += 1;
	}
	cursor = page.cursor;
} while (cursor);
await writeFile(resolve(directory, "files.json"), JSON.stringify(types), { flag: "wx", mode: 0o600 });
console.log(`Saved the database and ${count} files to ${directory}`);
