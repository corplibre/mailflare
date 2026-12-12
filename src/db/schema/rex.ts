import { kit } from "./kits";

// Fork-only tables, written against the dialect kit like index.ts. They are kept out of index.ts, so
// drizzle-kit does not generate them: each dialect has a hand-written "rex_provision_jmap_push" migration,
// which also holds the keys, indexes and foreign keys.
const { table, text, integer, bool } = kit;

export const jmapPushSubscriptions = table("jmap_push_subscriptions", {
	id: text("id").primaryKey(),
	userId: text("user_id").notNull(),
	apiKeyId: text("api_key_id").notNull(),
	deviceClientId: text("device_client_id").notNull(),
	url: text("url").notNull(),
	p256dh: text("p256dh").notNull(),
	auth: text("auth").notNull(),
	verificationCode: text("verification_code").notNull(),
	verified: bool("verified").notNull().default(false),
	types: text("types"),
	expiresAt: integer("expires_at").notNull(),
});

export const oidcIdentities = table("oidc_identities", {
	issuer: text("issuer").notNull(),
	subject: text("subject").notNull(),
	userId: text("user_id").notNull(),
});

export const deviceEnrollments = table("device_enrollments", {
	codeSha256: text("code_sha256").primaryKey(),
	userId: text("user_id").notNull(),
	deviceRef: text("device_ref").notNull(),
	deviceName: text("device_name").notNull(),
	expiresAt: integer("expires_at").notNull(),
	usedAt: integer("used_at"),
	apiKeyId: text("api_key_id"),
});
