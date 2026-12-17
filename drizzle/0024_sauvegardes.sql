ALTER TABLE "service_state" ADD COLUMN "backup_status" text;--> statement-breakpoint
ALTER TABLE "service_state" ADD COLUMN "backup_checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "service_state" ADD COLUMN "backup_last_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "service_state" ADD COLUMN "backup_missing_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "service_state" ADD COLUMN "backup_error" text;--> statement-breakpoint
ALTER TABLE "service_state" ADD COLUMN "backup_late_since" timestamp with time zone;