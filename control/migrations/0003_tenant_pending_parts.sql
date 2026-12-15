-- Parts of unfinished multipart uploads: they occupy storage that no scan of the bucket can see.
CREATE TABLE tenant_pending_parts (
	tenant_id TEXT NOT NULL,
	upload_id TEXT NOT NULL,
	part INTEGER NOT NULL,
	bytes INTEGER NOT NULL,
	created_at INTEGER NOT NULL,
	PRIMARY KEY (tenant_id, upload_id, part)
);
