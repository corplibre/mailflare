/**
 * The AGPL-3.0 notice and the Corresponding Source offer for the people who use this server over a network
 * (section 13). It needs no sign-in and reads no data.
 */
const REPOSITORY = "https://github.com/corplibre/mailflare";
const UPSTREAM = "https://github.com/coworkinc/mailflare";

export function GET() {
	// Written into the build, so it names the code that is running (vite.config.ts, next.config.ts).
	const commit = /^[0-9a-f]{40}$/.test(process.env.MAILFLARE_SOURCE_COMMIT ?? "") ? process.env.MAILFLARE_SOURCE_COMMIT : "";
	const source = commit ? `${REPOSITORY}/tree/${commit}` : REPOSITORY;
	return new Response(`<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Source code and licence</title>
<body style="font:16px/1.6 system-ui;max-width:36rem;margin:0 auto;padding:2rem 1.25rem">
<h1 style="font-size:1.25rem">Source code and licence</h1>
<p>This service runs a version of <a href="${UPSTREAM}">Mailflare</a> modified by Libre Corp. Copyright belongs to the Mailflare authors and, for the changes, to their authors.</p>
<p>It is free software under the <a href="${REPOSITORY}/blob/${commit || "main"}/LICENSE">GNU Affero General Public License, version 3</a>, and comes with no warranty.</p>
<p>You may get the source code of the version running here, at no charge: <a href="${source}">${source}</a></p>
</body></html>`, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}
