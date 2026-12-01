CREATE TYPE "public"."alert_level" AS ENUM('info', 'warning', 'critical');--> statement-breakpoint
CREATE TYPE "public"."campaign_frequency" AS ENUM('once', 'daily', 'weekdays');--> statement-breakpoint
CREATE TYPE "public"."campaign_mode" AS ENUM('replace', 'rotation');--> statement-breakpoint
CREATE TYPE "public"."campaign_status" AS ENUM('active', 'paused');--> statement-breakpoint
CREATE TYPE "public"."express_status" AS ENUM('pending', 'active', 'ended', 'cancelled', 'failed');--> statement-breakpoint
CREATE TYPE "public"."job_status" AS ENUM('pending', 'running', 'succeeded', 'failed', 'waiting');--> statement-breakpoint
CREATE TYPE "public"."media_type" AS ENUM('image', 'video');--> statement-breakpoint
CREATE TYPE "public"."screen_media_status" AS ENUM('up_to_date', 'downloading', 'out_of_date');--> statement-breakpoint
CREATE TYPE "public"."user_role" AS ENUM('admin', 'client');--> statement-breakpoint
CREATE TABLE "alerts" (
	"id" text PRIMARY KEY NOT NULL,
	"client_id" text,
	"type" text NOT NULL,
	"message" text NOT NULL,
	"level" "alert_level" DEFAULT 'warning' NOT NULL,
	"resolved" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "audit_log" (
	"id" text PRIMARY KEY NOT NULL,
	"actor_user_id" text NOT NULL,
	"acting_as_client_id" text,
	"client_id" text,
	"action" text NOT NULL,
	"target_type" text NOT NULL,
	"target_id" text,
	"details" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "campaign_media" (
	"campaign_id" text NOT NULL,
	"media_id" text NOT NULL,
	"position" integer NOT NULL,
	CONSTRAINT "campaign_media_campaign_id_media_id_pk" PRIMARY KEY("campaign_id","media_id")
);
--> statement-breakpoint
CREATE TABLE "campaign_screens" (
	"campaign_id" text NOT NULL,
	"screen_id" text NOT NULL,
	CONSTRAINT "campaign_screens_campaign_id_screen_id_pk" PRIMARY KEY("campaign_id","screen_id")
);
--> statement-breakpoint
CREATE TABLE "campaign_xibo_events" (
	"id" text PRIMARY KEY NOT NULL,
	"campaign_id" text NOT NULL,
	"xibo_event_id" integer NOT NULL,
	"display_group_id" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "campaign_xibo_events_xibo_event_id_unique" UNIQUE("xibo_event_id")
);
--> statement-breakpoint
CREATE TABLE "campaigns" (
	"id" text PRIMARY KEY NOT NULL,
	"client_id" text NOT NULL,
	"name" text NOT NULL,
	"frequency" "campaign_frequency" NOT NULL,
	"weekdays" integer[] DEFAULT '{}'::integer[] NOT NULL,
	"all_day" boolean DEFAULT false NOT NULL,
	"start_time" text,
	"end_time" text,
	"start_date" date NOT NULL,
	"end_date" date,
	"mode" "campaign_mode" NOT NULL,
	"status" "campaign_status" DEFAULT 'active' NOT NULL,
	"priority" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "campaigns_weekdays_check" CHECK ("campaigns"."weekdays" <@ ARRAY[1,2,3,4,5,6,7]::integer[] AND ("campaigns"."frequency" <> 'weekdays' OR cardinality("campaigns"."weekdays") > 0)),
	CONSTRAINT "campaigns_times_check" CHECK (("all_day" AND "start_time" IS NULL AND "end_time" IS NULL) OR (NOT "all_day" AND "start_time" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' AND ("end_time" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' OR "end_time" = '24:00'))),
	CONSTRAINT "campaigns_dates_check" CHECK ("campaigns"."end_date" IS NULL OR "campaigns"."end_date" >= "campaigns"."start_date")
);
--> statement-breakpoint
CREATE TABLE "clients" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"city" text,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "express_broadcast_screens" (
	"broadcast_id" text NOT NULL,
	"screen_id" text NOT NULL,
	CONSTRAINT "express_broadcast_screens_broadcast_id_screen_id_pk" PRIMARY KEY("broadcast_id","screen_id")
);
--> statement-breakpoint
CREATE TABLE "express_broadcasts" (
	"id" text PRIMARY KEY NOT NULL,
	"client_id" text NOT NULL,
	"media_id" text NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone NOT NULL,
	"status" "express_status" DEFAULT 'pending' NOT NULL,
	"xibo_event_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "express_broadcasts_xibo_event_id_unique" UNIQUE("xibo_event_id"),
	CONSTRAINT "express_broadcasts_period_check" CHECK ("express_broadcasts"."ends_at" > "express_broadcasts"."starts_at")
);
--> statement-breakpoint
CREATE TABLE "jobs" (
	"id" text PRIMARY KEY NOT NULL,
	"client_id" text,
	"type" text NOT NULL,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" "job_status" DEFAULT 'pending' NOT NULL,
	"current_step" text,
	"steps" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	CONSTRAINT "jobs_attempts_check" CHECK ("jobs"."attempts" >= 0)
);
--> statement-breakpoint
CREATE TABLE "media" (
	"id" text PRIMARY KEY NOT NULL,
	"client_id" text NOT NULL,
	"name" text NOT NULL,
	"type" "media_type" NOT NULL,
	"size_bytes" bigint NOT NULL,
	"mime_type" text NOT NULL,
	"xibo_media_id" integer,
	"thumbnail_path" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "media_xibo_media_id_unique" UNIQUE("xibo_media_id"),
	CONSTRAINT "media_size_check" CHECK ("media"."size_bytes" >= 0)
);
--> statement-breakpoint
CREATE TABLE "screen_items" (
	"id" text PRIMARY KEY NOT NULL,
	"screen_id" text NOT NULL,
	"media_id" text NOT NULL,
	"position" integer NOT NULL,
	"duration_seconds" integer,
	"from_at" timestamp with time zone,
	"to_at" timestamp with time zone,
	"xibo_widget_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "screen_items_position_check" CHECK ("screen_items"."position" >= 0),
	CONSTRAINT "screen_items_duration_check" CHECK ("screen_items"."duration_seconds" IS NULL OR "screen_items"."duration_seconds" > 0),
	CONSTRAINT "screen_items_period_check" CHECK ("screen_items"."from_at" IS NULL OR "screen_items"."to_at" IS NULL OR "screen_items"."to_at" > "screen_items"."from_at")
);
--> statement-breakpoint
CREATE TABLE "screens" (
	"id" text PRIMARY KEY NOT NULL,
	"client_id" text,
	"name" text NOT NULL,
	"xibo_display_id" integer NOT NULL,
	"xibo_display_group_id" integer,
	"xibo_playlist_id" integer,
	"xibo_layout_id" integer,
	"xibo_campaign_id" integer,
	"xibo_folder_id" integer,
	"online" boolean DEFAULT false NOT NULL,
	"media_status" "screen_media_status",
	"last_seen_at" timestamp with time zone,
	"last_screenshot_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "screens_xibo_display_id_unique" UNIQUE("xibo_display_id")
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" text PRIMARY KEY NOT NULL,
	"email" text NOT NULL,
	"name" text NOT NULL,
	"role" "user_role" NOT NULL,
	"client_id" text,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "users_email_unique" UNIQUE("email"),
	CONSTRAINT "users_role_client_check" CHECK (("users"."role" = 'admin' AND "users"."client_id" IS NULL) OR ("users"."role" = 'client' AND "users"."client_id" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "alerts" ADD CONSTRAINT "alerts_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_log" ADD CONSTRAINT "audit_log_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_log" ADD CONSTRAINT "audit_log_acting_as_client_id_clients_id_fk" FOREIGN KEY ("acting_as_client_id") REFERENCES "public"."clients"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_log" ADD CONSTRAINT "audit_log_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "campaign_media" ADD CONSTRAINT "campaign_media_campaign_id_campaigns_id_fk" FOREIGN KEY ("campaign_id") REFERENCES "public"."campaigns"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "campaign_media" ADD CONSTRAINT "campaign_media_media_id_media_id_fk" FOREIGN KEY ("media_id") REFERENCES "public"."media"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "campaign_screens" ADD CONSTRAINT "campaign_screens_campaign_id_campaigns_id_fk" FOREIGN KEY ("campaign_id") REFERENCES "public"."campaigns"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "campaign_screens" ADD CONSTRAINT "campaign_screens_screen_id_screens_id_fk" FOREIGN KEY ("screen_id") REFERENCES "public"."screens"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "campaign_xibo_events" ADD CONSTRAINT "campaign_xibo_events_campaign_id_campaigns_id_fk" FOREIGN KEY ("campaign_id") REFERENCES "public"."campaigns"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "campaigns" ADD CONSTRAINT "campaigns_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "express_broadcast_screens" ADD CONSTRAINT "express_broadcast_screens_broadcast_id_express_broadcasts_id_fk" FOREIGN KEY ("broadcast_id") REFERENCES "public"."express_broadcasts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "express_broadcast_screens" ADD CONSTRAINT "express_broadcast_screens_screen_id_screens_id_fk" FOREIGN KEY ("screen_id") REFERENCES "public"."screens"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "express_broadcasts" ADD CONSTRAINT "express_broadcasts_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "express_broadcasts" ADD CONSTRAINT "express_broadcasts_media_id_media_id_fk" FOREIGN KEY ("media_id") REFERENCES "public"."media"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "media" ADD CONSTRAINT "media_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "screen_items" ADD CONSTRAINT "screen_items_screen_id_screens_id_fk" FOREIGN KEY ("screen_id") REFERENCES "public"."screens"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "screen_items" ADD CONSTRAINT "screen_items_media_id_media_id_fk" FOREIGN KEY ("media_id") REFERENCES "public"."media"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "screens" ADD CONSTRAINT "screens_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "alerts_client_id_idx" ON "alerts" USING btree ("client_id");--> statement-breakpoint
CREATE INDEX "audit_log_client_id_idx" ON "audit_log" USING btree ("client_id");--> statement-breakpoint
CREATE INDEX "audit_log_acting_as_client_id_idx" ON "audit_log" USING btree ("acting_as_client_id");--> statement-breakpoint
CREATE INDEX "audit_log_created_at_idx" ON "audit_log" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "campaign_media_media_id_idx" ON "campaign_media" USING btree ("media_id");--> statement-breakpoint
CREATE INDEX "campaign_screens_screen_id_idx" ON "campaign_screens" USING btree ("screen_id");--> statement-breakpoint
CREATE INDEX "campaign_xibo_events_campaign_id_idx" ON "campaign_xibo_events" USING btree ("campaign_id");--> statement-breakpoint
CREATE INDEX "campaigns_client_id_idx" ON "campaigns" USING btree ("client_id");--> statement-breakpoint
CREATE INDEX "express_broadcast_screens_screen_id_idx" ON "express_broadcast_screens" USING btree ("screen_id");--> statement-breakpoint
CREATE INDEX "express_broadcasts_client_id_idx" ON "express_broadcasts" USING btree ("client_id");--> statement-breakpoint
CREATE INDEX "jobs_client_id_idx" ON "jobs" USING btree ("client_id");--> statement-breakpoint
CREATE INDEX "jobs_status_idx" ON "jobs" USING btree ("status");--> statement-breakpoint
CREATE INDEX "media_client_id_idx" ON "media" USING btree ("client_id");--> statement-breakpoint
CREATE INDEX "screen_items_screen_id_idx" ON "screen_items" USING btree ("screen_id");--> statement-breakpoint
CREATE INDEX "screen_items_media_id_idx" ON "screen_items" USING btree ("media_id");--> statement-breakpoint
CREATE INDEX "screens_client_id_idx" ON "screens" USING btree ("client_id");--> statement-breakpoint
CREATE INDEX "users_client_id_idx" ON "users" USING btree ("client_id");