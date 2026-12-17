import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-directory-card-"));
after(() => rmSync(outDir, { recursive: true, force: true }));
await build({ entryPoints: [join(root, "src/lib/dav/directory-card.ts")], outfile: join(outDir, "card.mjs"), bundle: true, platform: "node", format: "esm", target: "node22", logLevel: "silent" });
const { directoryCard } = await import(pathToFileURL(join(outDir, "card.mjs")).href);

const line = (card, name) => card.replace(/\r\n /g, "").split("\r\n").find((l) => l.startsWith(`${name}:`));
/** Splits a structured value at the semicolons that are not escaped. */
const parts = (value) => value.match(/(?:\\.|[^;\\])*(;|$)/g).slice(0, -1).map((p) => p.replace(/;$/, ""));

test("a semicolon in a name or a department does not shift the fields", () => {
	const card = directoryCard({ id: "a;1", name: "山田;太郎", departmentName: "営業;第一", kind: "x;y" }, "RE;X");
	assert.equal(line(card, "UID"), "UID:a\\;1");
	assert.equal(line(card, "FN"), "FN:山田\\;太郎");
	assert.equal(line(card, "N"), "N:山田\\;太郎;;;;");
	assert.equal(line(card, "ORG"), "ORG:RE\\;X;営業\\;第一");
	assert.equal(line(card, "X-LIBRE-KIND"), "X-LIBRE-KIND:x\\;y");
	assert.equal(parts(line(card, "ORG").slice(4)).length, 2);
});

test("backslashes, commas and line breaks stay escaped", () => {
	const card = directoryCard({ id: "1", name: "a\\b,c\nd" }, "");
	assert.equal(line(card, "FN"), "FN:a\\\\b\\,c\\nd");
});

test("the reading goes out as the phonetic name and sort string, only when there is one", () => {
	const card = directoryCard({ id: "a1", name: "佐藤 花子", reading: "さとう;はなこ" }, "");
	assert.ok(card.includes("X-PHONETIC-LAST-NAME:さとう\\;はなこ\r\n"), card);
	assert.ok(card.includes("SORT-STRING:さとう\\;はなこ\r\n"), card);
	assert.doesNotMatch(directoryCard({ id: "a2", name: "代表" }, ""), /PHONETIC|SORT-STRING/);
});
