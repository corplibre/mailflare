CREATE TABLE tenants (
	id TEXT PRIMARY KEY NOT NULL,
	host TEXT NOT NULL UNIQUE,
	name TEXT NOT NULL,
	status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'deleting')),
	admin_email TEXT NOT NULL,
	admin_name TEXT,
	admin_password_hash TEXT,
	settings TEXT NOT NULL DEFAULT '{}',
	created_at INTEGER NOT NULL
);

-- A mail domain belongs to at most one tenant; only the operator writes this table.
CREATE TABLE tenant_domains (
	domain TEXT PRIMARY KEY NOT NULL,
	tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE
);
CREATE INDEX tenant_domains_tenant_idx ON tenant_domains (tenant_id);

-- Recipients each tenant has sent to through the platform's mail service, per UTC day.
CREATE TABLE tenant_usage (
	tenant_id TEXT NOT NULL,
	day TEXT NOT NULL,
	recipients INTEGER NOT NULL,
	PRIMARY KEY (tenant_id, day)
);
