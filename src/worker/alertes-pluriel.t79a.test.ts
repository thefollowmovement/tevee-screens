// T79a (point 2) : alertes d'un arrêt bloqué (client désactivé) au singulier
// pour un événement, au pluriel pour plusieurs (« Il n'a pas été supprimé » /
// « Ils n'ont pas été supprimés », « l'événement » / « les événements »…).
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
  for (let i = 0; i < 40; i++) if (!(await runNextJob(b.deps, JOB_HANDLERS))) return;
  throw new Error("La file ne se vide pas.");
}
const assign = (screenId: string, clientId: string) =>
  assignScreen(b.ctx.admin, screenId, clientId, "Vitrine", { data, storageDir: b.deps.config.storageDir });
const deactivate = () => setClientActive(b.ctx.admin, b.ids.A, false, { data, now: b.deps.now() });
const screen = async (id = b.ids.screen1) => (await b.handle.db.select().from(screens).where(eq(screens.id, id)))[0]!;
const eventIds = async (id = b.ids.screen1) => {
  const group = (await screen(id)).xiboDisplayGroupId!;
  return [...b.mock.state.events.values()].filter((e) => e.displayGroupIds.includes(group)).map((e) => e.eventId);
};
async function addAlways(campaignId: number, groups?: number[]) {
  const always = (await b.xibo.listDayParts()).find((d) => Number(d.isAlways) === 1)!;
  const before = new Set(b.mock.state.events.keys());
  await b.xibo.createScheduleEvent({
    eventTypeId: XIBO_EVENT_TYPE.layout, campaignId, displayGroupIds: groups ?? [(await screen()).xiboDisplayGroupId!],
    isPriority: 0, displayOrder: 0, dayPartId: always.dayPartId,
  });
  return [...b.mock.state.events.keys()].find((id) => !before.has(id))!;
}
/** Autre mise en page qui diffuse la liste de l'écran ; `name` : faite à la main (sinon, recréée par l'application). */
async function anotherLayout(name?: string) {
  const layout = await b.xibo.createFullscreenLayout({ id: (await screen()).xiboPlaylistId!, type: "playlist", backgroundColor: "#000000" });
  if (name) await b.xibo.editLayout(layout.layoutId, { name });
  return layout;
}
const sharedGroups = async () => [(await screen()).xiboDisplayGroupId!, (await screen(b.ids.screen2)).xiboDisplayGroupId!];
async function alertText() {
  const rows = await b.handle.db.select().from(alerts).where(and(eq(alerts.type, PREPARE_SCREEN_ALERT), eq(alerts.resolved, false)));
  expect(rows).toHaveLength(1);
  return rows[0]!.message;
}
/** Phrases au singulier qui ne doivent jamais parler de plusieurs événements. */
const SINGULAR = /Il n'a pas été supprimé|il n'a pas été supprimé|l'événement « toujours » n° \d+, |retirez-le|cet événement|Déjà retiré de/;
const PLURAL = /Ils n'ont pas été supprimés|ils n'ont pas été supprimés|les événements « toujours »|Déjà retirés de/;

describe("événement « toujours » qui vise aussi d'autres écrans", () => {
  it("un seul : singulier", async () => {
    const [own] = await eventIds();
    b.mock.state.events.get(own!)!.displayGroupIds = await sharedGroups();
    await deactivate();
    await drain();
    const message = await alertText();
    expect(message).toContain(`l'événement « toujours » n° ${own} de cet écran`);
    expect(message).toContain("vise aussi d'autres écrans. Il n'a pas été supprimé\u00a0: la liste est encore diffusée.");
    expect(message).toContain("retirez cet écran de cet événement (ou l'événement s'il n'a rien à faire ailleurs)");
    expect(message).not.toMatch(PLURAL);
  });

  it("deux : pluriel", async () => {
    const [own] = await eventIds();
    const groups = await sharedGroups();
    b.mock.state.events.get(own!)!.displayGroupIds = groups;
    const second = await addAlways((await screen()).xiboCampaignId!, groups);
    await deactivate();
    await drain();
    const message = await alertText();
    expect(message).toContain(`les événements « toujours » n° ${own}, ${second} de cet écran`);
    expect(message).toContain("visent aussi d'autres écrans. Ils n'ont pas été supprimés\u00a0: la liste est encore diffusée.");
    expect(message).toContain("retirez cet écran de ces événements (ou les événements qui n'ont rien à faire ailleurs)");
    expect(message).not.toMatch(SINGULAR);
    expect(await eventIds()).toEqual([own, second]);
  });
});

describe("événement « toujours » d'une mise en page faite à la main", () => {
  it("un seul, après un retrait : singulier partout", async () => {
    const [own] = await eventIds();
    const layout = await anotherLayout("Affiche de l'équipe");
    const foreign = await addAlways(layout.campaignId);
    await deactivate();
    await drain();
    const message = await alertText();
    expect(message).toContain(
      `l'événement « toujours » n° ${foreign} diffuse encore la liste de cet écran avec une mise en page que l'application ne reconnaît pas (n° ${layout.layoutId}). Il n'a pas été supprimé.`,
    );
    expect(message).toContain(`Déjà retiré de cet écran\u00a0: événement « toujours » n° ${own}.`);
    expect(message).toContain("retirez-le s'il ne doit plus passer");
    expect(message).not.toMatch(PLURAL);
  });

  it("deux, avec deux mises en page, après deux retraits : pluriel partout", async () => {
    const [own] = await eventIds();
    const duplicate = await addAlways((await screen()).xiboCampaignId!);
    const first = await anotherLayout("Affiche de l'équipe");
    const second = await anotherLayout("Affiche du soir");
    const one = await addAlways(first.campaignId);
    const two = await addAlways(second.campaignId);
    await deactivate();
    await drain();
    const message = await alertText();
    expect(message).toContain(
      `les événements « toujours » n° ${one}, ${two} diffusent encore la liste de cet écran avec des mises en page que l'application ne reconnaît pas (n° ${first.layoutId}, ${second.layoutId}). Ils n'ont pas été supprimés.`,
    );
    expect(message).toContain(`Déjà retirés de cet écran\u00a0: événements « toujours » n° ${own}, ${duplicate}.`);
    expect(message).toContain("retirez ceux qui ne doivent plus passer");
    expect(message).not.toMatch(SINGULAR);
    expect(await eventIds()).toEqual([one, two]);
  });

  it("deux sur la même mise en page : « les événements », une seule mise en page citée une fois", async () => {
    const layout = await anotherLayout("Affiche de l'équipe");
    const one = await addAlways(layout.campaignId);
    const two = await addAlways(layout.campaignId);
    await deactivate();
    await drain();
    const message = await alertText();
    expect(message).toContain(
      `les événements « toujours » n° ${one}, ${two} diffusent encore la liste de cet écran avec une mise en page que l'application ne reconnaît pas (n° ${layout.layoutId}). Ils n'ont pas été supprimés.`,
    );
  });
});

describe("événement « toujours » au numéro illisible", () => {
  /** Événements de mises en page recréées, rendus illisibles dans les réponses de Xibo. */
  async function unreadable(count: number) {
    const odd = new Set<number>();
    for (let i = 0; i < count; i++) odd.add(await addAlways((await anotherLayout()).campaignId));
    const original = b.deps.xibo.listScheduleEvents.bind(b.deps.xibo);
    b.deps.xibo.listScheduleEvents = async (filter) =>
      (await original(filter)).map((e) => (odd.has(Number(e.eventId)) ? { ...e, eventId: "abc" as unknown as number } : e));
  }

  it("un seul : « 1 événement », « il n'a pas été supprimé »", async () => {
    await unreadable(1);
    await deactivate();
    await drain();
    const message = await alertText();
    expect(message).toContain("Xibo a renvoyé 1 événement « toujours » au numéro illisible");
    expect(message).toContain(": il n'a pas été supprimé.");
    expect(message).not.toMatch(/événement\(s\)|ils n'ont pas/);
  });

  it("deux : « 2 événements », « ils n'ont pas été supprimés »", async () => {
    await unreadable(2);
    await deactivate();
    await drain();
    const message = await alertText();
    expect(message).toContain("Xibo a renvoyé 2 événements « toujours » au numéro illisible");
    expect(message).toContain(": ils n'ont pas été supprimés.");
    expect(message).not.toMatch(/événement\(s\)|il n'a pas/);
  });
});
