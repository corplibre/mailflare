-- MDM enrolment, OIDC subject links and JMAP push subscriptions; see the SQLite twin 0111_rex_provision_jmap_push.
CREATE TABLE "jmap_push_subscriptions" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL REFERENCES "users"("id") ON DELETE cascade,
	"api_key_id" text NOT NULL REFERENCES "api_keys"("id") ON DELETE cascade,
	"device_client_id" text NOT NULL,
	"url" text NOT NULL,
	"p256dh" text NOT NULL,
	"auth" text NOT NULL,
	"verification_code" text NOT NULL,
	"verified" boolean DEFAULT false NOT NULL,
	"types" text,
	"expires_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "jmap_push_key_device_idx" ON "jmap_push_subscriptions" USING btree ("api_key_id","device_client_id");
--> statement-breakpoint
CREATE INDEX "jmap_push_user_idx" ON "jmap_push_subscriptions" USING btree ("user_id");
--> statement-breakpoint
CREATE TABLE "oidc_identities" (
	"issuer" text NOT NULL,
	"subject" text NOT NULL,
	"user_id" text NOT NULL REFERENCES "users"("id") ON DELETE cascade,
	PRIMARY KEY ("issuer","subject")
);
--> statement-breakpoint
CREATE UNIQUE INDEX "oidc_identities_user_idx" ON "oidc_identities" USING btree ("issuer","user_id");
--> statement-breakpoint
CREATE TABLE "device_enrollments" (
	"code_sha256" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL REFERENCES "users"("id") ON DELETE cascade,
	"device_ref" text NOT NULL,
	"device_name" text NOT NULL,
	"expires_at" bigint NOT NULL,
	"used_at" bigint,
	"api_key_id" text
);
--> statement-breakpoint
CREATE INDEX "device_enrollments_ref_idx" ON "device_enrollments" USING btree ("device_ref");
