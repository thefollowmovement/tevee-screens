// T196 (QA) — verrous des écrans d'une campagne contre le VRAI lancement d'une
// diffusion express (`createWithSyncJob` → `createGroups`, `FOR UPDATE` trié),
// sur un vrai PostgreSQL (PGlite met les transactions en file).
//
// Mise en place de l'interblocage d'avant T196, sans transaction express à la
// main : une transaction « témoin » tient l'écran le plus petit DÉJÀ lié à la
// campagne en partage (`FOR SHARE`). Le lancement express verrouille ses écrans
// dans l'ordre croissant et s'arrête sur cet écran (il tient déjà les plus
// petits). La modification du gérant arrive ensuite. Avant T196 elle prenait
// d'abord les écrans liés (compatibles avec le témoin), puis attendait les
// nouveaux, tenus par l'express : au départ du témoin, l'express attendait la
// modification et la modification l'express (« deadlock detected »). Après :
// la modification attend dès le premier écran, les deux passent.
// Pas de date fixe : la campagne commence dans 30 jours (heure de Paris).
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDataAccess, type AccessContext, type DataAccess } from "@/server/auth";
import { addDays, parisDayOf } from "@/server/campaigns/calendar";
import { createDatabase, type DatabaseHandle } from "@/server/db/client";
import {
  auditLog,
  campaignMedia,
  campaignScreens,
  campaigns,
  clients,
  expressBroadcastScreens,
  expressBroadcasts,
  jobs,
  media,
  restaurants,
  screens,
  userRestaurants,
  users,
} from "@/server/db/schema";
import { demarrerPostgres, POSTGRES_BIN, type PostgresReel } from "@/test-utils/postgres-reel";

describe.skipIf(!POSTGRES_BIN)("T196 QA — modification d'une campagne et VRAI lancement express (vrai PostgreSQL)", () => {
  let pg: PostgresReel;
  let web: DatabaseHandle;
  let direct: DatabaseHandle;
  let observer: DatabaseHandle;
  let data: DataAccess;
  const ids = { A: "", rA: "", rA2: "", gerant: "", userA: "", media: "", campaign: "" };
  /** Écrans du restaurant du gérant, triés par identifiant. */
  let sorted: string[] = [];
  let gerant: AccessContext;
  let franchise: AccessContext;
  let start = "";
  let nextXibo = 9_000;

  beforeAll(async () => {
    pg = await demarrerPostgres("Mdp-Factice-196-qa");
    await pg.creerBase("course_t196_qa");
    direct = createDatabase(pg.url("course_t196_qa"));
    web = createDatabase(pg.url("course_t196_qa"));
    observer = createDatabase(pg.url("course_t196_qa"));
    await direct.migrate();
    data = createDataAccess(web.db);
    const { db } = direct;
    ids.A = (await db.insert(clients).values({ name: "Le Comptoir QA" }).returning())[0]!.id;
    ids.rA = (await db.insert(restaurants).values({ clientId: ids.A, name: "Bastille" }).returning())[0]!.id;
    ids.rA2 = (await db.insert(restaurants).values({ clientId: ids.A, name: "Nation" }).returning())[0]!.id;
    ids.userA = (
      await db.insert(users).values({ email: "qa196a@example.com", name: "A", role: "client", clientId: ids.A }).returning()
    )[0]!.id;
    ids.gerant = (
      await db
        .insert(users)
        .values({ email: "qa196g@example.com", name: "Gérant", role: "client", clientId: ids.A, limitedToRestaurants: true })
        .returning()
    )[0]!.id;
    await db.insert(userRestaurants).values({ userId: ids.gerant, restaurantId: ids.rA, clientId: ids.A });
    gerant = { userId: ids.gerant, role: "client", clientId: ids.A, restaurantIds: [ids.rA] };
    franchise = { userId: ids.userA, role: "client", clientId: ids.A };
    start = addDays(parisDayOf(new Date()), 30);
    ids.media = (
      await db
        .insert(media)
        .values({ clientId: ids.A, name: "Promo café", type: "image", sizeBytes: 1000, mimeType: "image/png", xiboMediaId: 777 })
        .returning()
    )[0]!.id;
  }, 180_000);
  afterAll(async () => {
    await observer?.close();
    await web?.close();
    await direct?.close();
    await pg?.arreter();
  }, 60_000);

  /** `count` écrans préparés du restaurant du gérant (tâche `prepare_screen` réussie). */
  async function makeScreens(count: number): Promise<void> {
    const { db } = direct;
    const rows = await db
      .insert(screens)
      .values(
        Array.from({ length: count }, (_v, i) => ({
          clientId: ids.A,
          restaurantId: ids.rA,
          name: `Écran ${i + 1}`,
          xiboDisplayId: nextXibo++,
          xiboDisplayGroupId: nextXibo++,
          xiboPlaylistId: nextXibo++,
        })),
      )
      .returning();
    await db.insert(jobs).values(
      rows.map((r) => ({
        clientId: ids.A,
        type: "prepare_screen" as const,
        status: "succeeded" as const,
        createdByRole: "admin" as const,
        payload: { screenId: r.id },
      })),
    );
    sorted = rows.map((r) => r.id).sort();
    // Même ordre que celui de PostgreSQL (`ORDER BY id`, règle de tri de la base).
    const pgOrder = (await db.select({ id: screens.id }).from(screens).orderBy(screens.id)).map((r) => r.id);
    sorted = pgOrder.filter((id) => sorted.includes(id));
  }

  async function makeCampaign(linked: readonly string[], status: "paused" | "active" = "paused"): Promise<void> {
    const { db } = direct;
    const [c] = await db
      .insert(campaigns)
      .values({ clientId: ids.A, name: "Soldes", frequency: "daily", allDay: true, startDate: start, mode: "replace", status })
      .returning();
    ids.campaign = c!.id;
    await db.insert(campaignMedia).values({ campaignId: ids.campaign, mediaId: ids.media, position: 0 });
    await db.insert(campaignScreens).values(linked.map((screenId) => ({ campaignId: ids.campaign, screenId })));
  }

  beforeEach(async () => {
    const { db } = direct;
    await db.delete(campaignScreens);
    await db.delete(campaignMedia);
    await db.delete(campaigns);
    await db.delete(expressBroadcastScreens);
    await db.delete(expressBroadcasts);
    await db.delete(jobs);
    await db.delete(auditLog);
    await db.delete(screens);
  });

  async function waitersAtLeast(n: number): Promise<void> {
    for (let i = 0; i < 300; i++) {
      const rows = (await observer.db.execute(
        sql`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
      )) as unknown as { n: number }[];
      if (Number(rows[0]?.n ?? 0) >= n) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(`moins de ${n} transaction(s) en attente d'un verrou`);
  }

  /** `p` réglée, ou au moins `n` transactions en attente d'un verrou. */
  async function settledOrWaiting(p: Promise<unknown>, n: number): Promise<void> {
    let settled = false;
    void p.finally(() => (settled = true));
    for (let i = 0; i < 300 && !settled; i++) {
      const rows = (await observer.db.execute(
        sql`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
      )) as unknown as { n: number }[];
      if (Number(rows[0]?.n ?? 0) >= n) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  const errorOf = (p: Promise<unknown>) =>
    p.then(
      () => null,
      (e: unknown) => e,
    );
  const links = async () =>
    (await direct.db.select().from(campaignScreens).where(eq(campaignScreens.campaignId, ids.campaign))).map((l) => l.screenId).sort();
  const expressScreens = async () => (await direct.db.select().from(expressBroadcastScreens)).map((l) => l.screenId).sort();

  /** Témoin : tient `screenId` en partage jusqu'à `release()`. */
  function holdShare(screenId: string) {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const isLocked = new Promise<void>((resolve) => (locked = resolve));
    const done = direct.db.transaction(async (tx) => {
      await tx.execute(sql`select id from screens where id = ${screenId} for share`);
      locked();
      await held;
    });
    return { isLocked, release, done };
  }

  const launch = (ctx: AccessContext, screenIds: readonly string[]) => {
    const now = Date.now();
    return data.expressBroadcasts.createWithSyncJob(ctx, {
      mediaId: ids.media,
      screenIds,
      startsAt: new Date(now),
      endsAt: new Date(now + 3_600_000),
    });
  };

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
    [
      "updateWithSyncJob",
      (ctx, screenIds) => data.campaigns.updateWithSyncJob(ctx, ids.campaign, { rule: rule(), mediaIds: [ids.media], screenIds }),
    ],
  ];

  /**
   * Course : témoin sur le plus petit écran lié, express sur `expressOn`
   * (bloqué sur ce témoin), puis modification du gérant vers `target`.
   */
  async function race(write: (ctx: AccessContext, screenIds: string[]) => Promise<unknown>, ctx: AccessContext, linked: string[], target: string[], expressOn: string[]) {
    const witness = holdShare([...linked].sort((a, b) => sorted.indexOf(a) - sorted.indexOf(b))[0]!);
    await witness.isLocked;
    const express = errorOf(launch(ctx, expressOn));
    await waitersAtLeast(1);
    const modification = errorOf(write(ctx, target));
    await waitersAtLeast(2);
    witness.release();
    await witness.done;
    return Promise.all([express, modification]);
  }

  for (const [label, write] of writers) {
    for (const status of ["paused", "active"] as const) {
      it(`gérant, ${label}, campagne ${status === "paused" ? "en pause" : "active"} : 2 écrans (« grand » lié, « petit » ajouté) pendant un vrai lancement express sur les deux`, async () => {
        await makeScreens(2);
        const [low, high] = sorted as [string, string];
        await makeCampaign([high], status);
        const [expressError, modificationError] = await race(write, gerant, [high], [high, low], [low, high]);
        expect(expressError).toBeNull();
        expect(modificationError).toBeNull();
        expect(await links()).toEqual([low, high].sort());
        expect(await expressScreens()).toEqual([low, high].sort());
      }, 60_000);
    }

    it(`gérant, ${label} : 8 écrans, les 4 plus grands liés, les 4 plus petits ajoutés, express sur les 8, nouveaux donnés dans le désordre et avec un lié répété en tête`, async () => {
      await makeScreens(8);
      const small = sorted.slice(0, 4);
      const big = sorted.slice(4);
      await makeCampaign(big);
      // Ordre de saisie sans rapport avec l'ordre des identifiants.
      const target = [big[3]!, small[2]!, big[0]!, small[0]!, big[1]!, small[3]!, small[1]!, big[2]!];
      const [expressError, modificationError] = await race(write, gerant, big, target, [...sorted].reverse());
      expect(expressError).toBeNull();
      expect(modificationError).toBeNull();
      expect(await links()).toEqual([...sorted].sort());
      expect(await expressScreens()).toEqual([...sorted].sort());
    }, 60_000);

    it(`compte sans limite, ${label} : même course, rien ne bloque (les écrans liés ne sont pas verrouillés pour lui)`, async () => {
      await makeScreens(2);
      const [low, high] = sorted as [string, string];
      await makeCampaign([high]);
      const witness = holdShare(high);
      await witness.isLocked;
      const express = errorOf(launch(franchise, [low, high]));
      await waitersAtLeast(1);
      const modification = errorOf(write(franchise, [high, low]));
      await waitersAtLeast(2);
      witness.release();
      await witness.done;
      expect(await Promise.all([express, modification])).toEqual([null, null]);
      expect(await links()).toEqual([low, high].sort());
    }, 60_000);
  }

  it("gérant : reprise d'une campagne (pause → active) pendant un vrai lancement express sur ses écrans : les deux passent", async () => {
    await makeScreens(3);
    await makeCampaign(sorted.slice(1));
    const witness = holdShare(sorted[1]!);
    await witness.isLocked;
    const express = errorOf(launch(gerant, sorted));
    await waitersAtLeast(1);
    const resume = errorOf(data.campaigns.setStatusWithSyncJob(gerant, ids.campaign, "active"));
    await settledOrWaiting(resume, 2);
    witness.release();
    await witness.done;
    expect(await Promise.all([express, resume])).toEqual([null, null]);
    expect((await direct.db.select().from(campaigns).where(eq(campaigns.id, ids.campaign)))[0]!.status).toBe("active");
  }, 60_000);

  it("gérant : copie d'une campagne pendant un vrai lancement express sur ses écrans : les deux passent", async () => {
    await makeScreens(3);
    await makeCampaign(sorted.slice(1));
    const witness = holdShare(sorted[1]!);
    await witness.isLocked;
    const express = errorOf(launch(gerant, sorted));
    await waitersAtLeast(1);
    const copy = errorOf(data.campaigns.duplicate(gerant, ids.campaign));
    await settledOrWaiting(copy, 2);
    witness.release();
    await witness.done;
    expect(await Promise.all([express, copy])).toEqual([null, null]);
    expect(await direct.db.select().from(campaigns).where(eq(campaigns.clientId, ids.A))).toHaveLength(2);
  }, 60_000);

  it("gérant : l'admin déplace un des NOUVEAUX écrans vers un autre restaurant pendant la modification : « Écran introuvable. », rien n'est écrit", async () => {
    await makeScreens(2);
    const [low, high] = sorted as [string, string];
    await makeCampaign([high]);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const isLocked = new Promise<void>((resolve) => (locked = resolve));
    const move = direct.db.transaction(async (tx) => {
      await tx.execute(sql`select id from screens where id = ${low} for update`);
      await tx.update(screens).set({ restaurantId: ids.rA2 }).where(eq(screens.id, low));
      locked();
      await held;
    });
    await isLocked;
    const modification = errorOf(data.campaigns.setScreens(gerant, ids.campaign, [high, low]));
    await waitersAtLeast(1);
    release();
    await move;
    const error = await modification;
    expect((error as Error | null)?.message).toBe("Écran introuvable.");
    expect(await links()).toEqual([high]);
  }, 60_000);
});
