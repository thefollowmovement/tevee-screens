// T31 — isolation et ménage des campagnes Xibo, contre le Xibo simulé, deux
// clients (A : écrans 1 et 3 ; B : écran 2) :
//   (1) un numéro de campagne Xibo enregistré en base n'est jamais pris tel
//       quel : pause, suppression et synchro ne touchent une campagne Xibo que
//       si elle est à nous (dossier du client, ou à défaut numéro enregistré +
//       nom exact) — numéros croisés entre clients AVEC le dossier renvoyé,
//       numéro d'une autre campagne du même client, numéro introuvable, et
//       campagne absente de la recherche par nom (relue par son numéro) ;
//   (2) campagnes Xibo précédentes gardées en base jusqu'au ménage ;
//   (3) préparation d'écran : événement « toujours » reconnu avec des valeurs
//       lues strictement ; entrée `null` dans `displayGroups` ;
//   (4) journal du worker : « pas à nous, ignorée » pour une ligne sans dossier.
// Aucune heure murale en jeu (le ticket ne touche pas au calcul des dates).
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MockEvent } from "../../mock-xibo/state";
import { ALWAYS_DAYPART_ID, nextId } from "../../mock-xibo/state";
import { createDataAccess, type AccessContext, type DataAccess } from "@/server/auth";
import {
  createCampaign,
  deleteCampaign,
  duplicateCampaign,
  pauseCampaign,
  updateCampaign,
  type CampaignFormInput,
} from "@/server/campaigns/service";
import { alerts, campaigns, jobs, media, screens, type XiboPreviousCampaign } from "@/server/db/schema";
import { assignScreen } from "@/server/screens/assignment";
import {
  clientFolderName,
  isXiboOne,
  isXiboZero,
  readDisplayGroupId,
  XIBO_EVENT_TYPE,
  type XiboClient,
  type XiboScheduleEvent,
} from "@/server/xibo";
import { campaignObjectPrefix, contentSignature, readPreviousCampaigns } from "./jobs/campaign";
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
const campaignWrites = (from: number) =>
  since(from).filter((r) => r.method !== "GET" && /^\/api\/campaign(\/|$)/.test(r.path)).map((r) => `${r.method} ${r.path}`);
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

describe("T31 (1) — numéros de campagnes Xibo croisés entre deux clients, dossier RENVOYÉ par Xibo", () => {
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
    return { ca, cb, ra, rb, bCampaign, bEvents };
  }
  const touches = (from: number, id: number) => since(from).filter((r) => r.method !== "GET" && r.path.includes(`/${id}`));

  it("pause de A : en un seul passage, le passage de B et sa campagne Xibo restent ; ceux de A sont retirés ; ligne au journal", async () => {
    const { ca, ra, rb, bCampaign, bEvents } = await crossed();
    const from = mark();
    const j = await runService(pauseCampaign(b.ctx.a, ca.id, { data }));
    expect(j.status, j.error ?? "").toBe("succeeded");
    expect(j.attempts).toBe(0); // aucun échec : réussie au 1er passage
    expect(eventsOnXiboCampaign(rb)).toEqual(bEvents);
    expect(b.mock.state.campaigns.get(rb)).toEqual(bCampaign);
    expect(touches(from, rb)).toEqual([]);
    expect(eventsOnXiboCampaign(ra).filter((e) => e.displayGroupIds.includes(g(s1)))).toEqual([]);
    expect(warned(`campagne Xibo n° ${rb} enregistrée en base`, "pas à nous", "jamais touchée")).toBe(true);
  });

  it("suppression de A : la campagne Xibo de B et son passage restent ; celle de A (dans son dossier) est retirée ; la ligne de A est supprimée", async () => {
    const { ca, cb, rb, bCampaign, bEvents } = await crossed();
    const from = mark();
    const j = await runService(deleteCampaign(b.ctx.a, ca.id, { data }));
    expect(j.status, j.error ?? "").toBe("succeeded");
    expect(j.attempts).toBe(0); // aucun échec : réussie au 1er passage
    expect(await campaignRow(ca.id)).toBeUndefined();
    expect(b.mock.state.campaigns.get(rb)).toEqual(bCampaign);
    expect(eventsOnXiboCampaign(rb)).toEqual(bEvents);
    expect(touches(from, rb)).toEqual([]);
    expect(xiboCampaignsOf(ca.id)).toEqual([]);
    expect(xiboCampaignsOf(cb.id).map((x) => x.campaignId)).toEqual([rb]);
  });

  it("synchro de A puis de B : chacun ne réécrit que la sienne, l'autre jamais touchée ; chacun garde un passage sur son écran", async () => {
    const { ca, cb, ra, rb } = await crossed();
    const from = mark();
    expect((await resync(ca.id)).status).toBe("succeeded");
    expect(touches(from, rb)).toEqual([]);
    const from2 = mark();
    expect((await resync(cb.id, b.ids.B)).status).toBe("succeeded");
    expect(touches(from2, ra)).toEqual([]);
    expect(eventsOnXiboCampaign(rb).map((e) => e.displayGroupIds)).toEqual([[g(s2)]]);
    expect(eventsOnXiboCampaign(ra).map((e) => e.displayGroupIds)).toEqual([[g(s1)]]);
    expect((await campaignRow(ca.id))!.xiboCampaignId).toBe(ra);
    expect((await campaignRow(cb.id))!.xiboCampaignId).toBe(rb);
  });
});

describe("T31 (1) — numéro enregistré qui n'est pas à cette campagne (même client, introuvable, absent de la recherche par nom)", () => {
  it("numéro d'une AUTRE campagne du même client (même dossier, autre nom) : suppression de la 1re sans toucher la campagne Xibo ni les passages de la 2e", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const m2 = await makeMedia("Thé", b.ids.A);
    const first = await createAndSync([m1.id], [s1.id]);
    const second = await createAndSync([m2.id], [s3.id]);
    const own = (await campaignRow(first.id))!.xiboCampaignId!;
    const other = (await campaignRow(second.id))!.xiboCampaignId!;
    await b.handle.db.update(campaigns).set({ xiboCampaignId: other }).where(eq(campaigns.id, first.id));
    const otherBefore = structuredClone(b.mock.state.campaigns.get(other)!);
    const otherEvents = structuredClone(eventsOnXiboCampaign(other));

    const j = await runService(deleteCampaign(b.ctx.a, first.id, { data }));
    expect(j.status, j.error ?? "").toBe("succeeded");
    expect(b.mock.state.campaigns.get(other)).toEqual(otherBefore);
    expect(eventsOnXiboCampaign(other)).toEqual(otherEvents);
    expect(b.mock.state.campaigns.has(own)).toBe(false);
  });

  it.each([
    ["dossier renvoyé", false],
    ["sans dossier", true],
  ])("numéro enregistré introuvable dans Xibo (%s) : pause puis suppression réussies en un passage, aucune suppression tentée sur ce numéro", async (_t, noFolder) => {
    if (noFolder) campaignsWithoutFolder();
    const m1 = await makeMedia("Café", b.ids.A);
    const campaign = await createAndSync([m1.id], [s1.id]);
    const ghost = 987654;
    await b.handle.db.update(campaigns).set({ xiboCampaignId: ghost }).where(eq(campaigns.id, campaign.id));
    const from = mark();
    const paused = await runService(pauseCampaign(b.ctx.a, campaign.id, { data }));
    expect(paused.status, paused.error ?? "").toBe("succeeded");
    expect(paused.attempts).toBe(0); // aucun échec : réussie au 1er passage
    const deleted = await runService(deleteCampaign(b.ctx.a, campaign.id, { data }));
    expect(deleted.status, deleted.error ?? "").toBe("succeeded");
    expect(deleted.attempts).toBe(0); // aucun échec : réussie au 1er passage
    expect(await campaignRow(campaign.id)).toBeUndefined();
    expect(campaignWrites(from).filter((w) => w.endsWith(`/${ghost}`))).toEqual([]);
    expect(warned(`campagne Xibo n° ${ghost} enregistrée en base`, "introuvable dans Xibo")).toBe(true);
  });

  it.each([
    ["dossier renvoyé", false],
    ["sans dossier (numéro + nom exact)", true],
  ])("notre campagne Xibo absente de la recherche par nom (%s) : relue par son numéro, reconnue, retirée à la suppression", async (_t, noFolder) => {
    const m1 = await makeMedia("Café", b.ids.A);
    const campaign = await createAndSync([m1.id], [s1.id]);
    const own = (await campaignRow(campaign.id))!.xiboCampaignId!;
    // Xibo dont le filtre par nom ne renverrait rien (forme inattendue).
    const listCampaigns = b.xibo.listCampaigns.bind(b.xibo);
    vi.spyOn(b.xibo, "listCampaigns").mockImplementation(async (f) =>
      f?.name !== undefined ? [] : (await listCampaigns(f)).map((x) => (noFolder ? without(x, "folderId") : x)),
    );
    const j = await runService(deleteCampaign(b.ctx.a, campaign.id, { data }));
    expect(j.status, j.error ?? "").toBe("succeeded");
    expect(b.mock.state.campaigns.has(own)).toBe(false);
    expect(eventsOnXiboCampaign(own)).toEqual([]);
  });

  it("notre numéro relu par son numéro mais renommé à la main (sans dossier) : jamais supprimé", async () => {
    campaignsWithoutFolder();
    const m1 = await makeMedia("Café", b.ids.A);
    const campaign = await createAndSync([m1.id], [s1.id]);
    const own = (await campaignRow(campaign.id))!.xiboCampaignId!;
    b.mock.state.campaigns.get(own)!.name = "renommée à la main";
    const from = mark();
    const j = await runService(deleteCampaign(b.ctx.a, campaign.id, { data }));
    expect(j.status, j.error ?? "").toBe("succeeded");
    // Toujours là, jamais écrite (ses layouts, eux, sont à nous et retirés : Xibo les ôte de la campagne).
    expect(b.mock.state.campaigns.get(own)!.name).toBe("renommée à la main");
    expect(campaignWrites(from).filter((w) => w.endsWith(`/${own}`))).toEqual([]);
    expect(warned(`campagne Xibo n° ${own} enregistrée en base`, "pas à nous")).toBe(true);
  });
});

// =====================================================================================

describe("T31 (2) — campagnes Xibo précédentes gardées en base jusqu'au ménage", () => {
  it("changement de designs dont le ménage échoue : l'ancienne reste notée (numéro, nom exact) ; le passage suivant la retire puis l'oublie", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const m2 = await makeMedia("Thé", b.ids.A);
    const campaign = await createAndSync([m1.id], [s1.id, s3.id]);
    const old = (await campaignRow(campaign.id))!.xiboCampaignId!;
    expect((await campaignRow(campaign.id))!.xiboPreviousCampaigns).toEqual([]);

    b.mock.control({ type: "http", path: `/api/campaign/${old}`, method: "DELETE", status: 500, times: 1 });
    const { job: j } = await updateCampaign(b.ctx.a, campaign.id, form([m2.id], [s1.id, s3.id]), { data, now: NOW });
    expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
    expect((await job(j.id)).status).toBe("pending");
    const mid = (await campaignRow(campaign.id))!;
    expect(mid.xiboCampaignId).not.toBe(old);
    const oldName = `${campaignObjectPrefix(campaign.id)}${contentSignature([m1.xiboMediaId!])}`;
    expect(mid.xiboPreviousCampaigns).toEqual([{ xiboCampaignId: old, name: oldName }]);
    expect(b.mock.state.campaigns.get(old)!.name).toBe(oldName);

    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    expect(b.mock.state.campaigns.has(old)).toBe(false);
    expect((await campaignRow(campaign.id))!.xiboPreviousCampaigns).toEqual([]);
  });

  it("sans dossier : retour aux anciens designs avant le ménage → l'ancienne campagne Xibo est reprise (aucune neuve) et sort de la liste des précédentes", async () => {
    campaignsWithoutFolder();
    const m1 = await makeMedia("Café", b.ids.A);
    const m2 = await makeMedia("Thé", b.ids.A);
    const campaign = await createAndSync([m1.id], [s1.id]);
    const old = (await campaignRow(campaign.id))!.xiboCampaignId!;

    // Designs changés, ménage en panne : l'ancienne reste dans Xibo et en base.
    b.mock.control({ type: "http", path: `/api/campaign/${old}`, method: "DELETE", status: 500, times: 1 });
    const { job: j1 } = await updateCampaign(b.ctx.a, campaign.id, form([m2.id], [s1.id]), { data, now: NOW });
    expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
    expect((await job(j1.id)).status).toBe("pending");
    const fresh = (await campaignRow(campaign.id))!.xiboCampaignId!;

    // Retour aux designs d'origine avant le nouvel essai.
    await updateCampaign(b.ctx.a, campaign.id, form([m1.id], [s1.id]), { data, now: NOW });
    const from = mark();
    await runAll();
    expect((await job(j1.id)).status).toBe("succeeded");
    expect(campaignWrites(from).filter((w) => w === "POST /api/campaign")).toEqual([]);
    const row = (await campaignRow(campaign.id))!;
    expect(row.xiboCampaignId).toBe(old);
    expect(row.xiboPreviousCampaigns).toEqual([]);
    expect(b.mock.state.campaigns.has(fresh)).toBe(false);
    expect(eventsOnXiboCampaign(old).map((e) => e.displayGroupIds)).toEqual([[g(s1)]]);
  });

  it("une copie de campagne ne reprend jamais les campagnes Xibo précédentes de l'original", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const original = await createAndSync([m1.id], [s1.id]);
    await b.handle.db
      .update(campaigns)
      .set({ xiboPreviousCampaigns: [{ xiboCampaignId: 4242, name: "tevee-campagne-x" }] })
      .where(eq(campaigns.id, original.id));
    const copy = await duplicateCampaign(b.ctx.a, original.id, { data });
    expect((await campaignRow(copy.id))!.xiboPreviousCampaigns).toEqual([]);
    expect((await campaignRow(copy.id))!.xiboCampaignId).toBeNull();
  });

  it("isolation : une campagne précédente notée chez A au numéro de la campagne Xibo de B (dossier renvoyé ou non) n'est jamais supprimée", async () => {
    const mA = await makeMedia("Café", b.ids.A);
    const mB = await makeMedia("Bière", b.ids.B);
    const ca = await createAndSync([mA.id], [s1.id]);
    const cb = await createAndSync([mB.id], [s2.id], b.ctx.b);
    const rb = (await campaignRow(cb.id))!.xiboCampaignId!;
    // Même nom que celui attendu chez A : seul le numéro est à B.
    await b.handle.db
      .update(campaigns)
      .set({ xiboPreviousCampaigns: [{ xiboCampaignId: rb, name: `${campaignObjectPrefix(ca.id)}0000000000` }] })
      .where(eq(campaigns.id, ca.id));
    const bCampaign = structuredClone(b.mock.state.campaigns.get(rb)!);
    const bEvents = structuredClone(eventsOnXiboCampaign(rb));
    campaignsWithoutFolder();
    expect((await resync(ca.id)).status).toBe("succeeded");
    expect((await runService(deleteCampaign(b.ctx.a, ca.id, { data }))).status).toBe("succeeded");
    expect(b.mock.state.campaigns.get(rb)).toEqual(bCampaign);
    expect(eventsOnXiboCampaign(rb)).toEqual(bEvents);
  });
});

// =====================================================================================

describe("T31 (2, tour 2) — lecture défensive de xibo_previous_campaigns (base restaurée ou retouchée à la main)", () => {
  it("readPreviousCampaigns : seules les entrées objets au numéro lisible sont gardées, numéro normalisé, nom non texte → null", () => {
    expect(readPreviousCampaigns({})).toEqual([]);
    expect(readPreviousCampaigns("x")).toEqual([]);
    expect(readPreviousCampaigns(null)).toEqual([]);
    expect(readPreviousCampaigns(undefined)).toEqual([]);
    expect(readPreviousCampaigns([null, "706", 706, [706], { xiboCampaignId: 1.5 }, { xiboCampaignId: "abc" }, { name: "x" }])).toEqual([]);
    expect(readPreviousCampaigns([{ xiboCampaignId: 0 }, { xiboCampaignId: -3 }, { xiboCampaignId: true }, { xiboCampaignId: " 12" }])).toEqual([]);
    expect(
      readPreviousCampaigns([
        { xiboCampaignId: "12", name: 3 },
        { xiboCampaignId: 13, name: "tevee-campagne-a-b" },
        { xiboCampaignId: 14 },
        { xiboCampaignId: 15, name: null },
      ]),
    ).toEqual([
      { xiboCampaignId: 12, name: null },
      { xiboCampaignId: 13, name: "tevee-campagne-a-b" },
      { xiboCampaignId: 14, name: null },
      { xiboCampaignId: 15, name: null },
    ]);
  });

  /** Campagnes A et B synchronisées ; le contenu de B est figé pour vérifier qu'il n'est jamais touché. */
  async function twoClients() {
    const mA = await makeMedia("Café", b.ids.A);
    const mB = await makeMedia("Bière", b.ids.B);
    const ca = await createAndSync([mA.id], [s1.id]);
    const cb = await createAndSync([mB.id], [s2.id], b.ctx.b);
    const rb = (await campaignRow(cb.id))!.xiboCampaignId!;
    const bCampaign = structuredClone(b.mock.state.campaigns.get(rb)!);
    const bEvents = structuredClone(eventsOnXiboCampaign(rb));
    expect(bEvents).toHaveLength(1);
    return { ca, cb, rb, bCampaign, bEvents };
  }

  /** Filtres de chaque GET /campaign du worker (jamais sans filtre, jamais de numéro illisible). */
  function recordCampaignLookups() {
    const filters: unknown[] = [];
    const listCampaigns = b.xibo.listCampaigns.bind(b.xibo);
    vi.spyOn(b.xibo, "listCampaigns").mockImplementation(async (f) => {
      filters.push(f);
      return listCampaigns(f);
    });
    return filters;
  }
  const isFilterSafe = (f: unknown) => {
    const { name, campaignId } = (f ?? {}) as { name?: unknown; campaignId?: unknown };
    return campaignId === undefined ? typeof name === "string" && name !== "" : Number.isSafeInteger(campaignId) && (campaignId as number) > 0;
  };

  const setRaw = (campaignId: string, value: unknown) =>
    b.handle.db
      .update(campaigns)
      .set({ xiboPreviousCampaigns: value as XiboPreviousCampaign[] })
      .where(eq(campaigns.id, campaignId));

  // `discarded` : entrée écartée (ligne « illisible » au journal) ; sinon l'entrée est
  // gardée (numéro normalisé, nom null) et relue par son numéro : « pas à nous ».
  it.each<[string, (rb: number) => unknown, boolean]>([
    ["objet {} au lieu d'une liste", () => ({}), true],
    ["liste avec une entrée null", () => [null], true],
    ["texte « x »", () => "x", true],
    ["numéro décimal 1.5", () => [{ xiboCampaignId: 1.5, name: "x" }], true],
    ["numéro texte non numérique", () => [{ xiboCampaignId: "abc", name: "x" }], true],
    ["numéro de B en texte, nom non texte", (rb) => [{ xiboCampaignId: String(rb), name: 3 }], false],
  ])("%s : synchro, pause et suppression réussies au 1er passage, B jamais touché, colonne remise à []", async (_t, value, discarded) => {
    const { ca, cb, rb, bCampaign, bEvents } = await twoClients();
    const filters = recordCampaignLookups();
    const from = mark();

    await setRaw(ca.id, value(rb));
    const synced = await resync(ca.id);
    expect(synced.status, synced.error ?? "").toBe("succeeded");
    expect(synced.attempts).toBe(0);
    expect((await campaignRow(ca.id))!.xiboPreviousCampaigns).toEqual([]);
    expect(campaignEventsOn(ca.id, g(s1))).toHaveLength(1);
    expect(warned("campagnes Xibo précédentes enregistrées en base")).toBe(discarded);
    if (!discarded) expect(warned(`campagne Xibo n° ${rb} enregistrée en base`, "pas à nous")).toBe(true);

    await setRaw(ca.id, value(rb));
    const paused = await runService(pauseCampaign(b.ctx.a, ca.id, { data }));
    expect(paused.status, paused.error ?? "").toBe("succeeded");
    expect(paused.attempts).toBe(0);
    expect(campaignEventsOn(ca.id, g(s1))).toEqual([]);

    await setRaw(ca.id, value(rb));
    const deleted = await runService(deleteCampaign(b.ctx.a, ca.id, { data }));
    expect(deleted.status, deleted.error ?? "").toBe("succeeded");
    expect(deleted.attempts).toBe(0);
    expect(await campaignRow(ca.id)).toBeUndefined();
    expect(xiboCampaignsOf(ca.id)).toEqual([]);

    expect(b.mock.state.campaigns.get(rb)).toEqual(bCampaign);
    expect(eventsOnXiboCampaign(rb)).toEqual(bEvents);
    expect(since(from).filter((r) => r.method !== "GET" && r.path.endsWith(`/${rb}`))).toEqual([]);
    expect((await campaignRow(cb.id))!.xiboCampaignId).toBe(rb);
    expect(filters.filter((f) => !isFilterSafe(f))).toEqual([]);
    expect(b.logs.some((l) => /TypeError|Cannot read|is not iterable|n° undefined/.test(l.message))).toBe(false);
  });

  it("sans dossier : numéro de B lisible mais nom non texte → jamais reconnu à nous, B jamais touché ; nos campagnes retirées", async () => {
    campaignsWithoutFolder();
    const { ca, rb, bCampaign, bEvents } = await twoClients();
    const from = mark();
    await setRaw(ca.id, [{ xiboCampaignId: rb, name: 3 }]);
    const paused = await runService(pauseCampaign(b.ctx.a, ca.id, { data }));
    expect(paused.status, paused.error ?? "").toBe("succeeded");
    await setRaw(ca.id, [{ xiboCampaignId: rb, name: { toString: 1 } }]);
    const deleted = await runService(deleteCampaign(b.ctx.a, ca.id, { data }));
    expect(deleted.status, deleted.error ?? "").toBe("succeeded");
    expect(deleted.attempts).toBe(0);
    expect(xiboCampaignsOf(ca.id)).toEqual([]);
    expect(b.mock.state.campaigns.get(rb)).toEqual(bCampaign);
    expect(eventsOnXiboCampaign(rb)).toEqual(bEvents);
    expect(since(from).filter((r) => r.method !== "GET" && r.path.endsWith(`/${rb}`))).toEqual([]);
    expect(warned(`campagne Xibo n° ${rb} enregistrée en base`, "pas à nous")).toBe(true);
  });

  it("une entrée valide à côté d'entrées illisibles est gardée : l'ancienne campagne Xibo de A est retirée par le ménage", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const m2 = await makeMedia("Thé", b.ids.A);
    const campaign = await createAndSync([m1.id], [s1.id]);
    const old = (await campaignRow(campaign.id))!.xiboCampaignId!;
    b.mock.control({ type: "http", path: `/api/campaign/${old}`, method: "DELETE", status: 500, times: 1 });
    const { job: j } = await updateCampaign(b.ctx.a, campaign.id, form([m2.id], [s1.id]), { data, now: NOW });
    expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
    expect((await job(j.id)).status).toBe("pending");
    const [kept] = (await campaignRow(campaign.id))!.xiboPreviousCampaigns;
    expect(kept!.xiboCampaignId).toBe(old);
    await setRaw(campaign.id, [null, { xiboCampaignId: 1.5 }, { ...kept, xiboCampaignId: String(old) }, "x"]);
    await runAll();
    const done = await job(j.id);
    expect(done.status, done.error ?? "").toBe("succeeded");
    expect(b.mock.state.campaigns.has(old)).toBe(false);
    expect((await campaignRow(campaign.id))!.xiboPreviousCampaigns).toEqual([]);
    expect(warned("campagnes Xibo précédentes enregistrées en base", "3 entrée(s) illisible(s)")).toBe(true);
  });
});

// =====================================================================================

describe("T31 (3) — préparation d'écran : événement « toujours » reconnu avec des valeurs strictes", () => {
  const alwaysOf = (s: Screen) =>
    [...b.mock.state.events.values()].find(
      (e) => e.eventTypeId === XIBO_EVENT_TYPE.layout && e.displayGroupIds.length === 1 && e.displayGroupIds[0] === g(s),
    )!;
  const scheduleWrites = (from: number) =>
    since(from).filter((r) => r.method !== "GET" && r.path.startsWith("/api/schedule")).map((r) => r.method);

  it.each<[string, Record<string, unknown>]>([
    ["type « true » (Number(true) = 1)", { eventTypeId: true }],
    ["priorité vide (Number(\"\") = 0)", { isPriority: "" }],
    ["priorité null (Number(null) = 0)", { isPriority: null }],
    ["priorité false", { isPriority: false }],
    ["créneau vide et « toujours » à true", { dayPartId: "", isAlways: true }],
    ["créneau null, « toujours » absent", { dayPartId: null, isAlways: undefined }],
    ["campagne vide", { campaignId: "" }],
  ])("valeur bizarre (%s) : pas reconnu comme l'événement « toujours » de l'écran → remplacé par un neuf", async (_t, over) => {
    const always = alwaysOf(s1);
    rewriteSchedule((events) => events.map((e) => (e.eventId === always.eventId ? { ...e, ...over } : e)));
    const from = mark();
    const j = await assign(b.ids.screen1, b.ids.A, "Vitrine");
    expect(j.status, j.error ?? "").toBe("succeeded");
    expect(b.mock.state.events.has(always.eventId)).toBe(false);
    const now = alwaysOf(s1);
    expect(now.eventId).not.toBe(always.eventId);
    expect(now.dayPartId).toBe(ALWAYS_DAYPART_ID);
    expect(scheduleWrites(from).sort()).toEqual(["DELETE", "POST"]);
  });

  it.each<[string, Record<string, unknown>]>([
    ["valeurs en texte", { eventTypeId: "1", isPriority: "0" }],
    ["créneau en texte", { dayPartId: String(ALWAYS_DAYPART_ID) }],
    ["autre créneau mais « toujours » = \"1\"", { dayPartId: 1, isAlways: "1" }],
  ])("valeur lisible (%s) : reconnu, gardé tel quel, aucune écriture du planning", async (_t, over) => {
    const always = alwaysOf(s1);
    rewriteSchedule((events) =>
      events.map((e) => (e.eventId === always.eventId ? { ...e, ...over, campaignId: String(e.campaignId) } : e)),
    );
    const from = mark();
    const j = await assign(b.ids.screen1, b.ids.A, "Vitrine");
    expect(j.status, j.error ?? "").toBe("succeeded");
    expect(b.mock.state.events.has(always.eventId)).toBe(true);
    expect(scheduleWrites(from)).toEqual([]);
  });

  it("entrée null dans displayGroups : traitée comme « groupes non indiqués » (rien supprimé, préparation bloquée, alerte admin), jamais une erreur de programme", async () => {
    const foreign = addMockEvent({ displayGroupIds: [g(s1)], campaignId: 9999, isPriority: 1, dayPartId: 1 });
    rewriteSchedule((events) => events.map((e) => (e.eventId === foreign.eventId ? { ...e, displayGroups: [null] } : e)));
    const before = [...b.mock.state.events.values()].map((e) => structuredClone(e));
    const j = await assign(b.ids.screen1, b.ids.A, "Vitrine");
    expect(j.status).toBe("failed");
    expect(j.error).toBe(PREPARATION_BLOCKED);
    expect([...b.mock.state.events.values()]).toEqual(before);
    const found = await b.handle.db.select().from(alerts).where(eq(alerts.type, PREPARE_SCREEN_ALERT));
    expect(found).toHaveLength(1);
    expect(found[0]!.message).toContain(EVENTS_WITHOUT_GROUPS);
    expect(found[0]!.message).toContain(String(foreign.eventId));
  });

  it("campagne : entrée null dans displayGroups d'un événement non enregistré sur notre campagne Xibo → retiré à la pause, sans erreur", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const campaign = await createAndSync([m1.id], [s1.id]);
    const xc = (await campaignRow(campaign.id))!.xiboCampaignId!;
    const orphan = addMockEvent({ displayGroupIds: [g(s3)], campaignId: xc });
    rewriteSchedule((events) => events.map((e) => (e.eventId === orphan.eventId ? { ...e, displayGroups: [null, { displayGroupId: g(s3) }] } : e)));
    const j = await runService(pauseCampaign(b.ctx.a, campaign.id, { data }));
    expect(j.status, j.error ?? "").toBe("succeeded");
    expect(b.mock.state.events.has(orphan.eventId)).toBe(false);
    expect(eventsOnXiboCampaign(xc)).toEqual([]);
  });
});

describe("T31 (3) — lecteurs stricts partagés", () => {
  it.each([
    [null, null],
    [undefined, null],
    ["x", null],
    [12, null],
    [{}, null],
    [{ displayGroupId: null }, null],
    [{ displayGroupId: "" }, null],
    [{ displayGroupId: true }, null],
    [{ displayGroupId: 0 }, null],
    [{ displayGroupId: "12" }, 12],
    [{ displayGroupId: 12 }, 12],
  ])("readDisplayGroupId(%j) = %j", (entry, expected) => {
    expect(readDisplayGroupId(entry)).toBe(expected);
  });

  it.each([0, "0"])("isXiboZero(%j) = vrai", (v) => expect(isXiboZero(v)).toBe(true));
  it.each(["", null, undefined, false, "00", " 0", 0.0001, [], "false"])("isXiboZero(%j) = faux", (v) => expect(isXiboZero(v)).toBe(false));
  it.each([1, "1"])("isXiboOne(%j) = vrai", (v) => expect(isXiboOne(v)).toBe(true));
  it.each([true, "01", "", null, undefined, [1], "true", 1.5])("isXiboOne(%j) = faux", (v) => expect(isXiboOne(v)).toBe(false));
});

// =====================================================================================

describe("T31 (4) — journal du worker", () => {
  it("ligne sans dossier au nom exact mais au mauvais numéro : « pas à nous, ignorée » (et jamais « pas dans le dossier du client »)", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const campaign = await createAndSync([m1.id], [s1.id]);
    const before = (await campaignRow(campaign.id))!;
    const name = b.mock.state.campaigns.get(before.xiboCampaignId!)!.name!;
    await b.xibo.deleteCampaign(before.xiboCampaignId!);
    const s = b.mock.state;
    const twin = nextId(s, "campaign");
    s.campaigns.set(twin, { campaignId: twin, isLayoutSpecific: 0, layoutIds: [], name, folderId: folderOf(b.ids.A).id });
    campaignsWithoutFolder();
    expect((await resync(campaign.id)).status).toBe("succeeded");
    const lines = b.logs.filter((l) => l.level === "warn" && l.message.includes(`campagne Xibo n° ${twin} (`));
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) {
      expect(l.message).toContain("pas à nous, ignorée");
      expect(l.message).not.toContain("pas dans le dossier du client");
    }
  });

  it("ligne dans le dossier d'un autre client : « pas dans le dossier du client, ignorée »", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const campaign = await createAndSync([m1.id], [s1.id]);
    const own = (await campaignRow(campaign.id))!.xiboCampaignId!;
    b.mock.state.campaigns.get(own)!.folderId = folderOf(b.ids.B).id;
    expect((await resync(campaign.id)).status).toBe("succeeded");
    expect(warned(`campagne Xibo n° ${own} (`, "pas dans le dossier du client, ignorée")).toBe(true);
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
