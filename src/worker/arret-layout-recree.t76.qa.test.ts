// QA T76 : mise en page recréée puis panne, client désactivé. Panne à CHAQUE appel
// de la préparation, puis à chaque appel de l'arrêt ; plusieurs « toujours » ;
// worker tué ; écran reçu d'un autre client ; arrêt normal sans fausse alerte.
// Règle partout : plus rien sur l'écran, ou échec avec alerte. Jamais « arrêté » à tort.
import { and, desc, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadClientScreensState } from "@/server/admin/client-state";
import { retryClientStop, setClientActive } from "@/server/admin/management";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { alerts, jobs, screens } from "@/server/db/schema";
import { assignScreen } from "@/server/screens/assignment";
import { XIBO_EVENT_TYPE } from "@/server/xibo";
import { JOB_HANDLERS } from "./jobs/handlers";
import { SUSPEND_BLOCKED } from "./jobs/prepare-screen";
import { runNextJob } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const ALL = "/api/*";
let b: Bench;
let data: DataAccess;
async function setup() {
  b = await createBench({ jobRetryBaseMs: 0 });
  data = createDataAccess(b.handle.db);
  await b.handle.db.update(screens).set({ clientId: null });
  await assign(b.ids.screen1, b.ids.A);
  await assign(b.ids.screen2, b.ids.B);
  await drain();
}
beforeEach(setup);
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

const step = () => runNextJob(b.deps, JOB_HANDLERS);
async function drain() {
  for (let i = 0; i < 60; i++) if (!(await step())) return;
  throw new Error("La file ne se vide pas.");
}
const assign = (screenId: string, clientId: string) =>
  assignScreen(b.ctx.admin, screenId, clientId, "Vitrine", { data, storageDir: b.deps.config.storageDir });
const setActive = (active: boolean, clientId = b.ids.A) => setClientActive(b.ctx.admin, clientId, active, { data, now: b.deps.now() });
const retryStop = () => retryClientStop(b.ctx.admin, b.ids.A, { data, now: b.deps.now() });
const screen = async (id = b.ids.screen1) => (await b.handle.db.select().from(screens).where(eq(screens.id, id)))[0]!;
const last = async (clientId = b.ids.A) =>
  (await b.handle.db.select().from(jobs).where(eq(jobs.type, "prepare_screen")).orderBy(desc(jobs.createdAt), desc(jobs.id))).find(
    (j) => j.clientId === clientId && j.payload.screenId === b.ids.screen1,
  )!;
const sheet = async (id = b.ids.A) => (await loadClientScreensState(b.ctx.admin, { id, active: false }, b.deps.now(), { data })).kind;
const openAlerts = () => b.handle.db.select().from(alerts).where(eq(alerts.resolved, false));
const eventsOn = async (id = b.ids.screen1) => {
  const group = (await screen(id)).xiboDisplayGroupId!;
  return [...b.mock.state.events.values()].filter((e) => e.displayGroupIds.includes(group));
};
const apiCalls = () => b.mock.requests().filter((r) => r.path.startsWith("/api/") && !r.path.startsWith("/api/authorize")).length;

/** La mise en page de l'écran disparaît de Xibo et une nouvelle préparation est demandée. */
async function layoutGone() {
  await b.xibo.deleteLayout((await screen()).xiboLayoutId!);
  expect(await eventsOn()).toEqual([]);
  await assign(b.ids.screen1, b.ids.A);
}
/** Panne juste après la création du « toujours » : la base garde les anciens numéros. */
async function recreatedNotSaved() {
  await layoutGone();
  b.mock.control({ type: "http", path: "/api/schedule", method: "POST", network: true, afterHandler: true, times: 1 });
  expect(await step()).toBe(true);
  b.mock.clearFaults();
  const [event, ...more] = await eventsOn();
  expect(more).toEqual([]);
  expect(event!.campaignId).not.toBe((await screen()).xiboCampaignId);
  return event!;
}
async function always(campaignId: number) {
  const dayPart = (await b.xibo.listDayParts()).find((d) => Number(d.isAlways) === 1)!;
  const before = new Set(b.mock.state.events.keys());
  await b.xibo.createScheduleEvent({
    eventTypeId: XIBO_EVENT_TYPE.layout,
    campaignId,
    displayGroupIds: [(await screen()).xiboDisplayGroupId!],
    isPriority: 0,
    displayOrder: 0,
    dayPartId: dayPart.dayPartId,
  });
  return [...b.mock.state.events.keys()].find((id) => !before.has(id))!;
}
/** Vraiment arrêté : plus rien sur l'écran, tâche réussie, aucune alerte ouverte. */
async function expectStopped(where = "") {
  expect(await eventsOn(), where).toEqual([]);
  expect(await last(), where).toMatchObject({ status: "succeeded" });
  expect(await sheet(), where).toBe("stopped");
  expect(await openAlerts(), where).toEqual([]);
}
/** L'écran diffuse sa liste, avec un seul « toujours ». */
async function expectRunning(where = "") {
  const s = await screen();
  expect((await eventsOn()).map((e) => [e.campaignId, e.isPriority]), where).toEqual([[s.xiboCampaignId, 0]]);
  expect(b.mock.state.layouts.get(s.xiboLayoutId!), where).toMatchObject({ sourceType: "playlist", sourceId: s.xiboPlaylistId, publishedStatusId: 1 });
}

describe("panne à chaque appel à Xibo", () => {
  it.each([
    ["connexion coupée avant l'action", { network: true }],
    ["action faite, réponse perdue", { network: true, afterHandler: true }],
  ])("de la préparation (%s) : désactivé, plus rien à l'écran ; réactivé, un seul « toujours »", async (_l, fault) => {
    await layoutGone();
    const start = apiCalls();
    await step();
    const total = apiCalls() - start;
    expect(total).toBeGreaterThan(12);
    let unsaved = 0;
    for (let k = 0; k < total; k++) {
      await b.close();
      await setup();
      const ofB = JSON.stringify(await eventsOn(b.ids.screen2));
      await layoutGone();
      b.mock.control({ type: "http", path: ALL, ...fault, skip: k, times: 1 });
      await step();
      b.mock.clearFaults();
      const where = `panne à l'appel n° ${k + 1} sur ${total}`;
      const saved = (await screen()).xiboCampaignId;
      if ((await eventsOn()).some((e) => e.campaignId !== saved)) unsaved++;
      await setActive(false);
      await drain();
      await expectStopped(where);
      await setActive(true);
      await drain();
      await expectRunning(where);
      expect(JSON.stringify(await eventsOn(b.ids.screen2)), where).toBe(ofB);
    }
    // Le défaut du ticket est bien traversé.
    expect(unsaved).toBeGreaterThan(0);
  }, 300_000);

  it.each([
    ["une fois : la reprise finit l'arrêt", 1],
    ["sans arrêt : échec et alerte si l'événement reste, puis « Relancer l'arrêt » finit", undefined],
  ])("de l'arrêt, %s", async (_l, times) => {
    await recreatedNotSaved();
    const start = apiCalls();
    await setActive(false);
    await step();
    const total = apiCalls() - start;
    expect(total).toBeGreaterThan(4);
    for (let k = 0; k < total; k++) {
      await b.close();
      await setup();
      await recreatedNotSaved();
      await setActive(false);
      b.mock.control({ type: "http", path: ALL, status: 500, skip: k, ...(times && { times }) });
      await drain();
      b.mock.clearFaults();
      const where = `panne à l'appel n° ${k + 1} sur ${total}`;
      if (times === undefined) {
        // Une ou deux tâches d'arrêt selon le moment : jamais « arrêté » s'il reste une diffusion.
        if ((await eventsOn()).length > 0) {
          expect(await last(), where).toMatchObject({ status: "failed" });
          expect((await openAlerts()).length, where).toBeGreaterThan(0);
          expect(await sheet(), where).not.toBe("stopped");
        }
        if ((await last()).status === "failed") {
          await retryStop();
          await drain();
        }
      }
      await expectStopped(where);
    }
  }, 300_000);
});

describe("plusieurs « toujours »", () => {
  it("trois préparations interrompues de suite (trois mises en page perdues) : tout est retiré, rien ne revient", async () => {
    let event = await recreatedNotSaved();
    for (let i = 0; i < 2; i++) {
      // La mise en page recréée disparaît à son tour (son événement avec elle) ; la reprise retombe en panne au même endroit.
      await b.xibo.deleteLayout([...b.mock.state.layouts.values()].find((l) => l.campaignId === event.campaignId)!.layoutId);
      b.mock.control({ type: "http", path: "/api/schedule", method: "POST", network: true, afterHandler: true, times: 1 });
      expect(await step()).toBe(true);
      b.mock.clearFaults();
      const [next, ...more] = await eventsOn();
      expect(more).toEqual([]);
      expect(next!.campaignId).not.toBe(event.campaignId);
      event = next!;
    }
    await setActive(false);
    await drain();
    await expectStopped();
    await setActive(true);
    await drain();
    await expectRunning();
  });

  it("enregistré + recréé en double + recréé sur une autre mise en page au nom de l'écran : tous retirés en un arrêt", async () => {
    const s = await screen();
    const second = await b.xibo.createFullscreenLayout({ id: s.xiboPlaylistId!, type: "playlist", backgroundColor: "#000000" });
    b.mock.state.layouts.get(second.layoutId)!.layout = b.mock.state.layouts.get(s.xiboLayoutId!)!.layout;
    await always(second.campaignId);
    await always(second.campaignId);
    await always(s.xiboCampaignId!);
    expect(await eventsOn()).toHaveLength(4);
    await setActive(false);
    await drain();
    await expectStopped();
    await setActive(true);
    await drain();
    await expectRunning();
  });
});

it("mise en page recréée puis renommée à la main dans Xibo : pas reconnue, donc échec avec alerte ; nom remis puis « Relancer l'arrêt » : arrêté", async () => {
  const event = await recreatedNotSaved();
  const layout = [...b.mock.state.layouts.values()].find((l) => l.campaignId === event.campaignId)!;
  const stable = layout.layout;
  layout.layout = "Vitrine de Noël";
  await setActive(false);
  await drain();
  expect((await eventsOn()).map((e) => e.eventId)).toEqual([event.eventId]);
  expect(await last()).toMatchObject({ status: "failed", error: SUSPEND_BLOCKED });
  expect((await openAlerts()).some((a) => a.message.includes(`n° ${event.eventId}`))).toBe(true);
  expect(await sheet()).not.toBe("stopped");
  // Relancé sans rien corriger : toujours pas « arrêté ».
  await retryStop();
  await drain();
  expect(await sheet()).not.toBe("stopped");
  layout.layout = stable;
  await retryStop();
  await drain();
  expect(await eventsOn()).toEqual([]);
  expect(await sheet()).toBe("stopped");
});

it("liste de l'écran renommée dans Xibo avant la panne : l'événement recréé est quand même retrouvé", async () => {
  await b.xibo.editPlaylist((await screen()).xiboPlaylistId!, { name: "Liste de l'équipe", folderId: 1 });
  await recreatedNotSaved();
  await setActive(false);
  await drain();
  await expectStopped();
});

it("worker tué juste après avoir pris l'arrêt (bail expiré) : le worker suivant finit, sans alerte", async () => {
  await recreatedNotSaved();
  await setActive(false);
  // Tâche prise par un worker mort : « en cours », bail expiré, plus personne.
  await b.handle.db
    .update(jobs)
    .set({ status: "running", attempts: 1, runAfter: new Date(b.deps.now().getTime() - 1000) })
    .where(and(eq(jobs.type, "prepare_screen"), eq(jobs.status, "pending")));
  await drain();
  await expectStopped();
});

it("écran donné à B pendant la panne, sa préparation tombe aussi en panne, B désactivé : rien ne reste, B réactivé retrouve sa liste ; B désactivé ne peut plus en recevoir", async () => {
  const ofA = await recreatedNotSaved();
  await assign(b.ids.screen1, b.ids.B);
  // Panne à la lecture de l'ancienne mise en page, avant d'enregistrer les numéros.
  b.mock.control({ type: "http", path: "/api/schedule", method: "GET", status: 500, skip: 2 });
  await step();
  await step();
  b.mock.clearFaults();
  expect((await eventsOn()).map((e) => e.campaignId)).not.toContain((await screen()).xiboCampaignId);
  await setActive(false, b.ids.B);
  await expect(assign(b.ids.screen2, b.ids.B)).rejects.toThrow("désactivé");
  await drain();
  expect(b.mock.state.events.has(ofA.eventId)).toBe(false);
  expect(await eventsOn()).toEqual([]);
  expect(await openAlerts()).toEqual([]);
  await setActive(true, b.ids.B);
  await drain();
  await expectRunning();
});

it("client normal désactivé avec une affiche de l'équipe et un « toujours » d'un autre client sur le groupe : arrêté sans fausse alerte, rien d'autre touché", async () => {
  const other = await b.xibo.createPlaylist({ name: "Équipe Tevee", folderId: 1 });
  const layout = await b.xibo.createFullscreenLayout({ id: other.playlistId, type: "playlist", backgroundColor: "#000000" });
  const team = await always(layout.campaignId);
  const ofB = await always((await screen(b.ids.screen2)).xiboCampaignId!);
  const before = JSON.stringify(await eventsOn(b.ids.screen2));
  await setActive(false);
  await drain();
  expect((await eventsOn()).map((e) => e.eventId)).toEqual([team, ofB]);
  expect(await last()).toMatchObject({ status: "succeeded", attempts: 0 });
  expect(await openAlerts()).toEqual([]);
  expect(await sheet()).toBe("stopped");
  expect(JSON.stringify(await eventsOn(b.ids.screen2))).toBe(before);
});
