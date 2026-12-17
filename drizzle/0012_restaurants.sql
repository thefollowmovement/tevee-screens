CREATE TABLE "restaurants" (
	"id" text PRIMARY KEY NOT NULL,
	"client_id" text NOT NULL,
	"name" text NOT NULL,
	"closing_time" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "restaurants_id_client_id_unique" UNIQUE("id","client_id"),
	CONSTRAINT "restaurants_closing_time_check" CHECK ("restaurants"."closing_time" IS NULL OR "restaurants"."closing_time" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$')
);
--> statement-breakpoint
ALTER TABLE "screens" ADD COLUMN "restaurant_id" text;--> statement-breakpoint
ALTER TABLE "restaurants" ADD CONSTRAINT "restaurants_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "restaurants_client_name_idx" ON "restaurants" USING btree ("client_id",lower(btrim("name")));--> statement-breakpoint
-- Reprise des données (écrit à la main) : chaque client existant reçoit un
-- restaurant par défaut, nommé comme lui, qui reprend tous ses écrans attribués.
-- Les écrans libres restent sans restaurant.
INSERT INTO "restaurants" ("id", "client_id", "name")
SELECT gen_random_uuid()::text, "id", COALESCE(NULLIF(btrim("name"), ''), 'Restaurant') FROM "clients";--> statement-breakpoint
UPDATE "screens" SET "restaurant_id" = "restaurants"."id"
FROM "restaurants"
WHERE "restaurants"."client_id" = "screens"."client_id";--> statement-breakpoint
ALTER TABLE "screens" ADD CONSTRAINT "screens_restaurant_client_fk" FOREIGN KEY ("restaurant_id","client_id") REFERENCES "public"."restaurants"("id","client_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "screens_restaurant_id_idx" ON "screens" USING btree ("restaurant_id");--> statement-breakpoint
ALTER TABLE "screens" ADD CONSTRAINT "screens_restaurant_client_check" CHECK (("screens"."client_id" IS NULL) = ("screens"."restaurant_id" IS NULL));--> statement-breakpoint
-- Écrit à la main : quand une écriture donne un client à un écran sans préciser
-- de restaurant (ou change de client sans changer de restaurant), la base prend
-- le restaurant du client s'il n'en a qu'un ; s'il en a plusieurs, le
-- restaurant reste vide et la contrainte screens_restaurant_client_check refuse
-- l'écriture. Écran libéré (client vide) : restaurant vidé. Un restaurant donné
-- explicitement n'est jamais remplacé (la clé étrangère composée refuse celui
-- d'un autre client).
CREATE FUNCTION "screens_default_restaurant"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  only_restaurant text;
BEGIN
  IF NEW.client_id IS NULL THEN
    NEW.restaurant_id := NULL;
  ELSIF NEW.restaurant_id IS NULL
     OR (TG_OP = 'UPDATE' AND NEW.client_id IS DISTINCT FROM OLD.client_id
         AND NEW.restaurant_id IS NOT DISTINCT FROM OLD.restaurant_id) THEN
    SELECT CASE WHEN count(*) = 1 THEN min(id) END INTO only_restaurant
      FROM restaurants WHERE client_id = NEW.client_id;
    NEW.restaurant_id := only_restaurant;
  END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER "screens_default_restaurant" BEFORE INSERT OR UPDATE OF "client_id", "restaurant_id" ON "screens"
FOR EACH ROW EXECUTE FUNCTION "screens_default_restaurant"();
