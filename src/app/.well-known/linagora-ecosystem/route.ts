/**
 * Twake Mail looks for this optional document next to the JMAP server. Without CORS headers even the 404 reads as a
 * network failure to a browser client, so say "none" in a way it can read.
 */
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "Content-Type, Authorization", "Access-Control-Allow-Methods": "GET, OPTIONS", "Cache-Control": "no-store" };

export const GET = () => new Response(JSON.stringify({ error: "Not found" }), { status: 404, headers: { ...CORS, "Content-Type": "application/json" } });
export const OPTIONS = () => new Response(null, { status: 204, headers: CORS });
export const dynamic = "force-dynamic";
