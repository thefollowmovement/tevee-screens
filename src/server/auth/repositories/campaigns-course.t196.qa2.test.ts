// T196 (QA, tour 2) — la requête unique de verrou du gérant ne prend parmi les
// NOUVEAUX écrans que ceux du client de la campagne. Vrai PostgreSQL.
//   - Écran d'un autre client (ou sans client) tenu `FOR UPDATE` : refus
//     « introuvable » SANS attente, pour chaque compte.
//   - Écran qui passe de A à B pendant la modification : attendu, relu, refusé.
//   - Écran qui passe de B à A pendant la modification (limite connue : pris
//     plus tard, hors de l'ordre croissant) : jamais de lien vers un écran qui
//     n'est pas à A, jamais le nom de l'écran de B dans un refus.
// Pas de date fixe : la campagne commence dans 30 jours (heure de Paris).
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDataAccess, type AccessContext, type DataAccess } from "@/server/auth";
import { addDays, parisDayOf } from "@/server/campaigns/calendar";
import { createDatabase, type DatabaseHandle } from "@/server/db/client";
import { auditLog, campaignScreens, campaigns, clients, jobs, restaurants, screens, userRestaurants, users } from "@/server/db/schema";
import { demarrerPostgres, POSTGRES_BIN, type PostgresReel } from "@/test-utils/postgres-reel";
import { AccessDeniedError, NotFoundError } from "../errors";

describe.skipIf(!POSTGRES_BIN)("T196 QA tour 2 — nouveaux écrans d'un autre client jamais verrouillés (vrai PostgreSQL)", () => {
  let pg: PostgresReel;
  let web: DatabaseHandle;
  let direct: DatabaseHandle;
  let observer: DatabaseHandle;
  let data: DataAccess;
  const ids = { A: "", B: "", rA: "", rB: "", admin: "", userA: "", gerant: "", vitrine: "", salle: "", screenB: "", free: "", campaign: "" };
  const B_NAME = "Comptoir pains";
  let gerant: AccessContext;
  let franchise: AccessContext;
  let adminAsA: AccessContext;
  let admin: AccessContext;
  let start = "";

  beforeAll(async () => {
    pg = await demarrerPostgres("Mdp-Factice-196-qa2");
    await pg.creerBase("course_t196_qa2");
    direct = createDatabase(pg.url("course_t196_qa2"));
    web = createDatabase(pg.url("course_t196_qa2"));
    observer = createDatabase(pg.url("course_t196_qa2"));
    await direct.migrate();
    data = createDataAccess(web.db);
    const { db } = direct;
    ids.A = (await db.insert(clients).values({ name: "Le Comptoir QA2" }).returning())[0]!.id;
    ids.B = (await db.insert(clients).values({ name: "Boulangerie QA2" }).returning())[0]!.id;
    ids.rA = (await db.insert(restaurants).values({ clientId: ids.A, name: "Bastille" }).returning())[0]!.id;
    ids.rB = (await db.insert(restaurants).values({ clientId: ids.B, name: "Boulangerie" }).returning())[0]!.id;
    ids.admin = (await db.insert(users).values({ email: "qa2-196-admin@example.com", name: "Admin", role: "admin" }).returning())[0]!.id;
    ids.userA = (
      await db.insert(users).values({ email: "qa2-196a@example.com", name: "A", role: "client", clientId: ids.A }).returning()
    )[0]!.id;
    ids.gerant = (
      await db
        .insert(users)
        .values({ email: "qa2-196g@example.com", name: "Gérant", role: "client", clientId: ids.A, limitedToRestaurants: true })
        .returning()
    )[0]!.id;
    await db.insert(userRestaurants).values({ userId: ids.gerant, restaurantId: ids.rA, clientId: ids.A });
    gerant = { userId: ids.gerant, role: "client", clientId: ids.A, restaurantIds: [ids.rA] };
    franchise = { userId: ids.userA, role: "client", clientId: ids.A };
    adminAsA = { userId: ids.admin, role: "admin", clientId: null, actingAsClientId: ids.A };
    admin = { userId: ids.admin, role: "admin", clientId: null };
    start = addDays(parisDayOf(new Date()), 30);
  }, 180_000);
  afterAll(async () => {
    await observer?.close();
    await web?.close();
    await direct?.close();
    await pg?.arreter();
  }, 60_000);

  beforeEach(async () => {
    const { db } = direct;
    await db.delete(campaignScreens);
    await db.delete(campaigns);
    await db.delete(jobs);
    await db.delete(auditLog);
    await db.delete(screens);
    ids.vitrine = (
      await db.insert(screens).values({ clientId: ids.A, restaurantId: ids.rA, name: "Vitrine", xiboDisplayId: 1, xiboDisplayGroupId: 11 }).returning()
    )[0]!.id;
    ids.salle = (
      await db.insert(screens).values({ clientId: ids.A, restaurantId: ids.rA, name: "Salle", xiboDisplayId: 2, xiboDisplayGroupId: 12 }).returning()
    )[0]!.id;
    ids.screenB = (
      await db.insert(screens).values({ clientId: ids.B, restaurantId: ids.rB, name: B_NAME, xiboDisplayId: 3, xiboDisplayGroupId: 13 }).returning()
    )[0]!.id;
    ids.free = (await db.insert(screens).values({ clientId: null, name: "Nouvel écran", xiboDisplayId: 4 }).returning())[0]!.id;
    const [c] = await db
      .insert(campaigns)
      .values({ clientId: ids.A, name: "Soldes", frequency: "daily", allDay: true, startDate: start, mode: "replace", status: "paused" })
      .returning();
    ids.campaign = c!.id;
    await db.insert(campaignScreens).values({ campaignId: ids.campaign, screenId: ids.vitrine });
  });

  const errorOf = (p: Promise<unknown>) =>
    p.then(
      () => null,
      (e: unknown) => e,
    );
  const links = async () =>
    (await direct.db.select().from(campaignScreens).where(eq(campaignScreens.campaignId, ids.campaign))).map((l) => l.screenId).sort();
  const ownerOf = async (id: string) => (await direct.db.select().from(screens).where(eq(screens.id, id)))[0]!.clientId;
  const lockWaiters = async () =>
    Number(
      (
        (await observer.db.execute(
          sql`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
        )) as unknown as { n: number }[]
      )[0]?.n ?? 0,
    );
  async function untilWaiting(): Promise<void> {
    for (let i = 0; i < 300; i++) {
      if ((await lockWaiters()) > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error("aucune transaction n'attend de verrou");
  }

  /** Tient `screenId` `FOR UPDATE` ; `change` : écriture faite sous ce verrou (pas encore validée). */
  function holdUpdate(screenId: string, change?: { clientId: string | null; restaurantId: string | null }) {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const isLocked = new Promise<void>((resolve) => (locked = resolve));
    const done = direct.db.transaction(async (tx) => {
      await tx.execute(sql`select id from screens where id = ${screenId} for update`);
      if (change) await tx.update(screens).set(change).where(eq(screens.id, screenId));
      locked();
      await held;
    });
    return { isLocked, release, done };
  }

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
    ["setScreens", (ctx, screenIds) => data.campaigns.setScreens(ctx, ids.campaign, screenIds)],
    ["updateWithSyncJob", (ctx, screenIds) => data.campaigns.updateWithSyncJob(ctx, ids.campaign, { rule: rule(), mediaIds: [], screenIds })],
  ];
  const sameSpace: [string, () => AccessContext][] = [
    ["gérant", () => gerant],
    ["compte sans limite", () => franchise],
    ["admin dans l'espace de A", () => adminAsA],
  ];
  const TIMEOUT = "attente";
  const within = (p: Promise<unknown>, ms = 3_000) =>
    Promise.race([p, new Promise<typeof TIMEOUT>((resolve) => setTimeout(() => resolve(TIMEOUT), ms))]);

  describe("écran d'un autre client tenu FOR UPDATE : refus sans attente", () => {
    for (const [label, write] of writers) {
      for (const [account, ctx] of sameSpace) {
        for (const [what, target] of [
          ["écran de B", () => ids.screenB],
          ["écran sans client", () => ids.free],
        ] as const) {
          it(`${account}, ${label}, ${what} tenu par une autre transaction : « Écran introuvable. » tout de suite, aucun nom`, async () => {
            const other = holdUpdate(target());
            await other.isLocked;
            try {
              const outcome = await within(errorOf(write(ctx(), [ids.salle, target(), ids.vitrine])));
              expect(outcome).toBeInstanceOf(NotFoundError);
              expect((outcome as Error).message).toBe("Écran introuvable.");
              expect(JSON.stringify(outcome)).not.toContain(B_NAME);
              expect(await lockWaiters()).toBe(0);
            } finally {
              other.release();
              await other.done;
            }
            expect(await links()).toEqual([ids.vitrine]);
          }, 30_000);
        }
      }
      it(`admin global, ${label}, écran de B tenu : refus « autre client » sans attente`, async () => {
        const other = holdUpdate(ids.screenB);
        await other.isLocked;
        try {
          const outcome = await within(errorOf(write(admin, [ids.salle, ids.screenB])));
          expect(outcome).toBeInstanceOf(AccessDeniedError);
          expect((outcome as Error).message).toBe("Cet écran appartient à un autre client.");
        } finally {
          other.release();
          await other.done;
        }
        expect(await links()).toEqual([ids.vitrine]);
      }, 30_000);
    }
  });

  describe("écran qui change de client pendant la modification", () => {
    for (const [label, write] of writers) {
      it(`gérant, ${label}, écran de A donné à B pendant la modification : attendu, relu, « introuvable », aucun lien vers lui`, async () => {
        const move = holdUpdate(ids.salle, { clientId: ids.B, restaurantId: ids.rB });
        await move.isLocked;
        const writing = errorOf(write(gerant, [ids.vitrine, ids.salle]));
        await untilWaiting();
        move.release();
        await move.done;
        const error = await writing;
        expect(error).toBeInstanceOf(NotFoundError);
        expect((error as Error).message).toBe("Écran introuvable.");
        expect(await ownerOf(ids.salle)).toBe(ids.B);
        expect(await links()).toEqual([ids.vitrine]);
      }, 30_000);

      it(`gérant, ${label}, écran de B donné à A (pas encore validé) : refus « introuvable » sans attente ; après validation, ajout accepté`, async () => {
        const move = holdUpdate(ids.screenB, { clientId: ids.A, restaurantId: ids.rA });
        await move.isLocked;
        try {
          const outcome = await within(errorOf(write(gerant, [ids.vitrine, ids.screenB])));
          expect(outcome).toBeInstanceOf(NotFoundError);
          expect((outcome as Error).message).toBe("Écran introuvable.");
          expect(JSON.stringify(outcome)).not.toContain(B_NAME);
        } finally {
          move.release();
          await move.done;
        }
        expect(await links()).toEqual([ids.vitrine]);
        expect(await errorOf(write(gerant, [ids.vitrine, ids.screenB]))).toBeNull();
        expect(await links()).toEqual([ids.vitrine, ids.screenB].sort());
      }, 30_000);
    }

    it("gérant, écran de B donné à A à des instants variés pendant 12 modifications : jamais de lien vers un écran qui n'est pas à A, refus seulement « introuvable » ou annulation par PostgreSQL", async () => {
      for (let i = 0; i < 12; i++) {
        await direct.db.update(screens).set({ clientId: ids.B, restaurantId: ids.rB }).where(eq(screens.id, ids.screenB));
        await direct.db.delete(campaignScreens).where(eq(campaignScreens.campaignId, ids.campaign));
        await direct.db.insert(campaignScreens).values({ campaignId: ids.campaign, screenId: ids.vitrine });
        const move = holdUpdate(ids.screenB, { clientId: ids.A, restaurantId: ids.rA });
        await move.isLocked;
        const writing = errorOf(data.campaigns.setScreens(gerant, ids.campaign, [ids.salle, ids.screenB, ids.vitrine]));
        await new Promise((resolve) => setTimeout(resolve, i * 3));
        move.release();
        await move.done;
        const error = await writing;
        const linked = await links();
        if (error === null) {
          expect(await ownerOf(ids.screenB)).toBe(ids.A);
          expect(linked).toEqual([ids.salle, ids.screenB, ids.vitrine].sort());
        } else {
          const message = (error as Error).message;
          expect(message === "Écran introuvable." || /deadlock|could not serialize/i.test(message), message).toBe(true);
          expect(message).not.toContain(B_NAME);
          expect(linked).toEqual([ids.vitrine]);
        }
      }
    }, 60_000);
  });
});
