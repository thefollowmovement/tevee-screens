ALTER TABLE "express_broadcast_screens" ADD COLUMN "released_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "express_broadcasts" ADD COLUMN "cancel_reason" text;--> statement-breakpoint
ALTER TABLE "express_broadcasts" ADD CONSTRAINT "express_broadcasts_cancel_reason_check" CHECK ("express_broadcasts"."cancel_reason" IS NULL OR "express_broadcasts"."cancel_reason" = 'replaced');