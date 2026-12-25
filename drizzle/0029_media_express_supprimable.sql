ALTER TABLE "express_broadcasts" DROP CONSTRAINT "express_broadcasts_media_id_media_id_fk";
--> statement-breakpoint
ALTER TABLE "express_broadcasts" ALTER COLUMN "media_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "express_broadcasts" ADD CONSTRAINT "express_broadcasts_media_id_media_id_fk" FOREIGN KEY ("media_id") REFERENCES "public"."media"("id") ON DELETE set null ON UPDATE no action;