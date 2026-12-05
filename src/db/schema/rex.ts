import { integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";

/** Fork-only tables (D1/SQLite; no PostgreSQL or MySQL migrations yet). See 0111_rex_provision_jmap_push.sql. */
export const jmapPushSubscriptions = sqliteTable("jmap_push_subscriptions", {
	id: text("id").primaryKey(),
	userId: text("user_id").notNull(),
	apiKeyId: text("api_key_id").notNull(),
	deviceClientId: text("device_client_id").notNull(),
	url: text("url").notNull(),
	p256dh: text("p256dh").notNull(),
	auth: text("auth").notNull(),
	verificationCode: text("verification_code").notNull(),
	verified: integer("verified", { mode: "boolean" }).notNull().default(false),
	types: text("types"),
	expiresAt: integer("expires_at").notNull(),
});

export const oidcIdentities = sqliteTable("oidc_identities", {
	issuer: text("issuer").notNull(),
	subject: text("subject").notNull(),
	userId: text("user_id").notNull(),
}, (table) => [primaryKey({ columns: [table.issuer, table.subject] })]);

export const deviceEnrollments = sqliteTable("device_enrollments", {
	codeSha256: text("code_sha256").primaryKey(),
	userId: text("user_id").notNull(),
	deviceRef: text("device_ref").notNull(),
	deviceName: text("device_name").notNull(),
	expiresAt: integer("expires_at").notNull(),
	usedAt: integer("used_at"),
	apiKeyId: text("api_key_id"),
});
