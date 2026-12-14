export type TenantStatus = "active" | "suspended" | "deleting";

/** One row of the control database, with the domains the operator assigned to it. */
export type Tenant = {
	id: string;
	/** The hostname this tenant's UI, API, JMAP and DAV are served on. */
	host: string;
	name: string;
	status: TenantStatus;
	adminEmail: string;
	adminName: string | null;
	adminPasswordHash: string | null;
	settings: Record<string, string>;
	/** The only mail domains this tenant may add, receive on or send from. */
	domains: string[];
};

/** What a request knows about its tenant. */
export type TenantContext = Pick<Tenant, "id" | "host" | "domains">;
