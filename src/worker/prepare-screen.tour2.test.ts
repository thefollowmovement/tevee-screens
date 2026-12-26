// T06a, tour 2 (corrections après revue et QA) :
// - objets retrouvés par l'identifiant enregistré même renommés, nom stable remis ;
// - layout qui ne diffuse plus la playlist : remplacé, ancien supprimé ;
// - groupe dédié qui contient d'autres écrans ; anciens groupes dédiés ;
// - réponse Xibo sans groupes d'écrans ; filtre `displayGroupIds[]` ignoré ;
// - événement partagé : bloqué AVANT toute action, message neutre + alerte admin ;
// - règle « écran toujours au client de la tâche » avant chaque écriture ;
// - attribution : annule / refuse selon TOUTES les tâches qui touchent l'écran ;
// - nom obligatoire / nom neutre ; écran supprimé de Xibo.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDataAccess, ValidationError, type DataAccess, type Job } from "@/server/auth";
import { alerts, jobs, screens } from "@/server/db/schema";
import { assignScreen, unassignScreen } from "@/server/screens/assignment";
import { XIBO_EVENT_TYPE, type XiboClient, type XiboScheduleEvent } from "@/server/xibo";
import { JOB_HANDLERS } from "./jobs/handlers";
import {
  DISPLAY_GONE,
  EVENTS_WITHOUT_GROUPS,
  PREPARATION_BLOCKED,
  PREPARE_SCREEN_ALERT,
  screenObjectName,
} from "./jobs/prepare-screen";
import { runNextJob } from "./jobs/runner";
import { assertScreenStillOwned, guardXiboWrites } from "./jobs/screen-guard";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
let data: DataAccess;
beforeEach(async () => {
  b = await createBench();
  data = createDataAccess(b.handle.db);
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const screen = async (id: string) => (await b.handle.db.select().from(screens).where(eq(screens.id, id)))[0]!;
const opts = () => ({ data, storageDir: b.deps.config.storageDir });
const xiboWrites = () => b.mock.requests().filter((r) => r.method !== "GET" && !r.path.startsWith("/api/authorize"));
const adminAlerts = () => b.handle.db.select().from(alerts).where(eq(alerts.type, PREPARE_SCREEN_ALERT));

async function runUntilDone(jobId: string, maxRuns = 8) {
  for (let i = 0; i < maxRuns; i++) {
    const current = await job(jobId);
    if (current.status === "succeeded" || current.status === "failed") return current;
    if (!(await runNextJob(b.deps, JOB_HANDLERS))) break;
  }
  return job(jobId);
}

async function prepare(screenId: string, clientId: string, name = "Vitrine") {
  const { job: j } = await assignScreen(b.ctx.admin, screenId, clientId, name, opts());
  const done = await runUntilDone(j.id);
  expect(done.status, done.error ?? "").toBe("succeeded");
  return screen(screenId);
}

/** Écran 1 préparé pour A, avec 2 widgets dans sa playlist et un événement « de A » sur son groupe. */
async function screen1WithContentOfA() {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, b.ids.screen1));
  const s = await prepare(b.ids.screen1, b.ids.A);
  const media = [];
  for (const fileName of ["a1.png", "a2.png"]) {
    media.push(await b.xibo.uploadMedia({ file: new Blob([new Uint8Array([1])]), fileName, playlistId: s.xiboPlaylistId! }));
  }
  const other = await b.xibo.createFullscreenLayout({ id: media[0]!.mediaId, type: "media" });
  const event = await b.xibo.createScheduleEvent({
    eventTypeId: XIBO_EVENT_TYPE.layout,
    campaignId: other.campaignId,
    displayGroupIds: [s.xiboDisplayGroupId!],
    isPriority: 1,
    fromDt: "2026-12-01 08:00:00",
    toDt: "2026-12-01 20:00:00",
  });
  return { s, event, other };
}

const widgetsOf = (playlistId: number) => [...b.mock.state.widgets.values()].filter((w) => w.playlistId === playlistId);

/** Remplace une méthode du client Xibo utilisé par le worker (Xibo au comportement inattendu). */
function patchWorkerXibo(overrides: Partial<Record<keyof XiboClient, (...args: never[]) => unknown>>) {
  const real = b.deps.xibo;
  b.deps.xibo = new Proxy(real, {
    get(target, prop) {
      if (typeof prop === "string" && prop in overrides) return overrides[prop as keyof XiboClient];
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
}

describe("objets retrouvés par l'identifiant enregistré", () => {
  it("groupe, playlist et layout renommés à la main : gardés (mêmes ids) et renommés au nom stable", async () => {
    const s = await prepare(b.ids.screen1, b.ids.A);
    const st = b.mock.state;
    st.displayGroups.get(s.xiboDisplayGroupId!)!.displayGroup = "Renommé groupe";
    st.playlists.get(s.xiboPlaylistId!)!.name = "Renommée playlist";
    st.layouts.get(s.xiboLayoutId!)!.layout = "Renommé layout";
    const groupsBefore = st.displayGroups.size;
    const playlistsBefore = st.playlists.size;
    const layoutsBefore = st.layouts.size;

    const after = await prepare(b.ids.screen1, b.ids.A);
    expect(after).toMatchObject({
      xiboDisplayGroupId: s.xiboDisplayGroupId,
      xiboPlaylistId: s.xiboPlaylistId,
      xiboLayoutId: s.xiboLayoutId,
    });
    const name = screenObjectName(b.ids.screen1);
    expect(st.displayGroups.get(s.xiboDisplayGroupId!)!.displayGroup).toBe(name);
    expect(st.playlists.get(s.xiboPlaylistId!)!.name).toBe(name);
    expect(st.layouts.get(s.xiboLayoutId!)!.layout).toBe(name);
    expect([st.displayGroups.size, st.playlists.size, st.layouts.size]).toEqual([groupsBefore, playlistsBefore, layoutsBefore]);
  });

  it("renommage refusé par Xibo (nom déjà pris) : sans gravité, groupe gardé ; l'écran quitte le doublon au nom stable", async () => {
    const s = await prepare(b.ids.screen1, b.ids.A);
    const name = screenObjectName(b.ids.screen1);
    b.mock.state.displayGroups.get(s.xiboDisplayGroupId!)!.displayGroup = "Renommé";
    // Doublon créé à la main au nom stable, qui contient l'écran 1.
    const dup = await b.xibo.createDisplayGroup({ displayGroup: name, description: "x", folderId: 1 });
    await b.xibo.assignDisplaysToGroup(dup.displayGroupId, [1]);

    const after = await prepare(b.ids.screen1, b.ids.A);
    expect(after.xiboDisplayGroupId).toBe(s.xiboDisplayGroupId);
    expect(b.mock.state.displayGroups.get(s.xiboDisplayGroupId!)!.displayIds).toEqual([1]);
    expect(b.mock.state.displayGroups.get(dup.displayGroupId)!.displayIds).toEqual([]);
    expect(b.logs.some((l) => l.level === "warn" && /non renommé/.test(l.message))).toBe(true);
  });

  it("playlist supprimée : nouveau layout pour la nouvelle playlist, ancien layout dédié et son événement supprimés", async () => {
    const s = await prepare(b.ids.screen1, b.ids.A);
    b.mock.state.playlists.delete(s.xiboPlaylistId!);
    const after = await prepare(b.ids.screen1, b.ids.A);
    const st = b.mock.state;
    expect(after.xiboPlaylistId).not.toBe(s.xiboPlaylistId);
    expect(after.xiboLayoutId).not.toBe(s.xiboLayoutId);
    expect(st.layouts.get(after.xiboLayoutId!)!.sourceId).toBe(after.xiboPlaylistId);
    expect(st.layouts.has(s.xiboLayoutId!)).toBe(false);
    expect(st.campaigns.has(s.xiboCampaignId!)).toBe(false);
    const onGroup = [...st.events.values()].filter((e) => e.displayGroupIds.includes(after.xiboDisplayGroupId!));
    expect(onGroup.map((e) => e.campaignId)).toEqual([after.xiboCampaignId]);
  });

  it("ancien layout encore planifié ailleurs (à la main) : remplacé sur l'écran mais pas supprimé", async () => {
    const s = await prepare(b.ids.screen1, b.ids.A);
    const s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
    const ailleurs = await b.xibo.createScheduleEvent({
      eventTypeId: XIBO_EVENT_TYPE.layout,
      campaignId: s.xiboCampaignId!,
      displayGroupIds: [s3.xiboDisplayGroupId!],
      isPriority: 1,
      fromDt: "2026-12-01 08:00:00",
      toDt: "2026-12-01 20:00:00",
    });
    b.mock.state.playlists.delete(s.xiboPlaylistId!);
    const after = await prepare(b.ids.screen1, b.ids.A);
    expect(after.xiboLayoutId).not.toBe(s.xiboLayoutId);
    expect(b.mock.state.layouts.has(s.xiboLayoutId!)).toBe(true);
    expect(b.mock.state.events.has(ailleurs.eventId)).toBe(true);
  });

  it("panne pendant le remplacement du layout (suppression de l'ancien) : reprise sans doublon", async () => {
    const s = await prepare(b.ids.screen1, b.ids.A);
    b.mock.state.playlists.delete(s.xiboPlaylistId!);
    b.mock.control({ type: "http", path: `/api/layout/${s.xiboLayoutId}`, method: "DELETE", status: 500, afterHandler: true, times: 1 });
    const layoutsBefore = b.mock.state.layouts.size;
    const after = await prepare(b.ids.screen1, b.ids.A);
    expect(b.mock.state.layouts.size).toBe(layoutsBefore); // un créé, un supprimé
    expect(b.mock.state.layouts.get(after.xiboLayoutId!)!.sourceId).toBe(after.xiboPlaylistId);
  });
});

describe("groupe dédié : cet écran et lui seul", () => {
  it("autres écrans retirés du groupe dédié existant", async () => {
    const s = await prepare(b.ids.screen1, b.ids.A);
    await b.xibo.assignDisplaysToGroup(s.xiboDisplayGroupId!, [2, 3]);
    await prepare(b.ids.screen1, b.ids.A);
    expect(b.mock.state.displayGroups.get(s.xiboDisplayGroupId!)!.displayIds).toEqual([1]);
  });
});

describe("événements : vérifiés avant toute action", () => {
  it("événement partagé : rien n'est vidé ni supprimé, message neutre pour le client, détail pour l'admin seulement", async () => {
    const { s, event } = await screen1WithContentOfA();
    const s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
    const partage = await b.xibo.createScheduleEvent({
      eventTypeId: XIBO_EVENT_TYPE.layout,
      campaignId: s.xiboCampaignId!,
      displayGroupIds: [s.xiboDisplayGroupId!, s3.xiboDisplayGroupId!],
      isPriority: 1,
      fromDt: "2026-12-01 08:00:00",
      toDt: "2026-12-01 20:00:00",
    });
    const groupBefore = structuredClone(b.mock.state.displayGroups.get(s.xiboDisplayGroupId!));
    const { job: j } = await assignScreen(b.ctx.admin, s.id, b.ids.B, "Comptoir", opts());
    const writesBefore = xiboWrites().length;
    const done = await runUntilDone(j.id);

    expect(done.status).toBe("failed");
    expect(done.error).toBe(PREPARATION_BLOCKED);
    expect(done.attempts).toBe(0);
    // Aucune action : ni widget supprimé, ni événement, ni changement du groupe.
    expect(widgetsOf(s.xiboPlaylistId!)).toHaveLength(2);
    expect(b.mock.state.events.has(event.eventId)).toBe(true);
    expect(b.mock.state.events.has(partage.eventId)).toBe(true);
    expect(b.mock.state.displayGroups.get(s.xiboDisplayGroupId!)).toEqual(groupBefore);
    // Seule écriture possible : le dossier du nouveau client (création sans risque).
    expect(xiboWrites().slice(writesBefore).map((r) => `${r.method} ${r.path}`)).toEqual(["POST /api/folders"]);

    // Le client voit le message neutre ; l'alerte (avec le détail) n'est visible que de l'équipe Tevee.
    expect((await data.jobs.get(b.ctx.b, j.id)).error).toBe(PREPARATION_BLOCKED);
    expect(await data.alerts.list(b.ctx.b)).toHaveLength(0);
    // Depuis T12, l'échec de la tâche ouvre aussi une alerte job_failed (réservée à l'équipe).
    const alert = (await data.alerts.listForTeam(b.ctx.admin)).find((a) => a.type === PREPARE_SCREEN_ALERT);
    expect(alert).toMatchObject({ clientId: null, type: PREPARE_SCREEN_ALERT, level: "critical" });
    expect(alert!.message).toContain(`n° ${partage.eventId}`);
  });

  it("libération avec un événement partagé : la playlist n'est pas vidée non plus", async () => {
    const { s } = await screen1WithContentOfA();
    const s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
    await b.xibo.createScheduleEvent({
      eventTypeId: XIBO_EVENT_TYPE.layout,
      campaignId: s.xiboCampaignId!,
      displayGroupIds: [s.xiboDisplayGroupId!, s3.xiboDisplayGroupId!],
      isPriority: 1,
      fromDt: "2026-12-01 08:00:00",
      toDt: "2026-12-01 20:00:00",
    });
    const { job: j } = await unassignScreen(b.ctx.admin, s.id, opts());
    const writesBefore = xiboWrites().length;
    const done = await runUntilDone(j.id);
    expect(done).toMatchObject({ status: "failed", error: PREPARATION_BLOCKED });
    expect(xiboWrites()).toHaveLength(writesBefore);
    expect(widgetsOf(s.xiboPlaylistId!)).toHaveLength(2);
    expect(await adminAlerts()).toHaveLength(1);
  });

  it("Xibo ne renvoie pas `displayGroups` : rien n'est supprimé, échec + alerte admin", async () => {
    const { s, event } = await screen1WithContentOfA();
    const real = b.deps.xibo;
    patchWorkerXibo({
      listScheduleEvents: (async (filter: Parameters<XiboClient["listScheduleEvents"]>[0]) =>
        (await real.listScheduleEvents(filter)).map((e) => {
          const copy: Partial<XiboScheduleEvent> = { ...e };
          delete copy.displayGroups;
          return copy as XiboScheduleEvent;
        })) as never,
    });
    const { job: j } = await assignScreen(b.ctx.admin, s.id, b.ids.B, "Comptoir", opts());
    const done = await runUntilDone(j.id);
    expect(done).toMatchObject({ status: "failed", error: PREPARATION_BLOCKED });
    expect(b.mock.state.events.has(event.eventId)).toBe(true);
    expect(widgetsOf(s.xiboPlaylistId!)).toHaveLength(2);
    const [alert] = await adminAlerts();
    expect(alert!.message).toContain(String(event.eventId));
    // Détail technique pour l'équipe Tevee seulement ; le client voit le message neutre.
    expect(alert!.message).toContain(EVENTS_WITHOUT_GROUPS);
    expect((await data.jobs.get(b.ctx.b, j.id)).error).toBe(PREPARATION_BLOCKED);
    expect(await data.alerts.list(b.ctx.b)).toHaveLength(0);
  });

  it("liste d'événements vide de groupes (`displayGroups: []`) : même refus", async () => {
    const { s, event } = await screen1WithContentOfA();
    const real = b.deps.xibo;
    patchWorkerXibo({
      listScheduleEvents: (async (filter: Parameters<XiboClient["listScheduleEvents"]>[0]) =>
        (await real.listScheduleEvents(filter)).map((e) => ({ ...e, displayGroups: [] }))) as never,
    });
    const { job: j } = await unassignScreen(b.ctx.admin, s.id, opts());
    const done = await runUntilDone(j.id);
    expect(done).toMatchObject({ status: "failed", error: PREPARATION_BLOCKED });
    expect(b.mock.state.events.has(event.eventId)).toBe(true);
    const [alert] = await adminAlerts();
    expect(alert!.message).toContain(EVENTS_WITHOUT_GROUPS);
  });

  it("Xibo ignore le filtre `displayGroupIds[]` (renvoie tout le CMS) : aucun événement d'un autre groupe supprimé", async () => {
    const { s, event } = await screen1WithContentOfA();
    const s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
    const autreEcran = await b.xibo.createScheduleEvent({
      eventTypeId: XIBO_EVENT_TYPE.layout,
      campaignId: s3.xiboCampaignId!,
      displayGroupIds: [s3.xiboDisplayGroupId!],
      isPriority: 1,
      fromDt: "2026-12-01 08:00:00",
      toDt: "2026-12-01 20:00:00",
    });
    const real = b.deps.xibo;
    patchWorkerXibo({
      listScheduleEvents: (async (filter: Parameters<XiboClient["listScheduleEvents"]>[0] = {}) =>
        real.listScheduleEvents({ ...filter, displayGroupIds: undefined })) as never,
    });
    const otherEventsBefore = [...b.mock.state.events.values()]
      .filter((e) => !e.displayGroupIds.includes(s.xiboDisplayGroupId!))
      .map((e) => e.eventId);
    expect(otherEventsBefore).toContain(autreEcran.eventId);

    const { job: j } = await assignScreen(b.ctx.admin, s.id, b.ids.B, "Comptoir", opts());
    expect((await runUntilDone(j.id)).status).toBe("succeeded");
    for (const id of otherEventsBefore) expect(b.mock.state.events.has(id)).toBe(true);
    expect(b.mock.state.events.has(event.eventId)).toBe(false);
  });
});

describe("l'écran appartient au client de la tâche avant chaque écriture", () => {
  it("guardXiboWrites : lectures libres, toute écriture vérifiée d'abord", async () => {
    const check = vi.fn(async () => {
      throw new Error("refusé");
    });
    const guarded = guardXiboWrites(b.xibo, check);
    await expect(guarded.listDisplays({ displayId: 1 })).resolves.toHaveLength(1);
    await guarded.getAbout();
    expect(check).not.toHaveBeenCalled();
    const writes = xiboWrites().length;
    await expect(guarded.createFolder({ text: "x" })).rejects.toThrow("refusé");
    await expect(guarded.collectNow(1)).rejects.toThrow("refusé");
    await expect(guarded.deleteScheduleEvent(1)).rejects.toThrow("refusé");
    expect(check).toHaveBeenCalledTimes(3);
    expect(xiboWrites()).toHaveLength(writes);
  });

  it("assertScreenStillOwned : refuse si l'écran a changé de client ou a disparu", async () => {
    const run = { job: { clientId: b.ids.A } as Job, deps: b.deps };
    await expect(assertScreenStillOwned(run, b.ids.screen1)).resolves.toBeUndefined();
    await expect(assertScreenStillOwned(run, b.ids.screen2)).rejects.toThrow(/plus attribué/);
    await expect(assertScreenStillOwned({ ...run, job: { clientId: null } as Job }, b.ids.screen1)).rejects.toThrow(
      /attribué entre-temps/,
    );
    await expect(assertScreenStillOwned(run, "inconnu")).rejects.toThrow(/n'existe plus/);
  });

  it("écran réattribué (base modifiée) pendant la préparation : plus aucune écriture Xibo ensuite", async () => {
    await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, b.ids.screen1));
    b.mock.control({ type: "http", path: "/api/playlist", method: "POST", times: 1, delayMs: 300 });
    const { job: j } = await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", opts());
    const running = runUntilDone(j.id);
    for (let i = 0; i < 200 && !b.mock.requests().some((r) => r.method === "POST" && r.path === "/api/playlist"); i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    // Contournement volontaire de l'attribution (refusée pendant une tâche) : simule une base modifiée à la main.
    await b.handle.db.update(screens).set({ clientId: b.ids.B }).where(eq(screens.id, b.ids.screen1));
    const done = await running;
    expect(done.status).toBe("failed");
    expect(done.error).toMatch(/plus attribué|réattribué/);
    const after = xiboWrites().map((r) => r.path);
    expect(after.some((p) => p.startsWith("/api/layout"))).toBe(false);
    expect(after.some((p) => p.startsWith("/api/schedule"))).toBe(false);
  });
});

describe("attribution : toutes les tâches qui touchent l'écran", () => {
  async function forgeJob(type: Job["type"], payload: Record<string, unknown>, status: Job["status"] = "pending") {
    const [row] = await b.handle.db
      .insert(jobs)
      .values({ type, clientId: b.ids.A, createdByRole: "admin", payload, status })
      .returning();
    return row!;
  }

  it("annule les tâches pas commencées de tout type (screenId ou screenIds), pas celles des autres écrans", async () => {
    const shot = (await data.jobs.create(b.ctx.a, { type: "screenshot", payload: { screenId: b.ids.screen1 } })).id;
    const publish = (await forgeJob("publish", { screenId: b.ids.screen1 }, "waiting")).id;
    const publishList = (await forgeJob("publish", { screenIds: [b.ids.screen3, b.ids.screen1] })).id;
    const other = (await forgeJob("sync_campaign", { screenIds: [b.ids.screen3] })).id;
    const otherShot = (await forgeJob("screenshot", { screenId: b.ids.screen3 })).id;
    const odd = (await forgeJob("publish", { screenIds: b.ids.screen1 })).id; // pas une liste : ignoré

    await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.B, "Comptoir", opts());
    for (const id of [shot, publish, publishList]) {
      expect(await job(id)).toMatchObject({ status: "failed", error: expect.stringMatching(/Remplacée/) });
    }
    for (const id of [other, otherShot, odd]) expect((await job(id)).status).not.toBe("failed");
  });

  // Exception de la décision « 2026-12-08 — T33c » (docs/decisions.md) : les
  // synchros de campagne / express qui touchent l'écran ne sont pas annulées.
  // Exécutées après le passage à B, le worker relit campagne / diffusion en
  // base (ces tâches forgées n'en désignent aucune) : refus, aucune écriture Xibo.
  it("n'annule pas les synchros de campagne / express qui touchent l'écran ; exécutées ensuite, refusées sans écrire dans Xibo", async () => {
    const campaign = (await forgeJob("sync_campaign", { screenIds: [b.ids.screen3, b.ids.screen1] })).id;
    const express = (await forgeJob("sync_express", { screenId: b.ids.screen1 }, "waiting")).id;

    const { job: prep } = await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.B, "Comptoir", opts());
    expect(await job(campaign)).toMatchObject({ status: "pending", error: null });
    expect(await job(express)).toMatchObject({ status: "waiting", error: null });

    const writesBefore = xiboWrites().length;
    expect((await runUntilDone(campaign)).error).toMatch(/campagne non précisée/);
    expect((await runUntilDone(express)).error).toMatch(/diffusion non précisée/);
    expect(await job(campaign)).toMatchObject({ status: "failed" });
    expect(await job(express)).toMatchObject({ status: "failed" });
    // La préparation pour B (plus récente) n'a pas encore tourné : aucune écriture.
    expect((await job(prep.id)).status).toBe("pending");
    expect(xiboWrites()).toHaveLength(writesBefore);
  });

  it("refuse si une tâche d'un autre type touche l'écran en ce moment (screenId ou screenIds)", async () => {
    const running = await forgeJob("screenshot", { screenId: b.ids.screen1 }, "running");
    await expect(assignScreen(b.ctx.admin, b.ids.screen1, b.ids.B, "Comptoir", opts())).rejects.toThrow(/en cours/);
    await b.handle.db.update(jobs).set({ status: "succeeded" }).where(eq(jobs.id, running.id));
    await forgeJob("sync_express", { screenIds: [b.ids.screen1] }, "running");
    await expect(unassignScreen(b.ctx.admin, b.ids.screen1, opts())).rejects.toThrow(/en cours/);
    expect((await screen(b.ids.screen1)).clientId).toBe(b.ids.A);
  });
});

describe("nom de l'écran", () => {
  it("nom obligatoire quand l'écran change de client ; facultatif pour le même client", async () => {
    await expect(data.screens.assignWithXiboJob(b.ctx.admin, b.ids.screen1, b.ids.B)).rejects.toBeInstanceOf(ValidationError);
    expect((await screen(b.ids.screen1)).clientId).toBe(b.ids.A);
    const same = await data.screens.assignWithXiboJob(b.ctx.admin, b.ids.screen1, b.ids.A);
    expect(same.screen.name).toBe("Vitrine");
  });

  it("libération : nom neutre « Écran non attribué n° <displayId> »", async () => {
    const { screen: released } = await unassignScreen(b.ctx.admin, b.ids.screen3, opts());
    expect(released.name).toBe("Écran non attribué n° 3");
  });
});

describe("écran supprimé de Xibo", () => {
  it("avant la préparation : échec lisible, jamais « réussi »", async () => {
    b.mock.state.displays.delete(1);
    const { job: j } = await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", opts());
    const done = await runUntilDone(j.id);
    expect(done).toMatchObject({ status: "failed", error: DISPLAY_GONE });
  });

  it("pendant la préparation : échec lisible, jamais « réussi »", async () => {
    b.mock.control({ type: "http", path: "/api/playlist", method: "POST", times: 1, delayMs: 300 });
    const { job: j } = await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", opts());
    const running = runUntilDone(j.id);
    for (let i = 0; i < 200 && !b.mock.requests().some((r) => r.method === "POST" && r.path === "/api/playlist"); i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    const st = b.mock.state;
    st.displays.delete(1);
    for (const g of st.displayGroups.values()) g.displayIds = g.displayIds.filter((id) => id !== 1);
    const done = await running;
    expect(done).toMatchObject({ status: "failed", error: DISPLAY_GONE });
  });
});
