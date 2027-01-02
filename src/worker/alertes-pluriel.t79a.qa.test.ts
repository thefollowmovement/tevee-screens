// QA T79a (point 2) : accords des alertes d'un arrêt bloqué quand le nombre
// d'événements cités et le nombre d'événements déjà retirés diffèrent (1 et 2,
// 2 et 1), et phrase « Xibo a renvoyé N événement(s) sans la liste des
// groupes » lue par l'arrêt (1 et 2). Rien n'est supprimé chez B.
// Vrai worker, Xibo simulé, aucune date fixe.
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { setClientActive } from "@/server/admin/management";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { alerts, screens } from "@/server/db/schema";
import { assignScreen } from "@/server/screens/assignment";
import { XIBO_EVENT_TYPE } from "@/server/xibo";
import { JOB_HANDLERS } from "./jobs/handlers";
import { PREPARE_SCREEN_ALERT } from "./jobs/prepare-screen";
import { runNextJob } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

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
afterEach(() => b?.close());
afterAll(closeSharedDatabase);

async function drain() {
  for (let i = 0; i < 60; i++) if (!(await runNextJob(b.deps, JOB_HANDLERS))) return;
  throw new Error("La file ne se vide pas.");
}
const assign = (screenId: string, clientId: string) =>
  assignScreen(b.ctx.admin, screenId, clientId, "Vitrine", { data, storageDir: b.deps.config.storageDir });
const deactivate = () => setClientActive(b.ctx.admin, b.ids.A, false, { data, now: b.deps.now() });
const screen = async (id = b.ids.screen1) => (await b.handle.db.select().from(screens).where(eq(screens.id, id)))[0]!;
async function addAlways(campaignId: number) {
  const always = (await b.xibo.listDayParts()).find((d) => Number(d.isAlways) === 1)!;
  const before = new Set(b.mock.state.events.keys());
  await b.xibo.createScheduleEvent({
    eventTypeId: XIBO_EVENT_TYPE.layout, campaignId, displayGroupIds: [(await screen()).xiboDisplayGroupId!],
    isPriority: 0, displayOrder: 0, dayPartId: always.dayPartId,
  });
  return [...b.mock.state.events.keys()].find((id) => !before.has(id))!;
}
async function handMade(name: string) {
  const layout = await b.xibo.createFullscreenLayout({ id: (await screen()).xiboPlaylistId!, type: "playlist", backgroundColor: "#000000" });
  await b.xibo.editLayout(layout.layoutId, { name });
  return layout;
}
async function openAlerts() {
  return b.handle.db.select().from(alerts).where(and(eq(alerts.type, PREPARE_SCREEN_ALERT), eq(alerts.resolved, false)));
}
async function alertText() {
  const rows = await openAlerts();
  expect(rows).toHaveLength(1);
  // Alerte d'équipe (raiseAdminAlert) : jamais rattachée à un client.
  expect(rows[0]!.clientId).toBeNull();
  return rows[0]!.message;
}

describe("QA T79a — accords mélangés (cités ≠ déjà retirés)", () => {
  it("deux événements de mises en page faites à la main, un seul déjà retiré : « Ils n'ont pas été supprimés » + « Déjà retiré de … événement »", async () => {
    const group = (await screen()).xiboDisplayGroupId!;
    const [own] = [...b.mock.state.events.values()].filter((e) => e.displayGroupIds.includes(group)).map((e) => e.eventId);
    const one = await addAlways((await handMade("Affiche 1")).campaignId);
    const two = await addAlways((await handMade("Affiche 2")).campaignId);
    await deactivate();
    await drain();
    const message = await alertText();
    expect(message).toContain(`les événements « toujours » n° ${one}, ${two} diffusent encore la liste`);
    expect(message).toContain("Ils n'ont pas été supprimés.");
    expect(message).toContain(`Déjà retiré de cet écran\u00a0: événement « toujours » n° ${own}.`);
    expect(message).not.toMatch(/Déjà retirés|Il n'a pas été supprimé|retirez-le/);
    expect(message).toContain("retirez ceux qui ne doivent plus passer");
  });

  it("un événement fait à la main, deux déjà retirés : « Il n'a pas été supprimé » + « Déjà retirés de … événements »", async () => {
    const group = (await screen()).xiboDisplayGroupId!;
    const [own] = [...b.mock.state.events.values()].filter((e) => e.displayGroupIds.includes(group)).map((e) => e.eventId);
    const duplicate = await addAlways((await screen()).xiboCampaignId!);
    const layout = await handMade("Affiche 1");
    const foreign = await addAlways(layout.campaignId);
    await deactivate();
    await drain();
    const message = await alertText();
    expect(message).toContain(`l'événement « toujours » n° ${foreign} diffuse encore la liste de cet écran avec une mise en page que l'application ne reconnaît pas (n° ${layout.layoutId}). Il n'a pas été supprimé.`);
    expect(message).toContain(`Déjà retirés de cet écran\u00a0: événements « toujours » n° ${own}, ${duplicate}.`);
    expect(message).not.toMatch(/Ils n'ont pas|retirez ceux|Déjà retiré de/);
    expect(message).not.toMatch(/\(s\)/);
  });
});

describe("QA T79a — « sans la liste des groupes » lue par l'arrêt", () => {
  /** Ces événements arrivent de Xibo sans leurs groupes d'écrans. */
  function withoutGroups(ids: Set<number>) {
    const original = b.deps.xibo.listScheduleEvents.bind(b.deps.xibo);
    b.deps.xibo.listScheduleEvents = async (filter) =>
      (await original(filter)).map((e) => (ids.has(Number(e.eventId)) ? { ...e, displayGroups: undefined } : e));
  }

  it.each([
    [1, "1 événement sans la liste", "il n'a pas été supprimé", /ils n'ont pas|événements sans|\(s\)/],
    [2, "2 événements sans la liste", "ils n'ont pas été supprimés", /il n'a pas été|1 événement|\(s\)/],
  ])("%i événement(s) : accord juste", async (count, phrase, verb, wrong) => {
    const ids = new Set<number>();
    for (let i = 0; i < count; i++) ids.add(await addAlways((await handMade(`Affiche ${i}`)).campaignId));
    withoutGroups(ids);
    await deactivate();
    await drain();
    const message = await alertText();
    expect(message).toContain(`Xibo a renvoyé ${phrase}`);
    expect(message).toContain(`(n° ${[...ids].join(", ")})`);
    expect(message).toContain(`: ${verb}.`);
    expect(message).not.toMatch(wrong);
    // Rien n'a été supprimé chez A, et rien chez B.
    for (const id of ids) expect(b.mock.state.events.has(id)).toBe(true);
    const groupB = (await screen(b.ids.screen2)).xiboDisplayGroupId!;
    expect([...b.mock.state.events.values()].some((e) => e.displayGroupIds.includes(groupB))).toBe(true);
  });
});
