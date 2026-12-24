ALTER TABLE "jobs" DROP CONSTRAINT "jobs_type_check";--> statement-breakpoint
ALTER TABLE "screens" ADD COLUMN "deleting_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_type_check" CHECK ("type" IN ('prepare_screen', 'upload_media', 'delete_media', 'publish', 'sync_campaign', 'sync_express', 'sync', 'reconcile', 'screenshot', 'delete_screen'));