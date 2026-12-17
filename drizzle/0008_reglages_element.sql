ALTER TABLE "screen_items" ADD COLUMN "settings_updated_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
UPDATE "screen_items" SET "settings_updated_at" = "updated_at";
