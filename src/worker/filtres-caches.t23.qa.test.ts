// QA T23 (tour 1) : cas limites autour des deux constats du vrai Xibo 4.5.6 :
//   1. layouts plein écran cachés de GET /layout (même filtré par layoutId) ;
//   2. GET /schedule qui ignore ses filtres (ici, pire cas piloté : TOUS).
// Deux clients (A : écrans 1 et 3 ; B : écran 2), parcours complets contre le
// Xibo simulé fidèle. Invariant partout : rien de B n'est supprimé ni modifié,
// aucune lecture GET /layout (hors campagnes, réservées à T24), jamais de faux
// écart « layout introuvable ».
// Heures relatives à l'heure réelle (aucune heure murale en jeu ici : le
// ticket ne touche pas au calcul des dates, voir le rapport QA).
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import type { MockEvent } from "../../mock-xibo/state";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { alerts, expressBroadcasts, jobs, media, screens } from "@/server/db/schema";
import { cancelExpressBroadcast, createExpressBroadcast } from "@/server/express/service";
import { addScreenItem, requestPublish } from "@/server/publish";
import { assignScreen } from "@/server/screens/assignment";
import type { XiboScheduleEvent } from "@/server/xibo";
import { expressLayoutName, scheduleExpressCleanups } from "./jobs/express";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { RECONCILE_DRIFT_ALERT, reconcileScreens } from "./reconcile";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
let data: DataAccess;
beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0, publishDownloadTimeoutMs: 400, publishPollMs: 20 });
  data = createDataAccess(b.handle.db);
});
afterEach(async () => {
  b?.mock.clearFaults();
  await b?.close();
});
afterAll(closeSharedDatabase);

const MIN = 60_000;
const HOUR = 60 * MIN;
const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const screenRow = async (id: string) => (await b.handle.db.select().from(screens).where(eq(screens.id, id)))[0]!;
const broadcastRow = async (id: string) =>
  (await b.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.id, id)))[0]!;
const openDrifts = async () =>
  (await b.handle.db.select().from(alerts).where(eq(alerts.type, RECONCILE_DRIFT_ALERT))).filter((a) => !a.resolved);
const driftKeys = async (screenId?: string) =>
  (await openDrifts())
    .filter((a) => screenId === undefined || a.details.screenId === screenId)
    .map((a) => String(a.details.key))
    .sort();
const layoutsOfPlaylist = (playlistId: number) =>
  [...b.mock.state.layouts.values()].filter((l) => l.sourceType === "playlist" && l.sourceId === playlistId);
const layoutsNamed = (name: string) => [...b.mock.state.layouts.values()].filter((l) => l.layout === name);
const playlistsNamed = (name: string) => [...b.mock.state.playlists.values()].filter((p) => p.name === name);
const eventsOfGroup = (groupId: number) => [...b.mock.state.events.values()].filter((e) => e.displayGroupIds.includes(groupId));
const snapshot = (events: MockEvent[]) => events.map((e) => structuredClone(e)).sort((x, y) => x.eventId - y.eventId);
const requestsFrom = (from: number) => b.mock.requests().slice(from);
const layoutListReads = (from: number) => requestsFrom(from).filter((r) => r.method === "GET" && r.path === "/api/layout");
const writesFrom = (from: number) =>
  requestsFrom(from).filter((r) => r.method !== "GET" && !r.path.startsWith("/api/authorize"));

async function runAll(maxRuns = 60) {
  for (let i = 0; i < maxRuns; i++) if (!(await runNextJob(b.deps, JOB_HANDLERS))) return;
}

/** Attribue l'écran (libre ou non) au client et exécute la préparation. */
async function assign(screenId: string, clientId: string, name: string) {
  const { job: j } = await assignScreen(b.ctx.admin, screenId, clientId, name, { data, storageDir: b.deps.config.storageDir });
  await runAll();
  return job(j.id);
}

async function prepare(screenId: string, clientId: string, name: string) {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
  const j = await assign(screenId, clientId, name);
  expect(j.status, j.error ?? "").toBe("succeeded");
  return screenRow(screenId);
}

/** Relance la préparation d'un écran pour son client actuel (même client : pas de libération). */
async function reprepare(screenId: string, clientId: string, name: string) {
  const j = await assign(screenId, clientId, name);
  expect(j.status, j.error ?? "").toBe("succeeded");
  return screenRow(screenId);
}

/** Publie un média seul sur l'écran ; écran hors ligne (écran 2 du simulé) : la tâche attend sa reconnexion. */
async function publishItem(ctx: Bench["ctx"]["a"], screenId: string, mediaId: string, expected = "succeeded") {
  await addScreenItem(ctx, screenId, { mediaId }, data);
  const { job: j } = await requestPublish(ctx, screenId, data);
  await runAll();
  expect((await job(j.id)).status).toBe(expected);
}

async function makeMedia(name: string, clientId: string) {
  const s = b.mock.state;
  const xiboMediaId = nextId(s, "media");
  s.media.set(xiboMediaId, {
    mediaId: xiboMediaId,
    name: `tevee-media-${name}`,
    mediaType: "image",
    storedAs: `${xiboMediaId}.bin`,
    fileName: name,
    fileSize: 10,
    duration: 10,
    retired: 0,
    folderId: 1,
    tags: null,
    contentType: "image/png",
    bytes: new Uint8Array([1]),
  });
  const [m] = await b.handle.db
    .insert(media)
    .values({ clientId, name, type: "image", sizeBytes: 10, mimeType: "image/png", xiboMediaId })
    .returning();
  return m!;
}

async function express(ctx: Bench["ctx"]["a"], mediaId: string, screenIds: string[], endsInMs = HOUR, now = new Date()) {
  const r = await createExpressBroadcast(ctx, { mediaId, screenIds, endsAt: new Date(now.getTime() + endsInMs) }, { data, now });
  await runAll();
  return r;
}

/** Rapport d'utilisation : « playlist non utilisée » (réponse réelle de Xibo 4.5.6, T17). */
function reportSaysNotInUse() {
  b.mock.control({
    type: "http",
    method: "GET",
    path: "/api/playlist/usage/layouts/*",
    status: 200,
    body: '{"data":"Specified Playlist item is not in use."}',
    contentType: "application/json",
    headers: { "X-Total-Count": "0" },
  });
}

/** Tout ce qui appartient à B dans Xibo (événements de son écran, layouts, playlists, campagnes). */
function stateOfB(s2: { xiboDisplayGroupId: number | null }, names: string[]) {
  const st = b.mock.state;
  return {
    events: snapshot(eventsOfGroup(s2.xiboDisplayGroupId!)),
    layouts: names.flatMap((n) => layoutsNamed(n)).map((l) => structuredClone(l)).sort((x, y) => x.layoutId - y.layoutId),
    playlists: names.flatMap((n) => playlistsNamed(n)).map((p) => p.playlistId).sort(),
    campaigns: names
      .flatMap((n) => layoutsNamed(n))
      .map((l) => structuredClone(st.campaigns.get(l.campaignId)))
      .sort((x, y) => (x?.campaignId ?? 0) - (y?.campaignId ?? 0)),
  };
}

/** GET /schedule renvoie les identifiants en texte (champ par champ), comme certaines versions de Xibo. */
function scheduleIdsAsText() {
  const original = b.xibo.listScheduleEvents.bind(b.xibo);
  b.xibo.listScheduleEvents = async (filter) =>
    (await original(filter)).map(
      (e) =>
        ({
          ...e,
          eventId: String(e.eventId),
          eventTypeId: String(e.eventTypeId),
          campaignId: e.campaignId === undefined || e.campaignId === null ? e.campaignId : String(e.campaignId),
          dayPartId: String(e.dayPartId),
          isPriority: String(e.isPriority),
          displayGroups: e.displayGroups?.map((g) => ({ ...g, displayGroupId: String(g.displayGroupId) })),
        }) as unknown as XiboScheduleEvent,
    );
}

describe("QA T23 — GET /schedule ignore TOUS ses filtres : parcours complet à deux clients, trois écrans", () => {
  it("préparation → publication → express (création, remplacement, annulation, fin) → réconciliation : rien de B ne bouge, aucune lecture GET /layout", async () => {
    const t0 = new Date();
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    const s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
    const from = b.mock.requests().length;
    b.mock.state.scheduleFiltersIgnored = true;

    // Publication d'une liste sur l'écran de A (et de B).
    const promo = await makeMedia("Promo", b.ids.A);
    const pain = await makeMedia("Pain", b.ids.B);
    await publishItem(b.ctx.a, s1.id, promo.id);
    await publishItem(b.ctx.b, s2.id, pain.id, "waiting"); // écran de B hors ligne : contenu envoyé, attente
    expect(b.mock.state.widgets.size).toBe(2);

    // Express de B sur son écran (longue), puis état de B figé.
    const xb = await express(b.ctx.b, pain.id, [s2.id], 3 * HOUR, t0);
    expect((await broadcastRow(xb.broadcast.id)).status).toBe("active");
    const namesOfB = [expressLayoutName(xb.broadcast.id), `tevee-ecran-${s2.id}`];
    const before = stateOfB(s2, namesOfB);
    expect(before.events.length).toBe(2);

    // Express de A sur 1 + 3.
    const cafe = await makeMedia("Café", b.ids.A);
    const xa = await express(b.ctx.a, cafe.id, [s1.id, s3.id], HOUR, t0);
    const xaEvent = (await broadcastRow(xa.broadcast.id)).xiboEventId!;
    expect(b.mock.state.events.get(xaEvent)?.displayGroupIds.sort()).toEqual([s1.xiboDisplayGroupId, s3.xiboDisplayGroupId].sort());
    expect(stateOfB(s2, namesOfB)).toEqual(before);

    // Repréparation de l'écran 1 : l'express de A reste, rien de B ne bouge.
    const again = await reprepare(b.ids.screen1, b.ids.A, "Vitrine");
    expect(again.xiboLayoutId).toBe(s1.xiboLayoutId);
    expect(b.mock.state.events.has(xaEvent)).toBe(true);
    expect(stateOfB(s2, namesOfB)).toEqual(before);

    // Remplacement partiel : une nouvelle express de A reprend l'écran 3.
    const soldes = await makeMedia("Soldes", b.ids.A);
    const xa2 = await express(b.ctx.a, soldes.id, [s3.id], HOUR, new Date(t0.getTime() + MIN));
    expect((await broadcastRow(xa.broadcast.id)).xiboEventId).toBe(xaEvent);
    expect(b.mock.state.events.get(xaEvent)?.displayGroupIds).toEqual([s1.xiboDisplayGroupId]);
    const xa2Event = (await broadcastRow(xa2.broadcast.id)).xiboEventId!;
    expect(b.mock.state.events.get(xa2Event)?.displayGroupIds).toEqual([s3.xiboDisplayGroupId]);
    expect(stateOfB(s2, namesOfB)).toEqual(before);

    // Réconciliation : aucun écart, nulle part.
    let r = await reconcileScreens(b.deps);
    expect(r).toMatchObject({ checked: 3, failed: 0, drifts: 0 });

    // Annulation de la seconde : tout ce qui est à elle part, rien d'autre.
    await cancelExpressBroadcast(b.ctx.a, xa2.broadcast.id, { data, now: new Date() });
    await runAll();
    expect(b.mock.state.events.has(xa2Event)).toBe(false);
    expect(layoutsNamed(expressLayoutName(xa2.broadcast.id))).toEqual([]);
    expect(playlistsNamed(expressLayoutName(xa2.broadcast.id))).toEqual([]);
    expect(b.mock.state.events.has(xaEvent)).toBe(true);
    expect(stateOfB(s2, namesOfB)).toEqual(before);

    // Fin naturelle de la première de A (B finit plus tard).
    b.shift(HOUR + 30 * MIN);
    expect(await scheduleExpressCleanups(b.deps)).toBe(1);
    await runAll();
    expect(await broadcastRow(xa.broadcast.id)).toMatchObject({ status: "ended", xiboEventId: null });
    expect(b.mock.state.events.has(xaEvent)).toBe(false);
    expect(layoutsNamed(expressLayoutName(xa.broadcast.id))).toEqual([]);
    expect(playlistsNamed(expressLayoutName(xa.broadcast.id))).toEqual([]);
    expect(stateOfB(s2, namesOfB)).toEqual(before);
    expect((await broadcastRow(xb.broadcast.id)).status).toBe("active");

    // Les écrans de A n'ont plus que leur événement « toujours ».
    for (const s of [s1, s3]) {
      expect(eventsOfGroup(s.xiboDisplayGroupId!).map((e) => e.campaignId)).toEqual([s.xiboCampaignId]);
    }
    r = await reconcileScreens(b.deps);
    expect(r).toMatchObject({ checked: 3, failed: 0, drifts: 0 });
    expect(await openDrifts()).toEqual([]);
    expect(layoutListReads(from)).toEqual([]);
  });

  it("express de A en échec définitif (événement créé mais refusé en réponse) puis retrait après échec : l'événement de A part, rien de B ne bouge", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    const pain = await makeMedia("Pain", b.ids.B);
    const xb = await express(b.ctx.b, pain.id, [s2.id], 3 * HOUR);
    const namesOfB = [expressLayoutName(xb.broadcast.id), `tevee-ecran-${s2.id}`];
    const before = stateOfB(s2, namesOfB);
    b.mock.state.scheduleFiltersIgnored = true;

    const cafe = await makeMedia("Café", b.ids.A);
    b.mock.control({
      type: "http",
      method: "POST",
      path: "/api/schedule",
      status: 422,
      afterHandler: true,
      times: 1,
      body: '{"error":{"message":"refus simulé"}}',
      contentType: "application/json",
    });
    const xa = await express(b.ctx.a, cafe.id, [s1.id]);
    const name = expressLayoutName(xa.broadcast.id);
    expect((await broadcastRow(xa.broadcast.id)).status).toBe("failed");
    // L'événement a été créé dans Xibo malgré le refus en réponse.
    const [layoutOfA] = layoutsNamed(name);
    expect([...b.mock.state.events.values()].filter((e) => e.campaignId === layoutOfA!.campaignId)).toHaveLength(1);

    expect(await scheduleExpressCleanups(b.deps)).toBe(1);
    await runAll();
    expect(layoutsNamed(name)).toEqual([]);
    expect(playlistsNamed(name)).toEqual([]);
    expect([...b.mock.state.events.values()].filter((e) => e.campaignId === layoutOfA!.campaignId)).toEqual([]);
    expect(eventsOfGroup(s1.xiboDisplayGroupId!).map((e) => e.campaignId)).toEqual([s1.xiboCampaignId]);
    expect(stateOfB(s2, namesOfB)).toEqual(before);
    expect((await broadcastRow(xb.broadcast.id)).xiboEventId).toBe(before.events.find((e) => e.isPriority > 0)!.eventId);
  });

  it("réattribution de l'écran 3 de A à B : l'express de A (écran 1) et celle de B (écran 2) restent intactes, même layout d'écran, aucun écart", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    const s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
    const pain = await makeMedia("Pain", b.ids.B);
    const cafe = await makeMedia("Café", b.ids.A);
    const xb = await express(b.ctx.b, pain.id, [s2.id], 3 * HOUR);
    const xa = await express(b.ctx.a, cafe.id, [s1.id], 3 * HOUR);
    const xaEvent = structuredClone(b.mock.state.events.get((await broadcastRow(xa.broadcast.id)).xiboEventId!)!);
    const namesOfB = [expressLayoutName(xb.broadcast.id), `tevee-ecran-${s2.id}`];
    const before = stateOfB(s2, namesOfB);
    const beforeA1 = snapshot(eventsOfGroup(s1.xiboDisplayGroupId!));
    b.mock.state.scheduleFiltersIgnored = true;
    const from = b.mock.requests().length;

    const j = await assign(s3.id, b.ids.B, "Caisse B");
    expect(j.status, j.error ?? "").toBe("succeeded");
    const after = await screenRow(s3.id);
    expect(after.clientId).toBe(b.ids.B);
    // Même playlist → même layout d'écran ; un seul layout la diffuse.
    expect(after.xiboLayoutId).toBe(s3.xiboLayoutId);
    expect(layoutsOfPlaylist(after.xiboPlaylistId!).map((l) => l.layoutId)).toEqual([s3.xiboLayoutId]);
    expect(eventsOfGroup(s3.xiboDisplayGroupId!).map((e) => e.campaignId)).toEqual([after.xiboCampaignId]);
    expect(b.mock.state.events.get(xaEvent.eventId)).toEqual(xaEvent);
    expect(snapshot(eventsOfGroup(s1.xiboDisplayGroupId!))).toEqual(beforeA1);
    expect(stateOfB(s2, namesOfB)).toEqual(before);
    expect(layoutListReads(from)).toEqual([]);

    const r = await reconcileScreens(b.deps);
    expect(r).toMatchObject({ checked: 3, failed: 0, drifts: 0 });
  });

  it("réattribution de A à B avec la playlist de l'écran supprimée à la main : ancien layout retiré, rien de B (écran 2) touché, aucun écart", async () => {
    const s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    const s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
    const pain = await makeMedia("Pain", b.ids.B);
    const xb = await express(b.ctx.b, pain.id, [s2.id], 3 * HOUR);
    const namesOfB = [expressLayoutName(xb.broadcast.id), `tevee-ecran-${s2.id}`];
    const before = stateOfB(s2, namesOfB);
    b.mock.state.playlists.delete(s3.xiboPlaylistId!);
    b.mock.state.scheduleFiltersIgnored = true;

    const j = await assign(s3.id, b.ids.B, "Caisse B");
    expect(j.status, j.error ?? "").toBe("succeeded");
    const after = await screenRow(s3.id);
    expect(after.xiboPlaylistId).not.toBe(s3.xiboPlaylistId);
    expect(after.xiboLayoutId).not.toBe(s3.xiboLayoutId);
    expect(b.mock.state.layouts.has(s3.xiboLayoutId!), "ancien layout de l'écran retiré").toBe(false);
    expect(layoutsOfPlaylist(after.xiboPlaylistId!).map((l) => l.layoutId)).toEqual([after.xiboLayoutId]);
    expect(eventsOfGroup(s3.xiboDisplayGroupId!).map((e) => e.campaignId)).toEqual([after.xiboCampaignId]);
    expect(stateOfB(s2, namesOfB)).toEqual(before);
    expect(await reconcileScreens(b.deps)).toMatchObject({ failed: 0, drifts: 0 });
  });
});

describe("QA T23 — identifiants renvoyés en texte par GET /schedule", () => {
  // DÉFAUT NON CORRIGÉ (antérieur à T23, présent depuis T06a, non bloquant pour
  // T23) : prepare-screen.ts `planEvents` compare `allowed.has(e.event.eventId)`
  // sans `Number(...)`. Si Xibo renvoie `eventId` en texte, l'événement de
  // l'express EN COURS du client lui-même est supprimé à la repréparation de son
  // écran (aucun autre client touché). Correctif d'une ligne vérifié en local :
  // `allowed.has(Number(e.event.eventId))`. Le vrai Xibo semble renvoyer des
  // entiers (à confirmer par Mehdi) ; passer ce test en `it` une fois corrigé.
  it.fails("repréparation : l'express en cours du client n'est pas supprimée, pas de second événement « toujours »", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const cafe = await makeMedia("Café", b.ids.A);
    const xa = await express(b.ctx.a, cafe.id, [s1.id], 3 * HOUR);
    const xaEvent = (await broadcastRow(xa.broadcast.id)).xiboEventId!;
    const before = snapshot(eventsOfGroup(s1.xiboDisplayGroupId!));
    scheduleIdsAsText();
    b.mock.state.scheduleFiltersIgnored = true;
    await reprepare(b.ids.screen1, b.ids.A, "Vitrine");
    expect(b.mock.state.events.has(xaEvent), "événement de l'express de A").toBe(true);
    expect(snapshot(eventsOfGroup(s1.xiboDisplayGroupId!))).toEqual(before);
  });

  it("express : réponse perdue à la création de l'événement → repris (un seul), puis annulée → tout part ; rien de B ne bouge", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    const pain = await makeMedia("Pain", b.ids.B);
    const xb = await express(b.ctx.b, pain.id, [s2.id], 3 * HOUR);
    const namesOfB = [expressLayoutName(xb.broadcast.id), `tevee-ecran-${s2.id}`];
    const before = stateOfB(s2, namesOfB);
    scheduleIdsAsText();
    b.mock.state.scheduleFiltersIgnored = true;
    b.mock.control({ type: "http", method: "POST", path: "/api/schedule", network: true, afterHandler: true, times: 1 });
    const cafe = await makeMedia("Café", b.ids.A);
    const xa = await express(b.ctx.a, cafe.id, [s1.id]);
    const row = await broadcastRow(xa.broadcast.id);
    expect(row.status).toBe("active");
    const [layoutOfA, ...others] = layoutsNamed(expressLayoutName(xa.broadcast.id));
    expect(others).toEqual([]);
    const eventsOfA = [...b.mock.state.events.values()].filter((e) => e.campaignId === layoutOfA!.campaignId);
    expect(eventsOfA.map((e) => e.eventId)).toEqual([row.xiboEventId]);
    expect(typeof row.xiboEventId).toBe("number");
    expect(stateOfB(s2, namesOfB)).toEqual(before);

    await cancelExpressBroadcast(b.ctx.a, xa.broadcast.id, { data, now: new Date() });
    await runAll();
    expect(layoutsNamed(expressLayoutName(xa.broadcast.id))).toEqual([]);
    expect([...b.mock.state.events.values()].filter((e) => e.campaignId === layoutOfA!.campaignId)).toEqual([]);
    expect(stateOfB(s2, namesOfB)).toEqual(before);
  });

  it("réconciliation : aucun écart avec des identifiants en texte", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    const cafe = await makeMedia("Café", b.ids.A);
    await express(b.ctx.a, cafe.id, [s1.id], 3 * HOUR);
    scheduleIdsAsText();
    b.mock.state.scheduleFiltersIgnored = true;
    expect(await reconcileScreens(b.deps)).toMatchObject({ checked: 2, failed: 0, drifts: 0 });
  });

  it("rapport d'utilisation de la playlist avec identifiants en texte : jamais de faux écart, rien de créé ni supprimé", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const l = b.mock.state.layouts.get(s1.xiboLayoutId!)!;
    b.mock.control({
      type: "http",
      method: "GET",
      path: "/api/playlist/usage/layouts/*",
      status: 200,
      body: JSON.stringify([
        { layoutId: String(l.layoutId), layout: l.layout, campaignId: String(l.campaignId), publishedStatusId: "1", folderId: String(l.folderId) },
      ]),
      contentType: "application/json",
      headers: { "X-Total-Count": "0" },
    });
    const from = b.mock.requests().length;
    const r = await reconcileScreens(b.deps);
    expect(r.drifts).toBe(0);
    expect(await openDrifts()).toEqual([]);
    expect(writesFrom(from)).toEqual([]);
    // Repréparation : pas de layout créé à l'aveugle, rien de supprimé.
    const layoutsBefore = [...b.mock.state.layouts.keys()].sort();
    const eventsBefore = snapshot([...b.mock.state.events.values()]);
    await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, s1.id));
    await assign(s1.id, b.ids.A, "Vitrine");
    expect([...b.mock.state.layouts.keys()].sort()).toEqual(layoutsBefore);
    expect(snapshot([...b.mock.state.events.values()])).toEqual(eventsBefore);
  });
});

describe("QA T23 — rapport d'utilisation incomplet (campagne ou état de publication absents)", () => {
  it("repréparation : erreur plutôt qu'une création à l'aveugle ; rien de créé ni supprimé ; réconciliation sans écart", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    const l = b.mock.state.layouts.get(s1.xiboLayoutId!)!;
    b.mock.state.scheduleFiltersIgnored = true;
    b.mock.control({
      type: "http",
      method: "GET",
      path: `/api/playlist/usage/layouts/${s1.xiboPlaylistId}`,
      status: 200,
      body: JSON.stringify([{ layoutId: l.layoutId, layout: l.layout }]),
      contentType: "application/json",
      headers: { "X-Total-Count": "0" },
    });
    const layoutsBefore = [...b.mock.state.layouts.keys()].sort();
    const eventsBefore = snapshot([...b.mock.state.events.values()]);
    const j = await assign(s1.id, b.ids.A, "Vitrine");
    expect(j.status).not.toBe("succeeded");
    expect([...b.mock.state.layouts.keys()].sort()).toEqual(layoutsBefore);
    expect(snapshot([...b.mock.state.events.values()])).toEqual(eventsBefore);
    expect(await screenRow(s1.id)).toMatchObject({ xiboLayoutId: s1.xiboLayoutId, xiboCampaignId: s1.xiboCampaignId });
    // La réconciliation n'a besoin que de l'identifiant : layout présent, aucun écart.
    expect(await reconcileScreens(b.deps)).toMatchObject({ failed: 0, drifts: 0 });
    expect(await driftKeys(s2.id)).toEqual([]);
  });
});

describe("QA T23 — GET /layout/status/{id} en panne ou bizarre : jamais de faux écart, jamais d'écriture", () => {
  const cases: [string, Parameters<Bench["mock"]["control"]>[0]][] = [
    ["404 alors que le rapport liste le layout (route jamais appelée)", { type: "http", method: "GET", path: "/api/layout/status/*", status: 404 }],
    ["403", { type: "http", method: "GET", path: "/api/layout/status/*", status: 403 }],
    ["500", { type: "http", method: "GET", path: "/api/layout/status/*", status: 500 }],
    ["délai au-delà du délai d'attente", { type: "http", method: "GET", path: "/api/layout/status/*", delayMs: 1500 }],
    ["coupure réseau", { type: "http", method: "GET", path: "/api/layout/status/*", network: true }],
    ["page HTML en 200", { type: "http", method: "GET", path: "/api/layout/status/*", status: 200, body: "<html>maintenance</html>" }],
    ["corps vide en 200", { type: "http", method: "GET", path: "/api/layout/status/*", status: 200, body: "" }],
    ["{} en 200", { type: "http", method: "GET", path: "/api/layout/status/*", status: 200, body: "{}", contentType: "application/json" }],
  ];

  it.each(cases.slice(0, 1))("%s : pas d'écart", async (_label, fault) => {
    await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    b.mock.control(fault);
    const from = b.mock.requests().length;
    expect(await reconcileScreens(b.deps)).toMatchObject({ checked: 1, failed: 0, drifts: 0 });
    expect(requestsFrom(from).filter((q) => q.path.startsWith("/api/layout/status/"))).toEqual([]);
  });

  it.each(cases.slice(1))("rapport « non utilisée » + relecture %s : écran sauté ou présent, aucun écart, aucune écriture", async (_label, fault) => {
    await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    reportSaysNotInUse();
    b.mock.control(fault);
    const layoutsBefore = [...b.mock.state.layouts.keys()].sort();
    const from = b.mock.requests().length;
    const r = await reconcileScreens(b.deps);
    expect(r.drifts).toBe(0);
    expect(await openDrifts()).toEqual([]);
    expect(writesFrom(from)).toEqual([]);
    expect([...b.mock.state.layouts.keys()].sort()).toEqual(layoutsBefore);
  });

  it("panne de la relecture, puis panne levée : l'écart d'un layout vraiment supprimé est alors détecté", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    b.mock.state.layouts.delete(s1.xiboLayoutId!);
    reportSaysNotInUse();
    b.mock.control({ type: "http", method: "GET", path: "/api/layout/status/*", status: 500, times: 1 });
    expect(await reconcileScreens(b.deps)).toMatchObject({ failed: 1, drifts: 0 });
    expect(await reconcileScreens(b.deps)).toMatchObject({ failed: 0 });
    expect(await driftKeys()).toEqual(["layout_missing"]);
  });
});

describe("QA T23 — objets supprimés à la main dans Xibo (B présent, filtres de GET /schedule ignorés)", () => {
  it("playlist de l'écran supprimée : écart « playlist » seulement (le layout existe toujours) ; repréparation → plus aucun écart, ancien layout retiré", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    const beforeB = snapshot(eventsOfGroup(s2.xiboDisplayGroupId!));
    b.mock.state.scheduleFiltersIgnored = true;
    b.mock.state.playlists.delete(s1.xiboPlaylistId!);
    await reconcileScreens(b.deps);
    expect(await driftKeys(s1.id)).toEqual(["playlist_missing"]);
    expect(await driftKeys(s2.id)).toEqual([]);
    const again = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    expect(b.mock.state.layouts.has(s1.xiboLayoutId!)).toBe(false);
    expect(layoutsOfPlaylist(again.xiboPlaylistId!).map((l) => l.layoutId)).toEqual([again.xiboLayoutId]);
    expect(await reconcileScreens(b.deps)).toMatchObject({ drifts: 0, failed: 0 });
    expect(await openDrifts()).toEqual([]);
    expect(snapshot(eventsOfGroup(s2.xiboDisplayGroupId!))).toEqual(beforeB);
  });

  it("layout de l'écran supprimé (Xibo retire aussi sa campagne et son événement) : écarts détectés ; repréparation → un seul nouveau layout, plus d'écart", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    const beforeB = snapshot(eventsOfGroup(s2.xiboDisplayGroupId!));
    b.mock.state.scheduleFiltersIgnored = true;
    await b.xibo.deleteLayout(s1.xiboLayoutId!);
    await reconcileScreens(b.deps);
    expect(await driftKeys(s1.id)).toEqual(["always_event_missing", "layout_missing"]);
    expect(await driftKeys(s2.id)).toEqual([]);
    const again = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    expect(again.xiboPlaylistId).toBe(s1.xiboPlaylistId);
    expect(layoutsOfPlaylist(again.xiboPlaylistId!).map((l) => l.layoutId)).toEqual([again.xiboLayoutId]);
    expect(eventsOfGroup(s1.xiboDisplayGroupId!).map((e) => e.campaignId)).toEqual([again.xiboCampaignId]);
    expect(await reconcileScreens(b.deps)).toMatchObject({ drifts: 0, failed: 0 });
    expect(await openDrifts()).toEqual([]);
    expect(snapshot(eventsOfGroup(s2.xiboDisplayGroupId!))).toEqual(beforeB);
  });

  it("playlist ET layout supprimés : les trois écarts (playlist, layout par relecture 404, événement) ; repréparation → plus d'écart", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    const beforeB = snapshot(eventsOfGroup(s2.xiboDisplayGroupId!));
    b.mock.state.scheduleFiltersIgnored = true;
    await b.xibo.deleteLayout(s1.xiboLayoutId!);
    b.mock.state.playlists.delete(s1.xiboPlaylistId!);
    await reconcileScreens(b.deps);
    expect(await driftKeys(s1.id)).toEqual(["always_event_missing", "layout_missing", "playlist_missing"]);
    const again = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    expect(layoutsOfPlaylist(again.xiboPlaylistId!).map((l) => l.layoutId)).toEqual([again.xiboLayoutId]);
    expect(await reconcileScreens(b.deps)).toMatchObject({ drifts: 0, failed: 0 });
    expect(await openDrifts()).toEqual([]);
    expect(snapshot(eventsOfGroup(s2.xiboDisplayGroupId!))).toEqual(beforeB);
  });
});

describe("QA T23 — reprises après réponse perdue", () => {
  it("playlist recréée + réponse perdue à la création du nouveau layout : un seul layout, l'ancien retiré", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    b.mock.state.playlists.delete(s1.xiboPlaylistId!);
    b.mock.state.scheduleFiltersIgnored = true;
    b.mock.control({ type: "http", method: "POST", path: "/api/layout/fullscreen", network: true, afterHandler: true, times: 1 });
    const again = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    expect(layoutsOfPlaylist(again.xiboPlaylistId!).map((l) => l.layoutId)).toEqual([again.xiboLayoutId]);
    expect(b.mock.state.layouts.has(s1.xiboLayoutId!)).toBe(false);
    expect(b.mock.state.layouts.get(again.xiboLayoutId!)?.publishedStatusId).toBe(1);
    expect(eventsOfGroup(s1.xiboDisplayGroupId!).map((e) => e.campaignId)).toEqual([again.xiboCampaignId]);
  });

  it("express : publication faite mais « pas un brouillon » en réponse → état relu sur le rapport, un seul layout publié, un seul événement", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    b.mock.state.scheduleFiltersIgnored = true;
    b.mock.control({
      type: "http",
      method: "PUT",
      path: "/api/layout/publish/*",
      status: 422,
      afterHandler: true,
      times: 1,
      body: '{"error":{"message":"This Layout is not a Draft, please checkout."}}',
      contentType: "application/json",
    });
    const cafe = await makeMedia("Café", b.ids.A);
    const xa = await express(b.ctx.a, cafe.id, [s1.id]);
    const row = await broadcastRow(xa.broadcast.id);
    expect(row.status).toBe("active");
    const layouts = layoutsNamed(expressLayoutName(xa.broadcast.id));
    expect(layouts).toHaveLength(1);
    expect(layouts[0]!.publishedStatusId).toBe(1);
    expect([...b.mock.state.events.values()].filter((e) => e.campaignId === layouts[0]!.campaignId).map((e) => e.eventId)).toEqual([
      row.xiboEventId,
    ]);
  });
});

describe("QA T23 — aucun code applicatif ne lit GET /layout (sauf campaign.ts, réservé à T24)", () => {
  it("seuls client.ts (définition) et jobs/campaign.ts appellent listLayouts(", () => {
    const root = path.resolve(__dirname, "..");
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(p);
        else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\.(ts|tsx)$/.test(entry.name) && !entry.name.includes("test-utils")) files.push(p);
      }
    };
    walk(root);
    const users = files
      .filter((f) => /\blistLayouts\s*\(/.test(readFileSync(f, "utf8")))
      .map((f) => path.relative(root, f).split(path.sep).join("/"))
      .sort();
    expect(users).toEqual(["server/xibo/client.ts", "worker/jobs/campaign.ts"]);
  });
});
