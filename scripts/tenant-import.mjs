// Loads a directory written by tenant-export.mjs into a suspended tenant, replacing its database.
//
//   OPERATOR_URL=https://operator.example.com OPERATOR_TOKEN=… node scripts/tenant-import.mjs <tenant id> <export directory>
import { createReadStream } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { Readable } from "node:stream";

const [tenantId, source] = process.argv.slice(2);
const { OPERATOR_URL, OPERATOR_TOKEN } = process.env;
if (!tenantId || !source || !OPERATOR_URL || !OPERATOR_TOKEN) throw new Error("Usage: OPERATOR_URL=… OPERATOR_TOKEN=… node scripts/tenant-import.mjs <tenant id> <export directory>");

const directory = resolve(source);
const database = await readFile(join(directory, "database.json"));
const types = JSON.parse(await readFile(join(directory, "files.json"), "utf8"));

async function send(path, method, body, headers = {}) {
	const response = await fetch(new URL(`/tenants/${encodeURIComponent(tenantId)}${path}`, OPERATOR_URL), { method, body, duplex: "half", redirect: "error", headers: { authorization: `Bearer ${OPERATOR_TOKEN}`, ...headers } });
	if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`);
}

// Files first: if one fails, the database is still the old one and the command can be run again.
const root = join(directory, "files");
let count = 0;
for (const entry of await readdir(root, { recursive: true, withFileTypes: true }).catch((error) => (error.code === "ENOENT" ? [] : Promise.reject(error)))) {
	if (!entry.isFile()) continue;
	const file = join(entry.parentPath, entry.name);
	const key = relative(root, file).split(sep).join("/");
	await send(`/files/${encodeURIComponent(key)}`, "PUT", Readable.toWeb(createReadStream(file)), {
		"content-length": String((await stat(file)).size),
		...(types[key] ? { "content-type": types[key] } : {}),
	});
	count += 1;
}
await send("/database", "POST", database, { "content-type": "application/json" });
console.log(`Imported ${count} files and the database into ${tenantId}. Set its status to active when you have checked it.`);
