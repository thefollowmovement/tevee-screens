// T76 : la mise en page de l'écran a disparu de Xibo, une préparation en recrée
// une (avec son événement « toujours ») puis tombe en panne AVANT d'enregistrer
// ses identifiants ; le client est ensuite désactivé. L'arrêt retire vraiment
// cet événement, ou échoue avec une alerte : jamais « arrêté » à tort. Ce qui
// n'est pas à l'écran n'est jamais touché. Vrai worker, Xibo simulé.
import { and, desc, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadClientScreensState } from "@/server/admin/client-state";
import { retryClientStop, setClientActive } from "@/server/admin/management";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { alerts, jobs, screens } from "@/server/db/schema";
import { assignScreen, unassignScreen } from "@/server/screens/assignment";
import { XIBO_EVENT_TYPE } from "@/server/xibo";
import { JOB_HANDLERS } from "./jobs/handlers";
import { PREPARE_SCREEN_ALERT, SUSPEND_BLOCKED } from "./jobs/prepare-screen";
import { runNextJob } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const USAGE = "/api/playlist/usage/layouts/*";

let b: Bench;
let data: DataAccess;
beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0 });
  data = createDataAccess(b.handle.db);
  await b.handle.db.update(screens).set({ clientId: null });
  await assign(b.ids.screen1, b.ids.A);
  await assign(b.ids.screen2, b.ids.B);
  await drain();
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

const step = () => runNextJob(b.deps, JOB_HANDLERS);
async function drain() {
  for (let i = 0; i < 40; i++) if (!(await step())) return;
  throw new Error("La file ne se vide pas.");
}
const assign = (screenId: string, clientId: string, name = "Vitrine") =>
  assignScreen(b.ctx.admin, screenId, clientId, name, { data, storageDir: b.deps.config.storageDir });
const setActive = (active: boolean, clientId = b.ids.A) => setClientActive(b.ctx.admin, clientId, active, { data, now: b.deps.now() });
const screen = async (id = b.ids.screen1) => (await b.handle.db.select().from(screens).where(eq(screens.id, id)))[0]!;
const lastPrepare = async (clientId: string | null = b.ids.A) =>
  (await b.handle.db.select().from(jobs).where(eq(jobs.type, "prepare_screen")).orderBy(desc(jobs.createdAt), desc(jobs.id))).find(
    (j) => j.clientId === clientId && j.payload.screenId === b.ids.screen1,
  )!;
const sheet = async (active = false) =>
  (await loadClientScreensState(b.ctx.admin, { id: b.ids.A, active }, b.deps.now(), { data })).kind;
const blockedAlerts = () =>
  b.handle.db.select().from(alerts).where(and(eq(alerts.type, PREPARE_SCREEN_ALERT), eq(alerts.resolved, false)));
const eventsOn = async (id = b.ids.screen1) => {
  const group = (await screen(id)).xiboDisplayGroupId!;
  return [...b.mock.state.events.values()].filter((e) => e.displayGroupIds.includes(group));
};
const usageCalls = () => b.mock.requests().filter((r) => r.path.startsWith("/api/playlist/usage/layouts/")).length;

/** Pannes juste après la création de l'événement « toujours », avant l'enregistrement des identifiants. */
const CRASHES = {
  "réponse perdue à la création de l'événement": { path: "/api/schedule", method: "POST", network: true, afterHandler: true },
  // Deux lectures du planning du groupe, puis celle de l'ancienne mise en page : la panne tombe sur la troisième.
  "panne au retrait de l'ancienne mise en page": { path: "/api/schedule", method: "GET", status: 500, skip: 2 },
} as const;

/** Mise en page supprimée dans Xibo, recréée par une préparation interrompue. Renvoie la campagne recréée. */
async function recreatedButNotSaved(crash: keyof typeof CRASHES = "panne au retrait de l'ancienne mise en page") {
  const before = await screen();
  await b.xibo.deleteLayout(before.xiboLayoutId!);
  expect(await eventsOn()).toEqual([]);
  await assign(b.ids.screen1, b.ids.A);
  b.mock.control({ type: "http", ...CRASHES[crash] });
  expect(await step()).toBe(true);
  b.mock.clearFaults();
  expect(await lastPrepare()).toMatchObject({ status: "pending", attempts: 1 });
  // L'écran diffuse une mise en page que la base ne connaît pas.
  const [event, ...more] = await eventsOn();
  expect(more).toEqual([]);
  expect(await screen()).toMatchObject({ xiboLayoutId: before.xiboLayoutId, xiboCampaignId: before.xiboCampaignId });
  expect(event!.campaignId).not.toBe(before.xiboCampaignId);
  return event!;
}

/** Événement ajouté à la main dans Xibo sur le groupe de l'écran, créneau Always. */
async function byHand(campaignId: number, patch: { eventTypeId?: number; isPriority?: number; groups?: number[] } = {}) {
  const always = (await b.xibo.listDayParts()).find((d) => Number(d.isAlways) === 1)!;
  const before = new Set(b.mock.state.events.keys());
  await b.xibo.createScheduleEvent({
    eventTypeId: (patch.eventTypeId ?? XIBO_EVENT_TYPE.layout) as never,
    campaignId,
    displayGroupIds: patch.groups ?? [(await screen()).xiboDisplayGroupId!],
    isPriority: patch.isPriority ?? 0,
    displayOrder: 0,
    dayPartId: always.dayPartId,
  });
  return [...b.mock.state.events.keys()].find((id) => !before.has(id))!;
}
/** Mise en page faite à la main par l'équipe, qui diffuse cette playlist (ou une playlist à elle). */
async function teamLayout(playlistId?: number) {
  const id = playlistId ?? (await b.xibo.createPlaylist({ name: "Équipe Tevee", folderId: 1 })).playlistId;
  const layout = await b.xibo.createFullscreenLayout({ id, type: "playlist", backgroundColor: "#000000" });
  await b.xibo.editLayout(layout.layoutId, { name: "Affiche de l'équipe" });
  return layout;
}

describe("T76 : mise en page recréée mais pas enregistrée, puis client désactivé", () => {
  it.each(Object.keys(CRASHES) as (keyof typeof CRASHES)[])("%s : l'arrêt retire l'événement, rien chez B ; réactivé, un seul « toujours » sur sa liste", async (crash) => {
    const ofB = JSON.stringify(await eventsOn(b.ids.screen2));
    await recreatedButNotSaved(crash);
    await setActive(false);
    await drain();
    expect(await eventsOn()).toEqual([]);
    expect(await lastPrepare()).toMatchObject({ status: "succeeded" });
    expect(await sheet()).toBe("stopped");

    await setActive(true);
    await drain();
    const s = await screen();
    const [event, ...more] = await eventsOn();
    expect(more).toEqual([]);
    expect(event).toMatchObject({ campaignId: s.xiboCampaignId, isPriority: 0 });
    expect(b.mock.state.layouts.get(s.xiboLayoutId!)).toMatchObject({ sourceType: "playlist", sourceId: s.xiboPlaylistId, publishedStatusId: 1 });
    expect(JSON.stringify(await eventsOn(b.ids.screen2))).toBe(ofB);
  });

  it("campagne enregistrée inconnue en base : l'événement est quand même retrouvé et retiré", async () => {
    await b.handle.db.update(screens).set({ xiboCampaignId: null }).where(eq(screens.id, b.ids.screen1));
    await setActive(false);
    await drain();
    expect(await eventsOn()).toEqual([]);
    expect(await lastPrepare()).toMatchObject({ status: "succeeded" });
  });

  it("l'événement recréé vise aussi l'écran de B : rien supprimé, échec avec alerte", async () => {
    const event = await recreatedButNotSaved();
    b.mock.state.events.set(event.eventId, { ...event, displayGroupIds: [...event.displayGroupIds, (await screen(b.ids.screen2)).xiboDisplayGroupId!] });
    await setActive(false);
    await drain();
    expect(b.mock.state.events.has(event.eventId)).toBe(true);
    expect(await lastPrepare()).toMatchObject({ status: "failed", error: SUSPEND_BLOCKED });
    expect(await blockedAlerts()).toHaveLength(1);
    expect(await sheet()).not.toBe("stopped");
  });
});

describe("T76 : ce qui n'est pas l'événement de l'écran n'est jamais touché", () => {
  it("posés à la main, d'un autre groupe, campagne, diffusion prioritaire : gardés ; seul l'événement recréé part", async () => {
    const recreated = await recreatedButNotSaved();
    const manual = await byHand((await teamLayout()).campaignId);
    const otherGroup = await byHand(recreated.campaignId!, { groups: [(await screen(b.ids.screen2)).xiboDisplayGroupId!] });
    const express = await byHand(recreated.campaignId!, { isPriority: 1 });
    const campaign = await byHand(recreated.campaignId!, { eventTypeId: XIBO_EVENT_TYPE.campaign });
    await setActive(false);
    await drain();
    expect(await lastPrepare()).toMatchObject({ status: "succeeded" });
    expect(b.mock.state.events.has(recreated.eventId)).toBe(false);
    for (const id of [manual, otherGroup, express, campaign]) expect(b.mock.state.events.has(id)).toBe(true);
    expect(await blockedAlerts()).toEqual([]);
  });

  it("mise en page de l'équipe qui diffuse la liste de l'écran : pas supprimée, mais jamais « arrêté » ; retirée à la main puis relancée : arrêté", async () => {
    const layout = await teamLayout((await screen()).xiboPlaylistId!);
    const manual = await byHand(layout.campaignId);
    await setActive(false);
    await drain();
    // La diffusion de l'application est coupée, celle de l'équipe reste et l'équipe est prévenue.
    expect((await eventsOn()).map((e) => e.eventId)).toEqual([manual]);
    expect(await lastPrepare()).toMatchObject({ status: "failed", error: SUSPEND_BLOCKED });
    const [alert, ...more] = await blockedAlerts();
    expect(more).toEqual([]);
    expect(alert!.message).toContain(`n° ${manual}`);
    expect(await sheet()).not.toBe("stopped");

    await b.xibo.deleteScheduleEvent(manual);
    await retryClientStop(b.ctx.admin, b.ids.A, { data, now: b.deps.now() });
    await drain();
    expect(await sheet()).toBe("stopped");
  });
});

describe("T76 : recherche de la mise en page pendant l'arrêt", () => {
  it("cas normal : aucun appel de plus à Xibo", async () => {
    const before = usageCalls();
    await setActive(false);
    await drain();
    expect(await eventsOn()).toEqual([]);
    expect(usageCalls()).toBe(before);
  });

  it.each([
    ["erreur 500", { status: 500 }],
    ["coupure réseau", { network: true }],
    ["page HTML", { body: "<html>Connexion</html>" }],
    ["forme inattendue", { body: '{"data":{}}', contentType: "application/json" }],
    ["ligne sans campagne", { body: '[{"layoutId":999,"layout":"x"}]', contentType: "application/json" }],
  ])("%s : nouvel essai ; si ça dure, échec et alerte, jamais « arrêté »", async (_label, fault) => {
    await recreatedButNotSaved();
    await setActive(false);
    b.mock.control({ type: "http", path: USAGE, method: "GET", ...fault });
    await drain();
    expect(await eventsOn()).toHaveLength(1);
    const failed = await lastPrepare();
    expect(failed).toMatchObject({ status: "failed", attempts: b.deps.config.jobMaxAttempts });
    const open = await b.handle.db.select().from(alerts).where(and(eq(alerts.targetId, failed.id), eq(alerts.resolved, false)));
    expect(open).toHaveLength(1);
    expect(await sheet()).not.toBe("stopped");

    // Une seule mauvaise réponse à la relance : la reprise finit le travail.
    b.mock.clearFaults();
    b.mock.control({ type: "http", path: USAGE, method: "GET", ...fault, times: 1 });
    await retryClientStop(b.ctx.admin, b.ids.A, { data, now: b.deps.now() });
    await drain();
    expect(await eventsOn()).toEqual([]);
    expect(await sheet()).toBe("stopped");
  });

  it("événement « toujours » sans campagne lisible : échec, jamais « arrêté »", async () => {
    const event = await recreatedButNotSaved();
    b.mock.state.events.set(event.eventId, { ...event, campaignId: null });
    await setActive(false);
    await drain();
    expect(b.mock.state.events.has(event.eventId)).toBe(true);
    expect(await lastPrepare()).toMatchObject({ status: "failed" });
    expect(await sheet()).not.toBe("stopped");
  });
});

describe("T76 : même panne, puis l'écran quitte le client", () => {
  it("écran libéré : l'événement recréé est retiré", async () => {
    await recreatedButNotSaved();
    await unassignScreen(b.ctx.admin, b.ids.screen1, { data, storageDir: b.deps.config.storageDir });
    await drain();
    expect(await lastPrepare(null)).toMatchObject({ status: "succeeded" });
    expect(await eventsOn()).toEqual([]);
  });

  it.each([true, false])("écran donné à B (B actif : %s) : jamais deux événements, rien de A, et l'arrêt de B ne laisse rien", async (active) => {
    const ofA = await recreatedButNotSaved();
    await assign(b.ids.screen1, b.ids.B);
    if (!active) await setActive(false, b.ids.B);
    await drain();
    expect(await lastPrepare(b.ids.B)).toMatchObject({ status: "succeeded" });
    if (!active) {
      expect(await eventsOn()).toEqual([]);
      expect(b.mock.state.events.has(ofA.eventId)).toBe(false);
      await setActive(true, b.ids.B);
      await drain();
    }
    expect((await eventsOn()).map((e) => e.campaignId)).toEqual([(await screen()).xiboCampaignId]);
  });
});
