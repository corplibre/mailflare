import { NextResponse } from "next/server";
import { readJsonBody } from "@/lib/http/request";
import { ProvisionError } from "./provision";

/** These endpoints take no cookies; the body carries the proof, so any origin may call them. */
export const CORS = { "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "Content-Type, Authorization", "Access-Control-Allow-Methods": "POST, OPTIONS" };

export async function provisionRoute(request: Request, run: (body: Record<string, string>) => Promise<unknown>) {
	try {
		const body = (await readJsonBody(request, 16 * 1024).catch(() => null)) as Record<string, unknown> | null;
		if (!body || Object.values(body).some((value) => typeof value !== "string")) throw new ProvisionError(400, "Invalid request");
		return NextResponse.json(await run(body as Record<string, string>), { headers: CORS });
	} catch (error) {
		if (error instanceof ProvisionError) return NextResponse.json({ error: error.message }, { status: error.status, headers: CORS });
		console.error("Provisioning failed", error);
		return NextResponse.json({ error: "Provisioning failed" }, { status: 500, headers: CORS });
	}
}

export const preflight = () => new NextResponse(null, { status: 204, headers: CORS });
