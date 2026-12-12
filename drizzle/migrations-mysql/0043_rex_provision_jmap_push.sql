-- MDM enrolment, OIDC subject links and JMAP push subscriptions; see the SQLite twin 0111_rex_provision_jmap_push.
CREATE TABLE `jmap_push_subscriptions` (
	`id` varchar(191) NOT NULL,
	`user_id` varchar(191) NOT NULL,
	`api_key_id` varchar(191) NOT NULL,
	`device_client_id` varchar(200) NOT NULL,
	`url` longtext NOT NULL,
	`p256dh` longtext NOT NULL,
	`auth` longtext NOT NULL,
	`verification_code` longtext NOT NULL,
	`verified` boolean NOT NULL DEFAULT false,
	`types` longtext,
	`expires_at` bigint NOT NULL,
	CONSTRAINT `jmap_push_subscriptions_id` PRIMARY KEY(`id`),
	CONSTRAINT `jmap_push_key_device_idx` UNIQUE(`api_key_id`,`device_client_id`)
);
--> statement-breakpoint
ALTER TABLE `jmap_push_subscriptions` ADD CONSTRAINT `jmap_push_user_fk` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE `jmap_push_subscriptions` ADD CONSTRAINT `jmap_push_key_fk` FOREIGN KEY (`api_key_id`) REFERENCES `api_keys`(`id`) ON DELETE cascade;
--> statement-breakpoint
CREATE INDEX `jmap_push_user_idx` ON `jmap_push_subscriptions` (`user_id`);
--> statement-breakpoint
CREATE TABLE `oidc_identities` (
	`issuer` varchar(191) NOT NULL,
	`subject` varchar(191) NOT NULL,
	`user_id` varchar(191) NOT NULL,
	CONSTRAINT `oidc_identities_pk` PRIMARY KEY(`issuer`,`subject`),
	CONSTRAINT `oidc_identities_user_idx` UNIQUE(`issuer`,`user_id`)
);
--> statement-breakpoint
ALTER TABLE `oidc_identities` ADD CONSTRAINT `oidc_identities_user_fk` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE cascade;
--> statement-breakpoint
CREATE TABLE `device_enrollments` (
	`code_sha256` varchar(191) NOT NULL,
	`user_id` varchar(191) NOT NULL,
	`device_ref` varchar(191) NOT NULL,
	`device_name` longtext NOT NULL,
	`expires_at` bigint NOT NULL,
	`used_at` bigint,
	`api_key_id` varchar(191),
	CONSTRAINT `device_enrollments_code` PRIMARY KEY(`code_sha256`)
);
--> statement-breakpoint
ALTER TABLE `device_enrollments` ADD CONSTRAINT `device_enrollments_user_fk` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE cascade;
--> statement-breakpoint
CREATE INDEX `device_enrollments_ref_idx` ON `device_enrollments` (`device_ref`);
