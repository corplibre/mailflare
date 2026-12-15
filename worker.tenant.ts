/**
 * Entry point of a multi-tenant deployment (wrangler.tenant.jsonc). It serves the stock Mailflare worker with
 * the env of the tenant the request belongs to. A single-tenant install keeps using worker.ts.
 *
 * The deployment binds no `DB`, `BUCKET` or `EMAIL`: they exist only in a tenant's env, so code that runs
 * without a tenant fails instead of reaching shared data.
 *
 * Design adapted from https://github.com/0xBEEBAD/mailflare (AGPL-3.0).
 */
import worker, { RealtimeHub as StockRealtimeHub } from "./worker";
import { runWithTenantEnv } from "./src/lib/tenancy/context";
import { findTenantByDomain, findTenantById, findTenantByHost, listTenants, normalizeHost } from "./src/lib/tenancy/control";
import { tenantEnv, type PlatformEnv } from "./src/lib/tenancy";
import { managedRouteResponse } from "./src/lib/tenancy/managed";
import { handleOperatorRequest } from "./src/lib/tenancy/operator";
import { ensureTenantAdmin } from "./src/lib/tenancy/provision";
import { holdMessage, TENANT_HEADER, TENANT_QUEUE_FIELD } from "./src/lib/tenancy/scope";
import { hasStorageRoom, refreshHeldRaw, refreshStorageUsage } from "./src/lib/tenancy/storage";
import type { Tenant } from "./src/lib/tenancy/types";
export { TenantDb } from "./src/lib/tenancy/tenant-db";

/** A hub only receives the raw deployment env, so it rebuilds its tenant's from what the Worker told it. */
export class RealtimeHub extends StockRealtimeHub {
	private scoped = false;

	private async useTenant(named?: string | null) {
		if (this.scoped) return true;
		const stored = await this.ctx.storage.get<string>("tenant");
		const tenantId = stored ?? named;
		if (!tenantId) return false;
		const platform = this.env as unknown as PlatformEnv;
		const tenant = await findTenantById(platform.CONTROL, tenantId);
		if (!tenant) return false;
		if (!stored) await this.ctx.storage.put("tenant", tenantId);
		this.env = tenantEnv(platform, tenant);
		this.scoped = true;
		return true;
	}

	async fetch(request: Request): Promise<Response> {
		if (!(await this.useTenant(request.headers.get(TENANT_HEADER)))) return new Response("Not found", { status: 404 });
		return super.fetch(request);
	}

	async webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): Promise<void> {
		if (message !== "ping" && !(await this.useTenant())) return socket.close(1011, "Unavailable");
		return super.webSocketMessage(socket, message);
	}
}

/** Requests that store a file: a full workspace is told so here, not by a failed write further in. */
const UPLOAD_PATHS = /^\/(api\/(uploads|import|drive\/upload|drive\/attachments|drafts\/[^/]+\/attachments)|jmap\/upload)(\/|$)/i;

const unavailable = (status: number, text: string) => new Response(text, { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });

async function tenantForHost(platform: PlatformEnv, host: string): Promise<Tenant | null> {
	// mta-sts.<domain> serves that domain's policy file, so it belongs to the domain's tenant.
	const name = normalizeHost(host);
	if (name.startsWith("mta-sts.")) return findTenantByDomain(platform.CONTROL, name.slice("mta-sts.".length));
	return findTenantByHost(platform.CONTROL, name);
}

export default {
	async fetch(request: Request, platform: PlatformEnv, ctx: ExecutionContext) {
		const host = new URL(request.url).host;
		if (platform.OPERATOR_HOST && normalizeHost(host) === normalizeHost(platform.OPERATOR_HOST)) return handleOperatorRequest(request, platform);
		const tenant = await tenantForHost(platform, host);
		if (!tenant || tenant.status === "deleting") return unavailable(404, "Not found");
		if (tenant.status !== "active") return unavailable(503, "This workspace is suspended");
		const blocked = managedRouteResponse(request);
		if (blocked) return blocked;
		if ((request.method === "POST" || request.method === "PUT") && UPLOAD_PATHS.test(new URL(request.url).pathname) && !(await hasStorageRoom(platform.CONTROL, tenant))) {
			return Response.json({ error: "This workspace's storage is full" }, { status: 507 });
		}
		// Resend and SES have already accepted what their webhooks deliver, so it is stored like any accepted mail.
		const enforceStorage = !new URL(request.url).pathname.startsWith("/api/inbound/");
		const env = tenantEnv(platform, tenant, { enforceStorage, streamBytes: Number(request.headers.get("content-length")) || 0 });
		return runWithTenantEnv(env, async () => {
			await ensureTenantAdmin(env, tenant);
			return worker.fetch(request, env, ctx);
		});
	},

	/** Inbound mail goes to the tenant the recipient domain is assigned to; any other domain is rejected. */
	async email(message: ForwardableEmailMessage, platform: PlatformEnv, ctx: ExecutionContext) {
		const tenant = await findTenantByDomain(platform.CONTROL, message.to.slice(message.to.lastIndexOf("@") + 1).trim().toLowerCase());
		if (!tenant || tenant.status === "deleting") return message.setReject("Unknown recipient");
		if (tenant.status !== "active") throw new Error("Tenant suspended"); // temporary failure: the sender retries
		if (!(await hasStorageRoom(platform.CONTROL, tenant, message.rawSize))) return message.setReject("Mailbox full");
		const env = tenantEnv(platform, tenant, { enforceStorage: false });
		await runWithTenantEnv(env, async () => {
			await ensureTenantAdmin(env, tenant);
			await worker.email(message, env, ctx);
		});
	},

	/** Each message carries the tenant that sent it; each tenant's share of the batch runs against its own env. */
	async queue(batch: MessageBatch, platform: PlatformEnv) {
		const byTenant = new Map<string, Message[]>();
		for (const message of batch.messages) {
			const id = (message.body as Record<string, unknown> | null)?.[TENANT_QUEUE_FIELD];
			if (typeof id === "string") byTenant.set(id, [...(byTenant.get(id) ?? []), message]);
			else message.ack(); // not stamped by a tenant: nothing can process it
		}
		for (const [id, messages] of byTenant) {
			const tenant = await findTenantById(platform.CONTROL, id);
			if (!tenant || tenant.status === "deleting") { for (const message of messages) message.ack(); continue; }
			if (tenant.status !== "active") {
				const queues = { inbound: platform.INBOUND_QUEUE as Queue, outbound: platform.OUTBOUND_QUEUE as Queue, agent: platform.AGENT_QUEUE as Queue };
				for (const message of messages) {
					await refreshHeldRaw(platform.SHARED_BUCKET, id, message.body);
					await holdMessage(queues, batch.queue, message, Number(platform.HELD_DELAY_SECONDS) || undefined);
				}
				continue;
			}
			const env = tenantEnv(platform, tenant, { enforceStorage: false });
			const share = {
				queue: batch.queue,
				messages: messages.map((message) => {
					const { [TENANT_QUEUE_FIELD]: _tenant, ...body } = message.body as Record<string, unknown>;
					return { id: message.id, timestamp: message.timestamp, attempts: message.attempts, body, ack: () => message.ack(), retry: (options?: QueueRetryOptions) => message.retry(options) };
				}),
			} as unknown as MessageBatch;
			await runWithTenantEnv(env, () => worker.queue(share, env));
		}
	},

	async scheduled(controller: ScheduledController, platform: PlatformEnv, ctx: ExecutionContext) {
		const tenants = await listTenants(platform.CONTROL);
		if (controller.cron === "*/5 * * * *") await refreshStorageUsage(platform, tenants.filter((tenant) => tenant.status !== "deleting"));
		for (const tenant of tenants) {
			if (tenant.status !== "active") continue;
			const env = tenantEnv(platform, tenant, { enforceStorage: false });
			// One tenant's failure must not stop the others' upkeep.
			await runWithTenantEnv(env, () => worker.scheduled(controller, env, ctx)).catch((cause) => console.error(`[tenant] ${tenant.id} scheduled jobs failed`, cause));
		}
	},
};
