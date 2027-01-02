CREATE TABLE "user_restaurants" (
	"user_id" text NOT NULL,
	"restaurant_id" text NOT NULL,
	"client_id" text NOT NULL,
	CONSTRAINT "user_restaurants_user_id_restaurant_id_pk" PRIMARY KEY("user_id","restaurant_id")
);
--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "limited_to_restaurants" boolean DEFAULT false NOT NULL;--> statement-breakpoint
-- Écrit avant la clé étrangère composée qui la vise (drizzle-kit la plaçait après).
ALTER TABLE "users" ADD CONSTRAINT "users_id_client_id_unique" UNIQUE("id","client_id");--> statement-breakpoint
ALTER TABLE "user_restaurants" ADD CONSTRAINT "user_restaurants_user_client_fk" FOREIGN KEY ("user_id","client_id") REFERENCES "public"."users"("id","client_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_restaurants" ADD CONSTRAINT "user_restaurants_restaurant_client_fk" FOREIGN KEY ("restaurant_id","client_id") REFERENCES "public"."restaurants"("id","client_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "user_restaurants_restaurant_id_idx" ON "user_restaurants" USING btree ("restaurant_id");--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_limited_client_check" CHECK (NOT "users"."limited_to_restaurants" OR "users"."role" = 'client');