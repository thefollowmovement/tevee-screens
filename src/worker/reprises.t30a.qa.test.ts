// T30a — QA : cas limites des reprises de T27, contre le Xibo simulé, deux
// clients (A : écrans 1 et 3 ; B : écran 2).
//
//   - synchros répétées quand Xibo ne renvoie PAS `folderId` sur GET /campaign
//     (risque connu, docs/decisions.md T30a) : combien de campagnes Xibo,
//     combien de passages par écran, que reste-t-il après suppression ;
//   - 404 sur la réécriture : variantes (campagne disparue avant la relecture,
//     404 répété, corps JSON qui n'est pas celui de Xibo, réponse de création
//     perdue après la recréation) ;
//   - homonyme d'un autre client présent pendant la réécriture et la suppression ;
//   - pause / reprise / suppression après une recréation ;
//   - événements d'autres types sur notre campagne Xibo pendant la suppression ;
//   - préparation d'écran quand Xibo ignore les filtres du planning.
//
// Les deux défauts trouvés (ex-`it.fails`) sont corrigés au tour 2 de T30a :
// sans `folderId`, la campagne Xibo enregistrée en base est reconnue par son
// numéro et son nom exact (docs/decisions.md T30a).
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MockEvent } from "../../mock-xibo/state";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { createCampaign, deleteCampaign, pauseCampaign, resumeCampaign, type CampaignFormInput } from "@/server/campaigns/service";
import { campaignXiboEvents, campaigns, jobs, media, screens } from "@/server/db/schema";
import { assignScreen } from "@/server/screens/assignment";
import { clientFolderName, XIBO_EVENT_TYPE, type XiboClient, type XiboScheduleEvent } from "@/server/xibo";
import { campaignObjectPrefix, contentSignature } from "./jobs/campaign";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
let data: DataAccess;
beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0 });
  data = createDataAccess(b.handle.db);
});
afterEach(async () => {
  vi.restoreAllMocks();
  b?.mock.clearFaults();
  await b?.close();
});
afterAll(closeSharedDatabase);

const NOW = new Date("2026-10-01T10:00:00Z");
type Screen = typeof screens.$inferSelect;
type Media = typeof media.$inferSelect;

const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const campaignRow = async (id: string) => (await b.handle.db.select().from(campaigns).where(eq(campaigns.id, id)))[0];
const eventsOf = (campaignId: string) =>
  b.handle.db.select().from(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, campaignId));
const folderOf = (clientId: string) => [...b.mock.state.folders.values()].find((f) => f.text === clientFolderName(clientId))!;

const mark = () => b.mock.requests().length;
const since = (from: number) => b.mock.requests().slice(from);
const campaignWrites = (from: number) =>
  since(from).filter((r) => r.method !== "GET" && /^\/api\/campaign(\/|$)/.test(r.path)).map((r) => `${r.method} ${r.path}`);

/** Campagnes Xibo (non propres à un layout) d'une campagne Tevee, dans le simulé. */
const xiboCampaignsOf = (campaignId: string) =>
  [...b.mock.state.campaigns.values()].filter((c) => !c.isLayoutSpecific && (c.name ?? "").startsWith(campaignObjectPrefix(campaignId)));

/** Événements de type campagne sur un groupe d'écrans qui visent une campagne Xibo de cette campagne Tevee. */
function campaignEventsOn(campaignId: string, groupId: number): MockEvent[] {
  const ids = new Set(xiboCampaignsOf(campaignId).map((c) => c.campaignId));
  return [...b.mock.state.events.values()].filter(
    (e) => e.eventTypeId === XIBO_EVENT_TYPE.campaign && e.campaignId !== null && ids.has(e.campaignId) && e.displayGroupIds.includes(groupId),
  );
}

async function runAll(maxRuns = 80) {
  for (let i = 0; i < maxRuns; i++) if (!(await runNextJob(b.deps, JOB_HANDLERS))) return;
}

async function prepare(screenId: string, clientId: string, name: string): Promise<Screen> {
  await b.handle.db.update(screens).set({ clientId: null, restaurantId: null }).where(eq(screens.id, screenId));
  const { job: j } = await assignScreen(b.ctx.admin, screenId, clientId, name, { data, storageDir: b.deps.config.storageDir });
  await runAll();
  const done = await job(j.id);
  expect(done.status, done.error ?? "").toBe("succeeded");
  return (await b.handle.db.select().from(screens).where(eq(screens.id, screenId)))[0]!;
}

async function makeMedia(name: string, clientId: string): Promise<Media> {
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

const form = (mediaIds: string[], screenIds: string[]): CampaignFormInput =>
  ({
    name: "Happy hour",
    frequency: "daily",
    allDay: false,
    startTime: "17:00",
    endTime: "19:00",
    startDate: "2026-12-01",
    endDate: "2026-12-31",
    mode: "replace",
    mediaIds,
    screenIds,
  }) as CampaignFormInput;

async function createAndSync(mediaIds: string[], screenIds: string[]) {
  const { campaign, job: j } = await createCampaign(b.ctx.a, form(mediaIds, screenIds), { data, now: NOW });
  await runAll();
  const done = await job(j.id);
  expect(done.status, done.error ?? "").toBe("succeeded");
  return campaign;
}

async function resync(campaignId: string) {
  const [j] = await b.handle.db
    .insert(jobs)
    .values({ type: "sync_campaign", clientId: b.ids.A, createdByRole: "system", payload: { campaignId, syncRequests: 0 } })
    .returning();
  await runAll();
  return job(j!.id);
}

async function runService(p: Promise<{ job: { id: string } }>) {
  const { job: j } = await p;
  await runAll();
  return job(j.id);
}

function addMockEvent(over: Partial<MockEvent> & { displayGroupIds: number[] }): MockEvent {
  const s = b.mock.state;
  const e: MockEvent = {
    eventId: nextId(s, "event"),
    eventTypeId: XIBO_EVENT_TYPE.campaign,
    campaignId: null,
    fromDt: null,
    toDt: null,
    isPriority: 0,
    displayOrder: 0,
    dayPartId: 2,
    syncTimezone: 0,
    recurrenceType: null,
    recurrenceDetail: null,
    recurrenceRange: null,
    recurrenceRepeatsOn: null,
    ...over,
  };
  s.events.set(e.eventId, e);
  return e;
}

function without<T extends object>(o: T, key: keyof T): T {
  const copy = { ...o };
  delete copy[key];
  return copy;
}

/** Xibo qui ne renverrait jamais `folderId` sur GET /campaign (risque connu T30a). */
function campaignsWithoutFolder() {
  const listCampaigns = b.xibo.listCampaigns.bind(b.xibo);
  vi.spyOn(b.xibo, "listCampaigns").mockImplementation(async (f) => (await listCampaigns(f)).map((x) => without(x, "folderId")));
}

function rewriteSchedule(change: (events: XiboScheduleEvent[]) => unknown[]) {
  const listEvents = b.xibo.listScheduleEvents.bind(b.xibo);
  vi.spyOn(b.xibo, "listScheduleEvents").mockImplementation(
    async (f: Parameters<XiboClient["listScheduleEvents"]>[0]) => change(await listEvents(f)) as XiboScheduleEvent[],
  );
}

/** Supprime la campagne Xibo (et ses événements, comme Xibo) dans le simulé juste AVANT la relecture de sa liste. */
function deleteBeforeRead(times = 1) {
  const real = b.xibo.getCampaignLayoutIds.bind(b.xibo);
  let left = times;
  return vi.spyOn(b.xibo, "getCampaignLayoutIds").mockImplementation(async (id) => {
    if (left-- > 0) {
      for (const e of [...b.mock.state.events.values()]) if (e.campaignId === id) b.mock.state.events.delete(e.eventId);
      b.mock.state.campaigns.delete(id);
    }
    return real(id);
  });
}

let s1: Screen;
let s3: Screen;
let s2: Screen;
beforeEach(async () => {
  s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
  s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
  s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir B");
});
const g = (s: Screen) => s.xiboDisplayGroupId!;

// =====================================================================================

describe("QA T30a — synchros répétées quand Xibo ne renvoie jamais folderId sur GET /campaign", () => {
  // Tour 2 : ce test constatait le défaut 2 (une campagne Xibo neuve par synchro,
  // 4 au total). Corrigé : la campagne enregistrée est reconnue par son numéro.
  it("3 synchros de plus : la campagne Xibo enregistrée est reconnue (aucune neuve, 1 au total), UN seul passage par écran", async () => {
    campaignsWithoutFolder();
    const m1 = await makeMedia("Café", b.ids.A);
    const campaign = await createAndSync([m1.id], [s1.id, s3.id]);
    expect(xiboCampaignsOf(campaign.id)).toHaveLength(1);

    for (let i = 0; i < 3; i++) {
      const from = mark();
      const j = await resync(campaign.id);
      expect(j.status, j.error ?? "").toBe("succeeded");
      // Liste déjà correcte : aucune écriture sur une campagne Xibo (ni POST, ni PUT, ni DELETE).
      expect(campaignWrites(from)).toEqual([]);
    }
    const all = xiboCampaignsOf(campaign.id);
    expect(all).toHaveLength(1);
    const current = (await campaignRow(campaign.id))!.xiboCampaignId!;
    for (const x of all) expect(x.folderId).toBe(folderOf(b.ids.A).id);
    // Pas de doublon à l'écran : un passage par écran, sur la campagne Xibo enregistrée.
    for (const s of [s1, s3]) {
      const evs = campaignEventsOn(campaign.id, g(s));
      expect(evs).toHaveLength(1);
      expect(evs[0]!.campaignId).toBe(current);
    }
    // Depuis le tour 2 de T30a, aucune ancienne campagne Xibo (une seule au total,
    // vérifié plus haut) : cette boucle ne parcourt plus rien. Gardée comme garde-fou :
    // si une autre campagne de cette campagne Tevee réapparaissait, elle ne devrait
    // porter aucun passage.
    for (const x of all.filter((x) => x.campaignId !== current)) {
      expect([...b.mock.state.events.values()].filter((e) => e.campaignId === x.campaignId)).toEqual([]);
    }
    expect((await eventsOf(campaign.id)).length).toBe(2);
  });

  it("pause, reprise puis suppression : aucun passage de la campagne ne reste sur les écrans de A ; l'écran de B jamais touché", async () => {
    campaignsWithoutFolder();
    const m1 = await makeMedia("Café", b.ids.A);
    const campaign = await createAndSync([m1.id], [s1.id, s3.id]);
    const eventOfB = structuredClone(addMockEvent({ displayGroupIds: [g(s2)], campaignId: 9998 }));
    await resync(campaign.id);

    expect((await runService(pauseCampaign(b.ctx.a, campaign.id, { data }))).status).toBe("succeeded");
    for (const s of [s1, s3]) expect(campaignEventsOn(campaign.id, g(s))).toEqual([]);

    expect((await runService(resumeCampaign(b.ctx.a, campaign.id, { data, now: NOW }))).status).toBe("succeeded");
    for (const s of [s1, s3]) expect(campaignEventsOn(campaign.id, g(s))).toHaveLength(1);

    expect((await runService(deleteCampaign(b.ctx.a, campaign.id, { data }))).status).toBe("succeeded");
    expect(await campaignRow(campaign.id)).toBeUndefined();
    for (const s of [s1, s3]) expect(campaignEventsOn(campaign.id, g(s))).toEqual([]);
    expect(b.mock.state.events.get(eventOfB.eventId)).toEqual(eventOfB);
  });

  // DÉFAUT corrigé au tour 2 (était `it.fails`) : une campagne Xibo que NOUS avons
  // créée et enregistrée en base (xiboCampaignId) était oubliée dès qu'une synchro en
  // créait une neuve (ligne sans folderId) ; après création + 1 synchro + suppression,
  // 1 campagne Xibo `tevee-campagne-<id>-…` restait dans Xibo.
  it("après suppression de la campagne Tevee, aucune campagne Xibo `tevee-campagne-<id>-…` ne reste", async () => {
    campaignsWithoutFolder();
    const m1 = await makeMedia("Café", b.ids.A);
    const campaign = await createAndSync([m1.id], [s1.id]);
    await resync(campaign.id);
    expect((await runService(deleteCampaign(b.ctx.a, campaign.id, { data }))).status).toBe("succeeded");
    expect(xiboCampaignsOf(campaign.id)).toEqual([]);
  });

  it("témoin (folderId renvoyé) : réponse de création d'événement perdue puis nouvel essai → un seul passage par écran", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 500, afterHandler: true, times: 1 });
    const campaign = await createAndSync([m1.id], [s1.id]);
    expect(xiboCampaignsOf(campaign.id)).toHaveLength(1);
    expect(campaignEventsOn(campaign.id, g(s1))).toHaveLength(1);
  });

  // DÉFAUT corrigé au tour 2 (était `it.fails`) : sans folderId sur GET /campaign, un
  // nouvel essai de la tâche après une réponse perdue ne retrouvait pas la campagne
  // Xibo créée au 1er essai → 2 campagnes Xibo et 2 passages sur l'écran 1. Corrigé :
  // le 1er essai enregistre xiboCampaignId en base avant d'écrire les événements, le
  // nouvel essai la reconnaît par ce numéro et reprend l'événement perdu.
  it("sans folderId, réponse de création d'événement perdue puis nouvel essai → un seul passage par écran", async () => {
    campaignsWithoutFolder();
    const m1 = await makeMedia("Café", b.ids.A);
    b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 500, afterHandler: true, times: 1 });
    const campaign = await createAndSync([m1.id], [s1.id]);
    expect(campaignEventsOn(campaign.id, g(s1))).toHaveLength(1);
  });

  // Tour 2 : ce test chiffrait le défaut ci-dessus (2 campagnes Xibo, 2 passages, un
  // passage orphelin après suppression). Corrigé : chiffres attendus après correction.
  it("même cas chiffré après correction : 1 campagne Xibo, 1 passage sur l'écran 1, plus rien après la suppression", async () => {
    campaignsWithoutFolder();
    const m1 = await makeMedia("Café", b.ids.A);
    b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 500, afterHandler: true, times: 1 });
    const campaign = await createAndSync([m1.id], [s1.id]);
    expect(xiboCampaignsOf(campaign.id)).toHaveLength(1);
    expect(campaignEventsOn(campaign.id, g(s1))).toHaveLength(1);
    expect((await runService(deleteCampaign(b.ctx.a, campaign.id, { data }))).status).toBe("succeeded");
    expect(campaignEventsOn(campaign.id, g(s1))).toHaveLength(0);
    expect(xiboCampaignsOf(campaign.id)).toEqual([]);
  });
});

// =====================================================================================

describe("QA T30a — 404 sur la réécriture : variantes", () => {
  it("campagne supprimée AVANT la relecture (liste illisible puis PUT 404) : recréée une seule fois, un passage par écran", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const campaign = await createAndSync([m1.id], [s1.id, s3.id]);
    const old = (await campaignRow(campaign.id))!.xiboCampaignId!;
    deleteBeforeRead();
    const from = mark();

    const j = await resync(campaign.id);
    expect(j.status, j.error ?? "").toBe("succeeded");
    expect(campaignWrites(from)).toEqual([`PUT /api/campaign/${old}`, "POST /api/campaign"]);
    const all = xiboCampaignsOf(campaign.id);
    expect(all).toHaveLength(1);
    const now = (await campaignRow(campaign.id))!;
    expect(all[0]!.campaignId).toBe(now.xiboCampaignId);
    expect(all[0]!.layoutIds).toEqual(now.xiboLayoutIds);
    for (const s of [s1, s3]) expect(campaignEventsOn(campaign.id, g(s))).toHaveLength(1);
  });

  it("404 de Xibo répété alors que la campagne existe : échec sans doublon ; une fois la panne partie, la synchro suivante passe sans rien créer", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const campaign = await createAndSync([m1.id], [s1.id]);
    const before = (await campaignRow(campaign.id))!;
    const old = before.xiboCampaignId!;
    await b.xibo.deleteLayout(before.xiboLayoutIds[0]!);
    const body = JSON.stringify({ error: { message: "Not found", code: 404, data: [] } });
    b.mock.control({ type: "http", path: `/api/campaign/${old}`, method: "PUT", status: 404, body, contentType: "application/json" });

    for (let i = 0; i < 2; i++) {
      const from = mark();
      expect((await resync(campaign.id)).status).toBe("failed");
      expect(campaignWrites(from)).toEqual([`PUT /api/campaign/${old}`]);
    }
    expect(xiboCampaignsOf(campaign.id).map((x) => x.campaignId)).toEqual([old]);

    b.mock.clearFaults();
    const from = mark();
    const j = await resync(campaign.id);
    expect(j.status, j.error ?? "").toBe("succeeded");
    expect(campaignWrites(from)).toEqual([`PUT /api/campaign/${old}`]);
    expect(xiboCampaignsOf(campaign.id).map((x) => x.campaignId)).toEqual([old]);
    expect(campaignEventsOn(campaign.id, g(s1))).toHaveLength(1);
  });

  it.each([
    ["JSON sans « error »", JSON.stringify({ message: "Not found" })],
    ["« error » en texte", JSON.stringify({ error: "Not found" })],
    ["message vide", JSON.stringify({ error: { message: "  ", code: 404 } })],
    ["corps vide", ""],
  ])("404 dont le corps n'est pas celui de Xibo (%s) : aucune nouvelle recherche, rien créé, échec", async (_t, body) => {
    const m1 = await makeMedia("Café", b.ids.A);
    const campaign = await createAndSync([m1.id], [s1.id]);
    const before = (await campaignRow(campaign.id))!;
    const old = before.xiboCampaignId!;
    const name = b.mock.state.campaigns.get(old)!.name!;
    await b.xibo.deleteLayout(before.xiboLayoutIds[0]!);
    b.mock.control({ type: "http", path: `/api/campaign/${old}`, method: "PUT", status: 404, body, contentType: "application/json" });
    const lookups = vi.spyOn(b.xibo, "listCampaigns");
    const from = mark();

    expect((await resync(campaign.id)).status).toBe("failed");
    expect(campaignWrites(from)).toEqual([`PUT /api/campaign/${old}`]);
    expect(lookups.mock.calls.filter(([f]) => f?.name === name)).toHaveLength(1);
    expect(xiboCampaignsOf(campaign.id).map((x) => x.campaignId)).toEqual([old]);
  });

  it("recréation après 404 dont la réponse de création se perd (500 après exécution) : le nouvel essai la retrouve, une seule campagne Xibo", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const campaign = await createAndSync([m1.id], [s1.id, s3.id]);
    deleteBeforeRead();
    b.mock.control({ type: "http", path: "/api/campaign", method: "POST", status: 500, afterHandler: true, times: 1 });

    const j = await resync(campaign.id);
    expect(j.status, j.error ?? "").toBe("succeeded");
    const all = xiboCampaignsOf(campaign.id);
    expect(all).toHaveLength(1);
    expect((await campaignRow(campaign.id))!.xiboCampaignId).toBe(all[0]!.campaignId);
    for (const s of [s1, s3]) expect(campaignEventsOn(campaign.id, g(s))).toHaveLength(1);
  });

  it("homonyme de B (numéro plus petit, dossier de B) présent quand la campagne de A disparaît avant le PUT : B jamais lue ni écrite, A recréée chez elle", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const campaign = await createAndSync([m1.id], [s1.id]);
    const before = (await campaignRow(campaign.id))!;
    const old = before.xiboCampaignId!;
    const base = `${campaignObjectPrefix(campaign.id)}${contentSignature([m1.xiboMediaId!])}`;
    const s = b.mock.state;
    // Homonyme de B inséré avec un numéro PLUS PETIT que celui de A (serait choisi par `lowest`).
    const ofB = 1;
    expect(s.campaigns.has(ofB)).toBe(false);
    const layoutOfB = [...s.layouts.values()].find((l) => l.folderId === folderOf(b.ids.B).id)!.layoutId;
    s.campaigns.set(ofB, { campaignId: ofB, isLayoutSpecific: 0, layoutIds: [layoutOfB], name: base, folderId: folderOf(b.ids.B).id });
    const snapshotB = structuredClone(s.campaigns.get(ofB));
    const eventOfB = structuredClone(addMockEvent({ displayGroupIds: [g(s2)], campaignId: ofB }));
    await b.xibo.deleteLayout(before.xiboLayoutIds[0]!);
    // Supprimée après sa relecture, juste avant son PUT.
    const real = b.xibo.getCampaignLayoutIds.bind(b.xibo);
    const read = vi.spyOn(b.xibo, "getCampaignLayoutIds").mockImplementation(async (id) => {
      const ids = await real(id);
      if (id === old) s.campaigns.delete(old);
      return ids;
    });
    const from = mark();

    const j = await resync(campaign.id);
    expect(j.status, j.error ?? "").toBe("succeeded");
    expect(read.mock.calls.map(([id]) => id)).not.toContain(ofB);
    expect(since(from).some((r) => r.path === `/api/campaign/${ofB}`)).toBe(false);
    expect(campaignWrites(from)).toEqual([`PUT /api/campaign/${old}`, "POST /api/campaign"]);
    const now = (await campaignRow(campaign.id))!.xiboCampaignId!;
    expect(now).not.toBe(ofB);
    expect(s.campaigns.get(now)!.folderId).toBe(folderOf(b.ids.A).id);
    expect(s.campaigns.get(ofB)).toEqual(snapshotB);
    expect(s.events.get(eventOfB.eventId)).toEqual(eventOfB);
  });
});

// =====================================================================================

describe("QA T30a — isolation : homonyme d'un autre client pendant la réécriture et la suppression", () => {
  it("homonyme de B au numéro plus petit : seule la campagne de A est relue/réécrite ; à la suppression, celle de B et son passage restent", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const campaign = await createAndSync([m1.id], [s1.id]);
    const before = (await campaignRow(campaign.id))!;
    const old = before.xiboCampaignId!;
    const base = `${campaignObjectPrefix(campaign.id)}${contentSignature([m1.xiboMediaId!])}`;
    const s = b.mock.state;
    const ofB = 1;
    expect(s.campaigns.has(ofB)).toBe(false);
    const layoutOfB = [...s.layouts.values()].find((l) => l.folderId === folderOf(b.ids.B).id)!.layoutId;
    s.campaigns.set(ofB, { campaignId: ofB, isLayoutSpecific: 0, layoutIds: [layoutOfB], name: base, folderId: folderOf(b.ids.B).id });
    const snapshotB = structuredClone(s.campaigns.get(ofB));
    const eventOfB = structuredClone(addMockEvent({ displayGroupIds: [g(s2)], campaignId: ofB }));
    await b.xibo.deleteLayout(before.xiboLayoutIds[0]!);
    const read = vi.spyOn(b.xibo, "getCampaignLayoutIds");
    s.scheduleFiltersIgnored = true;
    const from = mark();

    expect((await resync(campaign.id)).status).toBe("succeeded");
    expect(read.mock.calls.map(([id]) => id)).toEqual([old]);
    expect(campaignWrites(from)).toEqual([`PUT /api/campaign/${old}`]);

    expect((await runService(deleteCampaign(b.ctx.a, campaign.id, { data }))).status).toBe("succeeded");
    expect(s.campaigns.has(old)).toBe(false);
    expect(s.campaigns.get(ofB)).toEqual(snapshotB);
    expect(s.events.get(eventOfB.eventId)).toEqual(eventOfB);
    expect(since(from).some((r) => r.path === `/api/campaign/${ofB}` || r.path === `/api/schedule/${eventOfB.eventId}`)).toBe(false);
  });
});

// =====================================================================================

describe("QA T30a — pause / reprise / suppression après une recréation (404)", () => {
  it("après recréation : pause retire tout, reprise remet un passage par écran, suppression ne laisse ni campagne Xibo ni passage", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const m2 = await makeMedia("Croissant", b.ids.A);
    const campaign = await createAndSync([m1.id, m2.id], [s1.id, s3.id]);
    deleteBeforeRead();
    expect((await resync(campaign.id)).status).toBe("succeeded");
    const recreated = (await campaignRow(campaign.id))!;
    expect(xiboCampaignsOf(campaign.id).map((x) => x.campaignId)).toEqual([recreated.xiboCampaignId]);

    expect((await runService(pauseCampaign(b.ctx.a, campaign.id, { data }))).status).toBe("succeeded");
    for (const s of [s1, s3]) expect(campaignEventsOn(campaign.id, g(s))).toEqual([]);
    expect(await eventsOf(campaign.id)).toEqual([]);

    expect((await runService(resumeCampaign(b.ctx.a, campaign.id, { data, now: NOW }))).status).toBe("succeeded");
    expect(xiboCampaignsOf(campaign.id).map((x) => x.campaignId)).toEqual([recreated.xiboCampaignId]);
    for (const s of [s1, s3]) expect(campaignEventsOn(campaign.id, g(s))).toHaveLength(1);

    expect((await runService(deleteCampaign(b.ctx.a, campaign.id, { data }))).status).toBe("succeeded");
    expect(xiboCampaignsOf(campaign.id)).toEqual([]);
    for (const s of [s1, s3]) expect(campaignEventsOn(campaign.id, g(s))).toEqual([]);
    for (const id of recreated.xiboLayoutIds) expect(b.mock.state.layouts.has(id)).toBe(false);
  });
});

// =====================================================================================

describe("QA T30a — événements d'autres types sur notre campagne Xibo", () => {
  it("suppression de la campagne Tevee (Xibo renvoie tout le planning) : aucun DELETE de notre part sur un événement « layout » ou une commande, ni sur ceux de B", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const campaign = await createAndSync([m1.id], [s1.id]);
    const xc = (await campaignRow(campaign.id))!.xiboCampaignId!;
    const layoutType = addMockEvent({ eventTypeId: XIBO_EVENT_TYPE.layout, campaignId: xc, displayGroupIds: [g(s1)] });
    const command = addMockEvent({ eventTypeId: 2, campaignId: xc, displayGroupIds: [g(s1)] });
    const ofB = addMockEvent({ eventTypeId: XIBO_EVENT_TYPE.campaign, campaignId: 9998, displayGroupIds: [g(s2)] });
    const orphan = addMockEvent({ eventTypeId: XIBO_EVENT_TYPE.campaign, campaignId: xc, displayGroupIds: [g(s1)] });
    b.mock.state.scheduleFiltersIgnored = true;
    const from = mark();

    expect((await runService(deleteCampaign(b.ctx.a, campaign.id, { data }))).status).toBe("succeeded");
    const deleted = since(from)
      .filter((r) => r.method === "DELETE" && r.path.startsWith("/api/schedule/"))
      .map((r) => Number(r.path.split("/").pop()));
    expect(deleted).toContain(orphan.eventId);
    expect(deleted).not.toContain(layoutType.eventId);
    expect(deleted).not.toContain(command.eventId);
    expect(deleted).not.toContain(ofB.eventId);
    expect(b.mock.state.events.has(ofB.eventId)).toBe(true);
    // Observation : le simulé retire les événements d'une campagne supprimée (comme Xibo, à vérifier),
    // donc l'événement « layout » et la commande partent avec la campagne Xibo, pas par notre ménage.
  });

  // T30a : prudence (orphelin au type absent ou illisible jamais supprimé par le ménage) ;
  // T31c : retiré si tous ses écrans sont au client (décision T31c, docs/decisions.md),
  // jamais s'il vise aussi, ou seulement, l'écran de B. Mêmes formes du type dans les trois cas.
  const oddTypes: [string, unknown][] = [
    ["type absent", undefined],
    ["type null", null],
    ["type illisible", "abc"],
    ["type décimal en texte", "5.0"],
  ];
  const pauseWithOddOrphan = async (type: unknown, orphanScreens: Screen[]) => {
    const m1 = await makeMedia("Café", b.ids.A);
    const campaign = await createAndSync([m1.id], [s1.id]);
    const xc = (await campaignRow(campaign.id))!.xiboCampaignId!;
    const odd = addMockEvent({ eventTypeId: XIBO_EVENT_TYPE.campaign, campaignId: xc, displayGroupIds: orphanScreens.map((s) => g(s)) });
    rewriteSchedule((events) =>
      events.map((e) => {
        if (e.eventId !== odd.eventId) return e;
        return type === undefined ? without(e, "eventTypeId") : { ...e, eventTypeId: type };
      }),
    );
    const del = vi.spyOn(b.xibo, "deleteScheduleEvent");
    expect((await runService(pauseCampaign(b.ctx.a, campaign.id, { data }))).status).toBe("succeeded");
    return { odd, deleted: del.mock.calls.map(([id]) => id) };
  };
  const warnedType = (eventId: number) =>
    b.logs.some((l) => l.level === "warn" && l.message.includes(`événement Xibo n° ${eventId}`) && l.message.includes("eventTypeId"));

  it.each(oddTypes)("orphelin de notre campagne au type %s sur l'écran de A : T30a prudence ; T31c retiré par le ménage, ligne au journal", async (_t, type) => {
    const { odd, deleted } = await pauseWithOddOrphan(type, [s3]);
    expect(deleted).toContain(odd.eventId);
    expect(b.mock.state.events.has(odd.eventId)).toBe(false);
    expect(warnedType(odd.eventId)).toBe(true);
  });

  it.each(oddTypes)("orphelin de notre campagne au type %s sur l'écran de A ET l'écran de B : jamais supprimé par le ménage", async (_t, type) => {
    const { odd, deleted } = await pauseWithOddOrphan(type, [s3, s2]);
    expect(deleted).not.toContain(odd.eventId);
    expect(b.mock.state.events.has(odd.eventId)).toBe(true);
    expect(warnedType(odd.eventId)).toBe(true);
  });

  it.each(oddTypes)("orphelin de notre campagne au type %s sur l'écran de B seulement : jamais supprimé par le ménage", async (_t, type) => {
    const { odd, deleted } = await pauseWithOddOrphan(type, [s2]);
    expect(deleted).not.toContain(odd.eventId);
    expect(b.mock.state.events.has(odd.eventId)).toBe(true);
    expect(warnedType(odd.eventId)).toBe(true);
  });
});

// =====================================================================================

describe("QA T30a — préparation d'écran quand Xibo ignore les filtres du planning", () => {
  it("groupes en texte, tout le planning renvoyé : l'événement de l'écran de B et la campagne de A sur l'écran 3 ne sont pas touchés", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const campaign = await createAndSync([m1.id], [s3.id]);
    const ofB = structuredClone(addMockEvent({ displayGroupIds: [g(s2)], campaignId: 9998, isPriority: 1, dayPartId: 1 }));
    const onS3 = campaignEventsOn(campaign.id, g(s3)).map((e) => structuredClone(e));
    expect(onS3).toHaveLength(1);
    b.mock.state.scheduleFiltersIgnored = true;
    rewriteSchedule((events) =>
      events.map((e) => ({ ...e, displayGroups: e.displayGroups?.map((x) => ({ ...x, displayGroupId: String(x.displayGroupId) })) })),
    );
    const { job: j } = await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", { data, storageDir: b.deps.config.storageDir });
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    expect(b.mock.state.events.get(ofB.eventId)).toEqual(ofB);
    expect(b.mock.state.events.get(onS3[0]!.eventId)).toEqual(onS3[0]);
  });

  it("groupe au numéro avec espaces (« \" 12\" ») : illisible → préparation bloquée, rien supprimé", async () => {
    const foreign = addMockEvent({ displayGroupIds: [g(s1)], campaignId: 9999, isPriority: 1, dayPartId: 1 });
    rewriteSchedule((events) =>
      events.map((e) => (e.eventId === foreign.eventId ? { ...e, displayGroups: [{ displayGroupId: ` ${g(s1)}` }] } : e)),
    );
    const before = [...b.mock.state.events.values()].map((e) => structuredClone(e));
    const { job: j } = await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", { data, storageDir: b.deps.config.storageDir });
    await runAll();
    expect((await job(j.id)).status).toBe("failed");
    expect([...b.mock.state.events.values()]).toEqual(before);
  });
});
