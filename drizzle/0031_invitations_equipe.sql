ALTER TABLE "invitations" ALTER COLUMN "client_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "invitations" ADD COLUMN "user_role" "user_role" DEFAULT 'client' NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_id_role_unique" UNIQUE("id","role");--> statement-breakpoint
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_user_role_fk" FOREIGN KEY ("user_id","user_role") REFERENCES "public"."users"("id","role") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_user_client_fk" FOREIGN KEY ("user_id","client_id") REFERENCES "public"."users"("id","client_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_role_client_check" CHECK (("invitations"."user_role" = 'admin' AND "invitations"."client_id" IS NULL) OR ("invitations"."user_role" = 'client' AND "invitations"."client_id" IS NOT NULL));