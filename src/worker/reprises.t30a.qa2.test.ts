// T30a — QA tour 2 : le garde-fou `isOurXiboCampaign` quand Xibo ne renvoie PAS
// `folderId` sur GET /campaign (campagne « à nous » seulement si c'est le numéro
// enregistré en base pour cette campagne Tevee ET le nom exact attendu).
// Contre le Xibo simulé, deux clients (A : écrans 1 et 3 ; B : écran 2).
//
//   - réponse de POST /campaign perdue puis nouvel essai (combien de campagnes
//     Xibo, combien de passages) ;
//   - réponse perdue + modification du commerçant pendant l'attente + 2e panne ;
//   - campagne Tevee dupliquée : la copie n'adopte jamais la campagne Xibo de
//     l'original ;
//   - deux clients aux numéros de campagnes Xibo croisés en base ;
//   - `xiboCampaignId` vide en base ;
//   - 404 sur la réécriture d'une campagne reconnue par son numéro ;
//   - pause / reprise / suppression (nombre de créations) ;
//   - campagne enregistrée avant T22 (clé de contenu sans forme) : reconnue par
//     son numéro et retirée au passage au plein écran.
//
// Les défauts trouvés étaient des `it.fails` documentés ; les trois ont été
// corrigés en T31 et repassés en `it` (mêmes assertions).
import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MockEvent } from "../../mock-xibo/state";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type AccessContext, type DataAccess } from "@/server/auth";
import {
  createCampaign,
  deleteCampaign,
  duplicateCampaign,
  pauseCampaign,
  resumeCampaign,
  updateCampaign,
  type CampaignFormInput,
} from "@/server/campaigns/service";
import { campaigns, jobs, media, screens } from "@/server/db/schema";
import { assignScreen } from "@/server/screens/assignment";
import { clientFolderName, XIBO_EVENT_TYPE } from "@/server/xibo";
import { campaignObjectPrefix } from "./jobs/campaign";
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
const folderOf = (clientId: string) => [...b.mock.state.folders.values()].find((f) => f.text === clientFolderName(clientId))!;

const mark = () => b.mock.requests().length;
const since = (from: number) => b.mock.requests().slice(from);
const campaignWrites = (from: number) =>
  since(from).filter((r) => r.method !== "GET" && /^\/api\/campaign(\/|$)/.test(r.path)).map((r) => `${r.method} ${r.path}`);
const campaignCreations = (from: number) => campaignWrites(from).filter((w) => w === "POST /api/campaign").length;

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
const eventsOnXiboCampaign = (xiboCampaignId: number) => [...b.mock.state.events.values()].filter((e) => e.campaignId === xiboCampaignId);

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

async function createAndSync(mediaIds: string[], screenIds: string[], ctx: AccessContext = b.ctx.a) {
  const { campaign, job: j } = await createCampaign(ctx, form(mediaIds, screenIds), { data, now: NOW });
  await runAll();
  const done = await job(j.id);
  expect(done.status, done.error ?? "").toBe("succeeded");
  return campaign;
}

async function resync(campaignId: string, clientId: string = b.ids.A) {
  const [j] = await b.handle.db
    .insert(jobs)
    .values({ type: "sync_campaign", clientId, createdByRole: "system", payload: { campaignId, syncRequests: 0 } })
    .returning();
  await runAll();
  return job(j!.id);
}

async function runService(p: Promise<{ job: { id: string } }>) {
  const { job: j } = await p;
  await runAll();
  return job(j.id);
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

describe("QA T30a tour 2 — réponses perdues, Xibo sans folderId", () => {
  it("réponse de POST /campaign perdue puis nouvel essai : UN passage par écran ; la 1re campagne Xibo reste sans passage (cas (a) de decisions.md)", async () => {
    campaignsWithoutFolder();
    const m1 = await makeMedia("Café", b.ids.A);
    b.mock.control({ type: "http", path: "/api/campaign", method: "POST", status: 500, afterHandler: true, times: 1 });
    const from = mark();
    const campaign = await createAndSync([m1.id], [s1.id, s3.id]);

    expect(campaignCreations(from)).toBe(2);
    const row = (await campaignRow(campaign.id))!;
    const all = xiboCampaignsOf(campaign.id);
    expect(all).toHaveLength(2);
    for (const s of [s1, s3]) {
      const evs = campaignEventsOn(campaign.id, g(s));
      expect(evs).toHaveLength(1);
      expect(evs[0]!.campaignId).toBe(row.xiboCampaignId);
    }
    const orphan = all.find((x) => x.campaignId !== row.xiboCampaignId)!;
    expect(eventsOnXiboCampaign(orphan.campaignId)).toEqual([]);

    // Synchros suivantes : la campagne enregistrée est reconnue, l'orpheline jamais adoptée ni recréée.
    const from2 = mark();
    expect((await resync(campaign.id)).status).toBe("succeeded");
    expect(campaignWrites(from2)).toEqual([]);
    expect((await campaignRow(campaign.id))!.xiboCampaignId).toBe(row.xiboCampaignId);

    // Suppression : plus aucun passage ; l'orpheline (sans passage) reste dans Xibo, rangée dans le dossier de A.
    expect((await runService(deleteCampaign(b.ctx.a, campaign.id, { data }))).status).toBe("succeeded");
    for (const s of [s1, s3]) expect(campaignEventsOn(campaign.id, g(s))).toEqual([]);
    expect(xiboCampaignsOf(campaign.id).map((x) => x.campaignId)).toEqual([orphan.campaignId]);
    expect(b.mock.state.campaigns.get(orphan.campaignId)!.folderId).toBe(folderOf(b.ids.A).id);
  });

  it("témoin (folderId renvoyé) : réponse de POST /campaign perdue → la campagne créée au 1er essai est reprise, aucune 2e", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    b.mock.control({ type: "http", path: "/api/campaign", method: "POST", status: 500, afterHandler: true, times: 1 });
    const from = mark();
    const campaign = await createAndSync([m1.id], [s1.id]);
    expect(campaignCreations(from)).toBe(1);
    expect(xiboCampaignsOf(campaign.id)).toHaveLength(1);
    expect(campaignEventsOn(campaign.id, g(s1))).toHaveLength(1);
  });

  it("changement de designs dont la réponse de POST /campaign se perd : un passage par écran, sur la campagne enregistrée ; l'ancienne campagne Xibo retirée", async () => {
    campaignsWithoutFolder();
    const m1 = await makeMedia("Café", b.ids.A);
    const m2 = await makeMedia("Thé", b.ids.A);
    const campaign = await createAndSync([m1.id], [s1.id, s3.id]);
    const old = (await campaignRow(campaign.id))!.xiboCampaignId!;

    b.mock.control({ type: "http", path: "/api/campaign", method: "POST", status: 500, afterHandler: true, times: 1 });
    const done = await runService(updateCampaign(b.ctx.a, campaign.id, form([m2.id], [s1.id, s3.id]), { data, now: NOW }));
    expect(done.status, done.error ?? "").toBe("succeeded");

    const row = (await campaignRow(campaign.id))!;
    expect(row.xiboCampaignId).not.toBe(old);
    // L'ancienne (enregistrée avant le passage, nom exact) est reconnue et retirée.
    expect(b.mock.state.campaigns.has(old)).toBe(false);
    for (const s of [s1, s3]) {
      const evs = campaignEventsOn(campaign.id, g(s));
      expect(evs).toHaveLength(1);
      expect(evs[0]!.campaignId).toBe(row.xiboCampaignId);
    }
    // Seule fuite : la campagne créée au 1er essai (réponse perdue), sans aucun passage.
    const leftovers = xiboCampaignsOf(campaign.id).filter((x) => x.campaignId !== row.xiboCampaignId);
    expect(leftovers).toHaveLength(1);
    expect(eventsOnXiboCampaign(leftovers[0]!.campaignId)).toEqual([]);
  });

  // Corrigé en T31 (était un `it.fails`) : les campagnes Xibo précédentes restent
  // en base (`xibo_previous_campaigns`, numéro + nom exact) jusqu'au ménage.
  // DÉFAUT d'origine (conditionnel : seulement si le vrai Xibo ne renvoie pas
  // folderId, et il faut 2 pannes + une modification du commerçant pendant l'attente
  // du nouvel essai) : le garde-fou ne connaissait qu'UN numéro, celui enregistré au
  // début du passage. Scénario : (1) écran 3 ajouté, réponse de création de son
  // événement perdue → événement non enregistré sur la campagne Xibo R ; (2) avant
  // le nouvel essai, le commerçant change les designs ; le nouvel essai crée la
  // campagne N (enregistrée en base) puis tombe en panne sur la mise à jour d'un
  // événement ; (3) l'essai suivant ne connaît plus que N : l'événement perdu sur R
  // n'est jamais retiré (ni à la synchro, ni à la suppression), R non plus.
  // Observé : 2 événements « campagne » sur l'écran 3 (l'un sur R, vidée de ses
  // layouts par le ménage, l'autre sur N), et après suppression de la campagne
  // Tevee, l'événement sur R et R restent dans Xibo pour toujours.
  it("perte + modification pendant l'attente + 2e panne : un seul passage sur l'écran 3, et rien ne reste après suppression", async () => {
    campaignsWithoutFolder();
    const m1 = await makeMedia("Café", b.ids.A);
    const m2 = await makeMedia("Thé", b.ids.A);
    const campaign = await createAndSync([m1.id], [s1.id]);
    const r = (await campaignRow(campaign.id))!.xiboCampaignId!;

    // (1) écran 3 ajouté : la réponse de création de son événement se perd.
    b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 500, afterHandler: true, times: 1 });
    const { job: j } = await updateCampaign(b.ctx.a, campaign.id, form([m1.id], [s1.id, s3.id]), { data, now: NOW });
    expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
    expect((await job(j.id)).status).toBe("pending");
    expect(eventsOnXiboCampaign(r).filter((e) => e.displayGroupIds.includes(g(s3)))).toHaveLength(1);

    // (2) le commerçant change les designs avant le nouvel essai ; 2e panne sur la mise à jour d'un événement.
    await updateCampaign(b.ctx.a, campaign.id, form([m2.id], [s1.id, s3.id]), { data, now: NOW });
    b.mock.control({ type: "http", path: "/api/schedule/*", method: "PUT", status: 500, times: 1 });
    expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
    expect((await campaignRow(campaign.id))!.xiboCampaignId).not.toBe(r);

    // (3) les essais suivants.
    await runAll();
    const row = (await campaignRow(campaign.id))!;
    expect(row.xiboCampaignId).not.toBe(r);
    expect(campaignEventsOn(campaign.id, g(s1))).toHaveLength(1);
    expect(campaignEventsOn(campaign.id, g(s3))).toHaveLength(1);

    expect((await runService(deleteCampaign(b.ctx.a, campaign.id, { data }))).status).toBe("succeeded");
    expect(campaignEventsOn(campaign.id, g(s3))).toEqual([]);
    expect(eventsOnXiboCampaign(r)).toEqual([]);
  });
});

// =====================================================================================

describe("QA T30a tour 2 — campagne Tevee dupliquée (Xibo sans folderId)", () => {
  it("la copie reprise a sa propre campagne Xibo ; l'original n'est ni relu, ni réécrit, ni supprimé, même à la suppression de la copie", async () => {
    campaignsWithoutFolder();
    const m1 = await makeMedia("Café", b.ids.A);
    const original = await createAndSync([m1.id], [s1.id, s3.id]);
    const origRow = (await campaignRow(original.id))!;
    const origXibo = structuredClone(b.mock.state.campaigns.get(origRow.xiboCampaignId!)!);
    const origEvents = structuredClone(eventsOnXiboCampaign(origRow.xiboCampaignId!));
    expect(origEvents).toHaveLength(2);

    const copy = await duplicateCampaign(b.ctx.a, original.id, { data });
    const from = mark();
    expect((await runService(resumeCampaign(b.ctx.a, copy.id, { data, now: NOW }))).status).toBe("succeeded");
    const copyRow = (await campaignRow(copy.id))!;
    expect(copyRow.xiboCampaignId).not.toBeNull();
    expect(copyRow.xiboCampaignId).not.toBe(origRow.xiboCampaignId);
    // Aucune écriture sur la campagne Xibo de l'original.
    expect(campaignWrites(from).filter((w) => w.endsWith(`/${origRow.xiboCampaignId}`))).toEqual([]);
    for (const s of [s1, s3]) {
      expect(campaignEventsOn(copy.id, g(s))).toHaveLength(1);
      expect(campaignEventsOn(original.id, g(s))).toHaveLength(1);
    }

    // Synchro de l'original puis de la copie : chacune garde la sienne, aucune création.
    const from2 = mark();
    expect((await resync(original.id)).status).toBe("succeeded");
    expect((await resync(copy.id)).status).toBe("succeeded");
    expect(campaignCreations(from2)).toBe(0);

    expect((await runService(deleteCampaign(b.ctx.a, copy.id, { data }))).status).toBe("succeeded");
    expect(xiboCampaignsOf(copy.id)).toEqual([]);
    expect(b.mock.state.campaigns.get(origRow.xiboCampaignId!)).toEqual(origXibo);
    expect(eventsOnXiboCampaign(origRow.xiboCampaignId!)).toEqual(origEvents);
  });
});

// =====================================================================================

describe("QA T30a tour 2 — numéros de campagnes Xibo croisés entre deux clients (Xibo sans folderId)", () => {
  /**
   * A et B ont chacun une campagne synchronisée ; puis la base enregistre pour A
   * le numéro de la campagne Xibo de B et inversement (base restaurée, Xibo
   * réinstallé dont les numéros repartent, erreur de manipulation…).
   */
  async function crossed() {
    campaignsWithoutFolder();
    const mA = await makeMedia("Café", b.ids.A);
    const mB = await makeMedia("Bière", b.ids.B);
    const ca = await createAndSync([mA.id], [s1.id]);
    const cb = await createAndSync([mB.id], [s2.id], b.ctx.b);
    const ra = (await campaignRow(ca.id))!.xiboCampaignId!;
    const rb = (await campaignRow(cb.id))!.xiboCampaignId!;
    await b.handle.db.update(campaigns).set({ xiboCampaignId: rb }).where(eq(campaigns.id, ca.id));
    await b.handle.db.update(campaigns).set({ xiboCampaignId: ra }).where(eq(campaigns.id, cb.id));
    const bCampaign = structuredClone(b.mock.state.campaigns.get(rb)!);
    const bEvents = structuredClone(eventsOnXiboCampaign(rb));
    expect(bEvents).toHaveLength(1);
    return { ca, cb, ra, rb, bCampaign, bEvents };
  }

  it("synchro de A : la campagne Xibo de B (numéro enregistré chez A, autre nom) n'est ni relue, ni écrite, ni supprimée ; un passage pour A", async () => {
    const { ca, rb, bCampaign, bEvents } = await crossed();
    const from = mark();
    const j = await resync(ca.id);
    expect(j.status, j.error ?? "").toBe("succeeded");
    expect(since(from).filter((r) => r.path.endsWith(`/campaign/${rb}`) || r.path.includes(`/campaign/${rb}/`))).toEqual([]);
    expect(b.mock.state.campaigns.get(rb)).toEqual(bCampaign);
    expect(eventsOnXiboCampaign(rb)).toEqual(bEvents);
    expect(campaignEventsOn(ca.id, g(s1))).toHaveLength(1);
    expect((await campaignRow(ca.id))!.xiboCampaignId).not.toBe(rb);
  });

  // Corrigé en T31 (était un `it.fails`) : le numéro enregistré passe par la même
  // règle (`isOurXiboCampaign`) que les autres lignes. DÉFAUT d'origine (depuis
  // T09b) : `allXiboCampaignIds` ajoutait le numéro enregistré en base SANS
  // appliquer `isOurXiboCampaign` (ni dossier, ni nom).
  // En pause, `removeUnrecordedEvents` listait alors les événements de la campagne
  // Xibo de B et supprimait ceux qui n'étaient pas enregistrés pour A : le passage
  // de B sur son écran disparaissait. Même chose avec folderId renvoyé (testé dans
  // `campagnes-isolation.t31.test.ts`).
  it("pause de A : le passage de B (campagne Xibo de B, numéro enregistré par erreur chez A) reste sur l'écran de B", async () => {
    const { ca, rb, bEvents } = await crossed();
    expect((await runService(pauseCampaign(b.ctx.a, ca.id, { data }))).status).toBe("succeeded");
    expect(eventsOnXiboCampaign(rb)).toEqual(bEvents);
  });

  // Corrigé en T31 (était un `it.fails`, même cause) : à la suppression de la
  // campagne Tevee de A, la campagne Xibo de B (numéro enregistré chez A) était
  // supprimée par `cleanupContent`.
  it("suppression de A : la campagne Xibo de B et son passage restent", async () => {
    const { ca, rb, bCampaign, bEvents } = await crossed();
    expect((await runService(deleteCampaign(b.ctx.a, ca.id, { data }))).status).toBe("succeeded");
    expect(b.mock.state.campaigns.get(rb)).toEqual(bCampaign);
    expect(eventsOnXiboCampaign(rb)).toEqual(bEvents);
  });
});

// =====================================================================================

describe("QA T30a tour 2 — numéro vide en base, 404, pause/reprise, ancienne forme", () => {
  it("xiboCampaignId vide en base : une campagne neuve, un passage par écran, l'ancienne reste sans passage ; ensuite plus aucune création", async () => {
    campaignsWithoutFolder();
    const m1 = await makeMedia("Café", b.ids.A);
    const campaign = await createAndSync([m1.id], [s1.id, s3.id]);
    const old = (await campaignRow(campaign.id))!.xiboCampaignId!;
    await b.handle.db.update(campaigns).set({ xiboCampaignId: null }).where(eq(campaigns.id, campaign.id));

    const from = mark();
    const j = await resync(campaign.id);
    expect(j.status, j.error ?? "").toBe("succeeded");
    // L'ancienne n'est pas reconnue (aucun numéro) : jamais relue ni écrite.
    expect(campaignWrites(from)).toEqual(["POST /api/campaign"]);
    const row = (await campaignRow(campaign.id))!;
    expect(row.xiboCampaignId).not.toBe(old);
    for (const s of [s1, s3]) {
      const evs = campaignEventsOn(campaign.id, g(s));
      expect(evs).toHaveLength(1);
      expect(evs[0]!.campaignId).toBe(row.xiboCampaignId);
    }
    expect(eventsOnXiboCampaign(old)).toEqual([]);

    const from2 = mark();
    expect((await resync(campaign.id)).status).toBe("succeeded");
    expect(campaignWrites(from2)).toEqual([]);
  });

  it("404 de Xibo sur la réécriture d'une campagne reconnue par son numéro (sans dossier) : recréée une fois, puis reconnue à la synchro suivante", async () => {
    campaignsWithoutFolder();
    const m1 = await makeMedia("Café", b.ids.A);
    const campaign = await createAndSync([m1.id], [s1.id, s3.id]);
    const before = (await campaignRow(campaign.id))!;
    const old = before.xiboCampaignId!;
    // Liste à rétablir (layout retiré à la main) pour forcer la réécriture ; la campagne
    // est supprimée juste avant le PUT (avec ses événements, comme Xibo).
    b.mock.state.campaigns.get(old)!.layoutIds = [];
    const setLayouts = b.xibo.setCampaignLayouts.bind(b.xibo);
    vi.spyOn(b.xibo, "setCampaignLayouts").mockImplementationOnce(async (id, wanted) => {
      for (const e of [...b.mock.state.events.values()]) if (e.campaignId === id) b.mock.state.events.delete(e.eventId);
      b.mock.state.campaigns.delete(id);
      return setLayouts(id, wanted);
    });

    const from = mark();
    const j = await resync(campaign.id);
    expect(j.status, j.error ?? "").toBe("succeeded");
    expect(campaignWrites(from)).toEqual([`PUT /api/campaign/${old}`, "POST /api/campaign"]);
    const row = (await campaignRow(campaign.id))!;
    expect(row.xiboCampaignId).not.toBe(old);
    expect(xiboCampaignsOf(campaign.id).map((x) => x.campaignId)).toEqual([row.xiboCampaignId]);
    expect(b.mock.state.campaigns.get(row.xiboCampaignId!)!.layoutIds).toEqual(row.xiboLayoutIds);
    for (const s of [s1, s3]) expect(campaignEventsOn(campaign.id, g(s))).toHaveLength(1);

    const from2 = mark();
    expect((await resync(campaign.id)).status).toBe("succeeded");
    expect(campaignWrites(from2)).toEqual([]);
  });

  it("404 de Xibo sur la réécriture alors que la campagne (sans dossier) existe toujours : échec, aucune création", async () => {
    campaignsWithoutFolder();
    const m1 = await makeMedia("Café", b.ids.A);
    const campaign = await createAndSync([m1.id], [s1.id]);
    const old = (await campaignRow(campaign.id))!.xiboCampaignId!;
    b.mock.state.campaigns.get(old)!.layoutIds = [];
    const body = JSON.stringify({ error: { message: "Not found", code: 404, data: [] } });
    b.mock.control({ type: "http", path: `/api/campaign/${old}`, method: "PUT", status: 404, body, contentType: "application/json" });

    const from = mark();
    expect((await resync(campaign.id)).status).toBe("failed");
    expect(campaignWrites(from)).toEqual([`PUT /api/campaign/${old}`]);
    expect(xiboCampaignsOf(campaign.id).map((x) => x.campaignId)).toEqual([old]);
  });

  it("pause, reprise, 2 synchros, suppression sans dossier : une seule création de campagne Xibo en tout, rien ne reste, l'écran de B jamais touché", async () => {
    campaignsWithoutFolder();
    const m1 = await makeMedia("Café", b.ids.A);
    const mB = await makeMedia("Bière", b.ids.B);
    const from = mark();
    const campaign = await createAndSync([m1.id], [s1.id, s3.id]);
    const cb = await createAndSync([mB.id], [s2.id], b.ctx.b);
    const bRow = (await campaignRow(cb.id))!;
    const bEvents = structuredClone(eventsOnXiboCampaign(bRow.xiboCampaignId!));

    expect((await runService(pauseCampaign(b.ctx.a, campaign.id, { data }))).status).toBe("succeeded");
    for (const s of [s1, s3]) expect(campaignEventsOn(campaign.id, g(s))).toEqual([]);
    expect(xiboCampaignsOf(campaign.id)).toHaveLength(1);
    expect((await runService(resumeCampaign(b.ctx.a, campaign.id, { data, now: NOW }))).status).toBe("succeeded");
    expect((await resync(campaign.id)).status).toBe("succeeded");
    expect((await resync(campaign.id)).status).toBe("succeeded");
    for (const s of [s1, s3]) expect(campaignEventsOn(campaign.id, g(s))).toHaveLength(1);
    // Une création pour A, une pour B.
    expect(campaignCreations(from)).toBe(2);

    expect((await runService(deleteCampaign(b.ctx.a, campaign.id, { data }))).status).toBe("succeeded");
    expect(xiboCampaignsOf(campaign.id)).toEqual([]);
    for (const s of [s1, s3]) expect(campaignEventsOn(campaign.id, g(s))).toEqual([]);
    expect(eventsOnXiboCampaign(bRow.xiboCampaignId!)).toEqual(bEvents);
    expect(b.mock.state.campaigns.has(bRow.xiboCampaignId!)).toBe(true);
  });

  it("campagne enregistrée avant T22 (clé « 12 » sans forme, nom tevee-campagne-<id>-sha(« 12 »)) : reconnue par son numéro sans dossier et retirée après le passage au plein écran", async () => {
    campaignsWithoutFolder();
    const m1 = await makeMedia("Café", b.ids.A);
    const campaign = await createAndSync([m1.id], [s1.id, s3.id]);
    const row = (await campaignRow(campaign.id))!;
    const old = row.xiboCampaignId!;
    // Ancienne forme (T09b) : clé = numéros des médias, signature = sha256 de cette clé.
    const oldKey = String(m1.xiboMediaId);
    const oldName = `${campaignObjectPrefix(campaign.id)}${createHash("sha256").update(oldKey).digest("hex").slice(0, 10)}`;
    b.mock.state.campaigns.get(old)!.name = oldName;
    await b.handle.db.update(campaigns).set({ xiboContentKey: oldKey }).where(eq(campaigns.id, campaign.id));

    const j = await resync(campaign.id);
    expect(j.status, j.error ?? "").toBe("succeeded");
    const now = (await campaignRow(campaign.id))!;
    expect(now.xiboCampaignId).not.toBe(old);
    expect(now.xiboContentKey).toBe(`playlist:${m1.xiboMediaId}`);
    expect(b.mock.state.campaigns.has(old)).toBe(false);
    expect(xiboCampaignsOf(campaign.id).map((x) => x.campaignId)).toEqual([now.xiboCampaignId]);
    for (const s of [s1, s3]) {
      const evs = campaignEventsOn(campaign.id, g(s));
      expect(evs).toHaveLength(1);
      expect(evs[0]!.campaignId).toBe(now.xiboCampaignId);
    }
  });
});
