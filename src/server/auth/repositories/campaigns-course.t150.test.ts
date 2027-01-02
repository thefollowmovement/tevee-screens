// T150 — la course « l'admin retire l'écran du client A pendant que A l'ajoute
// à une campagne », sur un VRAI PostgreSQL (PGlite met les transactions en
// file : la course n'y existe pas). Deux connexions réelles, ordre forcé :
//   (1) l'admin tient le verrou de l'écran et le donne à B ; A ajoute l'écran
//       à sa campagne pendant ce temps : A attend, puis « écran introuvable »,
//       aucun lien (avant T150 : le lien vers l'écran de B était écrit) ;
//   (2) A tient le verrou partagé de l'écran (validation de sa transaction
//       ralentie) ; l'admin veut retirer l'écran : il attend, puis voit la
//       campagne de A et refuse en la nommant (jamais un lien orphelin).
// Même chose pour un compte limité à des restaurants (gérant). Pas de date
// fixe : la campagne commence dans 30 jours (heure de Paris).
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDataAccess, type AccessContext, type DataAccess } from "@/server/auth";
import { addDays, parisDayOf } from "@/server/campaigns/calendar";
import { createDatabase, type DatabaseHandle } from "@/server/db/client";
import { auditLog, campaignScreens, campaigns, clients, jobs, restaurants, screens, userRestaurants, users } from "@/server/db/schema";
import { demarrerPostgres, POSTGRES_BIN, type PostgresReel } from "@/test-utils/postgres-reel";
import { NotFoundError } from "../errors";
import { ScreenInCampaignsError } from "./campaign-release";

describe.skipIf(!POSTGRES_BIN)("T150 — campagne et retrait d'un écran au même moment (vrai PostgreSQL)", () => {
  let pg: PostgresReel;
  /** Connexion de l'app (garde). */
  let web: DatabaseHandle;
  /** Prépare, tient les verrous à la main et observe. */
  let direct: DatabaseHandle;
  let observer: DatabaseHandle;
  let data: DataAccess;
  const ids = { A: "", B: "", rA: "", rB: "", screen: "", other: "", campaign: "", admin: "", userA: "", gerant: "" };
  let admin: AccessContext;
  let franchise: AccessContext;
  let gerant: AccessContext;

  beforeAll(async () => {
    pg = await demarrerPostgres("Mdp-Factice-150");
    await pg.creerBase("course_t150");
    direct = createDatabase(pg.url("course_t150"));
    web = createDatabase(pg.url("course_t150"));
    observer = createDatabase(pg.url("course_t150"));
    await direct.migrate();
    data = createDataAccess(web.db);
    const { db } = direct;
    const [a] = await db.insert(clients).values({ name: "Le Comptoir" }).returning();
    const [b] = await db.insert(clients).values({ name: "Boulangerie" }).returning();
    ids.A = a!.id;
    ids.B = b!.id;
    ids.rA = (await db.insert(restaurants).values({ clientId: ids.A, name: "Bastille" }).returning())[0]!.id;
    ids.rB = (await db.insert(restaurants).values({ clientId: ids.B, name: "Boulangerie" }).returning())[0]!.id;
    ids.admin = (await db.insert(users).values({ email: "admin@example.com", name: "Admin", role: "admin" }).returning())[0]!.id;
    ids.userA = (await db.insert(users).values({ email: "a@example.com", name: "A", role: "client", clientId: ids.A }).returning())[0]!.id;
    ids.gerant = (
      await db
        .insert(users)
        .values({ email: "g@example.com", name: "Gérant", role: "client", clientId: ids.A, limitedToRestaurants: true })
        .returning()
    )[0]!.id;
    await db.insert(userRestaurants).values({ userId: ids.gerant, restaurantId: ids.rA, clientId: ids.A });
    admin = { userId: ids.admin, role: "admin", clientId: null };
    franchise = { userId: ids.userA, role: "client", clientId: ids.A };
    gerant = { userId: ids.gerant, role: "client", clientId: ids.A, restaurantIds: [ids.rA] };
  }, 180_000);
  afterAll(async () => {
    await observer?.close();
    await web?.close();
    await direct?.close();
    await pg?.arreter();
  }, 60_000);

  beforeEach(async () => {
    const { db } = direct;
    await db.execute(sql`drop trigger if exists lente on campaign_screens`);
    await db.delete(campaignScreens);
    await db.delete(campaigns);
    await db.delete(jobs);
    await db.delete(auditLog);
    await db.delete(screens);
    ids.screen = (
      await db.insert(screens).values({ clientId: ids.A, restaurantId: ids.rA, name: "Vitrine", xiboDisplayId: 1, xiboDisplayGroupId: 11 }).returning()
    )[0]!.id;
    // Deuxième écran de A, déjà dans la campagne (le gérant ne crée jamais de campagne sans écran).
    ids.other = (
      await db.insert(screens).values({ clientId: ids.A, restaurantId: ids.rA, name: "Salle", xiboDisplayId: 2, xiboDisplayGroupId: 12 }).returning()
    )[0]!.id;
    const start = addDays(parisDayOf(new Date()), 30);
    // En pause : aucune condition « prêt pour l'écran » en jeu, seulement la garde.
    const [c] = await db
      .insert(campaigns)
      .values({ clientId: ids.A, name: "Soldes", frequency: "daily", allDay: true, startDate: start, mode: "replace", status: "paused" })
      .returning();
    ids.campaign = c!.id;
    await db.insert(campaignScreens).values({ campaignId: ids.campaign, screenId: ids.other });
  });

  /** Attend qu'une requête de la base attende un verrou (l'autre transaction est bien bloquée). */
  async function untilWaitingForLock(): Promise<void> {
    for (let i = 0; i < 200; i++) {
      const rows = await observer.db.execute<{ n: number }>(
        sql`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
      );
      if (Number((rows as unknown as { n: number }[])[0]?.n ?? 0) > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error("aucune transaction n'attend de verrou");
  }

  const links = async () =>
    (await direct.db.select().from(campaignScreens).where(eq(campaignScreens.campaignId, ids.campaign))).map((l) => l.screenId).sort();
  const ownerOf = async (id: string) => (await direct.db.select().from(screens).where(eq(screens.id, id)))[0]!.clientId;

  it.each([
    ["compte sans limite de restaurants", () => franchise],
    ["gérant limité à son restaurant", () => gerant],
  ])("(1) %s : l'admin donne l'écran à B pendant l'ajout : « écran introuvable », aucun lien vers l'écran de B", async (_label, ctx) => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const isLocked = new Promise<void>((resolve) => (locked = resolve));
    // L'admin : verrou de la ligne de l'écran (comme `assignInTx`), changement de client, puis attente.
    const adminTx = direct.db.transaction(async (tx) => {
      await tx.execute(sql`select id from screens where id = ${ids.screen} for update`);
      await tx.update(screens).set({ clientId: ids.B, restaurantId: ids.rB }).where(eq(screens.id, ids.screen));
      locked();
      await held;
    });
    await isLocked;
    const adding = data.campaigns.setScreens(ctx(), ids.campaign, [ids.other, ids.screen]).then(
      () => null,
      (e: unknown) => e,
    );
    await untilWaitingForLock();
    release();
    await adminTx;
    const error = await adding;
    expect(error).toBeInstanceOf(NotFoundError);
    expect((error as Error).message).toBe("Écran introuvable.");
    expect(await ownerOf(ids.screen)).toBe(ids.B);
    expect(await links()).toEqual([ids.other]);
  }, 60_000);

  it("(2) A ajoute l'écran (validation ralentie) pendant que l'admin le retire : l'admin attend, puis refuse en nommant la campagne", async () => {
    // Déclencheur « deferred » : la transaction de A garde ses verrous pendant sa validation.
    await direct.db.execute(
      sql.raw(`create or replace function lente() returns trigger language plpgsql as $$ begin perform pg_sleep(0.8); return null; end $$`),
    );
    await direct.db.execute(
      sql`create constraint trigger lente after insert on campaign_screens deferrable initially deferred for each row execute function lente()`,
    );
    const adding = data.campaigns.setScreens(franchise, ids.campaign, [ids.other, ids.screen]);
    // A tient déjà le verrou partagé de l'écran (requête en cours dans pg_sleep).
    let sleeping = false;
    for (let i = 0; i < 200 && !sleeping; i++) {
      const rows = (await observer.db.execute(
        sql`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event = 'PgSleep'`,
      )) as unknown as { n: number }[];
      sleeping = Number(rows[0]?.n ?? 0) > 0;
      if (!sleeping) await new Promise((resolve) => setTimeout(resolve, 10));
    }
    if (!sleeping) throw new Error("la validation de A n'a jamais été vue en cours");
    const removing = data.screens.assignWithXiboJob(admin, ids.screen, ids.B, { name: "Four" }).then(
      () => null,
      (e: unknown) => e,
    );
    await adding;
    const error = await removing;
    expect(error).toBeInstanceOf(ScreenInCampaignsError);
    expect((error as Error).message).toContain("Soldes");
    expect(await ownerOf(ids.screen)).toBe(ids.A);
    expect(await links()).toEqual([ids.other, ids.screen].sort());
  }, 60_000);
});
