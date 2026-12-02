// T27 : la campagne Xibo RÉUTILISÉE d'une campagne Tevee garde exactement nos
// layouts, dans l'ordre. Xibo retire de la campagne un layout supprimé à la
// main ; à la synchro suivante, la liste est relue (GET /campaign,
// embed=layouts) et rétablie en une écriture (PUT /campaign/{id},
// manageLayouts=1) si elle diffère, puis les écrans sont prévenus
// (collectNow). Aussi : identifiants renvoyés en texte reconnus, reprise d'un
// événement perdu refiltrée par groupe et par type, isolation. Xibo simulé.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { createCampaign, type CampaignFormInput } from "@/server/campaigns/service";
import { campaignXiboEvents, campaigns, jobs, media, screens } from "@/server/db/schema";
import { assignScreen } from "@/server/screens/assignment";
import {
  clientFolderName,
  XIBO_EVENT_TYPE,
  XiboUnexpectedResponseError,
  type XiboCampaign,
  type XiboScheduleEvent,
} from "@/server/xibo";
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
  await b?.close();
});
afterAll(closeSharedDatabase);

const NOW = new Date("2026-10-01T10:00:00Z");
type Screen = typeof screens.$inferSelect;
type Media = typeof media.$inferSelect;

const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const campaignRow = async (id: string) => (await b.handle.db.select().from(campaigns).where(eq(campaigns.id, id)))[0]!;
const folderOf = (clientId: string) => [...b.mock.state.folders.values()].find((f) => f.text === clientFolderName(clientId))!;
const xiboCampaignOf = async (id: string) => b.mock.state.campaigns.get((await campaignRow(id)).xiboCampaignId!)!;

const COLLECT = /^\/api\/displaygroup\/(\d+)\/action\/collectNow$/;
const mark = () => b.mock.requests().length;
const since = (from: number) => b.mock.requests().slice(from);
const collected = (from: number) =>
  since(from).flatMap((r) => {
    const m = r.method === "POST" ? COLLECT.exec(r.path) : null;
    return m ? [Number(m[1])] : [];
  });
const campaignWrites = (from: number) =>
  since(from).filter((r) => r.method !== "GET" && /^\/api\/campaign(\/|$)/.test(r.path)).map((r) => `${r.method} ${r.path}`);

async function runAll(maxRuns = 60) {
  for (let i = 0; i < maxRuns; i++) if (!(await runNextJob(b.deps, JOB_HANDLERS))) return;
}

async function prepare(screenId: string, clientId: string, name: string): Promise<Screen> {
  await b.handle.db.update(screens).set({ clientId: null, restaurantId: null }).where(eq(screens.id, screenId));
  const { job: j } = await assignScreen(b.ctx.admin, screenId, clientId, name, { data, storageDir: b.deps.config.storageDir });
  await runAll();
  expect((await job(j.id)).status).toBe("succeeded");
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

/** Nouvelle synchro (comme une demande de mise à jour) ; renvoie le statut de la tâche. */
async function resync(campaignId: string) {
  const [j] = await b.handle.db
    .insert(jobs)
    .values({ type: "sync_campaign", clientId: b.ids.A, createdByRole: "system", payload: { campaignId, syncRequests: 0 } })
    .returning();
  await runAll();
  return (await job(j!.id)).status;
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

describe("T27 — liste des layouts de la campagne Xibo réutilisée", () => {
  it("layout supprimé à la main puis resynchro : campagne Xibo = nouveaux layouts dans l'ordre, collectNow une fois par groupe", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const m2 = await makeMedia("Croissant", b.ids.A);
    const campaign = await createAndSync([m1.id, m2.id], [s1.id, s3.id]);
    const before = await campaignRow(campaign.id);
    expect(before.xiboLayoutIds).toHaveLength(2);
    await b.xibo.deleteLayout(before.xiboLayoutIds[0]!);
    expect((await xiboCampaignOf(campaign.id)).layoutIds).toEqual([before.xiboLayoutIds[1]]);

    const from = mark();
    expect(await resync(campaign.id)).toBe("succeeded");
    const after = await campaignRow(campaign.id);
    expect(after.xiboCampaignId).toBe(before.xiboCampaignId);
    expect(after.xiboLayoutIds[0]).not.toBe(before.xiboLayoutIds[0]);
    expect(after.xiboLayoutIds[1]).toBe(before.xiboLayoutIds[1]);
    expect((await xiboCampaignOf(campaign.id)).layoutIds).toEqual(after.xiboLayoutIds);
    // Une seule écriture sur la campagne Xibo : la liste complète, sans en recréer une.
    expect(campaignWrites(from)).toEqual([`PUT /api/campaign/${before.xiboCampaignId}`]);
    // Écrans de la campagne prévenus une fois chacun ; jamais l'écran de B.
    const sent = collected(from);
    expect([...sent].sort()).toEqual([g(s1), g(s3)].sort());
    expect(sent).not.toContain(g(s2));
    // collectNow après l'écriture de la liste.
    const reqs = since(from);
    const put = reqs.findIndex((r) => r.method === "PUT" && r.path === `/api/campaign/${before.xiboCampaignId}`);
    const firstCollect = reqs.findIndex((r) => r.method === "POST" && COLLECT.test(r.path));
    expect(put).toBeGreaterThanOrEqual(0);
    expect(firstCollect).toBeGreaterThan(put);
  });

  it("trois designs, layout du milieu retiré : l'ordre est rétabli", async () => {
    const ms = [await makeMedia("Un", b.ids.A), await makeMedia("Deux", b.ids.A), await makeMedia("Trois", b.ids.A)];
    const campaign = await createAndSync(
      ms.map((m) => m.id),
      [s1.id],
    );
    const before = await campaignRow(campaign.id);
    await b.xibo.deleteLayout(before.xiboLayoutIds[1]!);
    expect((await xiboCampaignOf(campaign.id)).layoutIds).toEqual([before.xiboLayoutIds[0], before.xiboLayoutIds[2]]);

    expect(await resync(campaign.id)).toBe("succeeded");
    const after = await campaignRow(campaign.id);
    expect(after.xiboLayoutIds[0]).toBe(before.xiboLayoutIds[0]);
    expect(after.xiboLayoutIds[1]).not.toBe(before.xiboLayoutIds[1]);
    expect(after.xiboLayoutIds[2]).toBe(before.xiboLayoutIds[2]);
    // Le nouveau layout est AU MILIEU, pas ajouté à la fin.
    expect((await xiboCampaignOf(campaign.id)).layoutIds).toEqual(after.xiboLayoutIds);
  });

  it("ordre changé à la main dans Xibo : rétabli", async () => {
    const ms = [await makeMedia("Un", b.ids.A), await makeMedia("Deux", b.ids.A), await makeMedia("Trois", b.ids.A)];
    const campaign = await createAndSync(
      ms.map((m) => m.id),
      [s1.id],
    );
    const row = await campaignRow(campaign.id);
    b.mock.state.campaigns.get(row.xiboCampaignId!)!.layoutIds = [...row.xiboLayoutIds].reverse();
    const from = mark();
    expect(await resync(campaign.id)).toBe("succeeded");
    expect((await xiboCampaignOf(campaign.id)).layoutIds).toEqual(row.xiboLayoutIds);
    expect(campaignWrites(from)).toEqual([`PUT /api/campaign/${row.xiboCampaignId}`]);
  });

  it("liste déjà correcte : aucune écriture sur la campagne Xibo, collectNow inchangé (une fois par groupe, dû aux événements)", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const m2 = await makeMedia("Croissant", b.ids.A);
    const campaign = await createAndSync([m1.id, m2.id], [s1.id, s3.id]);
    const before = await campaignRow(campaign.id);
    const setLayouts = vi.spyOn(b.xibo, "setCampaignLayouts");
    const read = vi.spyOn(b.xibo, "getCampaignLayoutIds");

    const from = mark();
    expect(await resync(campaign.id)).toBe("succeeded");
    expect(read).toHaveBeenCalledTimes(1);
    expect(setLayouts).not.toHaveBeenCalled();
    expect(campaignWrites(from)).toEqual([]);
    expect((await xiboCampaignOf(campaign.id)).layoutIds).toEqual(before.xiboLayoutIds);
    expect([...collected(from)].sort()).toEqual([g(s1), g(s3)].sort());
    // Rien n'est signalé comme « liste rétablie » au journal.
    expect(b.logs.some((l) => l.message.includes("liste rétablie"))).toBe(false);
  });

  it("layout en trop ajouté à la main (et doublon) : retiré", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const m2 = await makeMedia("Croissant", b.ids.A);
    const campaign = await createAndSync([m1.id, m2.id], [s1.id]);
    const row = await campaignRow(campaign.id);
    // Un autre layout de A (layout d'écran) ajouté à la main, et un doublon.
    const screenLayout = [...b.mock.state.layouts.values()].find(
      (l) => !row.xiboLayoutIds.includes(l.layoutId) && l.folderId === folderOf(b.ids.A).id,
    );
    const extra = screenLayout?.layoutId ?? [...b.mock.state.layouts.keys()].find((id) => !row.xiboLayoutIds.includes(id))!;
    b.mock.state.campaigns.get(row.xiboCampaignId!)!.layoutIds = [row.xiboLayoutIds[0]!, extra, row.xiboLayoutIds[1]!, row.xiboLayoutIds[1]!];

    expect(await resync(campaign.id)).toBe("succeeded");
    expect((await xiboCampaignOf(campaign.id)).layoutIds).toEqual(row.xiboLayoutIds);
    // Le layout en trop est seulement retiré de la campagne, pas supprimé.
    expect(b.mock.state.layouts.has(extra)).toBe(true);
  });

  it("campagne Xibo neuve (créée avec ses layouts) : pas de relecture ni de réécriture", async () => {
    const read = vi.spyOn(b.xibo, "getCampaignLayoutIds");
    const setLayouts = vi.spyOn(b.xibo, "setCampaignLayouts");
    const m1 = await makeMedia("Café", b.ids.A);
    const campaign = await createAndSync([m1.id], [s1.id]);
    expect(read).not.toHaveBeenCalled();
    expect(setLayouts).not.toHaveBeenCalled();
    const row = await campaignRow(campaign.id);
    expect((await xiboCampaignOf(campaign.id)).layoutIds).toEqual(row.xiboLayoutIds);
  });

  it("lecture illisible (forme inattendue) : la liste complète est réécrite, jamais vidée ; détail au journal", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const campaign = await createAndSync([m1.id], [s1.id]);
    const row = await campaignRow(campaign.id);
    b.mock.control({
      type: "http",
      path: "/api/campaign",
      method: "GET",
      status: 200,
      // `layouts` absent : on ne sait pas ce que contient la campagne.
      body: JSON.stringify([{ campaignId: row.xiboCampaignId, campaign: "x", isLayoutSpecific: 0 }]),
      contentType: "application/json",
      // La 1re lecture (recherche par nom) passe ; la 2e (embed=layouts) est illisible.
      skip: 1,
      times: 1,
    });
    const from = mark();
    expect(await resync(campaign.id)).toBe("succeeded");
    expect(campaignWrites(from)).toEqual([`PUT /api/campaign/${row.xiboCampaignId}`]);
    expect((await xiboCampaignOf(campaign.id)).layoutIds).toEqual(row.xiboLayoutIds);
    expect(b.logs.some((l) => l.level === "warn" && l.message.includes("illisibles"))).toBe(true);
  });

  it("panne Xibo pendant la réécriture : la tâche échoue (réessayable), pas de faux « réussi » ; la suivante rétablit", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const campaign = await createAndSync([m1.id], [s1.id]);
    const before = await campaignRow(campaign.id);
    await b.xibo.deleteLayout(before.xiboLayoutIds[0]!);
    b.mock.control({ type: "http", path: `/api/campaign/${before.xiboCampaignId}`, method: "PUT", status: 500 });
    const [j] = await b.handle.db
      .insert(jobs)
      .values({ type: "sync_campaign", clientId: b.ids.A, createdByRole: "system", payload: { campaignId: campaign.id, syncRequests: 0 } })
      .returning();
    await runNextJob(b.deps, JOB_HANDLERS);
    expect((await job(j!.id)).status).not.toBe("succeeded");
    expect((await xiboCampaignOf(campaign.id)).layoutIds).toEqual([]);
    b.mock.clearFaults();
    await runAll();
    expect((await job(j!.id)).status).toBe("succeeded");
    const after = await campaignRow(campaign.id);
    expect((await xiboCampaignOf(campaign.id)).layoutIds).toEqual(after.xiboLayoutIds);
    expect(after.xiboLayoutIds).toHaveLength(1);
  });
});

// =====================================================================================

describe("T27 — identifiants renvoyés en texte par Xibo", () => {
  it("client : layouts lus en texte (« \"42\" ») et triés par displayOrder", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const m2 = await makeMedia("Croissant", b.ids.A);
    const campaign = await createAndSync([m1.id, m2.id], [s1.id]);
    const row = await campaignRow(campaign.id);
    const [l1, l2] = row.xiboLayoutIds;
    b.mock.control({
      type: "http",
      path: "/api/campaign",
      method: "GET",
      status: 200,
      body: JSON.stringify([
        { campaignId: String(row.xiboCampaignId), campaign: "x", isLayoutSpecific: "0", numberLayouts: "2", layouts: [
          { layoutId: String(l2), displayOrder: "2" },
          { layoutId: String(l1), displayOrder: "1" },
        ] },
      ]),
      contentType: "application/json",
      times: 1,
    });
    expect(await b.xibo.getCampaignLayoutIds(row.xiboCampaignId!)).toEqual([l1, l2]);
  });

  it("client : réponse illisible → erreur « réponse inattendue », jamais une liste vide", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const campaign = await createAndSync([m1.id], [s1.id]);
    const id = (await campaignRow(campaign.id)).xiboCampaignId!;
    const cases: unknown[] = [
      [],
      [{ campaignId: id + 1, layouts: [] }],
      [{ campaignId: id, layouts: [{ layoutId: "12a" }] }],
      [{ campaignId: id, layouts: [{ layoutId: 0 }] }],
      [{ campaignId: id, layouts: "aucun" }],
      [{ campaignId: id, numberLayouts: 1, layouts: [] }],
      [{ campaignId: id, layouts: [] }, { campaignId: String(id), layouts: [] }],
    ];
    for (const body of cases) {
      b.mock.control({ type: "http", path: "/api/campaign", method: "GET", status: 200, body: JSON.stringify(body), contentType: "application/json", times: 1 });
      await expect(b.xibo.getCampaignLayoutIds(id), JSON.stringify(body)).rejects.toBeInstanceOf(XiboUnexpectedResponseError);
    }
    b.mock.clearFaults();
    // Une campagne vraiment vide est lisible : [].
    b.mock.state.campaigns.get(id)!.layoutIds = [];
    expect(await b.xibo.getCampaignLayoutIds(id)).toEqual([]);
  });

  it("client : refuse d'écrire une liste vide (aucun appel à Xibo)", async () => {
    const from = mark();
    await expect(b.xibo.setCampaignLayouts(700, { name: "x", layoutIds: [] })).rejects.toThrow(/vide/);
    expect(since(from)).toEqual([]);
  });

  it("worker : campagne Xibo, dossier et événements en texte → reconnus (pas de doublon, campagne actuelle jamais supprimée)", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const campaign = await createAndSync([m1.id], [s1.id]);
    const before = await campaignRow(campaign.id);
    const eventsBefore = b.mock.state.events.size;
    const asText = <T>(v: T) => String(v) as unknown as T;
    const listCampaigns = b.xibo.listCampaigns.bind(b.xibo);
    vi.spyOn(b.xibo, "listCampaigns").mockImplementation(async (f) =>
      (await listCampaigns(f)).map(
        (x): XiboCampaign => ({ ...x, campaignId: asText(x.campaignId), isLayoutSpecific: asText(x.isLayoutSpecific), folderId: asText(x.folderId) }),
      ),
    );
    const listEvents = b.xibo.listScheduleEvents.bind(b.xibo);
    vi.spyOn(b.xibo, "listScheduleEvents").mockImplementation(async (f) =>
      (await listEvents(f)).map(
        (e): XiboScheduleEvent => ({
          ...e,
          eventId: asText(e.eventId),
          campaignId: asText(e.campaignId),
          eventTypeId: asText(e.eventTypeId),
          displayGroups: e.displayGroups?.map((x) => ({ ...x, displayGroupId: asText(x.displayGroupId) })),
        }),
      ),
    );
    // Événement « perdu » : présent dans Xibo, oublié en base.
    await b.handle.db.delete(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, campaign.id));

    const from = mark();
    expect(await resync(campaign.id)).toBe("succeeded");
    const after = await campaignRow(campaign.id);
    expect(after.xiboCampaignId).toBe(before.xiboCampaignId);
    expect(b.mock.state.campaigns.has(before.xiboCampaignId!)).toBe(true);
    expect(campaignWrites(from)).toEqual([]);
    // L'événement perdu est repris (pas recréé, pas supprimé).
    expect(since(from).filter((r) => r.method === "POST" && r.path === "/api/schedule")).toEqual([]);
    expect(since(from).filter((r) => r.method === "DELETE" && r.path.startsWith("/api/schedule/"))).toEqual([]);
    expect(b.mock.state.events.size).toBe(eventsBefore);
    const recorded = await b.handle.db.select().from(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, campaign.id));
    expect(recorded).toHaveLength(1);
    expect(typeof recorded[0]!.xiboEventId).toBe("number");
    expect(b.mock.state.events.has(recorded[0]!.xiboEventId)).toBe(true);
  });
});

// =====================================================================================

describe("T27 — reprise d'un événement perdu : refiltrée par groupe d'écrans et par type", () => {
  it("ignore un événement d'un autre groupe, d'un autre type ou partagé avec un autre groupe (Xibo qui ignore ses filtres)", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const campaign = await createAndSync([m1.id], [s1.id]);
    const row = await campaignRow(campaign.id);
    // L'événement de s1 a disparu de Xibo ET de la base : il faut en créer un.
    const [ev] = await b.handle.db.select().from(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, campaign.id));
    await b.xibo.deleteScheduleEvent(ev!.xiboEventId);
    await b.handle.db.delete(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, campaign.id));
    const xc = row.xiboCampaignId!;
    const base = { fromDt: null, toDt: null, isPriority: 1, displayOrder: 0, dayPartId: 0, recurrenceType: null, recurrenceDetail: null, recurrenceRange: null, recurrenceRepeatsOn: null };
    // Faux événements (numéros petits : ils seraient pris en premier par `lowest`).
    const fakes: XiboScheduleEvent[] = [
      { ...base, eventId: 1, eventTypeId: XIBO_EVENT_TYPE.campaign, campaignId: xc, displayGroups: [{ displayGroupId: g(s3) }] },
      { ...base, eventId: 2, eventTypeId: XIBO_EVENT_TYPE.layout, campaignId: xc, displayGroups: [{ displayGroupId: g(s1) }] },
      { ...base, eventId: 3, eventTypeId: XIBO_EVENT_TYPE.campaign, campaignId: xc, displayGroups: [{ displayGroupId: g(s1) }, { displayGroupId: g(s2) }] },
      { ...base, eventId: 4, eventTypeId: XIBO_EVENT_TYPE.campaign, campaignId: xc + 1, displayGroups: [{ displayGroupId: g(s1) }] },
      { ...base, eventId: 5, eventTypeId: XIBO_EVENT_TYPE.campaign, campaignId: xc },
    ];
    const listEvents = b.xibo.listScheduleEvents.bind(b.xibo);
    vi.spyOn(b.xibo, "listScheduleEvents").mockImplementation(async (f) => [...fakes, ...(await listEvents(f))]);
    const update = vi.spyOn(b.xibo, "updateScheduleEvent");
    const create = vi.spyOn(b.xibo, "createScheduleEvent");

    expect(await resync(campaign.id)).toBe("succeeded");
    // Aucun faux événement repris (ni modifié, ni enregistré) : un événement neuf est créé pour s1.
    const updated = update.mock.calls.map(([id]) => id);
    for (const f of fakes) expect(updated).not.toContain(f.eventId);
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0]![0].displayGroupIds).toEqual([g(s1)]);
    const recorded = await b.handle.db.select().from(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, campaign.id));
    expect(recorded).toHaveLength(1);
    expect(fakes.map((f) => f.eventId)).not.toContain(recorded[0]!.xiboEventId);
    expect(b.mock.state.events.get(recorded[0]!.xiboEventId)!.displayGroupIds).toEqual([g(s1)]);
  });

  it("reprend bien un vrai événement perdu du bon groupe et du bon type", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const campaign = await createAndSync([m1.id], [s1.id]);
    const [ev] = await b.handle.db.select().from(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, campaign.id));
    await b.handle.db.delete(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, campaign.id));
    const create = vi.spyOn(b.xibo, "createScheduleEvent");
    expect(await resync(campaign.id)).toBe("succeeded");
    expect(create).not.toHaveBeenCalled();
    const recorded = await b.handle.db.select().from(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, campaign.id));
    expect(recorded.map((r) => r.xiboEventId)).toEqual([ev!.xiboEventId]);
  });
});

// =====================================================================================

describe("T27 — isolation : la campagne Xibo d'un autre client n'est jamais lue pour modification ni modifiée", () => {
  /** Campagne Xibo au nom EXACT du contenu de A, mais rangée dans le dossier de B. */
  function campaignOfBNamed(name: string, layoutIds: number[]) {
    const s = b.mock.state;
    const campaignId = nextId(s, "campaign");
    s.campaigns.set(campaignId, { campaignId, isLayoutSpecific: 0, layoutIds, name, folderId: folderOf(b.ids.B).id });
    return campaignId;
  }
  const layoutOfB = () => [...b.mock.state.layouts.values()].find((l) => l.folderId === folderOf(b.ids.B).id)!.layoutId;

  it("même nom exact dans le dossier de B, liste de A à rétablir : seule la campagne Xibo de A est lue et réécrite", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const campaign = await createAndSync([m1.id], [s1.id]);
    const row = await campaignRow(campaign.id);
    const base = `${campaignObjectPrefix(campaign.id)}${contentSignature([m1.xiboMediaId!])}`;
    expect(b.mock.state.campaigns.get(row.xiboCampaignId!)!.name).toBe(base);
    const ofB = campaignOfBNamed(base, [layoutOfB()]);
    const layoutsOfB = [...b.mock.state.campaigns.get(ofB)!.layoutIds];
    await b.xibo.deleteLayout(row.xiboLayoutIds[0]!);
    const read = vi.spyOn(b.xibo, "getCampaignLayoutIds");
    const setLayouts = vi.spyOn(b.xibo, "setCampaignLayouts");

    expect(await resync(campaign.id)).toBe("succeeded");
    expect(read.mock.calls.map(([id]) => id)).toEqual([row.xiboCampaignId]);
    expect(setLayouts.mock.calls.map(([id]) => id)).toEqual([row.xiboCampaignId]);
    expect(b.mock.state.campaigns.get(ofB)!.layoutIds).toEqual(layoutsOfB);
    expect(b.mock.state.campaigns.get(ofB)!.folderId).toBe(folderOf(b.ids.B).id);
    const after = await campaignRow(campaign.id);
    expect((await xiboCampaignOf(campaign.id)).layoutIds).toEqual(after.xiboLayoutIds);
  });

  it("campagne Xibo de A supprimée à la main, seule celle de B porte le nom : A en crée une neuve, celle de B intacte", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const campaign = await createAndSync([m1.id], [s1.id]);
    const row = await campaignRow(campaign.id);
    const base = b.mock.state.campaigns.get(row.xiboCampaignId!)!.name!;
    await b.xibo.deleteCampaign(row.xiboCampaignId!);
    const ofB = campaignOfBNamed(base, [layoutOfB()]);
    const layoutsOfB = [...b.mock.state.campaigns.get(ofB)!.layoutIds];
    const read = vi.spyOn(b.xibo, "getCampaignLayoutIds");
    const setLayouts = vi.spyOn(b.xibo, "setCampaignLayouts");

    expect(await resync(campaign.id)).toBe("succeeded");
    expect(read).not.toHaveBeenCalled();
    expect(setLayouts).not.toHaveBeenCalled();
    const after = await campaignRow(campaign.id);
    expect(after.xiboCampaignId).not.toBe(ofB);
    expect(b.mock.state.campaigns.get(ofB)!.layoutIds).toEqual(layoutsOfB);
    expect(b.mock.state.campaigns.get(after.xiboCampaignId!)!.folderId).toBe(folderOf(b.ids.A).id);
    expect((await xiboCampaignOf(campaign.id)).layoutIds).toEqual(after.xiboLayoutIds);
  });
});
