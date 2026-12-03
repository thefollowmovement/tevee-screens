// T30a (reprises de T27), contre le Xibo simulé, deux clients (A : écrans 1
// et 3 ; B : écran 2) :
//   (2) une campagne Xibo retrouvée par son nom n'est relue ni réécrite que si
//       sa ligne porte le dossier du client ; sinon une neuve est créée dans
//       le dossier du client, l'autre reste intacte (isolation) ;
//   (3) 404 de Xibo sur la réécriture (campagne supprimée entre la lecture et
//       le PUT) → recréée dans le même passage, sans doublon, au plus une fois ;
//   (4) événement perdu renvoyé sans `displayGroups` : pas repris, recréé,
//       l'orphelin retiré dans le même passage ;
//   (5) préparation d'écran : groupes d'écrans lus avec `readXiboId` ;
//   (6) `removeUnrecordedEvents` ne supprime que des événements de type
//       « campagne », même si Xibo renvoie tout le planning.
// Aucune heure murale en jeu (le ticket ne touche pas au calcul des dates).
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MockEvent } from "../../mock-xibo/state";
import { ALWAYS_DAYPART_ID, nextId } from "../../mock-xibo/state";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { createCampaign, updateCampaign, type CampaignFormInput } from "@/server/campaigns/service";
import { alerts, campaignXiboEvents, campaigns, jobs, media, screens } from "@/server/db/schema";
import { assignScreen } from "@/server/screens/assignment";
import { clientFolderName, XIBO_EVENT_TYPE, type XiboCampaign, type XiboClient, type XiboScheduleEvent } from "@/server/xibo";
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
const campaignRow = async (id: string) => (await b.handle.db.select().from(campaigns).where(eq(campaigns.id, id)))[0]!;
const eventsOf = (campaignId: string) =>
  b.handle.db.select().from(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, campaignId));
const folderOf = (clientId: string) => [...b.mock.state.folders.values()].find((f) => f.text === clientFolderName(clientId))!;
const mockCampaignsNamed = (name: string) => [...b.mock.state.campaigns.values()].filter((c) => c.name === name);

const COLLECT = /^\/api\/displaygroup\/(\d+)\/action\/collectNow$/;
const mark = () => b.mock.requests().length;
const since = (from: number) => b.mock.requests().slice(from);
const campaignWrites = (from: number) =>
  since(from).filter((r) => r.method !== "GET" && /^\/api\/campaign(\/|$)/.test(r.path)).map((r) => `${r.method} ${r.path}`);
const collected = (from: number) =>
  since(from).flatMap((r) => {
    const m = r.method === "POST" ? COLLECT.exec(r.path) : null;
    return m ? [Number(m[1])] : [];
  });

async function runAll(maxRuns = 60) {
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

async function createAndSync(mediaIds: string[], screenIds: string[]) {
  const { campaign, job: j } = await createCampaign(b.ctx.a, form(mediaIds, screenIds), { data, now: NOW });
  await runAll();
  expect((await job(j.id)).status).toBe("succeeded");
  return campaign;
}

/** Nouvelle synchro (comme une demande de mise à jour) ; renvoie la tâche. */
async function resync(campaignId: string) {
  const [j] = await b.handle.db
    .insert(jobs)
    .values({ type: "sync_campaign", clientId: b.ids.A, createdByRole: "system", payload: { campaignId, syncRequests: 0 } })
    .returning();
  await runAll();
  return job(j!.id);
}

/** Événement ajouté directement dans le Xibo simulé (ex. commande planifiée). */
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

/** Remplace la lecture du planning par le worker (réponse de Xibo modifiée). */
function rewriteSchedule(change: (events: XiboScheduleEvent[]) => unknown[]) {
  const listEvents = b.xibo.listScheduleEvents.bind(b.xibo);
  vi.spyOn(b.xibo, "listScheduleEvents").mockImplementation(
    async (f: Parameters<XiboClient["listScheduleEvents"]>[0]) => change(await listEvents(f)) as XiboScheduleEvent[],
  );
}

/** Copie de `o` sans le champ `key` (champ absent de la réponse de Xibo). */
function without<T extends object>(o: T, key: keyof T): T {
  const copy = { ...o };
  delete copy[key];
  return copy;
}

/** Remplace la lecture des campagnes Xibo par le worker (lignes modifiées). */
function rewriteCampaigns(change: (x: XiboCampaign) => XiboCampaign) {
  const listCampaigns = b.xibo.listCampaigns.bind(b.xibo);
  vi.spyOn(b.xibo, "listCampaigns").mockImplementation(async (f) => (await listCampaigns(f)).map(change));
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

describe("T30a (2) — campagne Xibo retrouvée par son nom : écrite seulement si elle est dans le dossier du client", () => {
  // Tour 2 : une ligne SANS `folderId` est à nous seulement si c'est la campagne
  // Xibo enregistrée en base (même numéro, nom exact). Ce test disait avant
  // « ni relue ni réécrite, une neuve est créée » (règle du tour 1).
  it("notre campagne Xibo renvoyée SANS dossier (numéro enregistré, nom exact) : reconnue, liste rétablie, aucune campagne neuve", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const campaign = await createAndSync([m1.id], [s1.id, s3.id]);
    const before = await campaignRow(campaign.id);
    const old = before.xiboCampaignId!;
    await b.xibo.deleteLayout(before.xiboLayoutIds[0]!);
    rewriteCampaigns((x) => without(x, "folderId"));
    const from = mark();

    expect((await resync(campaign.id)).status).toBe("succeeded");
    expect(campaignWrites(from)).toEqual([`PUT /api/campaign/${old}`]);
    const after = await campaignRow(campaign.id);
    expect(after.xiboCampaignId).toBe(old);
    expect(b.mock.state.campaigns.get(old)!.layoutIds).toEqual(after.xiboLayoutIds);
    expect(b.logs.some((l) => l.level === "warn" && l.message.includes(`n° ${old} renvoyée sans dossier`))).toBe(true);
  });

  it("ligne SANS dossier au nom exact mais d'un AUTRE numéro que celui enregistré : ignorée (ni lue ni écrite), une neuve est créée", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const campaign = await createAndSync([m1.id], [s1.id]);
    const before = await campaignRow(campaign.id);
    const name = b.mock.state.campaigns.get(before.xiboCampaignId!)!.name!;
    await b.xibo.deleteCampaign(before.xiboCampaignId!);
    // Homonyme sans dossier renvoyé (ici rangé chez A dans le simulé : on ne peut pas le savoir).
    const s = b.mock.state;
    const twin = nextId(s, "campaign");
    s.campaigns.set(twin, { campaignId: twin, isLayoutSpecific: 0, layoutIds: [], name, folderId: folderOf(b.ids.A).id });
    const twinBefore = structuredClone(s.campaigns.get(twin));
    rewriteCampaigns((x) => without(x, "folderId"));
    const read = vi.spyOn(b.xibo, "getCampaignLayoutIds");
    const from = mark();

    expect((await resync(campaign.id)).status).toBe("succeeded");
    expect(read).not.toHaveBeenCalled();
    expect(campaignWrites(from)).toEqual(["POST /api/campaign"]);
    const after = await campaignRow(campaign.id);
    expect([before.xiboCampaignId, twin]).not.toContain(after.xiboCampaignId);
    expect(s.campaigns.get(twin)).toEqual(twinBefore);
  });

  it("ligne SANS dossier avec NOTRE numéro mais un autre nom (renommée à la main) : ignorée (ni lue, ni écrite, ni supprimée)", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const campaign = await createAndSync([m1.id], [s1.id]);
    const before = await campaignRow(campaign.id);
    const old = before.xiboCampaignId!;
    const s = b.mock.state;
    // Renommée en gardant le préfixe de la campagne (retrouvée par le ménage, pas par la recherche exacte).
    s.campaigns.get(old)!.name = `${s.campaigns.get(old)!.name!}-renommee`;
    const oldBefore = structuredClone(s.campaigns.get(old));
    rewriteCampaigns((x) => without(x, "folderId"));
    const read = vi.spyOn(b.xibo, "getCampaignLayoutIds");
    const from = mark();

    expect((await resync(campaign.id)).status).toBe("succeeded");
    expect(read).not.toHaveBeenCalled();
    expect(campaignWrites(from)).toEqual(["POST /api/campaign"]);
    expect(s.campaigns.get(old)).toEqual(oldBefore);
    expect(b.logs.some((l) => l.level === "warn" && l.message.includes(`campagne Xibo n° ${old}`) && l.message.includes("pas à nous"))).toBe(true);
  });

  it("synchros répétées sans dossier, avec un layout à rétablir puis un changement de designs : une seule campagne Xibo à la fin", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const m2 = await makeMedia("Croissant", b.ids.A);
    rewriteCampaigns((x) => without(x, "folderId"));
    const campaign = await createAndSync([m1.id], [s1.id, s3.id]);
    const first = await campaignRow(campaign.id);
    await b.xibo.deleteLayout(first.xiboLayoutIds[0]!);
    for (let i = 0; i < 3; i++) expect((await resync(campaign.id)).status).toBe("succeeded");
    expect((await campaignRow(campaign.id)).xiboCampaignId).toBe(first.xiboCampaignId);
    // Changement de designs : nouvelle campagne Xibo, l'ancienne (enregistrée, sans dossier) retirée par le ménage.
    const { job: j } = await updateCampaign(b.ctx.a, campaign.id, form([m1.id, m2.id], [s1.id, s3.id]), { data, now: NOW });
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    expect((await resync(campaign.id)).status).toBe("succeeded");
    const last = await campaignRow(campaign.id);
    const ours = [...b.mock.state.campaigns.values()].filter((c) => c.name?.startsWith(campaignObjectPrefix(campaign.id)));
    expect(ours.map((c) => c.campaignId)).toEqual([last.xiboCampaignId]);
    expect(ours[0]!.layoutIds).toEqual(last.xiboLayoutIds);
    for (const s of [s1, s3]) {
      const evs = [...b.mock.state.events.values()].filter((e) => e.displayGroupIds.includes(g(s)) && e.eventTypeId === XIBO_EVENT_TYPE.campaign);
      expect(evs.map((e) => e.campaignId)).toEqual([last.xiboCampaignId]);
    }
  });

  it.each<[string, (folderB: number) => unknown]>([
    ["sans dossier", () => undefined],
    ["dossier de B", (folderB) => folderB],
    ["dossier racine", () => 1],
    ["dossier null", () => null],
    ["dossier illisible", () => "abc"],
  ])("isolation : campagne homonyme d'un autre client (%s), celle de A supprimée à la main → jamais relue ni modifiée, A en crée une neuve", async (_titre, folderAs) => {
    const m1 = await makeMedia("Café", b.ids.A);
    const campaign = await createAndSync([m1.id], [s1.id]);
    const row = await campaignRow(campaign.id);
    const base = `${campaignObjectPrefix(campaign.id)}${contentSignature([m1.xiboMediaId!])}`;
    await b.xibo.deleteCampaign(row.xiboCampaignId!);
    // Campagne de B au nom EXACT du contenu de A (rangée chez B dans le Xibo simulé).
    const s = b.mock.state;
    const ofB = nextId(s, "campaign");
    const layoutOfB = [...s.layouts.values()].find((l) => l.folderId === folderOf(b.ids.B).id)!.layoutId;
    s.campaigns.set(ofB, { campaignId: ofB, isLayoutSpecific: 0, layoutIds: [layoutOfB], name: base, folderId: folderOf(b.ids.B).id });
    const eventOfB = structuredClone(addMockEvent({ displayGroupIds: [g(s2)], campaignId: ofB }));
    // La ligne de B est renvoyée avec le dossier du cas testé.
    rewriteCampaigns((x) => {
      if (Number(x.campaignId) !== ofB) return x;
      const folderId = folderAs(folderOf(b.ids.B).id);
      return (folderId === undefined ? without(x, "folderId") : { ...x, folderId }) as XiboCampaign;
    });
    const read = vi.spyOn(b.xibo, "getCampaignLayoutIds");
    const setLayouts = vi.spyOn(b.xibo, "setCampaignLayouts");
    const from = mark();

    expect((await resync(campaign.id)).status).toBe("succeeded");
    expect(read).not.toHaveBeenCalled();
    expect(setLayouts).not.toHaveBeenCalled();
    expect(campaignWrites(from)).toEqual(["POST /api/campaign"]);
    expect(since(from).some((r) => r.path === `/api/campaign/${ofB}`)).toBe(false);
    const after = await campaignRow(campaign.id);
    expect(after.xiboCampaignId).not.toBe(ofB);
    expect(s.campaigns.get(after.xiboCampaignId!)!.folderId).toBe(folderOf(b.ids.A).id);
    // Campagne de B intacte, son passage aussi ; l'écran de B n'est pas prévenu.
    expect(s.campaigns.get(ofB)).toEqual({ campaignId: ofB, isLayoutSpecific: 0, layoutIds: [layoutOfB], name: base, folderId: folderOf(b.ids.B).id });
    expect(s.events.get(eventOfB.eventId)).toEqual(eventOfB);
    expect(collected(from)).not.toContain(g(s2));
  });

  it("dossier du client renvoyé en texte : reconnue, réutilisée (liste rétablie), aucune campagne neuve", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const campaign = await createAndSync([m1.id], [s1.id]);
    const before = await campaignRow(campaign.id);
    await b.xibo.deleteLayout(before.xiboLayoutIds[0]!);
    rewriteCampaigns((x) => ({ ...x, folderId: String(x.folderId) as unknown as number }));
    const from = mark();
    expect((await resync(campaign.id)).status).toBe("succeeded");
    expect(campaignWrites(from)).toEqual([`PUT /api/campaign/${before.xiboCampaignId}`]);
    const after = await campaignRow(campaign.id);
    expect(after.xiboCampaignId).toBe(before.xiboCampaignId);
    expect(b.mock.state.campaigns.get(after.xiboCampaignId!)!.layoutIds).toEqual(after.xiboLayoutIds);
  });
});

// =====================================================================================

describe("T30a (3) — campagne Xibo supprimée entre la lecture et la réécriture (404)", () => {
  /** Supprime la campagne Xibo dans le simulé juste après la relecture de sa liste (avant le PUT). */
  function deleteAfterRead(times = 1) {
    const real = b.xibo.getCampaignLayoutIds.bind(b.xibo);
    let left = times;
    return vi.spyOn(b.xibo, "getCampaignLayoutIds").mockImplementation(async (id) => {
      const ids = await real(id);
      if (left-- > 0) {
        // Comme Xibo : ses événements partent avec elle.
        for (const e of [...b.mock.state.events.values()]) if (e.campaignId === id) b.mock.state.events.delete(e.eventId);
        b.mock.state.campaigns.delete(id);
      }
      return ids;
    });
  }

  it("recréée dans le même passage : une seule campagne neuve (pas de doublon), layouts dans l'ordre, passages remis, écrans prévenus", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const m2 = await makeMedia("Croissant", b.ids.A);
    const campaign = await createAndSync([m1.id, m2.id], [s1.id, s3.id]);
    const before = await campaignRow(campaign.id);
    const old = before.xiboCampaignId!;
    const name = b.mock.state.campaigns.get(old)!.name!;
    await b.xibo.deleteLayout(before.xiboLayoutIds[0]!);
    deleteAfterRead();
    const from = mark();

    const j = await resync(campaign.id);
    expect(j.status, j.error ?? "").toBe("succeeded");
    expect(j.attempts).toBe(0);
    expect(campaignWrites(from)).toEqual([`PUT /api/campaign/${old}`, "POST /api/campaign"]);
    const after = await campaignRow(campaign.id);
    expect(after.xiboCampaignId).not.toBe(old);
    expect(b.mock.state.campaigns.has(old)).toBe(false);
    expect(mockCampaignsNamed(name).map((c) => c.campaignId)).toEqual([after.xiboCampaignId]);
    const created = b.mock.state.campaigns.get(after.xiboCampaignId!)!;
    expect(created.layoutIds).toEqual(after.xiboLayoutIds);
    expect(created.folderId).toBe(folderOf(b.ids.A).id);
    const recorded = await eventsOf(campaign.id);
    expect(recorded.map((e) => e.displayGroupId).sort()).toEqual([g(s1), g(s3)].sort());
    for (const e of recorded) expect(b.mock.state.events.get(e.xiboEventId)!.campaignId).toBe(after.xiboCampaignId);
    expect([...collected(from)].sort()).toEqual([g(s1), g(s3)].sort());
    expect(b.logs.some((l) => l.level === "warn" && l.message.includes("introuvable à sa réécriture"))).toBe(true);

    // Le passage suivant ne réécrit ni ne recrée rien.
    const next = mark();
    expect((await resync(campaign.id)).status).toBe("succeeded");
    expect(campaignWrites(next)).toEqual([]);
  });

  it("404 mais la campagne existe toujours (le 404 visait autre chose) : pas de campagne neuve, une seule réécriture tentée, échec", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const campaign = await createAndSync([m1.id], [s1.id]);
    const before = await campaignRow(campaign.id);
    const old = before.xiboCampaignId!;
    const name = b.mock.state.campaigns.get(old)!.name!;
    await b.xibo.deleteLayout(before.xiboLayoutIds[0]!);
    b.mock.control({
      type: "http",
      path: `/api/campaign/${old}`,
      method: "PUT",
      status: 404,
      body: JSON.stringify({ error: { message: "Layout not found", code: 404, data: [] } }),
      contentType: "application/json",
    });
    const from = mark();

    const j = await resync(campaign.id);
    expect(j.status).toBe("failed");
    expect(campaignWrites(from)).toEqual([`PUT /api/campaign/${old}`]);
    expect(mockCampaignsNamed(name).map((c) => c.campaignId)).toEqual([old]);
    expect((await campaignRow(campaign.id)).xiboCampaignId).toBe(old);
  });

  it("404 sans le corps d'erreur de Xibo (page HTML) : rien n'est recréé, la tâche échoue", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const campaign = await createAndSync([m1.id], [s1.id]);
    const before = await campaignRow(campaign.id);
    const old = before.xiboCampaignId!;
    await b.xibo.deleteLayout(before.xiboLayoutIds[0]!);
    b.mock.control({ type: "http", path: `/api/campaign/${old}`, method: "PUT", status: 404, body: "<html>Not Found</html>" });
    const lookups = vi.spyOn(b.xibo, "listCampaigns");
    const from = mark();

    const j = await resync(campaign.id);
    expect(j.status).toBe("failed");
    expect(campaignWrites(from)).toEqual([`PUT /api/campaign/${old}`]);
    // Une seule recherche par nom (aucune nouvelle recherche après ce 404).
    expect(lookups.mock.calls.filter(([f]) => f?.name !== undefined && !f.name.endsWith("-")).length).toBe(1);
  });

  it("borne : deux campagnes à nous supprimées l'une après l'autre avant leur réécriture → deux recherches au plus, échec propre, rien créé", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const campaign = await createAndSync([m1.id], [s1.id]);
    const before = await campaignRow(campaign.id);
    const old = before.xiboCampaignId!;
    const name = b.mock.state.campaigns.get(old)!.name!;
    // Doublon à nous (même nom, même dossier), numéro plus grand : choisi en second.
    const twin = nextId(b.mock.state, "campaign");
    b.mock.state.campaigns.set(twin, { campaignId: twin, isLayoutSpecific: 0, layoutIds: [], name, folderId: folderOf(b.ids.A).id });
    await b.xibo.deleteLayout(before.xiboLayoutIds[0]!);
    deleteAfterRead(Number.POSITIVE_INFINITY);
    const lookups = vi.spyOn(b.xibo, "listCampaigns");
    const from = mark();

    const j = await resync(campaign.id);
    expect(j.status).toBe("failed");
    expect(campaignWrites(from)).toEqual([`PUT /api/campaign/${old}`, `PUT /api/campaign/${twin}`]);
    expect(lookups.mock.calls.filter(([f]) => f?.name === name).length).toBe(2);
    expect(mockCampaignsNamed(name)).toEqual([]);
  });
});

// =====================================================================================

describe("T30a (4) — événement perdu renvoyé sans displayGroups", () => {
  it("pas repris : un événement neuf est créé et l'orphelin est retiré dans le même passage", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const campaign = await createAndSync([m1.id], [s1.id]);
    const [lost] = await eventsOf(campaign.id);
    await b.handle.db.delete(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, campaign.id));
    rewriteSchedule((events) => events.map((e) => without(e, "displayGroups")));
    const update = vi.spyOn(b.xibo, "updateScheduleEvent");
    const create = vi.spyOn(b.xibo, "createScheduleEvent");

    expect((await resync(campaign.id)).status).toBe("succeeded");
    expect(update.mock.calls.map(([id]) => id)).not.toContain(lost!.xiboEventId);
    expect(create).toHaveBeenCalledTimes(1);
    expect(b.mock.state.events.has(lost!.xiboEventId)).toBe(false);
    const recorded = await eventsOf(campaign.id);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]!.xiboEventId).not.toBe(lost!.xiboEventId);
    const now = b.mock.state.events.get(recorded[0]!.xiboEventId)!;
    expect(now.displayGroupIds).toEqual([g(s1)]);
    const xc = (await campaignRow(campaign.id)).xiboCampaignId;
    expect([...b.mock.state.events.values()].filter((e) => e.campaignId === xc).map((e) => e.eventId)).toEqual([recorded[0]!.xiboEventId]);
  });
});

// =====================================================================================

describe("T30a (5) — préparation d'écran : numéros de groupes d'écrans lus avec readXiboId", () => {
  const writesFrom = (from: number) => since(from).filter((r) => r.method !== "GET" && !r.path.startsWith("/api/authorize"));
  const adminAlerts = () => b.handle.db.select().from(alerts).where(eq(alerts.type, PREPARE_SCREEN_ALERT));

  it("groupes renvoyés en texte (« \"12\" ») : l'événement étranger de l'écran est retiré, celui de l'écran de B reste", async () => {
    const foreign = addMockEvent({ displayGroupIds: [g(s1)], campaignId: 9999, isPriority: 1, dayPartId: 1 });
    const ofB = structuredClone(addMockEvent({ displayGroupIds: [g(s2)], campaignId: 9998, isPriority: 1, dayPartId: 1 }));
    rewriteSchedule((events) =>
      events.map((e) => ({ ...e, displayGroups: e.displayGroups?.map((x) => ({ ...x, displayGroupId: String(x.displayGroupId) })) })),
    );
    const j = await assign(b.ids.screen1, b.ids.A, "Vitrine");
    expect(j.status, j.error ?? "").toBe("succeeded");
    expect(b.mock.state.events.has(foreign.eventId)).toBe(false);
    expect(b.mock.state.events.get(ofB.eventId)).toEqual(ofB);
    // Seul l'événement « toujours » de l'écran reste sur son groupe.
    const left = [...b.mock.state.events.values()].filter((e) => e.displayGroupIds.includes(g(s1)));
    expect(left.map((e) => [e.eventTypeId, e.dayPartId])).toEqual([[XIBO_EVENT_TYPE.layout, ALWAYS_DAYPART_ID]]);
  });

  it.each([
    ["texte non numérique", "abc"],
    ["décimal en texte", "12.0"],
    ["booléen", true],
    ["vide", ""],
    ["null", null],
  ])("groupe au numéro illisible (%s) : rien supprimé, préparation bloquée, détail en alerte admin", async (_titre, valeur) => {
    // Événement étranger sur l'écran 1, dont un des groupes est renvoyé illisible.
    const foreign = addMockEvent({ displayGroupIds: [g(s1), g(s3)], campaignId: 9999, isPriority: 1, dayPartId: 1 });
    rewriteSchedule((events) =>
      events.map((e) =>
        e.eventId === foreign.eventId ? { ...e, displayGroups: [{ displayGroupId: g(s1) }, { displayGroupId: valeur }] } : e,
      ),
    );
    const before = [...b.mock.state.events.values()].map((e) => structuredClone(e));
    const from = mark();

    const j = await assign(b.ids.screen1, b.ids.A, "Vitrine");
    expect(j.status).toBe("failed");
    expect(j.error).toBe(PREPARATION_BLOCKED);
    expect([...b.mock.state.events.values()]).toEqual(before);
    expect(writesFrom(from).filter((r) => r.method === "DELETE")).toEqual([]);
    const found = await adminAlerts();
    expect(found).toHaveLength(1);
    expect(found[0]!.message).toContain(EVENTS_WITHOUT_GROUPS);
    expect(found[0]!.message).toContain(String(foreign.eventId));
  });
});

// =====================================================================================

describe("T30a (6) — événements non enregistrés : seulement le type « campagne », même si Xibo renvoie tout le planning", () => {
  async function setup() {
    const m1 = await makeMedia("Café", b.ids.A);
    const campaign = await createAndSync([m1.id], [s1.id]);
    const xc = (await campaignRow(campaign.id)).xiboCampaignId!;
    // Événements d'AUTRES types qui visent notre campagne Xibo (ou rien) sur l'écran de A.
    const command = addMockEvent({ eventTypeId: 2, campaignId: xc, displayGroupIds: [g(s1)] });
    const layoutType = addMockEvent({ eventTypeId: XIBO_EVENT_TYPE.layout, campaignId: xc, displayGroupIds: [g(s1)] });
    const typeAsText = addMockEvent({ eventTypeId: 2, campaignId: xc, displayGroupIds: [g(s3)] });
    // Événement de type campagne non enregistré (création dont la réponse s'est perdue) : lui doit partir.
    const orphan = addMockEvent({ eventTypeId: XIBO_EVENT_TYPE.campaign, campaignId: xc, displayGroupIds: [g(s3)] });
    b.mock.state.scheduleFiltersIgnored = true;
    // Le type peut aussi être renvoyé en texte : « "5" » reste reconnu, « "2" » reste un autre type.
    rewriteSchedule((events) =>
      events.map((e) => (e.eventId === typeAsText.eventId || e.eventId === orphan.eventId ? { ...e, eventTypeId: String(e.eventTypeId) } : e)),
    );
    const others = [command, layoutType, typeAsText].map((e) => structuredClone(e));
    return { campaign, xc, others, orphan };
  }

  it("synchro (campagne active) : commande planifiée et événement « layout » sur notre campagne Xibo gardés, orphelin de type campagne retiré", async () => {
    const { campaign, others, orphan } = await setup();
    const del = vi.spyOn(b.xibo, "deleteScheduleEvent");
    expect((await resync(campaign.id)).status).toBe("succeeded");
    for (const e of others) expect(b.mock.state.events.get(e.eventId)).toEqual(e);
    for (const e of others) expect(del.mock.calls.map(([id]) => id)).not.toContain(e.eventId);
    expect(b.mock.state.events.has(orphan.eventId)).toBe(false);
  });

  it("pause : seuls nos événements de type campagne sont retirés, les autres types restent", async () => {
    const { campaign, xc, others, orphan } = await setup();
    await b.handle.db.update(campaigns).set({ status: "paused" }).where(eq(campaigns.id, campaign.id));
    expect((await resync(campaign.id)).status).toBe("succeeded");
    for (const e of others) expect(b.mock.state.events.get(e.eventId)).toEqual(e);
    expect(b.mock.state.events.has(orphan.eventId)).toBe(false);
    const left = [...b.mock.state.events.values()].filter((e) => e.campaignId === xc).map((e) => e.eventId);
    expect(left.sort()).toEqual(others.map((e) => e.eventId).sort());
  });
});
