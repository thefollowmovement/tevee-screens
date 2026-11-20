ALTER TABLE "alerts" ADD COLUMN "admin_only" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "alerts" ADD COLUMN "target_type" text;--> statement-breakpoint
ALTER TABLE "alerts" ADD COLUMN "target_id" text;--> statement-breakpoint
ALTER TABLE "alerts" ADD COLUMN "details" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "alerts" ADD COLUMN "episode" text;--> statement-breakpoint
ALTER TABLE "alerts" ADD COLUMN "notify_claimed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "alerts" ADD COLUMN "notified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "alerts" ADD COLUMN "handled_by_user_id" text;--> statement-breakpoint
ALTER TABLE "alerts" ADD CONSTRAINT "alerts_handled_by_user_id_users_id_fk" FOREIGN KEY ("handled_by_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "alerts_open_idx" ON "alerts" USING btree ("resolved","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "alerts_target_open_idx" ON "alerts" USING btree ("type","target_type","target_id") WHERE "alerts"."target_id" IS NOT NULL AND NOT "alerts"."resolved";--> statement-breakpoint
CREATE UNIQUE INDEX "alerts_episode_idx" ON "alerts" USING btree ("type","target_type","target_id","episode") WHERE "alerts"."episode" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "audit_log_action_idx" ON "audit_log" USING btree ("action");--> statement-breakpoint
-- Alertes techniques créées avant T12 (sans client) : réservées à l'équipe Tevee.
UPDATE "alerts" SET "admin_only" = true WHERE "type" IN ('xibo_unreachable', 'job_internal_error');