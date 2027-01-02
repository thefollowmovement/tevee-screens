CREATE TABLE "email_change_notices" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"kind" text NOT NULL,
	"to_email" text NOT NULL,
	"has_password" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"email_status" text DEFAULT 'pending' NOT NULL,
	"email_attempts" integer DEFAULT 0 NOT NULL,
	"email_next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"email_claimed_at" timestamp with time zone,
	"email_sent_at" timestamp with time zone,
	"email_last_error" text,
	CONSTRAINT "email_change_notices_kind_check" CHECK ("email_change_notices"."kind" IN ('old', 'new')),
	CONSTRAINT "email_change_notices_status_check" CHECK ("email_change_notices"."email_status" IN ('pending', 'sending', 'sent', 'failed'))
);
--> statement-breakpoint
ALTER TABLE "email_change_notices" ADD CONSTRAINT "email_change_notices_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "email_change_notices_user_id_idx" ON "email_change_notices" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "email_change_notices_queue_idx" ON "email_change_notices" USING btree ("email_next_attempt_at") WHERE "email_change_notices"."email_status" IN ('pending', 'sending');