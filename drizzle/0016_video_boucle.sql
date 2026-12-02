ALTER TABLE "media" ADD COLUMN "loop_xibo_media_id" integer;--> statement-breakpoint
ALTER TABLE "media" ADD CONSTRAINT "media_loop_xibo_media_id_unique" UNIQUE("loop_xibo_media_id");