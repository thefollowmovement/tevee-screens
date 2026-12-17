CREATE TABLE "service_state" (
	"id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
	"email_enabled" boolean,
	"email_disabled_reason" text,
	"email_last_ok_at" timestamp with time zone,
	"email_failing_since" timestamp with time zone,
	"email_last_error" text,
	"email_test_id" text,
	"email_test_requested_at" timestamp with time zone,
	"email_test_status" text,
	"email_test_finished_at" timestamp with time zone,
	"email_test_error" text,
	"disk_free_bytes" bigint,
	"disk_checked_at" timestamp with time zone,
	"disk_low_since" timestamp with time zone,
	CONSTRAINT "service_state_single_row" CHECK ("service_state"."id" = 1)
);
