// T196 — verrous des écrans d'une campagne, sur un VRAI PostgreSQL (PGlite met
// les transactions en file : ni course ni interblocage n'y existent).
//   (1) Gérant qui modifie une campagne : écrans déjà liés et nouveaux écrans
//       verrouillés dans UN seul ordre croissant. Un lancement express prend
//       ses écrans dans l'ordre croissant (`FOR UPDATE` trié, `createGroups`),
//       simulé ici par une transaction tenue à la main (le vrai
//       `createGroups` ne laisse pas choisir le moment où il prend le second
//       écran : l'ordre d'attente ne se pilote pas ; la QA l'a essayé avec le
//       vrai `createGroups`, campaigns-course.t196.qa.test.ts) : il tient l'écran
//       « petit », la modification (écran « grand » déjà lié, « petit »
//       ajouté) l'attend, puis il prend le « grand ». Avant T196 la
//       modification tenait déjà le « grand » : interblocage, PostgreSQL
//       annulait l'une des deux. Après : les deux passent.
//   (2) Refus et isolation inchangés (écran de B, écran d'un autre restaurant,
//       campagne partagée), compte limité et compte sans limite. Tour 2 : le
//       gérant de A ne verrouille jamais l'écran de B (il ne l'attend pas).
//   (3) Copie d'une campagne pendant le départ d'un écran (reprise T150).
//   (4) Écrans d'une campagne écrits par l'admin global pendant le départ
//       d'un écran, et écriture brute d'une diffusion express par l'admin
//       global au même moment (reprises T150).
// Pas de date fixe : la campagne commence dans 30 jours (heure de Paris).
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { translate } from "@/i18n";
import { createDataAccess, type AccessContext, type DataAccess } from "@/server/auth";
import { addDays, parisDayOf } from "@/server/campaigns/calendar";
import { createDatabase, type DatabaseHandle } from "@/server/db/client";
import {
  auditLog,
  campaignScreens,
  campaigns,
  clients,
  expressBroadcasts,
  jobs,
  media,
  restaurants,
  screens,
  userRestaurants,
  users,
} from "@/server/db/schema";
import { demarrerPostgres, POSTGRES_BIN, type PostgresReel } from "@/test-utils/postgres-reel";
import { AccessDeniedError, NotFoundError } from "../errors";
import { ScreenInCampaignsError } from "./campaign-release";
import { CAMPAIGN_SHARED_DENIED } from "./shared-scope";

describe.skipIf(!POSTGRES_BIN)("T196 — verrous des écrans d'une campagne (vrai PostgreSQL)", () => {
  let pg: PostgresReel;
  /** Connexion de l'app (garde). */
  let web: DatabaseHandle;
  /** Prépare, tient les verrous à la main et observe. */
  let direct: DatabaseHandle;
  let observer: DatabaseHandle;
  let data: DataAccess;
  const ids = {
    A: "",
    B: "",
    rA: "",
    rA2: "",
    rB: "",
    low: "",
    high: "",
    elsewhere: "",
    screenB: "",
    campaign: "",
    admin: "",
    userA: "",
    gerant: "",
    media: "",
  };
  let admin: AccessContext;
  let franchise: AccessContext;
  let gerant: AccessContext;
  let start = "";

  beforeAll(async () => {
    pg = await demarrerPostgres("Mdp-Factice-196");
    await pg.creerBase("course_t196");
    direct = createDatabase(pg.url("course_t196"));
    web = createDatabase(pg.url("course_t196"));
    observer = createDatabase(pg.url("course_t196"));
    await direct.migrate();
    data = createDataAccess(web.db);
    const { db } = direct;
    ids.A = (await db.insert(clients).values({ name: "Le Comptoir" }).returning())[0]!.id;
    ids.B = (await db.insert(clients).values({ name: "Boulangerie" }).returning())[0]!.id;
    ids.rA = (await db.insert(restaurants).values({ clientId: ids.A, name: "Bastille" }).returning())[0]!.id;
    ids.rA2 = (await db.insert(restaurants).values({ clientId: ids.A, name: "Nation" }).returning())[0]!.id;
    ids.rB = (await db.insert(restaurants).values({ clientId: ids.B, name: "Boulangerie" }).returning())[0]!.id;
    ids.admin = (await db.insert(users).values({ email: "admin196@example.com", name: "Admin", role: "admin" }).returning())[0]!.id;
    ids.userA = (
      await db.insert(users).values({ email: "a196@example.com", name: "A", role: "client", clientId: ids.A }).returning()
    )[0]!.id;
    ids.gerant = (
      await db
        .insert(users)
        .values({ email: "g196@example.com", name: "Gérant", role: "client", clientId: ids.A, limitedToRestaurants: true })
        .returning()
    )[0]!.id;
    await db.insert(userRestaurants).values({ userId: ids.gerant, restaurantId: ids.rA, clientId: ids.A });
    admin = { userId: ids.admin, role: "admin", clientId: null };
    franchise = { userId: ids.userA, role: "client", clientId: ids.A };
    gerant = { userId: ids.gerant, role: "client", clientId: ids.A, restaurantIds: [ids.rA] };
    start = addDays(parisDayOf(new Date()), 30);
    ids.media = (
      await db.insert(media).values({ clientId: ids.A, name: "Promo café", type: "image", sizeBytes: 1000, mimeType: "image/png" }).returning()
    )[0]!.id;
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
    await db.delete(expressBroadcasts);
    await db.delete(jobs);
    await db.delete(auditLog);
    await db.delete(screens);
    // Deux écrans du restaurant du gérant ; « petit » et « grand » selon l'ordre des identifiants.
    const two = await db
      .insert(screens)
      .values([
        { clientId: ids.A, restaurantId: ids.rA, name: "Vitrine", xiboDisplayId: 1, xiboDisplayGroupId: 11 },
        { clientId: ids.A, restaurantId: ids.rA, name: "Salle", xiboDisplayId: 2, xiboDisplayGroupId: 12 },
      ])
      .returning();
    [ids.low, ids.high] = two.map((s) => s.id).sort();
    ids.elsewhere = (
      await db.insert(screens).values({ clientId: ids.A, restaurantId: ids.rA2, name: "Terrasse", xiboDisplayId: 3, xiboDisplayGroupId: 13 }).returning()
    )[0]!.id;
    ids.screenB = (
      await db.insert(screens).values({ clientId: ids.B, restaurantId: ids.rB, name: "Comptoir pains", xiboDisplayId: 4, xiboDisplayGroupId: 14 }).returning()
    )[0]!.id;
    // En pause : aucune condition « prêt pour l'écran » en jeu, seulement la garde et les verrous.
    const [c] = await db
      .insert(campaigns)
      .values({ clientId: ids.A, name: "Soldes", frequency: "daily", allDay: true, startDate: start, mode: "replace", status: "paused" })
      .returning();
    ids.campaign = c!.id;
    await db.insert(campaignScreens).values({ campaignId: ids.campaign, screenId: ids.high });
  });

  /** Attend qu'une requête de la base attende un verrou (l'autre transaction est bien bloquée). */
  async function untilWaitingForLock(): Promise<void> {
    for (let i = 0; i < 200; i++) {
      const rows = (await observer.db.execute(
        sql`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
      )) as unknown as { n: number }[];
      if (Number(rows[0]?.n ?? 0) > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error("aucune transaction n'attend de verrou");
  }

  const errorOf = (p: Promise<unknown>) =>
    p.then(
      () => null,
      (e: unknown) => e,
    );
  const links = async (campaignId = ids.campaign) =>
    (await direct.db.select().from(campaignScreens).where(eq(campaignScreens.campaignId, campaignId))).map((l) => l.screenId).sort();
  const ownerOf = async (id: string) => (await direct.db.select().from(screens).where(eq(screens.id, id)))[0]!.clientId;

  const rule = () => ({
    name: "Soldes",
    frequency: "daily" as const,
    weekdays: [],
    allDay: true,
    startTime: null,
    endTime: null,
    startDate: start,
    endDate: null,
    mode: "replace" as const,
  });
  const writers: [string, (ctx: AccessContext, screenIds: string[]) => Promise<unknown>][] = [
    ["écrans seuls (setScreens)", (ctx, screenIds) => data.campaigns.setScreens(ctx, ids.campaign, screenIds)],
    [
      "formulaire complet (updateWithSyncJob)",
      (ctx, screenIds) => data.campaigns.updateWithSyncJob(ctx, ids.campaign, { rule: rule(), mediaIds: [], screenIds }),
    ],
  ];
  const accounts: [string, () => AccessContext][] = [
    ["gérant limité à son restaurant", () => gerant],
    ["compte sans limite de restaurants", () => franchise],
  ];

  describe("(1) modification et lancement express au même moment : un seul ordre de verrous, jamais d'interblocage", () => {
    for (const [account, ctx] of accounts) {
      it.each(writers)(`${account}, %s : l'écran « petit » ajouté pendant qu'un lancement tient « petit » puis veut « grand »`, async (_label, write) => {
        let lowLocked!: () => void;
        const isLowLocked = new Promise<void>((resolve) => (lowLocked = resolve));
        let goOn!: () => void;
        const mayTakeHigh = new Promise<void>((resolve) => (goOn = resolve));
        // Le lancement express : verrous des écrans dans l'ordre croissant (`createGroups`).
        const express = errorOf(
          direct.db.transaction(async (tx) => {
            await tx.execute(sql`select id from screens where id = ${ids.low} for update`);
            lowLocked();
            await mayTakeHigh;
            await tx.execute(sql`select id from screens where id = ${ids.high} for update`);
          }),
        );
        await isLowLocked;
        const modification = errorOf(write(ctx(), [ids.high, ids.low]));
        await untilWaitingForLock();
        goOn();
        const [expressError, modificationError] = await Promise.all([express, modification]);
        // Avant T196 (gérant) : « deadlock detected » pour l'une des deux transactions.
        expect(expressError).toBeNull();
        expect(modificationError).toBeNull();
        expect(await links()).toEqual([ids.low, ids.high]);
      }, 60_000);
    }
  });

  describe("(2) refus et messages inchangés, isolation A/B", () => {
    for (const [account, ctx] of accounts) {
      it.each(writers)(`${account}, %s : l'écran de B est « introuvable », rien n'est écrit`, async (_label, write) => {
        const error = await errorOf(write(ctx(), [ids.high, ids.screenB]));
        expect(error).toBeInstanceOf(NotFoundError);
        expect((error as Error).message).toBe("Écran introuvable.");
        expect(await links()).toEqual([ids.high]);
        expect(await ownerOf(ids.screenB)).toBe(ids.B);
      }, 30_000);
    }

    it.each(writers)("gérant, %s : écran d'un autre restaurant ajouté : « introuvable » ; campagne déjà partagée : refus lisible", async (_label, write) => {
      const added = await errorOf(write(gerant, [ids.high, ids.elsewhere]));
      expect(added).toBeInstanceOf(NotFoundError);
      expect((added as Error).message).toBe("Écran introuvable.");
      expect(await links()).toEqual([ids.high]);
      await direct.db.insert(campaignScreens).values({ campaignId: ids.campaign, screenId: ids.elsewhere });
      const shared = await errorOf(write(gerant, [ids.high, ids.low]));
      expect(shared).toBeInstanceOf(AccessDeniedError);
      expect((shared as Error).message).toBe(CAMPAIGN_SHARED_DENIED);
      expect(await links()).toEqual([ids.high, ids.elsewhere].sort());
      // Le compte sans limite modifie la même campagne.
      expect(await errorOf(write(franchise, [ids.high, ids.low]))).toBeNull();
      expect(await links()).toEqual([ids.low, ids.high]);
    }, 30_000);

    it.each(writers)("gérant, %s : écran de B tenu par une transaction de B : « introuvable » tout de suite, aucun verrou attendu", async (_label, write) => {
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      let locked!: () => void;
      const isLocked = new Promise<void>((resolve) => (locked = resolve));
      const otherTx = direct.db.transaction(async (tx) => {
        await tx.execute(sql`select id from screens where id = ${ids.screenB} for update`);
        locked();
        await held;
      });
      await isLocked;
      try {
        const waited = new Promise<"attente">((resolve) => setTimeout(() => resolve("attente"), 3_000));
        const outcome = await Promise.race([errorOf(write(gerant, [ids.high, ids.screenB])), waited]);
        // Avant le tour 2 : la requête de verrou attendait la transaction de B (« attente »).
        expect(outcome).toBeInstanceOf(NotFoundError);
        expect((outcome as Error).message).toBe("Écran introuvable.");
        const waiting = (await observer.db.execute(
          sql`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
        )) as unknown as { n: number }[];
        expect(Number(waiting[0]?.n ?? 0)).toBe(0);
      } finally {
        release();
        await otherTx;
      }
      expect(await links()).toEqual([ids.high]);
    }, 60_000);

    it("gérant : identifiant d'écran mal formé « introuvable » (jamais une erreur de la base)", async () => {
      const error = await errorOf(data.campaigns.setScreens(gerant, ids.campaign, [ids.high, "x".repeat(200)]));
      expect(error).toBeInstanceOf(NotFoundError);
      expect((error as Error).message).toBe("Écran introuvable.");
      expect(await links()).toEqual([ids.high]);
    }, 30_000);
  });

  describe("(3) copie d'une campagne pendant le départ d'un écran", () => {
    beforeEach(async () => {
      await direct.db.insert(campaignScreens).values({ campaignId: ids.campaign, screenId: ids.low });
    });
    const copies = async () =>
      (await direct.db.select().from(campaigns).where(eq(campaigns.clientId, ids.A))).filter((c) => c.id !== ids.campaign);

    it.each([
      ["compte sans limite de restaurants", () => franchise, "copied"],
      ["gérant limité à son restaurant", () => gerant, "refused"],
    ] as const)("%s : l'admin donne l'écran à B pendant la copie : jamais de lien vers l'écran de B", async (_label, ctx, outcome) => {
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      let locked!: () => void;
      const isLocked = new Promise<void>((resolve) => (locked = resolve));
      const adminTx = direct.db.transaction(async (tx) => {
        await tx.execute(sql`select id from screens where id = ${ids.low} for update`);
        await tx.update(screens).set({ clientId: ids.B, restaurantId: ids.rB }).where(eq(screens.id, ids.low));
        locked();
        await held;
      });
      await isLocked;
      const copying = errorOf(data.campaigns.duplicate(ctx(), ids.campaign));
      await untilWaitingForLock();
      release();
      await adminTx;
      const error = await copying;
      expect(await ownerOf(ids.low)).toBe(ids.B);
      const made = await copies();
      if (outcome === "copied") {
        expect(error).toBeNull();
        expect(made).toHaveLength(1);
        expect(await links(made[0]!.id)).toEqual([ids.high]);
      } else {
        // Gérant : la copie ne garderait pas tous ses écrans : refus, comme une campagne qui n'est plus la sienne.
        expect(error).toBeInstanceOf(NotFoundError);
        expect((error as Error).message).toBe(new NotFoundError("campagne").message);
        expect(made).toHaveLength(0);
      }
      const all = await direct.db.select().from(campaignScreens);
      expect(all.filter((l) => l.screenId === ids.low).map((l) => l.campaignId)).toEqual([ids.campaign]);
    }, 60_000);

    it("copie d'abord (validation ralentie) : l'admin attend, puis refuse en nommant aussi la copie", async () => {
      await direct.db.execute(
        sql.raw(`create or replace function lente() returns trigger language plpgsql as $$ begin perform pg_sleep(0.8); return null; end $$`),
      );
      await direct.db.execute(
        sql`create constraint trigger lente after insert on campaign_screens deferrable initially deferred for each row execute function lente()`,
      );
      const copying = data.campaigns.duplicate(franchise, ids.campaign);
      let sleeping = false;
      for (let i = 0; i < 200 && !sleeping; i++) {
        const rows = (await observer.db.execute(
          sql`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event = 'PgSleep'`,
        )) as unknown as { n: number }[];
        sleeping = Number(rows[0]?.n ?? 0) > 0;
        if (!sleeping) await new Promise((resolve) => setTimeout(resolve, 10));
      }
      if (!sleeping) throw new Error("la validation de la copie n'a jamais été vue en cours");
      const removing = errorOf(data.screens.assignWithXiboJob(admin, ids.low, ids.B, { name: "Four" }));
      const copy = await copying;
      const error = await removing;
      expect(error).toBeInstanceOf(ScreenInCampaignsError);
      expect((error as Error).message).toContain(translate("fr", "campaigns.copyName", { name: "Soldes" }));
      expect(await ownerOf(ids.low)).toBe(ids.A);
      expect(await links(copy.id)).toEqual([ids.low, ids.high]);
    }, 60_000);
  });

  describe("(4) l'admin global écrit les écrans d'une campagne pendant le départ d'un écran", () => {
    it.each(writers)("%s : l'écran est donné à B pendant l'écriture : « écran introuvable », aucun lien vers l'écran de B", async (_label, write) => {
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      let locked!: () => void;
      const isLocked = new Promise<void>((resolve) => (locked = resolve));
      const adminTx = direct.db.transaction(async (tx) => {
        await tx.execute(sql`select id from screens where id = ${ids.low} for update`);
        await tx.update(screens).set({ clientId: ids.B, restaurantId: ids.rB }).where(eq(screens.id, ids.low));
        locked();
        await held;
      });
      await isLocked;
      const writing = errorOf(write(admin, [ids.high, ids.low]));
      await untilWaitingForLock();
      release();
      await adminTx;
      const error = await writing;
      expect(error).toBeInstanceOf(NotFoundError);
      expect((error as Error).message).toBe("Écran introuvable.");
      expect(await ownerOf(ids.low)).toBe(ids.B);
      expect(await links()).toEqual([ids.high]);
    }, 60_000);

    it("écriture brute d'une diffusion express (admin global) : l'écran est donné à B pendant l'écriture : « écran introuvable », rien d'écrit", async () => {
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      let locked!: () => void;
      const isLocked = new Promise<void>((resolve) => (locked = resolve));
      const adminTx = direct.db.transaction(async (tx) => {
        await tx.execute(sql`select id from screens where id = ${ids.low} for update`);
        await tx.update(screens).set({ clientId: ids.B, restaurantId: ids.rB }).where(eq(screens.id, ids.low));
        locked();
        await held;
      });
      await isLocked;
      const now = Date.now();
      const writing = errorOf(
        data.expressBroadcasts.create(admin, {
          clientId: ids.A,
          mediaId: ids.media,
          startsAt: new Date(now + 3_600_000),
          endsAt: new Date(now + 7_200_000),
          status: "pending",
          screenIds: [ids.high, ids.low],
        }),
      );
      await untilWaitingForLock();
      release();
      await adminTx;
      const error = await writing;
      expect(error).toBeInstanceOf(NotFoundError);
      expect((error as Error).message).toBe("Écran introuvable.");
      expect(await ownerOf(ids.low)).toBe(ids.B);
      expect(await direct.db.select().from(expressBroadcasts)).toEqual([]);
    }, 60_000);

    it("écriture d'abord (validation ralentie) : le départ attend, puis refuse en nommant la campagne", async () => {
      await direct.db.execute(
        sql.raw(`create or replace function lente() returns trigger language plpgsql as $$ begin perform pg_sleep(0.8); return null; end $$`),
      );
      await direct.db.execute(
        sql`create constraint trigger lente after insert on campaign_screens deferrable initially deferred for each row execute function lente()`,
      );
      const writing = data.campaigns.setScreens(admin, ids.campaign, [ids.high, ids.low]);
      let sleeping = false;
      for (let i = 0; i < 200 && !sleeping; i++) {
        const rows = (await observer.db.execute(
          sql`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event = 'PgSleep'`,
        )) as unknown as { n: number }[];
        sleeping = Number(rows[0]?.n ?? 0) > 0;
        if (!sleeping) await new Promise((resolve) => setTimeout(resolve, 10));
      }
      if (!sleeping) throw new Error("la validation de l'admin n'a jamais été vue en cours");
      const removing = errorOf(data.screens.assignWithXiboJob(admin, ids.low, ids.B, { name: "Four" }));
      await writing;
      const error = await removing;
      expect(error).toBeInstanceOf(ScreenInCampaignsError);
      expect((error as Error).message).toContain("Soldes");
      expect(await ownerOf(ids.low)).toBe(ids.A);
      expect(await links()).toEqual([ids.low, ids.high]);
    }, 60_000);
  });
});
