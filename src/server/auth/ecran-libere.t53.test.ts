// T53 : un écran passé en diffusion express peut quitter son client dès que la
// diffusion est vraiment finie. Garde seule (base PGlite, sans Xibo) : chaque
// cas bloquant et non bloquant, liens supprimés, isolation, comptes gérant,
// lancement pendant un changement de client. Toutes les dates viennent de
// l'horloge réelle (règle T38).
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { adminEn } from "@/i18n/admin/en";
import { adminFr } from "@/i18n/admin/fr";
import {
  auditLog,
  campaignScreens,
  expressBroadcastScreens,
  expressBroadcasts,
  jobs,
  restaurants,
  screens,
} from "@/server/db/schema";
import { expressOverview } from "@/server/express/overview";
import { loadPlanningWeek } from "@/server/planning/load";
import { makeExpressReady } from "@/test-utils/express-ready";
import { AccessDeniedError, NotFoundError, ValidationError, type AccessContext } from "./index";
import { createFixture, type Fixture } from "./test-fixtures";

/** Appelé juste après le contrôle d'appartenance des écrans d'un lancement (avant le verrou). */
const hook = vi.hoisted(() => ({ afterOwnershipCheck: undefined as undefined | ((tx: unknown) => Promise<void>) }));
vi.mock("./repositories/ownership", async (importOriginal) => {
  const real = await importOriginal<typeof import("./repositories/ownership")>();
  return {
    ...real,
    assertScreensOwnedBy: async (...args: Parameters<typeof real.assertScreensOwnedBy>) => {
      await real.assertScreensOwnedBy(...args);
      await hook.afterOwnershipCheck?.(args[0]);
    },
  };
});

const HOUR = 3_600_000;
const IN_EXPRESS = adminFr["admin.error.screenInExpress"];
// T108a : la campagne de la fixture (sans date de fin) bloque toujours, et le refus la nomme.
const IN_CAMPAIGN =
  "Cet écran fait encore partie de campagnes de son client actuel\u00a0: Petit-déj. Retirez-le d'abord de ces campagnes (depuis l'espace du client), ou attendez la fin de leur suppression.";

let f: Fixture;
let now: number;
let eventIds = 7_000;
/** `vitrine` : l'écran qui part ; `salle` : reste au client A. */
const ids = { vitrine: "", salle: "", bastille: "", montmartre: "" };

beforeEach(async () => {
  hook.afterOwnershipCheck = undefined;
  now = Date.now();
  f = await createFixture();
  const { db } = f.handle;
  await db.delete(expressBroadcasts);
  await db.delete(campaignScreens);
  await db.delete(auditLog);
  ids.vitrine = f.ids.screenA;
  ids.bastille = f.ids.restaurantA;
  const [m] = await db.insert(restaurants).values({ clientId: f.ids.A, name: "Montmartre" }).returning();
  ids.montmartre = m!.id;
  const [salle] = await db
    .insert(screens)
    .values({ clientId: f.ids.A, restaurantId: ids.montmartre, name: "Salle", xiboDisplayId: 811, xiboDisplayGroupId: 911 })
    .returning();
  ids.salle = salle!.id;
  await makeExpressReady(db, { mediaIds: [f.ids.mediaA, f.ids.mediaB], screenIds: [ids.vitrine, ids.salle, f.ids.screenB] });
});
afterEach(async () => {
  await f?.handle.close();
});

type Status = "pending" | "active" | "ended" | "cancelled" | "failed";
interface JobSpec {
  status: "pending" | "running" | "waiting" | "succeeded" | "failed";
  afterFailure?: boolean;
  /** Minutes par rapport à la fin de la diffusion. */
  at?: number;
  clientId?: string;
}
interface Spec {
  status: Status;
  /** Fin déjà passée (d'une heure) ? Sinon dans une heure. */
  over?: boolean;
  event?: boolean;
  replaced?: boolean;
  /** Écrans repris par une diffusion plus récente. */
  released?: string[];
  screens?: string[];
  jobs?: JobSpec[];
}

async function broadcast(spec: Spec): Promise<string> {
  const { db } = f.handle;
  const endsAt = new Date(now + (spec.over === false ? HOUR : -HOUR));
  const [b] = await db
    .insert(expressBroadcasts)
    .values({
      clientId: f.ids.A,
      mediaId: f.ids.mediaA,
      status: spec.status,
      cancelReason: spec.replaced ? "replaced" : null,
      startsAt: new Date(endsAt.getTime() - 1.5 * HOUR),
      endsAt,
      xiboEventId: spec.event ? ++eventIds : null,
    })
    .returning();
  const released = spec.released ?? [];
  await db.insert(expressBroadcastScreens).values(
    (spec.screens ?? [ids.vitrine]).map((screenId) => ({
      broadcastId: b!.id,
      screenId,
      releasedAt: released.includes(screenId) ? new Date(endsAt.getTime() - HOUR) : null,
    })),
  );
  let order = 0;
  for (const j of spec.jobs ?? []) {
    await db.insert(jobs).values({
      type: "sync_express",
      clientId: j.clientId ?? f.ids.A,
      status: j.status,
      payload: { broadcastId: b!.id, syncRequests: 0, ...(j.afterFailure ? { afterFailure: true } : {}) },
      createdAt: new Date(endsAt.getTime() + (j.at ?? -60) * 60_000 + ++order),
    });
  }
  return b!.id;
}

const linksOf = async (broadcastId: string) =>
  (await f.handle.db.select().from(expressBroadcastScreens).where(eq(expressBroadcastScreens.broadcastId, broadcastId)))
    .map((l) => l.screenId)
    .sort();
const release = (ctx: AccessContext = f.ctx.admin) => f.data.screens.assignWithXiboJob(ctx, ids.vitrine, null);
const giveToB = (ctx: AccessContext = f.ctx.admin) =>
  f.data.screens.assignWithXiboJob(ctx, ids.vitrine, f.ids.B, { name: "Four" });
const owner = async () => (await f.handle.db.select().from(screens).where(eq(screens.id, ids.vitrine)))[0]!.clientId;
const unassignAudit = async () =>
  (await f.handle.db.select().from(auditLog).where(eq(auditLog.action, "screen.unassign"))).map((a) => a.details);
const syncJobsOf = async (broadcastId: string) =>
  (await f.handle.db.select().from(jobs).where(eq(jobs.type, "sync_express"))).filter((j) => j.payload.broadcastId === broadcastId);

/** Tout ce qu'un refus ne doit pas toucher. */
async function snapshot() {
  const { db } = f.handle;
  const byId = <T extends { id: string }>(rows: T[]) => rows.sort((a, b) => (a.id < b.id ? -1 : 1));
  return {
    screens: byId(await db.select().from(screens)),
    broadcasts: byId(await db.select().from(expressBroadcasts)),
    links: (await db.select().from(expressBroadcastScreens)).map((l) => `${l.broadcastId} ${l.screenId} ${l.releasedAt?.toISOString()}`).sort(),
    campaigns: (await db.select().from(campaignScreens)).map((l) => `${l.campaignId} ${l.screenId}`).sort(),
    jobs: byId(await db.select().from(jobs)),
    audit: byId(await db.select().from(auditLog)),
    items: await f.data.screenItems.list(f.ctx.a, ids.vitrine),
  };
}

async function refused(run: () => Promise<unknown>, message: string) {
  const before = await snapshot();
  const error = await run().then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ValidationError);
  expect((error as Error).message).toBe(message);
  expect(await snapshot()).toEqual(before);
}

describe("diffusion finie : l'écran peut partir", () => {
  const over: [string, () => Spec][] = [
    ["terminée", () => ({ status: "ended", jobs: [{ status: "succeeded" }, { status: "succeeded", at: 1 }] })],
    ["annulée et retirée", () => ({ status: "cancelled", over: false, jobs: [{ status: "succeeded" }] })],
    ["annulée, retrait après échec réussi", () => ({ status: "cancelled", over: false, jobs: [{ status: "failed" }, { status: "succeeded", afterFailure: true }] })],
    ["en échec et nettoyée", () => ({ status: "failed", over: false, jobs: [{ status: "failed" }, { status: "succeeded", afterFailure: true }] })],
    ["remplacée partout", () => ({ status: "cancelled", replaced: true, over: false, released: [ids.vitrine, ids.salle], jobs: [{ status: "succeeded" }] })],
    ["terminée, écran repris avant la fin", () => ({ status: "ended", released: [ids.vitrine], jobs: [{ status: "succeeded", at: 1 }] })],
    // Très anciennes, plus aucune tâche en base : jamais de blocage à vie.
    ["terminée, sans aucune tâche", () => ({ status: "ended" })],
    ["annulée, sans aucune tâche", () => ({ status: "cancelled" })],
    ["en échec, sans aucune tâche", () => ({ status: "failed" })],
    ["annulée, seul l'échec d'une tâche d'un autre client", () => ({ status: "cancelled", jobs: [{ status: "failed", clientId: f.ids.B }] })],
  ];

  it.each(over)("%s : retrait accepté, lien supprimé, l'autre écran garde le sien", async (_name, spec) => {
    const id = await broadcast({ screens: [ids.vitrine, ids.salle], ...spec() });
    const before = await syncJobsOf(id);
    await release();
    expect(await owner()).toBeNull();
    expect(await linksOf(id)).toEqual([ids.salle]);
    expect(await unassignAudit()).toEqual([{ name: "Vitrine", removedItems: 1, removedBroadcasts: 1 }]);
    expect(await syncJobsOf(id)).toEqual(before);
  });

  it.each(over)("%s : changement de client accepté, lien supprimé, l'autre écran garde le sien", async (_name, spec) => {
    const id = await broadcast({ screens: [ids.vitrine, ids.salle], ...spec() });
    await giveToB();
    expect(await owner()).toBe(f.ids.B);
    expect(await linksOf(id)).toEqual([ids.salle]);
  });

  it("plusieurs diffusions finies : tous les liens partent, le nombre est au journal", async () => {
    const list = [await broadcast({ status: "ended" }), await broadcast({ status: "ended" }), await broadcast({ status: "cancelled" })];
    await release();
    for (const id of list) expect(await linksOf(id)).toEqual([]);
    expect(await unassignAudit()).toEqual([{ name: "Vitrine", removedItems: 1, removedBroadcasts: 3 }]);
  });

  it("aucune diffusion : détail du journal inchangé", async () => {
    await release();
    expect(await unassignAudit()).toEqual([{ name: "Vitrine", removedItems: 1 }]);
  });

  it("même client (autre restaurant, préparation relancée) : rien n'est supprimé, même diffusion en cours", async () => {
    const ended = await broadcast({ status: "ended" });
    const live = await broadcast({ status: "active", over: false, event: true });
    await f.data.screens.moveToRestaurant(f.ctx.admin, ids.vitrine, ids.montmartre);
    await f.data.screens.assignWithXiboJob(f.ctx.admin, ids.vitrine, f.ids.A, { name: "Vitrine", restaurantId: ids.bastille });
    expect(await linksOf(ended)).toEqual([ids.vitrine]);
    expect(await linksOf(live)).toEqual([ids.vitrine]);
  });

  it("seuls les liens des diffusions de l'ancien client sont supprimés", async () => {
    const ofA = await broadcast({ status: "ended" });
    // Lien qui ne devrait pas exister (diffusion de B sur l'écran de A) : pas touché.
    const ofB = await broadcast({ status: "ended" });
    await f.handle.db.update(expressBroadcasts).set({ clientId: f.ids.B, mediaId: f.ids.mediaB }).where(eq(expressBroadcasts.id, ofB));
    await release();
    expect(await linksOf(ofA)).toEqual([]);
    expect(await linksOf(ofB)).toEqual([ids.vitrine]);
    expect(await unassignAudit()).toEqual([{ name: "Vitrine", removedItems: 1, removedBroadcasts: 1 }]);
  });
});

describe("diffusion encore vivante : refus, rien de modifié", () => {
  const live: [string, () => Spec][] = [
    ["en attente", () => ({ status: "pending", over: false, jobs: [{ status: "pending" }] })],
    ["en attente, sans tâche", () => ({ status: "pending", over: false })],
    ["en cours", () => ({ status: "active", over: false, event: true, jobs: [{ status: "succeeded" }] })],
    ["en cours, écran repris par une plus récente", () => ({ status: "active", over: false, event: true, screens: [ids.vitrine, ids.salle], released: [ids.vitrine], jobs: [{ status: "succeeded" }] })],
    ["fin passée, pas encore retirée par le worker", () => ({ status: "active", event: true, jobs: [{ status: "succeeded" }] })],
    ["fin passée, une mise à jour avait échoué avant la fin", () => ({ status: "active", event: true, jobs: [{ status: "failed", at: -5 }] })],
    ["fin passée, retrait échoué puis redemandé", () => ({ status: "active", event: true, jobs: [{ status: "failed", at: 1 }, { status: "pending", at: 2 }] })],
    ["fin passée, seul l'échec d'une tâche d'un autre client", () => ({ status: "active", event: true, jobs: [{ status: "failed", at: 1, clientId: f.ids.B }] })],
    ["annulée, événement encore enregistré", () => ({ status: "cancelled", over: false, event: true, jobs: [{ status: "failed" }, { status: "failed", afterFailure: true }] })],
    ["terminée, événement encore enregistré", () => ({ status: "ended", event: true })],
    ["annulée, retrait en attente", () => ({ status: "cancelled", over: false, jobs: [{ status: "pending" }] })],
    ["annulée, retrait en cours", () => ({ status: "cancelled", over: false, jobs: [{ status: "running" }] })],
    ["terminée, tâche en pause", () => ({ status: "ended", jobs: [{ status: "waiting" }] })],
    ["annulée, dernière tâche en échec, nettoyage pas encore passé", () => ({ status: "cancelled", over: false, jobs: [{ status: "failed" }] })],
    ["en échec, nettoyage pas encore passé", () => ({ status: "failed", over: false, jobs: [{ status: "failed" }] })],
    // Dernier retrait échoué : le worker le refait tout seul, l'écran attend qu'il réussisse.
    ["annulée sur ce seul écran, nettoyage échoué", () => ({ status: "cancelled", over: false, jobs: [{ status: "failed" }, { status: "failed", afterFailure: true }] })],
    ["en échec, nettoyage échoué", () => ({ status: "failed", over: false, jobs: [{ status: "failed" }, { status: "failed", afterFailure: true }] })],
    ["fin passée, retrait échoué", () => ({ status: "active", event: true, jobs: [{ status: "succeeded" }, { status: "failed", at: 1 }] })],
    ["terminée, dernière tâche interrompue", () => ({ status: "ended", jobs: [{ status: "failed", at: 1 }] })],
    ["annulée sur plusieurs écrans, nettoyage échoué", () => ({ status: "cancelled", over: false, screens: [ids.vitrine, ids.salle], jobs: [{ status: "failed" }, { status: "failed", afterFailure: true }] })],
  ];

  it.each(live)("%s : ni retrait ni changement de client", async (_name, spec) => {
    await broadcast(spec());
    // Une diffusion finie à côté n'y change rien, et garde son lien.
    await broadcast({ status: "ended" });
    await refused(() => release(), IN_EXPRESS);
    await refused(() => giveToB(), IN_EXPRESS);
  });

  it("message clair en français et en anglais, sans jargon", () => {
    for (const text of [IN_EXPRESS, adminEn["admin.error.screenInExpress"]]) {
      expect(text).not.toMatch(/xibo|event|événement|layout|playlist|job|tâche/i);
    }
    expect(adminEn["admin.error.screenInExpress"]).toContain("express broadcast");
  });

  it("campagne non terminée : bloque, refus qui la nomme (aussi avec une diffusion en cours)", async () => {
    await f.handle.db.insert(campaignScreens).values({ campaignId: f.ids.campaignA, screenId: ids.vitrine });
    await broadcast({ status: "ended" });
    await refused(() => release(), IN_CAMPAIGN);
    await broadcast({ status: "active", over: false });
    await refused(() => release(), IN_CAMPAIGN);
    await refused(() => giveToB(), IN_CAMPAIGN);
  });
});

describe("isolation", () => {
  const at = () => new Date(now);

  it("après le changement de client : A ne voit plus l'écran, B ne voit rien des diffusions de A", async () => {
    const both = await broadcast({ status: "ended", screens: [ids.vitrine, ids.salle] });
    const alone = await broadcast({ status: "ended" });
    await giveToB();

    const forA = await expressOverview(f.ctx.a, { data: f.data, now: at() });
    expect(forA.recent.find((b) => b.id === both)!.screenNames).toEqual(["Salle"]);
    expect(forA.recent.find((b) => b.id === alone)!.screenNames).toEqual([]);
    const weekA = await loadPlanningWeek(f.ctx.a, {}, at(), f.data);
    expect(JSON.stringify([forA, weekA])).not.toMatch(/Four|Vitrine/);
    expect(JSON.stringify([forA, weekA])).not.toContain(ids.vitrine);
    expect(JSON.stringify(weekA)).not.toContain(alone);

    const forB = await expressOverview(f.ctx.b, { data: f.data, now: at() });
    expect(forB).toEqual({ current: [], upcoming: [], recent: [] });
    const weekB = await loadPlanningWeek(f.ctx.b, {}, at(), f.data);
    expect(weekB.screens.map((s) => s.name).sort()).toEqual(["Comptoir pains", "Four"]);
    expect(JSON.stringify(weekB)).not.toContain("Promo café");
    for (const id of [both, alone]) {
      await expect(f.data.expressBroadcasts.get(f.ctx.b, id)).rejects.toBeInstanceOf(NotFoundError);
      await expect(f.data.expressBroadcasts.listScreens(f.ctx.b, id)).rejects.toBeInstanceOf(NotFoundError);
    }
    // L'autre client n'apparaît pas au journal de A.
    const [line] = await f.handle.db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, "screen.unassign"), eq(auditLog.clientId, f.ids.A)));
    expect(JSON.stringify(line)).not.toContain(f.ids.B);
  });

  it("un client, un gérant ou un admin dans l'espace d'un client ne retirent ni n'attribuent un écran", async () => {
    await broadcast({ status: "ended" });
    const gerant: AccessContext = { ...f.ctx.a, restaurantIds: [ids.bastille] };
    const before = await snapshot();
    for (const ctx of [f.ctx.a, f.ctx.b, gerant, f.ctx.adminAsA]) {
      await expect(release(ctx)).rejects.toBeInstanceOf(AccessDeniedError);
      await expect(giveToB(ctx)).rejects.toBeInstanceOf(AccessDeniedError);
    }
    expect(await snapshot()).toEqual(before);
  });
});

describe("compte gérant : un lien supprimé n'ouvre ni ne ferme rien par surprise", () => {
  const montmartre = (): AccessContext => ({ ...f.ctx.a, restaurantIds: [ids.montmartre] });
  const bastille = (): AccessContext => ({ ...f.ctx.a, restaurantIds: [ids.bastille] });
  const visible = async (ctx: AccessContext) => (await f.data.expressBroadcasts.list(ctx)).map((b) => b.id);

  it("diffusion finie, écran de Montmartre repris avant : invisible pour lui avant ET après le départ de l'écran de Bastille", async () => {
    const id = await broadcast({ status: "ended", screens: [ids.vitrine, ids.salle], released: [ids.salle] });
    expect(await visible(montmartre())).toEqual([]);
    expect(await visible(bastille())).toEqual([id]);
    await release();
    expect(await linksOf(id)).toEqual([ids.salle]);
    expect(await visible(montmartre())).toEqual([]);
    expect(await visible(bastille())).toEqual([]);
    expect(await f.data.expressBroadcasts.accessInfo(montmartre(), [id])).toEqual(new Map());
    expect((await f.data.expressBroadcasts.screensByBroadcast(montmartre(), [id])).size).toBe(0);
    await expect(f.data.expressBroadcasts.requestCancel(montmartre(), id)).rejects.toBeInstanceOf(NotFoundError);
    // Le responsable la garde dans son historique ; l'écran repris avant la fin n'y revient pas.
    const seen = (await expressOverview(f.ctx.a, { data: f.data, now: new Date(now) })).recent.find((b) => b.id === id);
    expect(seen).toMatchObject({ screenNames: [], otherScreenCount: 0, canCancel: false });
  });

  it("diffusion remplacée partout : reste visible pour Montmartre, sans bouton", async () => {
    const id = await broadcast({ status: "cancelled", replaced: true, screens: [ids.vitrine, ids.salle], released: [ids.vitrine, ids.salle], jobs: [{ status: "succeeded" }] });
    const view = async () => (await expressOverview(montmartre(), { data: f.data, now: new Date(now) })).recent.find((b) => b.id === id);
    expect(await view()).toMatchObject({ screenNames: ["Salle"], otherScreenCount: 1, canCancel: false });
    await release();
    expect(await view()).toMatchObject({ screenNames: ["Salle"], otherScreenCount: 0, canCancel: false, stopReservedToOwner: false });
    await expect(f.data.expressBroadcasts.requestCancel(montmartre(), id)).rejects.toBeInstanceOf(ValidationError);
  });
});

describe("lancement pendant un changement de client", () => {
  it("écran donné à B entre le contrôle et le verrou : « introuvable », aucune diffusion, le nom donné par B n'est pas cité", async () => {
    const { db } = f.handle;
    hook.afterOwnershipCheck = async (tx) => {
      const t = tx as typeof db;
      await t.update(screens).set({ clientId: f.ids.B, restaurantId: f.ids.restaurantB, name: "Four secret" }).where(eq(screens.id, ids.vitrine));
      // Même déjà préparé pour B : jamais une diffusion de A sur l'écran de B.
      await t.insert(jobs).values({
        clientId: f.ids.B,
        type: "prepare_screen",
        status: "succeeded",
        createdByRole: "admin",
        payload: { screenId: ids.vitrine },
        createdAt: new Date(Date.now() + 1_000),
      });
    };
    for (const ctx of [f.ctx.a, f.ctx.adminAsA, { ...f.ctx.a, restaurantIds: [ids.bastille] }]) {
      const error = await f.data.expressBroadcasts
        .createWithSyncJob(ctx, { mediaId: f.ids.mediaA, screenIds: [ids.vitrine], startsAt: new Date(now), endsAt: new Date(now + HOUR) })
        .then(
          () => null,
          (e: unknown) => e,
        );
      expect(error).toBeInstanceOf(NotFoundError);
      expect((error as Error).message).not.toContain("Four secret");
    }
    expect(await db.select().from(expressBroadcasts)).toEqual([]);
  });

  it("lancement et retrait demandés ensemble : jamais une diffusion vivante liée à un écran parti", async () => {
    for (const first of ["lancement", "retrait"] as const) {
      const launch = () =>
        f.data.expressBroadcasts.createWithSyncJob(f.ctx.a, {
          mediaId: f.ids.mediaA,
          screenIds: [ids.vitrine],
          startsAt: new Date(now),
          endsAt: new Date(now + HOUR),
        });
      const results = await Promise.allSettled(first === "lancement" ? [launch(), release()] : [release(), launch()]);
      expect(results.map((r) => r.status).sort(), first).toEqual(["fulfilled", "rejected"]);
      const links = await f.handle.db.select().from(expressBroadcastScreens);
      expect((await owner()) === f.ids.A, first).toBe(links.length > 0);
      await f.handle.db.delete(expressBroadcasts);
      await f.handle.db.delete(jobs).where(eq(jobs.type, "sync_express"));
    }
  });

  it("« Réessayer l'arrêt » et départ de l'écran ensemble : l'arrêt redemandé est vu, ou l'écran est resté", async () => {
    const id = await broadcast({ status: "cancelled", over: false, jobs: [{ status: "failed" }, { status: "failed", afterFailure: true }] });
    const results = await Promise.allSettled([f.data.expressBroadcasts.requestCancel(f.ctx.a, id), giveToB()]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
    expect(await owner()).toBe(f.ids.A);
    // Retrait réussi : l'écran part, et il n'y a plus rien à réessayer.
    await f.handle.db.update(jobs).set({ status: "succeeded" }).where(and(eq(jobs.type, "sync_express"), eq(jobs.status, "pending")));
    await giveToB();
    await expect(f.data.expressBroadcasts.requestCancel(f.ctx.a, id)).rejects.toBeInstanceOf(ValidationError);
    expect(await linksOf(id)).toEqual([]);
  });
});
