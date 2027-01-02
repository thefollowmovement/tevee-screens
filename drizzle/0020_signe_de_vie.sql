CREATE TABLE "service_heartbeat" (
	"id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
	"last_run_at" timestamp with time zone NOT NULL,
	"last_sync_ok_at" timestamp with time zone,
	"resumed_at" timestamp with time zone,
	CONSTRAINT "service_heartbeat_single_row" CHECK ("service_heartbeat"."id" = 1)
);
