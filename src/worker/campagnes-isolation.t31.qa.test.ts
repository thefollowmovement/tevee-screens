// QA T31 — cas limites de l'isolation et du ménage des campagnes Xibo, contre le
// Xibo simulé (deux clients : A écrans 1 et 3, B écran 2) :
//   - pannes du simulé (500, délai, coupure, token expiré, 404) pendant la
//     relecture d'un numéro enregistré (`GET /campaign?campaignId=`) ;
//   - Xibo qui ignorerait le filtre `campaignId`, ou renverrait la ligne en double ;
//   - numéro enregistré qui désigne la campagne PROPRE AU LAYOUT d'un écran de B ;
//   - campagne Xibo de A déplacée dans le dossier de B (numéro + nom exacts) ;
//   - `xibo_previous_campaigns` : entrées invalides, accumulation sur plusieurs
//     changements de designs, retour aux anciens designs avec le dossier renvoyé ;
//   - critère 2 rejoué avec une PAUSE puis une suppression (au lieu d'une synchro) ;
//   - parcours A/B complet (numéros croisés actuel ET précédent) : pause, reprise,
//     changement de designs, suppression — B jamais touché ;
//   - préparation d'écran : `displayGroups` d'une forme inattendue.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MockEvent } from "../../mock-xibo/state";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type AccessContext, type DataAccess } from "@/server/auth";
import {
  createCampaign,
  deleteCampaign,
  pauseCampaign,
  resumeCampaign,
  updateCampaign,
  type CampaignFormInput,
} from "@/server/campaigns/service";
import { alerts, campaignXiboEvents, campaigns, jobs, media, screens, type XiboPreviousCampaign } from "@/server/db/schema";
import { assignScreen } from "@/server/screens/assignment";
import { clientFolderName, XIBO_EVENT_TYPE, type XiboClient, type XiboScheduleEvent } from "@/server/xibo";
import { campaignObjectPrefix, contentSignature } from "./jobs/campaign";
import { JOB_HANDLERS } from "./jobs/handlers";
import { EVENTS_WITHOUT_GROUPS, PREPARATION_BLOCKED, PREPARE_SCREEN_ALERT } from "./jobs/prepare-screen";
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
/** Toute écriture (hors GET) dont le chemin finit par ce numéro. */
const writesOn = (from: number, id: number) =>
  since(from)
    .filter((r) => r.method !== "GET" && r.path.endsWith(`/${id}`))
    .map((r) => `${r.method} ${r.path}`);
const warned = (...parts: string[]) => b.logs.some((l) => l.level === "warn" && parts.every((p) => l.message.includes(p)));

const xiboCampaignsOf = (campaignId: string) =>
  [...b.mock.state.campaigns.values()].filter((c) => !c.isLayoutSpecific && (c.name ?? "").startsWith(campaignObjectPrefix(campaignId)));
const eventsOnXiboCampaign = (xiboCampaignId: number) => [...b.mock.state.events.values()].filter((e) => e.campaignId === xiboCampaignId);
/** Événements « campagne » sur un groupe d'écrans qui visent l'une des campagnes Xibo de cette campagne Tevee. */
const campaignEventsOn = (campaignId: string, groupId: number) => {
  const ids = new Set(xiboCampaignsOf(campaignId).map((x) => x.campaignId));
  return [...b.mock.state.events.values()].filter(
    (e) => e.eventTypeId === XIBO_EVENT_TYPE.campaign && e.campaignId !== null && ids.has(e.campaignId) && e.displayGroupIds.includes(groupId),
  );
};

async function runAll(maxRuns = 80) {
  for (let i = 0; i < maxRuns; i++) if (!(await runNextJob(b.deps, JOB_HANDLERS))) return;
}

async function assign(screenId: string, clientId: string, name: string) {
  const { job: j } = await assignScreen(b.ctx.admin, screenId, clientId, name, { data, storageDir: b.deps.config.storageDir });
  await runAll();
  return job(j.id);
}

async function prepare(screenId: string, clientId: string, name: string): Promise<Screen> {
  await b.handle.db.update(screens).set({ clientId: null, restaurantId: null }).where(eq(screens.id, screenId));
  const j = await assign(screenId, clientId, name);
  expect(j.status, j.error ?? "").toBe("succeeded");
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

/** Xibo qui ne renverrait jamais `folderId` sur GET /campaign. */
function campaignsWithoutFolder() {
  const listCampaigns = b.xibo.listCampaigns.bind(b.xibo);
  vi.spyOn(b.xibo, "listCampaigns").mockImplementation(async (f) => (await listCampaigns(f)).map((x) => without(x, "folderId")));
}

/** Remplace la lecture du planning par le worker (réponse de Xibo modifiée). */
function rewriteSchedule(change: (events: XiboScheduleEvent[]) => unknown[]) {
  const listEvents = b.xibo.listScheduleEvents.bind(b.xibo);
  vi.spyOn(b.xibo, "listScheduleEvents").mockImplementation(
    async (f: Parameters<XiboClient["listScheduleEvents"]>[0]) => change(await listEvents(f)) as XiboScheduleEvent[],
  );
}

/** Requêtes GET /api/campaign avec le paramètre `campaignId` (relecture par numéro). */
const lookupsById = (from: number) =>
  since(from).filter((r) => r.method === "GET" && r.path === "/api/campaign" && r.queryParams.includes("campaignId"));

let s1: Screen;
let s3: Screen;
let s2: Screen;
beforeEach(async () => {
  s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
  s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
  s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir B");
});
const g = (s: Screen) => s.xiboDisplayGroupId!;

/** La base de A porte le numéro de la campagne Xibo de B, et inversement. */
async function crossed() {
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
  return { ca, cb, ra, rb, mA, mB, bCampaign, bEvents };
}

/**
 * Après suppression de la campagne Tevee : plus rien d'elle dans Xibo, sauf — si
 * Xibo ne renvoie pas `folderId` — sa campagne Xibo d'origine dont le test a
 * EFFACÉ le numéro de la base (limite (b) connue depuis T30a : une campagne Xibo
 * à nous dont le numéro n'est plus en base n'est jamais retirée). Celle-là ne doit
 * porter aucun passage.
 */
function expectOnlyForgottenLeft(campaignId: string, forgotten: number, noFolder: boolean) {
  const left = xiboCampaignsOf(campaignId).map((x) => x.campaignId);
  expect(left).toEqual(noFolder ? [forgotten] : []);
  expect(eventsOnXiboCampaign(forgotten)).toEqual([]);
}

// =====================================================================================

describe("QA T31 — pannes du simulé pendant la relecture d'un numéro enregistré (numéros croisés A/B)", () => {
  it.each<[string, Record<string, unknown>]>([
    ["erreur 500", { status: 500 }],
    ["délai plus long que le délai d'attente du client", { delayMs: 1500 }],
    ["connexion coupée", { network: true }],
  ])("pause de A, %s sur la relecture : la tâche réessaie puis réussit ; B jamais touché", async (_t, fault) => {
    const { ca, rb, bCampaign, bEvents } = await crossed();
    // 1re GET /campaign du passage : liste par préfixe ; 2e : relecture du numéro rb.
    b.mock.control({ type: "http", path: "/api/campaign", method: "GET", skip: 1, times: 1, ...fault });
    const from = mark();
    const { job: j } = await pauseCampaign(b.ctx.a, ca.id, { data });
    expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
    const first = await job(j.id);
    expect(first.status).toBe("pending");
    expect(lookupsById(from).length).toBeGreaterThanOrEqual(1);
    await runAll();
    const done = await job(j.id);
    expect(done.status, done.error ?? "").toBe("succeeded");
    expect(done.attempts).toBe(1);
    expect(b.mock.state.campaigns.get(rb)).toEqual(bCampaign);
    expect(eventsOnXiboCampaign(rb)).toEqual(bEvents);
    expect(writesOn(from, rb)).toEqual([]);
    expect(campaignEventsOn(ca.id, g(s1))).toEqual([]);
  });

  it("suppression de A, token expiré juste avant : nouveau token, la tâche réussit ; B jamais touché", async () => {
    const { ca, cb, rb, bCampaign, bEvents } = await crossed();
    b.mock.control({ type: "expireTokens" });
    const from = mark();
    const j = await runService(deleteCampaign(b.ctx.a, ca.id, { data }));
    expect(j.status, j.error ?? "").toBe("succeeded");
    expect(await campaignRow(ca.id)).toBeUndefined();
    expect(b.mock.state.campaigns.get(rb)).toEqual(bCampaign);
    expect(eventsOnXiboCampaign(rb)).toEqual(bEvents);
    expect(writesOn(from, rb)).toEqual([]);
    expect(xiboCampaignsOf(ca.id)).toEqual([]);
    expect((await campaignRow(cb.id))!.status).toBe("active");
  });

  it("suppression de A, 404 avec le corps d'erreur de Xibo sur la relecture : jamais de suppression sur le numéro, pas de boucle", async () => {
    const { ca, rb, bCampaign, bEvents } = await crossed();
    // La relecture du numéro rb (2e GET /campaign du passage) répond 404 avec le corps de Xibo.
    b.mock.control({ type: "http", path: "/api/campaign", method: "GET", skip: 1, times: 1, status: 404 });
    const from = mark();
    const { job: j } = await deleteCampaign(b.ctx.a, ca.id, { data });
    await runAll(20);
    const done = await job(j.id);
    expect(lookupsById(from).length).toBeGreaterThanOrEqual(1);
    // Réussite ou échec propre (404 définitif), jamais une tâche qui tourne en rond.
    expect(["succeeded", "failed"]).toContain(done.status);
    expect(done.attempts).toBeLessThan(b.deps.config.jobMaxAttempts + 1);
    expect(b.mock.state.campaigns.get(rb)).toEqual(bCampaign);
    expect(eventsOnXiboCampaign(rb)).toEqual(bEvents);
    expect(writesOn(from, rb)).toEqual([]);
  });
});

// =====================================================================================

describe("QA T31 — réponses inattendues de GET /campaign?campaignId=", () => {
  /** Xibo qui ignorerait le filtre `campaignId` (renvoie toutes les campagnes, filtrées seulement par nom). */
  function campaignIdFilterIgnored(noFolder = false) {
    const listCampaigns = b.xibo.listCampaigns.bind(b.xibo);
    vi.spyOn(b.xibo, "listCampaigns").mockImplementation(async (f) => {
      const rest = { ...f };
      delete rest.campaignId;
      return (await listCampaigns(rest)).map((x) => (noFolder ? without(x, "folderId") : x));
    });
  }

  it.each([
    ["dossier renvoyé", false],
    ["sans dossier", true],
  ])("filtre campaignId ignoré (%s) : pause puis suppression de A ne touchent jamais la campagne Xibo de B", async (_t, noFolder) => {
    const { ca, rb, bCampaign, bEvents } = await crossed();
    campaignIdFilterIgnored(noFolder);
    const from = mark();
    expect((await runService(pauseCampaign(b.ctx.a, ca.id, { data }))).status).toBe("succeeded");
    expect((await runService(deleteCampaign(b.ctx.a, ca.id, { data }))).status).toBe("succeeded");
    expect(b.mock.state.campaigns.get(rb)).toEqual(bCampaign);
    expect(eventsOnXiboCampaign(rb)).toEqual(bEvents);
    expect(writesOn(from, rb)).toEqual([]);
    expect(warned(`campagne Xibo n° ${rb} enregistrée en base`, "pas à nous")).toBe(true);
  });

  it("filtre campaignId ignoré, notre campagne absente de la recherche par nom (sans dossier) : retrouvée par son numéro et retirée", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const campaign = await createAndSync([m1.id], [s1.id]);
    const own = (await campaignRow(campaign.id))!.xiboCampaignId!;
    const listCampaigns = b.xibo.listCampaigns.bind(b.xibo);
    vi.spyOn(b.xibo, "listCampaigns").mockImplementation(async (f) => {
      if (f?.name !== undefined) return [];
      const rest = { ...f };
      delete rest.campaignId;
      return (await listCampaigns(rest)).map((x) => without(x, "folderId"));
    });
    const j = await runService(deleteCampaign(b.ctx.a, campaign.id, { data }));
    expect(j.status, j.error ?? "").toBe("succeeded");
    expect(b.mock.state.campaigns.has(own)).toBe(false);
    expect(eventsOnXiboCampaign(own)).toEqual([]);
  });

  it("relecture qui renvoie la ligne en double (l'une à nous, l'autre dans le dossier de B) : jamais touchée", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const campaign = await createAndSync([m1.id], [s1.id]);
    const own = (await campaignRow(campaign.id))!.xiboCampaignId!;
    const ownBefore = structuredClone(b.mock.state.campaigns.get(own)!);
    const listCampaigns = b.xibo.listCampaigns.bind(b.xibo);
    vi.spyOn(b.xibo, "listCampaigns").mockImplementation(async (f) => {
      if (f?.name !== undefined) return [];
      const rows = await listCampaigns(f);
      return f?.campaignId !== undefined ? [...rows, ...rows.map((x) => ({ ...x, folderId: folderOf(b.ids.B).id }))] : rows;
    });
    const from = mark();
    const j = await runService(deleteCampaign(b.ctx.a, campaign.id, { data }));
    expect(j.status, j.error ?? "").toBe("succeeded");
    expect(b.mock.state.campaigns.get(own)).toBeDefined();
    expect(b.mock.state.campaigns.get(own)!.name).toBe(ownBefore.name);
    expect(writesOn(from, own)).toEqual([]);
  });
});

// =====================================================================================

describe("QA T31 — numéro enregistré qui désigne une campagne propre au layout d'un écran", () => {
  it.each([
    ["dossier renvoyé", false],
    ["sans dossier", true],
  ])("numéro de la campagne du layout « toujours » de l'écran de B (%s) : pause, reprise et suppression de A ne touchent ni cette campagne ni l'événement « toujours » de B", async (_t, noFolder) => {
    if (noFolder) campaignsWithoutFolder();
    const mA = await makeMedia("Café", b.ids.A);
    const ca = await createAndSync([mA.id], [s1.id]);
    const ra = (await campaignRow(ca.id))!.xiboCampaignId!;
    const alwaysB = [...b.mock.state.events.values()].find(
      (e) => e.eventTypeId === XIBO_EVENT_TYPE.layout && e.displayGroupIds.length === 1 && e.displayGroupIds[0] === g(s2),
    )!;
    expect(alwaysB).toBeDefined();
    const layoutCampaign = alwaysB.campaignId!;
    expect(b.mock.state.campaigns.get(layoutCampaign)!.isLayoutSpecific).toBe(1);
    await b.handle.db.update(campaigns).set({ xiboCampaignId: layoutCampaign }).where(eq(campaigns.id, ca.id));
    const campaignBefore = structuredClone(b.mock.state.campaigns.get(layoutCampaign)!);
    const eventsBefore = structuredClone(eventsOnXiboCampaign(layoutCampaign));

    const from = mark();
    expect((await runService(pauseCampaign(b.ctx.a, ca.id, { data }))).status).toBe("succeeded");
    expect(eventsOnXiboCampaign(layoutCampaign)).toEqual(eventsBefore);
    const resumed = await runService(resumeCampaign(b.ctx.a, ca.id, { data, now: NOW }));
    expect(resumed.status, resumed.error ?? "").toBe("succeeded");
    expect((await campaignRow(ca.id))!.xiboCampaignId).not.toBe(layoutCampaign);
    expect(campaignEventsOn(ca.id, g(s1))).toHaveLength(1);
    const deleted = await runService(deleteCampaign(b.ctx.a, ca.id, { data }));
    expect(deleted.status, deleted.error ?? "").toBe("succeeded");

    expect(b.mock.state.campaigns.get(layoutCampaign)).toEqual(campaignBefore);
    expect(eventsOnXiboCampaign(layoutCampaign)).toEqual(eventsBefore);
    expect(b.mock.state.events.get(alwaysB.eventId)).toEqual(alwaysB);
    expect(writesOn(from, layoutCampaign)).toEqual([]);
    expectOnlyForgottenLeft(ca.id, ra, noFolder);
  });
});

// =====================================================================================

describe("QA T31 — dossier renvoyé : notre ancienne campagne Xibo déplacée dans le dossier de B (numéro + nom exacts)", () => {
  it("synchro : une neuve est créée chez A ; celle du dossier de B n'est jamais réécrite ni supprimée, même à la suppression de A", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const campaign = await createAndSync([m1.id], [s1.id]);
    const moved = (await campaignRow(campaign.id))!.xiboCampaignId!;
    b.mock.state.campaigns.get(moved)!.folderId = folderOf(b.ids.B).id;
    const from = mark();

    const j = await resync(campaign.id);
    expect(j.status, j.error ?? "").toBe("succeeded");
    const fresh = (await campaignRow(campaign.id))!.xiboCampaignId!;
    expect(fresh).not.toBe(moved);
    expect(b.mock.state.campaigns.get(fresh)!.folderId).toBe(folderOf(b.ids.A).id);
    expect(campaignEventsOn(campaign.id, g(s1)).map((e) => e.campaignId)).toEqual([fresh]);
    // Pas une campagne précédente de A : jamais notée en base.
    expect((await campaignRow(campaign.id))!.xiboPreviousCampaigns).toEqual([]);

    const deleted = await runService(deleteCampaign(b.ctx.a, campaign.id, { data }));
    expect(deleted.status, deleted.error ?? "").toBe("succeeded");
    expect(b.mock.state.campaigns.has(moved)).toBe(true);
    expect(b.mock.state.campaigns.has(fresh)).toBe(false);
    expect(since(from).filter((r) => r.method === "DELETE" && r.path === `/api/campaign/${moved}`)).toEqual([]);
    expect(since(from).filter((r) => r.method === "PUT" && r.path === `/api/campaign/${moved}`)).toEqual([]);
  });
});

// =====================================================================================

describe("QA T31 — xibo_previous_campaigns : contenus inattendus en base", () => {
  const invalidEntryCase = async (entry: (rb: number, caId: string) => unknown) => {
    const { ca, cb, rb, bCampaign, bEvents } = await crossed();
    const invalid = [entry(rb, ca.id)] as unknown as XiboPreviousCampaign[];
    await b.handle.db.update(campaigns).set({ xiboPreviousCampaigns: invalid }).where(eq(campaigns.id, ca.id));
    const from = mark();
    const logs = () => b.logs.filter((l) => l.level !== "info").map((l) => l.message).join("\n");
    const paused = await runService(pauseCampaign(b.ctx.a, ca.id, { data }));
    expect(paused.status, logs()).toBe("succeeded");
    const deleted = await runService(deleteCampaign(b.ctx.a, ca.id, { data }));
    expect(deleted.status, logs()).toBe("succeeded");
    expect(b.mock.state.campaigns.get(rb)).toEqual(bCampaign);
    expect(eventsOnXiboCampaign(rb)).toEqual(bEvents);
    expect(writesOn(from, rb)).toEqual([]);
    expect((await campaignRow(cb.id))!.xiboCampaignId).not.toBeNull();
  };

  it.each<[string, (rb: number, caId: string) => unknown]>([
    ["numéro en texte", (rb, caId) => ({ xiboCampaignId: String(rb), name: `${campaignObjectPrefix(caId)}x` })],
    ["numéro négatif", () => ({ xiboCampaignId: -3, name: "x" })],
    ["numéro 0", () => ({ xiboCampaignId: 0, name: "x" })],
    ["numéro de B, nom inconnu", (rb) => ({ xiboCampaignId: rb, name: null })],
    ["entrée texte", () => "706"],
  ])("entrée invalide (%s) : pause et suppression réussissent, rien d'autre n'est touché", async (_t, entry) => {
    await invalidEntryCase(entry);
  });

  // DÉFAUT (non bloquant : inatteignable par l'application). `xibo_previous_campaigns`
  // n'est écrit que par le worker, avec des numéros déjà lus par `readXiboId` (colonne
  // `xibo_campaign_id` entière) ; seule une modification à la main de la base peut y
  // mettre une entrée `null` ou un numéro décimal. Les entrées ne sont pas relues
  // défensivement : `null` → TypeError (« Cannot read properties of null ») à chaque
  // passage, 1.5 → `GET /campaign?campaignId=1.5` refusé par Xibo (400) → tâche en
  // échec définitif. Dans les deux cas la pause et la suppression de CETTE campagne
  // échouent (rien chez B n'est touché). Piste : lire les entrées avec `readXiboId`
  // et ignorer celles qui sont illisibles.
  it.fails.each<[string, (rb: number, caId: string) => unknown]>([
    ["numéro décimal", () => ({ xiboCampaignId: 1.5, name: "x" })],
    ["entrée null", () => null],
  ])("entrée invalide (%s) : pause et suppression réussissent, rien d'autre n'est touché", async (_t, entry) => {
    await invalidEntryCase(entry);
  });

  it("entrée la campagne Xibo ACTUELLE en double dans les précédentes : la synchro la garde (jamais supprimée), la liste est vidée", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const campaign = await createAndSync([m1.id], [s1.id]);
    const row = (await campaignRow(campaign.id))!;
    const current = row.xiboCampaignId!;
    const name = b.mock.state.campaigns.get(current)!.name!;
    await b.handle.db
      .update(campaigns)
      .set({ xiboPreviousCampaigns: [{ xiboCampaignId: current, name }] })
      .where(eq(campaigns.id, campaign.id));
    const j = await resync(campaign.id);
    expect(j.status, j.error ?? "").toBe("succeeded");
    expect(b.mock.state.campaigns.has(current)).toBe(true);
    expect((await campaignRow(campaign.id))!.xiboCampaignId).toBe(current);
    expect((await campaignRow(campaign.id))!.xiboPreviousCampaigns).toEqual([]);
    expect(campaignEventsOn(campaign.id, g(s1))).toHaveLength(1);
  });
});

// =====================================================================================

describe("QA T31 — xibo_previous_campaigns : changements de designs successifs", () => {
  it("trois contenus de suite, ménage en panne à chaque fois : la liste s'allonge sans doublon, puis tout est retiré et la liste vidée (sans dossier)", async () => {
    campaignsWithoutFolder();
    const m1 = await makeMedia("Café", b.ids.A);
    const m2 = await makeMedia("Thé", b.ids.A);
    const m3 = await makeMedia("Jus", b.ids.A);
    const campaign = await createAndSync([m1.id], [s1.id, s3.id]);
    const x1 = (await campaignRow(campaign.id))!.xiboCampaignId!;
    const name = (ids: number[]) => `${campaignObjectPrefix(campaign.id)}${contentSignature(ids)}`;

    // Contenu 2 : suppression de x1 en panne (ménage).
    b.mock.control({ type: "http", path: `/api/campaign/${x1}`, method: "DELETE", status: 500, times: 1 });
    const { job: j2 } = await updateCampaign(b.ctx.a, campaign.id, form([m2.id], [s1.id, s3.id]), { data, now: NOW });
    expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
    expect((await job(j2.id)).status).toBe("pending");
    const x2 = (await campaignRow(campaign.id))!.xiboCampaignId!;
    expect((await campaignRow(campaign.id))!.xiboPreviousCampaigns).toEqual([{ xiboCampaignId: x1, name: name([m1.xiboMediaId!]) }]);

    // Contenu 3 avant le nouvel essai ; suppression de x2 en panne à son tour (x1 retirée avant elle).
    await updateCampaign(b.ctx.a, campaign.id, form([m3.id], [s1.id, s3.id]), { data, now: NOW });
    b.mock.control({ type: "http", path: `/api/campaign/${x2}`, method: "DELETE", status: 500, times: 1 });
    expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
    const mid = (await campaignRow(campaign.id))!;
    const x3 = mid.xiboCampaignId!;
    expect(new Set([x1, x2, x3]).size).toBe(3);
    const prev = mid.xiboPreviousCampaigns;
    // x2 doit y être (son nom exact) ; jamais de doublon.
    expect(prev).toContainEqual({ xiboCampaignId: x2, name: name([m2.xiboMediaId!]) });
    expect(new Set(prev.map((p) => p.xiboCampaignId)).size).toBe(prev.length);

    await runAll();
    expect((await job(j2.id)).status).toBe("succeeded");
    expect(b.mock.state.campaigns.has(x1)).toBe(false);
    expect(b.mock.state.campaigns.has(x2)).toBe(false);
    expect(xiboCampaignsOf(campaign.id).map((x) => x.campaignId)).toEqual([x3]);
    expect((await campaignRow(campaign.id))!.xiboPreviousCampaigns).toEqual([]);
    for (const s of [s1, s3]) expect(campaignEventsOn(campaign.id, g(s)).map((e) => e.campaignId)).toEqual([x3]);
  });

  it("dossier renvoyé : retour aux anciens designs avant le ménage → l'ancienne reprise (aucune neuve), sort de la liste ; l'intermédiaire est retirée", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const m2 = await makeMedia("Thé", b.ids.A);
    const campaign = await createAndSync([m1.id], [s1.id]);
    const old = (await campaignRow(campaign.id))!.xiboCampaignId!;
    b.mock.control({ type: "http", path: `/api/campaign/${old}`, method: "DELETE", status: 500, times: 1 });
    const { job: j } = await updateCampaign(b.ctx.a, campaign.id, form([m2.id], [s1.id]), { data, now: NOW });
    expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
    const mid = (await campaignRow(campaign.id))!.xiboCampaignId!;
    await updateCampaign(b.ctx.a, campaign.id, form([m1.id], [s1.id]), { data, now: NOW });
    const from = mark();
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    expect(since(from).filter((r) => r.method === "POST" && r.path === "/api/campaign")).toEqual([]);
    const row = (await campaignRow(campaign.id))!;
    expect(row.xiboCampaignId).toBe(old);
    expect(row.xiboPreviousCampaigns).toEqual([]);
    expect(b.mock.state.campaigns.has(mid)).toBe(false);
    expect(campaignEventsOn(campaign.id, g(s1)).map((e) => e.campaignId)).toEqual([old]);
  });
});

// =====================================================================================

describe("QA T31 — critère 2 rejoué avec une pause puis une suppression (Xibo sans folderId)", () => {
  it("événement perdu sur l'ancienne campagne Xibo + designs changés + 2e panne, puis PAUSE : plus aucun passage ; puis suppression : plus rien dans Xibo", async () => {
    campaignsWithoutFolder();
    const m1 = await makeMedia("Café", b.ids.A);
    const m2 = await makeMedia("Thé", b.ids.A);
    const campaign = await createAndSync([m1.id], [s1.id]);
    const r = (await campaignRow(campaign.id))!.xiboCampaignId!;

    b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 500, afterHandler: true, times: 1 });
    const { job: j } = await updateCampaign(b.ctx.a, campaign.id, form([m1.id], [s1.id, s3.id]), { data, now: NOW });
    expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
    expect((await job(j.id)).status).toBe("pending");
    const lost = eventsOnXiboCampaign(r).filter((e) => e.displayGroupIds.includes(g(s3)));
    expect(lost).toHaveLength(1);

    await updateCampaign(b.ctx.a, campaign.id, form([m2.id], [s1.id, s3.id]), { data, now: NOW });
    b.mock.control({ type: "http", path: "/api/schedule/*", method: "PUT", status: 500, times: 1 });
    expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
    const mid = (await campaignRow(campaign.id))!;
    expect(mid.xiboCampaignId).not.toBe(r);
    expect(mid.xiboPreviousCampaigns.map((p) => p.xiboCampaignId)).toEqual([r]);

    // Le commerçant met en pause avant le nouvel essai.
    const paused = await runService(pauseCampaign(b.ctx.a, campaign.id, { data }));
    expect(paused.status, paused.error ?? "").toBe("succeeded");
    expect(b.mock.state.events.has(lost[0]!.eventId)).toBe(false);
    for (const s of [s1, s3]) expect(campaignEventsOn(campaign.id, g(s))).toEqual([]);
    expect(await b.handle.db.select().from(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, campaign.id))).toEqual([]);

    const deleted = await runService(deleteCampaign(b.ctx.a, campaign.id, { data }));
    expect(deleted.status, deleted.error ?? "").toBe("succeeded");
    expect(xiboCampaignsOf(campaign.id)).toEqual([]);
    expect(await campaignRow(campaign.id)).toBeUndefined();
  });
});

// =====================================================================================

describe("QA T31 — parcours A/B de bout en bout, numéros croisés (actuel ET précédent)", () => {
  it.each([
    ["dossier renvoyé", false],
    ["sans dossier", true],
  ])("%s : pause, reprise, changement de designs, suppression de A — B garde exactement son passage et sa campagne Xibo", async (_t, noFolder) => {
    const { ca, cb, ra, rb, bCampaign, bEvents } = await crossed();
    const mA2 = await makeMedia("Thé", b.ids.A);
    // Précédente de A notée au numéro de B, avec le nom exact attendu chez A (pire cas).
    await b.handle.db
      .update(campaigns)
      .set({ xiboPreviousCampaigns: [{ xiboCampaignId: rb, name: b.mock.state.campaigns.get(rb)!.name!.replace(campaignObjectPrefix(cb.id), campaignObjectPrefix(ca.id)) }] })
      .where(eq(campaigns.id, ca.id));
    if (noFolder) campaignsWithoutFolder();
    const from = mark();
    const checkB = () => {
      expect(b.mock.state.campaigns.get(rb)).toEqual(bCampaign);
      expect(eventsOnXiboCampaign(rb)).toEqual(bEvents);
      expect(campaignEventsOn(cb.id, g(s2))).toHaveLength(1);
    };

    const paused = await runService(pauseCampaign(b.ctx.a, ca.id, { data }));
    expect(paused.status, paused.error ?? "").toBe("succeeded");
    checkB();
    expect(campaignEventsOn(ca.id, g(s1))).toEqual([]);

    const resumed = await runService(resumeCampaign(b.ctx.a, ca.id, { data, now: NOW }));
    expect(resumed.status, resumed.error ?? "").toBe("succeeded");
    checkB();
    expect(campaignEventsOn(ca.id, g(s1))).toHaveLength(1);

    const changed = await runService(updateCampaign(b.ctx.a, ca.id, form([mA2.id], [s1.id, s3.id]), { data, now: NOW }));
    expect(changed.status, changed.error ?? "").toBe("succeeded");
    checkB();
    for (const s of [s1, s3]) expect(campaignEventsOn(ca.id, g(s))).toHaveLength(1);
    expect(xiboCampaignsOf(ca.id).filter((x) => x.campaignId !== ra)).toHaveLength(1);

    const deleted = await runService(deleteCampaign(b.ctx.a, ca.id, { data }));
    expect(deleted.status, deleted.error ?? "").toBe("succeeded");
    checkB();
    expectOnlyForgottenLeft(ca.id, ra, noFolder);
    expect(writesOn(from, rb)).toEqual([]);
    // Événement de B jamais supprimé ni réécrit.
    for (const e of bEvents) expect(writesOn(from, e.eventId).filter((w) => w.includes("/schedule"))).toEqual([]);
  });

  // DÉFAUT HORS PÉRIMÈTRE DE T31 (même famille : base restaurée, Xibo réinstallé),
  // présent depuis T09b. T31 vérifie les NUMÉROS DE CAMPAGNES Xibo enregistrés,
  // mais pas les NUMÉROS D'ÉVÉNEMENTS enregistrés (`campaign_xibo_events`) :
  // `removeEvents` (pause, suppression, écran retiré) supprime chaque événement
  // enregistré sans vérifier qu'il vise l'une de nos campagnes Xibo, et `syncEvents`
  // le réécrit (`PUT /schedule/{id}`) vers notre campagne et notre écran. Si la base
  // de A porte le numéro de l'événement de B, la pause de A supprime le passage de B.
  // Piste (nouveau ticket) : relire l'événement (`GET /schedule`, refiltré par
  // `eventId`, campagne et groupe d'écrans du client) avant de le supprimer ou de le
  // réécrire ; sinon l'oublier sans y toucher.
  it.fails("numéros d'ÉVÉNEMENTS croisés : la pause de A ne supprime pas le passage de B", async () => {
    const mA = await makeMedia("Café", b.ids.A);
    const mB = await makeMedia("Bière", b.ids.B);
    const ca = await createAndSync([mA.id], [s1.id]);
    const cb = await createAndSync([mB.id], [s2.id], b.ctx.b);
    const [ea] = await b.handle.db.select().from(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, ca.id));
    const [eb] = await b.handle.db.select().from(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, cb.id));
    // Échange des numéros (contrainte d'unicité respectée).
    await b.handle.db.update(campaignXiboEvents).set({ xiboEventId: -1 }).where(eq(campaignXiboEvents.id, ea!.id));
    await b.handle.db.update(campaignXiboEvents).set({ xiboEventId: ea!.xiboEventId }).where(eq(campaignXiboEvents.id, eb!.id));
    await b.handle.db.update(campaignXiboEvents).set({ xiboEventId: eb!.xiboEventId }).where(eq(campaignXiboEvents.id, ea!.id));
    const bEvent = structuredClone(b.mock.state.events.get(eb!.xiboEventId)!);
    expect((await runService(pauseCampaign(b.ctx.a, ca.id, { data }))).status).toBe("succeeded");
    expect(b.mock.state.events.get(eb!.xiboEventId)).toEqual(bEvent);
  });

  it("le client B ne peut ni mettre en pause ni supprimer la campagne de A (garde)", async () => {
    const { ca } = await crossed();
    await expect(pauseCampaign(b.ctx.b, ca.id, { data })).rejects.toThrow();
    await expect(deleteCampaign(b.ctx.b, ca.id, { data })).rejects.toThrow();
    expect((await campaignRow(ca.id))!.status).toBe("active");
    expect((await campaignRow(ca.id))!.deletingAt).toBeNull();
  });
});

// =====================================================================================

describe("QA T31 — préparation d'écran : displayGroups d'une forme inattendue", () => {
  const alwaysOf = (s: Screen) =>
    [...b.mock.state.events.values()].find(
      (e) => e.eventTypeId === XIBO_EVENT_TYPE.layout && e.displayGroupIds.length === 1 && e.displayGroupIds[0] === g(s),
    )!;

  it.each<[string, unknown]>([
    ["texte", "12"],
    ["objet", { displayGroupId: 12 }],
    ["liste vide", []],
    ["liste de nombres", [12]],
    ["entrée undefined", [undefined]],
    ["entrée tableau", [[1]]],
  ])("événement étranger avec displayGroups %s : préparation bloquée avec alerte, rien supprimé", async (_t, groups) => {
    const foreign = addMockEvent({ displayGroupIds: [g(s1)], campaignId: 9999, isPriority: 1, dayPartId: 1 });
    rewriteSchedule((events) => events.map((e) => (e.eventId === foreign.eventId ? { ...e, displayGroups: groups } : e)));
    const before = [...b.mock.state.events.values()].map((e) => structuredClone(e));
    const j = await assign(b.ids.screen1, b.ids.A, "Vitrine");
    expect(j.status).toBe("failed");
    expect(j.error).toBe(PREPARATION_BLOCKED);
    expect([...b.mock.state.events.values()]).toEqual(before);
    const found = await b.handle.db.select().from(alerts).where(eq(alerts.type, PREPARE_SCREEN_ALERT));
    expect(found).toHaveLength(1);
    expect(found[0]!.message).toContain(EVENTS_WITHOUT_GROUPS);
  });

  it("l'événement « toujours » de l'écran lui-même avec une entrée null en plus : préparation bloquée, pas d'erreur de programme, rien supprimé", async () => {
    const always = alwaysOf(s1);
    rewriteSchedule((events) =>
      events.map((e) => (e.eventId === always.eventId ? { ...e, displayGroups: [{ displayGroupId: g(s1) }, null] } : e)),
    );
    const before = [...b.mock.state.events.values()].map((e) => structuredClone(e));
    const j = await assign(b.ids.screen1, b.ids.A, "Vitrine");
    expect(j.status).toBe("failed");
    expect(j.error).toBe(PREPARATION_BLOCKED);
    expect([...b.mock.state.events.values()]).toEqual(before);
    expect(b.logs.some((l) => /TypeError|Cannot read/.test(l.message))).toBe(false);
  });

  it("campagne : displayGroups d'une forme inattendue sur un événement non enregistré de notre campagne Xibo → retiré à la pause, collectNow seulement sur les groupes lisibles du client", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const campaign = await createAndSync([m1.id], [s1.id]);
    const xc = (await campaignRow(campaign.id))!.xiboCampaignId!;
    const orphan = addMockEvent({ displayGroupIds: [g(s3)], campaignId: xc });
    rewriteSchedule((events) =>
      events.map((e) => (e.eventId === orphan.eventId ? { ...e, displayGroups: "n'importe quoi" } : e)),
    );
    const from = mark();
    const j = await runService(pauseCampaign(b.ctx.a, campaign.id, { data }));
    expect(j.status, j.error ?? "").toBe("succeeded");
    expect(b.mock.state.events.has(orphan.eventId)).toBe(false);
    // collectNow jamais sur un groupe de B.
    expect(since(from).filter((r) => r.path.includes(`/displaygroup/${g(s2)}/action`))).toEqual([]);
  });
});

/** Événement ajouté directement dans le Xibo simulé. */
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
