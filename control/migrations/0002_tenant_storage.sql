-- Bytes each tenant holds (files and database): added to on every write, recomputed by the scheduled scan.
CREATE TABLE tenant_storage (
	tenant_id TEXT PRIMARY KEY NOT NULL,
	bytes INTEGER NOT NULL,
	measured_at INTEGER NOT NULL
);
