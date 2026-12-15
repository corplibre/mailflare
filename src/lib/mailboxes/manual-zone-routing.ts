import { deleteEmailRoutingRuleForAddress, ensureEmailRoutingRuleToWorker, type EmailRoutingRuleCache } from "@/lib/cloudflare-api";

/**
 * Domains recorded with the "manual" zone are never touched on Cloudflare, so an installation whose zone is managed
 * by hand needs a Email Routing rule per address added by someone. When `EMAIL_ROUTING_TOKEN`, `EMAIL_ROUTING_ZONE_ID`
 * and `EMAIL_ROUTING_ZONE_NAME` are all set, the rules of addresses under that one zone are created and removed with
 * the mailbox, using the token below and nothing else. Without them this does nothing and says so once in the log.
 *
 * Failures never reach the caller: adding or deleting a mailbox must not depend on Cloudflare being reachable.
 * Saving the mailbox again repeats the call, which only creates a rule that is missing.
 */
export type ManualZoneRouting = { zoneId: string; env: CloudflareEnv };

let loggedDisabled = false;

export function manualZoneRoutingFor(env: CloudflareEnv, hostname: string): ManualZoneRouting | null {
	const token = env.EMAIL_ROUTING_TOKEN?.trim();
	const zoneId = env.EMAIL_ROUTING_ZONE_ID?.trim();
	const zoneName = env.EMAIL_ROUTING_ZONE_NAME?.trim().toLowerCase();
	if (!token || !zoneId || !zoneName) {
		if (!loggedDisabled) {
			loggedDisabled = true;
			console.info("[email-routing] automation for manually managed zones is off: EMAIL_ROUTING_TOKEN, EMAIL_ROUTING_ZONE_ID and EMAIL_ROUTING_ZONE_NAME are not all set; routing rules for new addresses must be added by hand");
		}
		return null;
	}
	const host = hostname.toLowerCase();
	if (host !== zoneName && !host.endsWith(`.${zoneName}`)) return null;
	// The dedicated token replaces whatever general Cloudflare credentials the environment carries.
	return { zoneId, env: { ...env, CF_TOKEN: token, CF_API_KEY: undefined, CF_EMAIL: undefined } as CloudflareEnv };
}

export function isManualZoneId(zoneId: string | null | undefined): boolean {
	return zoneId === "manual";
}

export async function ensureManualZoneRule(env: CloudflareEnv, hostname: string, address: string, ruleCache?: EmailRoutingRuleCache): Promise<void> {
	const target = manualZoneRoutingFor(env, hostname);
	if (!target) return;
	try {
		await ensureEmailRoutingRuleToWorker(target.env, target.zoneId, address, undefined, ruleCache);
	} catch (error) {
		console.error(`[email-routing] could not create the routing rule for ${address}; add it by hand or save the mailbox again:`, error instanceof Error ? error.message : error);
	}
}

export async function deleteManualZoneRule(env: CloudflareEnv, hostname: string, address: string): Promise<void> {
	const target = manualZoneRoutingFor(env, hostname);
	if (!target) return;
	try {
		await deleteEmailRoutingRuleForAddress(target.env, target.zoneId, address);
	} catch (error) {
		console.error(`[email-routing] could not delete the routing rule for ${address}; remove it by hand:`, error instanceof Error ? error.message : error);
	}
}
