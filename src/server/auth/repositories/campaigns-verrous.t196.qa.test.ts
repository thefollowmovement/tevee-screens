// T196 (QA) — cas limites sur PGlite : entrées invalides et isolation de la
// modification d'une campagne par un gérant (refus et messages exacts, aucune
// fuite de nom), ordre des verrous d'écrans relevé dans le journal des
// requêtes, reprise d'une campagne avec un lien vers l'écran de B, et
// visibilité des diffusions express (`displayedLink`) avec un lien incohérent.
// Aucune date fixe (règle T38) : tout est relatif à `Date.now()`.
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addDays, parisDayOf } from "@/server/campaigns/calendar";
import {
  campaignScreens,
  campaigns,
  expressBroadcastScreens,
  expressBroadcasts,
  restaurants,
  screens,
  userRestaurants,
  users,
} from "@/server/db/schema";
import { makeExpressReady } from "@/test-utils/express-ready";
import { withQueryLog, type LoggedQuery } from "@/test-utils/query-log";
import { createDataAccess } from "..";
import type { AccessContext } from "../context";
import { AccessDeniedError, NotFoundError, ValidationError } from "../errors";
import { createFixture, type Fixture } from "../test-fixtures";
import { CAMPAIGN_SHARED_DENIED } from "./shared-scope";

let f: Fixture;
let gerant: AccessContext;
let gerantB: AccessContext;
let salle = "";
let terrasse = "";
let restaurantA2 = "";
const B_SCREEN_NAME = "Comptoir pains";
const NOT_FOUND = "Écran introuvable.";

beforeEach(async () => {
  f = await createFixture();
  const { db } = f.handle;
  await db.update(screens).set({ restaurantId: f.ids.restaurantA }).where(eq(screens.id, f.ids.screenA));
  await db.update(screens).set({ restaurantId: f.ids.restaurantB }).where(eq(screens.id, f.ids.screenB));
  restaurantA2 = (await db.insert(restaurants).values({ clientId: f.ids.A, name: "Nation" }).returning())[0]!.id;
  salle = (
    await db
      .insert(screens)
      .values({ clientId: f.ids.A, restaurantId: f.ids.restaurantA, name: "Salle", xiboDisplayId: 1961, xiboDisplayGroupId: 2961 })
      .returning()
  )[0]!.id;
  terrasse = (
    await db
      .insert(screens)
      .values({ clientId: f.ids.A, restaurantId: restaurantA2, name: "Terrasse", xiboDisplayId: 1962, xiboDisplayGroupId: 2962 })
      .returning()
  )[0]!.id;
  const [g] = await db
    .insert(users)
    .values({ email: "qa196@comptoir.example.com", name: "Gérant QA", role: "client", clientId: f.ids.A, limitedToRestaurants: true })
    .returning();
  await db.insert(userRestaurants).values({ userId: g!.id, restaurantId: f.ids.restaurantA, clientId: f.ids.A });
  gerant = { userId: g!.id, role: "client", clientId: f.ids.A, restaurantIds: [f.ids.restaurantA] };
  const [gb] = await db
    .insert(users)
    .values({ email: "qa196@martin.example.com", name: "Gérant B QA", role: "client", clientId: f.ids.B, limitedToRestaurants: true })
    .returning();
  await db.insert(userRestaurants).values({ userId: gb!.id, restaurantId: f.ids.restaurantB, clientId: f.ids.B });
  gerantB = { userId: gb!.id, role: "client", clientId: f.ids.B, restaurantIds: [f.ids.restaurantB] };
  // Campagne de A en pause, à venir : seules la garde et les verrous jouent.
  await db
    .update(campaigns)
    .set({ status: "paused", startDate: addDays(parisDayOf(new Date()), 30), endDate: null })
    .where(eq(campaigns.id, f.ids.campaignA));
}, 30_000);
afterEach(async () => {
  await f?.handle.close();
});

const errorOf = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: unknown) => e,
  );
const linksOf = async (campaignId = f.ids.campaignA) =>
  (await f.handle.db.select().from(campaignScreens).where(eq(campaignScreens.campaignId, campaignId))).map((l) => l.screenId).sort();
const rule = () => ({
  name: "Petit-déj",
  frequency: "daily" as const,
  weekdays: [],
  allDay: true,
  startTime: null,
  endTime: null,
  startDate: addDays(parisDayOf(new Date()), 30),
  endDate: null,
  mode: "replace" as const,
});
const writers: [string, (ctx: AccessContext, screenIds: readonly string[]) => Promise<unknown>][] = [
  ["setScreens", (ctx, screenIds) => f.data.campaigns.setScreens(ctx, f.ids.campaignA, screenIds)],
  [
    "updateWithSyncJob",
    (ctx, screenIds) => f.data.campaigns.updateWithSyncJob(ctx, f.ids.campaignA, { rule: rule(), mediaIds: [f.ids.mediaA], screenIds }),
  ],
];

describe("T196 QA — entrées invalides (gérant)", () => {
  const malformed: [string, () => string][] = [
    ["texte vide", () => ""],
    ["caractère NUL", () => "abc\u0000def"],
    ["129 caractères", () => "a".repeat(129)],
    ["retour à la ligne", () => `${f.ids.screenA}\n`],
    ["identifiant en majuscules", () => salle.toUpperCase()],
    ["espaces autour", () => ` ${salle} `],
    ["identifiant inconnu bien formé", () => randomUUID()],
  ];
  for (const [label, write] of writers) {
    it.each(malformed)(`${label} : %s parmi les nouveaux écrans : « Écran introuvable. », rien n'est écrit`, async (_l, bad) => {
      const error = await errorOf(write(gerant, [f.ids.screenA, bad()]));
      expect(error).toBeInstanceOf(NotFoundError);
      expect((error as Error).message).toBe(NOT_FOUND);
      expect(await linksOf()).toEqual([f.ids.screenA]);
    });

    it(`${label} : un écran choisi deux fois est refusé avec le message habituel, rien n'est écrit`, async () => {
      const error = await errorOf(write(gerant, [f.ids.screenA, salle, salle]));
      expect(error).toBeInstanceOf(ValidationError);
      expect((error as Error).message).toBe("Le même écran est choisi deux fois.");
      expect(await linksOf()).toEqual([f.ids.screenA]);
    });

    it(`${label} : liste vide pour un gérant : « Choisissez au moins un écran. », le lien reste`, async () => {
      const error = await errorOf(write(gerant, []));
      expect(error).toBeInstanceOf(ValidationError);
      expect((error as Error).message).toBe("Choisissez au moins un écran.");
      expect(await linksOf()).toEqual([f.ids.screenA]);
    });

    it(`${label} : 80 identifiants inconnus et l'écran de B : « Écran introuvable. », aucune fuite du nom`, async () => {
      const many = [...Array.from({ length: 80 }, () => randomUUID()), f.ids.screenB, salle];
      const error = await errorOf(write(gerant, many));
      expect(error).toBeInstanceOf(NotFoundError);
      expect((error as Error).message).toBe(NOT_FOUND);
      expect(JSON.stringify(error)).not.toContain(B_SCREEN_NAME);
      expect(await linksOf()).toEqual([f.ids.screenA]);
    });
  }
});

describe("T196 QA — isolation A/B des nouveaux écrans, par compte", () => {
  for (const [label, write] of writers) {
    it(`${label} : écran de B ajouté : gérant, compte sans limite et admin dans l'espace de A « introuvable » ; admin global refus « autre client » ; jamais le nom`, async () => {
      for (const ctx of [gerant, f.ctx.a, f.ctx.adminAsA]) {
        const error = await errorOf(write(ctx, [f.ids.screenA, f.ids.screenB]));
        expect(error).toBeInstanceOf(NotFoundError);
        expect((error as Error).message).toBe(NOT_FOUND);
        expect(String((error as Error).message)).not.toContain(B_SCREEN_NAME);
      }
      const global = await errorOf(write(f.ctx.admin, [f.ids.screenA, f.ids.screenB]));
      expect(global).toBeInstanceOf(AccessDeniedError);
      expect((global as Error).message).toBe("Cet écran appartient à un autre client.");
      expect(await linksOf()).toEqual([f.ids.screenA]);
      expect(await linksOf(f.ids.campaignB)).toEqual([f.ids.screenB]);
    });

    it(`${label} : écran d'un autre restaurant de A : « introuvable » pour le gérant, accepté pour le compte sans limite`, async () => {
      const error = await errorOf(write(gerant, [f.ids.screenA, terrasse]));
      expect(error).toBeInstanceOf(NotFoundError);
      expect((error as Error).message).toBe(NOT_FOUND);
      expect(await linksOf()).toEqual([f.ids.screenA]);
      expect(await errorOf(write(f.ctx.a, [f.ids.screenA, terrasse]))).toBeNull();
      expect(await linksOf()).toEqual([f.ids.screenA, terrasse].sort());
      // Campagne désormais partagée : le gérant ne la modifie plus (refus lisible), même pour n'ajouter que ses écrans.
      const shared = await errorOf(write(gerant, [f.ids.screenA, salle]));
      expect(shared).toBeInstanceOf(AccessDeniedError);
      expect((shared as Error).message).toBe(CAMPAIGN_SHARED_DENIED);
      expect(await linksOf()).toEqual([f.ids.screenA, terrasse].sort());
    });

    it(`${label} : campagne de B : le gérant de A ne la trouve pas (« Campagne introuvable. »), rien n'est écrit`, async () => {
      const error = await errorOf(
        label === "setScreens"
          ? f.data.campaigns.setScreens(gerant, f.ids.campaignB, [f.ids.screenA])
          : f.data.campaigns.updateWithSyncJob(gerant, f.ids.campaignB, { rule: rule(), mediaIds: [f.ids.mediaA], screenIds: [f.ids.screenA] }),
      );
      expect(error).toBeInstanceOf(NotFoundError);
      expect((error as Error).message).toBe(new NotFoundError("campagne").message);
      expect(await linksOf(f.ids.campaignB)).toEqual([f.ids.screenB]);
    });

    it(`${label} : lien déjà posé par erreur vers l'écran de B : le gérant modifie quand même, le lien disparaît`, async () => {
      await f.handle.db.insert(campaignScreens).values({ campaignId: f.ids.campaignA, screenId: f.ids.screenB });
      expect(await errorOf(write(gerant, [f.ids.screenA, salle]))).toBeNull();
      expect(await linksOf()).toEqual([f.ids.screenA, salle].sort());
    });
  }
});

describe("T196 QA — ordre des verrous d'écrans (journal des requêtes, gérant)", () => {
  /** Requêtes de verrou des écrans, avec leurs identifiants. */
  const screenLocks = (log: LoggedQuery[]) =>
    log
      // Requête dont la table principale est `screens` (le verrou de la campagne cite aussi `screens` dans une sous-requête).
      .filter((q) => /^select [^()]* from "screens" /i.test(q.query) && /for (share|update|no key update|key share)$/i.test(q.query.trim()))
      .map((q) => q.params.filter((p): p is string => typeof p === "string"));

  for (const [label] of writers) {
    it(`${label} : la PREMIÈRE requête de verrou d'écrans couvre tous les écrans (liés et nouveaux) ; les suivantes n'en ajoutent aucun`, async () => {
      // Écrans liés : screenA et un lien vers l'écran de B (ignoré mais verrouillé) ; nouveaux : salle et screenA.
      await f.handle.db.insert(campaignScreens).values({ campaignId: f.ids.campaignA, screenId: f.ids.screenB });
      const log: LoggedQuery[] = [];
      const logged = createDataAccess(withQueryLog(f.handle.db, log).db);
      const target = [salle, f.ids.screenA];
      if (label === "setScreens") await logged.campaigns.setScreens(gerant, f.ids.campaignA, target);
      else await logged.campaigns.updateWithSyncJob(gerant, f.ids.campaignA, { rule: rule(), mediaIds: [f.ids.mediaA], screenIds: target });
      const locks = screenLocks(log);
      expect(locks.length).toBeGreaterThan(0);
      const first = new Set(locks[0]);
      for (const id of [f.ids.screenA, f.ids.screenB, salle]) expect(first.has(id), `premier verrou sans ${id}`).toBe(true);
      for (const later of locks.slice(1)) for (const id of later) expect(first.has(id), `verrou plus tardif sur ${id}`).toBe(true);
      expect(log.find((q) => /^select [^()]* from "screens" /i.test(q.query) && / for share$/i.test(q.query.trim()))?.query).toMatch(
        /order by "screens"\."id" asc for share$/i,
      );
      expect(await linksOf()).toEqual([f.ids.screenA, salle].sort());
    });
  }
});

describe("T196 QA — reprise d'une campagne (pause → reprise) avec un lien vers l'écran de B", () => {
  beforeEach(async () => {
    // Médias et écrans de A prêts pour Xibo ; l'écran de B, lui, ne l'est PAS pour A.
    await makeExpressReady(f.handle.db, { mediaIds: [f.ids.mediaA], screenIds: [f.ids.screenA] });
    await f.handle.db.insert(campaignScreens).values({ campaignId: f.ids.campaignA, screenId: f.ids.screenB });
  });

  it.each([
    ["gérant", () => gerant],
    ["compte sans limite", () => f.ctx.a],
    ["admin dans l'espace de A", () => f.ctx.adminAsA],
    ["admin global", () => f.ctx.admin],
  ] as const)("%s : la reprise passe, l'écran de B n'est jamais contrôlé ni nommé", async (_l, ctx) => {
    const error = await errorOf(f.data.campaigns.setStatusWithSyncJob(ctx(), f.ids.campaignA, "active"));
    expect(error).toBeNull();
    const [row] = await f.handle.db.select().from(campaigns).where(eq(campaigns.id, f.ids.campaignA));
    expect(row!.status).toBe("active");
  });

  it("écran de A pas prêt : refus qui nomme l'écran de A, jamais celui de B", async () => {
    await f.handle.db.update(screens).set({ xiboPlaylistId: null }).where(eq(screens.id, f.ids.screenA));
    const error = await errorOf(f.data.campaigns.setStatusWithSyncJob(f.ctx.a, f.ids.campaignA, "active"));
    expect(error).toBeInstanceOf(ValidationError);
    expect((error as Error).message).toContain("Vitrine");
    expect((error as Error).message).not.toContain(B_SCREEN_NAME);
  });

  it("seul lien restant vers l'écran de B : « Choisissez au moins un écran avant de reprendre. » (compte sans limite)", async () => {
    await f.handle.db
      .delete(campaignScreens)
      .where(and(eq(campaignScreens.campaignId, f.ids.campaignA), eq(campaignScreens.screenId, f.ids.screenA)));
    const error = await errorOf(f.data.campaigns.setStatusWithSyncJob(f.ctx.a, f.ids.campaignA, "active"));
    expect(error).toBeInstanceOf(ValidationError);
    expect((error as Error).message).toBe("Choisissez au moins un écran avant de reprendre.");
    expect((await f.handle.db.select().from(campaigns).where(eq(campaigns.id, f.ids.campaignA)))[0]!.status).toBe("paused");
  });

  it("gérant : campagne aussi sur un autre restaurant de A : reprise refusée (refus partagé), rien ne change", async () => {
    await f.handle.db.insert(campaignScreens).values({ campaignId: f.ids.campaignA, screenId: terrasse });
    const error = await errorOf(f.data.campaigns.setStatusWithSyncJob(gerant, f.ids.campaignA, "active"));
    expect(error).toBeInstanceOf(AccessDeniedError);
    expect((error as Error).message).toBe(CAMPAIGN_SHARED_DENIED);
    expect((await f.handle.db.select().from(campaigns).where(eq(campaigns.id, f.ids.campaignA)))[0]!.status).toBe("paused");
  });
});

describe("T196 QA — diffusions express et lien vers l'écran d'un autre client (`displayedLink`)", () => {
  const HOUR = 3_600_000;
  async function setBroadcast(id: string, patch: Partial<typeof expressBroadcasts.$inferInsert>) {
    await f.handle.db.update(expressBroadcasts).set(patch).where(eq(expressBroadcasts.id, id));
  }
  async function release(broadcastId: string, screenId: string) {
    await f.handle.db
      .update(expressBroadcastScreens)
      .set({ releasedAt: new Date(Date.now() - 60_000) })
      .where(and(eq(expressBroadcastScreens.broadcastId, broadcastId), eq(expressBroadcastScreens.screenId, screenId)));
  }
  const visibleTo = async (ctx: AccessContext) => (await f.data.expressBroadcasts.list(ctx)).map((b) => b.id);

  it("diffusion de A en cours, lien vers l'écran de B jamais repris : le gérant la voit avec son seul écran et peut l'arrêter", async () => {
    const now = Date.now();
    await setBroadcast(f.ids.expressA, { status: "active", startsAt: new Date(now - HOUR), endsAt: new Date(now + HOUR) });
    await f.handle.db.insert(expressBroadcastScreens).values({ broadcastId: f.ids.expressA, screenId: f.ids.screenB });
    expect(await visibleTo(gerant)).toContain(f.ids.expressA);
    expect((await f.data.expressBroadcasts.screensByBroadcast(gerant, [f.ids.expressA])).get(f.ids.expressA)).toEqual([f.ids.screenA]);
    expect((await f.data.expressBroadcasts.accessInfo(gerant, [f.ids.expressA])).get(f.ids.expressA)).toEqual({
      editable: true,
      otherScreenCount: 0,
    });
    expect(await errorOf(f.data.expressBroadcasts.requestCancel(gerant, f.ids.expressA))).toBeNull();
  });

  it("diffusion de A finie (terminée), lien vers l'écran de B : visible au gérant avec son seul écran", async () => {
    const now = Date.now();
    await setBroadcast(f.ids.expressA, { status: "ended", startsAt: new Date(now - 3 * HOUR), endsAt: new Date(now - 2 * HOUR) });
    await f.handle.db.insert(expressBroadcastScreens).values({ broadcastId: f.ids.expressA, screenId: f.ids.screenB });
    expect(await visibleTo(gerant)).toContain(f.ids.expressA);
    expect((await f.data.expressBroadcasts.screensByBroadcast(gerant, [f.ids.expressA])).get(f.ids.expressA)).toEqual([f.ids.screenA]);
  });

  it("diffusion de A reprise partout, lien vers l'écran de B repris lui aussi : visible au gérant, son seul écran", async () => {
    const now = Date.now();
    await setBroadcast(f.ids.expressA, { status: "cancelled", cancelReason: "replaced", startsAt: new Date(now - HOUR), endsAt: new Date(now + HOUR) });
    await release(f.ids.expressA, f.ids.screenA);
    await f.handle.db
      .insert(expressBroadcastScreens)
      .values({ broadcastId: f.ids.expressA, screenId: f.ids.screenB, releasedAt: new Date(now - 60_000) });
    expect(await visibleTo(gerant)).toContain(f.ids.expressA);
    expect((await f.data.expressBroadcasts.screensByBroadcast(gerant, [f.ids.expressA])).get(f.ids.expressA)).toEqual([f.ids.screenA]);
  });

  it("diffusion de B reprise partout avec un lien jamais repris vers l'écran de A : le gérant de B la voit (son seul écran), sans le nom de l'écran de A", async () => {
    const now = Date.now();
    await setBroadcast(f.ids.expressB, { status: "cancelled", cancelReason: "replaced", startsAt: new Date(now - HOUR), endsAt: new Date(now + HOUR) });
    await release(f.ids.expressB, f.ids.screenB);
    await f.handle.db.insert(expressBroadcastScreens).values({ broadcastId: f.ids.expressB, screenId: f.ids.screenA });
    expect(await visibleTo(gerantB)).toContain(f.ids.expressB);
    const byBroadcast = await f.data.expressBroadcasts.screensByBroadcast(gerantB, [f.ids.expressB]);
    expect(byBroadcast.get(f.ids.expressB)).toEqual([f.ids.screenB]);
    const access = await f.data.expressBroadcasts.accessInfo(gerantB, [f.ids.expressB]);
    expect(access.get(f.ids.expressB)).toEqual({ editable: true, otherScreenCount: 0 });
    expect(JSON.stringify([...byBroadcast, ...access])).not.toContain(f.ids.screenA);
  });

  it("gérant de A ne voit JAMAIS une diffusion de B, même liée à son écran (en cours, reprise partout, finie)", async () => {
    const now = Date.now();
    await f.handle.db.insert(expressBroadcastScreens).values({ broadcastId: f.ids.expressB, screenId: f.ids.screenA });
    const states: Partial<typeof expressBroadcasts.$inferInsert>[] = [
      { status: "active", cancelReason: null, startsAt: new Date(now - HOUR), endsAt: new Date(now + HOUR) },
      { status: "cancelled", cancelReason: "replaced", startsAt: new Date(now - HOUR), endsAt: new Date(now + HOUR) },
      { status: "ended", cancelReason: null, startsAt: new Date(now - 3 * HOUR), endsAt: new Date(now - 2 * HOUR) },
    ];
    for (const state of states) {
      await setBroadcast(f.ids.expressB, state);
      if (state.cancelReason === "replaced") await release(f.ids.expressB, f.ids.screenB);
      for (const ctx of [gerant, f.ctx.a]) {
        expect(await visibleTo(ctx)).not.toContain(f.ids.expressB);
        expect(
          (await f.data.expressBroadcasts.listOverlapping(ctx, new Date(now - 5 * HOUR), new Date(now + 5 * HOUR))).map((b) => b.id),
        ).not.toContain(f.ids.expressB);
        expect((await f.data.expressBroadcasts.screensByBroadcast(ctx, [f.ids.expressB])).size).toBe(0);
        expect((await f.data.expressBroadcasts.accessInfo(ctx, [f.ids.expressB])).size).toBe(0);
        const get = await errorOf(f.data.expressBroadcasts.get(ctx, f.ids.expressB));
        expect(get).toBeInstanceOf(NotFoundError);
        const cancel = await errorOf(f.data.expressBroadcasts.requestCancel(ctx, f.ids.expressB));
        expect(cancel).toBeInstanceOf(NotFoundError);
      }
    }
    expect((await f.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.id, f.ids.expressB)))[0]!.status).toBe("ended");
  });
});
