// T95 : reprises du ménage d'arrêt de T93 (`cleanupAfterStop`), contre le Xibo simulé.
// - point 2 : médias pas prêts (`wanted` nul) après une mise à jour ratée, puis
//   arrêt : rien d'effacé à tort, arrêt réussi, reprise propre ;
// - point 3 : panne de la base en lisant les médias de la campagne pendant
//   l'arrêt : l'arrêt réussit, une ligne au journal, ménage refait plus tard ;
// - point 4 : panne de Xibo pendant les lectures du ménage d'une simple
//   modification en pause : la ligne du journal dit que les restes n'ont pas
//   été vérifiés (pas « ancien contenu pas encore retiré ») ;
// - point 5 : contenu gardé enregistré et restes oubliés en une seule écriture ;
// - point 6 : mise à jour ratée après enregistrement, puis une autre ratée avant
//   toute construction, puis arrêt : rien n'est effacé, les anciennes photos
//   restent refusées à la suppression jusqu'à la reprise.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { setClientActive } from "@/server/admin/management";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { createCampaign, pauseCampaign, resumeCampaign, updateCampaign, type CampaignFormInput } from "@/server/campaigns/service";
import { campaignMedia, campaignXiboEvents, campaigns, jobs, media, screens } from "@/server/db/schema";
import { deleteMedia } from "@/server/media/delete";
import { assignScreen } from "@/server/screens/assignment";
import { JOB_HANDLERS } from "./jobs/handlers";
import { IN_USE_IN_XIBO } from "./jobs/media";
import { runNextJob } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const NOW = new Date("2026-10-01T10:00:00Z");
type Form = Partial<CampaignFormInput>;
type Screen = typeof screens.$inferSelect;
type Media = typeof media.$inferSelect;

let b: Bench;
let data: DataAccess;
let s1: Screen;
let s3: Screen;
let m1: Media;
let m2: Media;
let m3: Media;

beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0, scheduleRecheckMs: 7 });
  data = createDataAccess(b.handle.db);
  s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
  s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
  m1 = await makeMedia("Promo café");
  m2 = await makeMedia("Menu midi");
  m3 = await makeMedia("Dessert");
  b.deps.sleep = async () => undefined;
});
afterEach(async () => {
  vi.restoreAllMocks();
  await b?.close();
});
afterAll(closeSharedDatabase);

async function runAll(max = 40) {
  for (let i = 0; i < max; i++) if (!(await runNextJob(b.deps, JOB_HANDLERS))) return;
  throw new Error("file de tâches jamais vide");
}
async function prepare(screenId: string, clientId: string, name: string) {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
  await assignScreen(b.ctx.admin, screenId, clientId, name, { data, storageDir: b.deps.config.storageDir });
  await runAll();
  return (await b.handle.db.select().from(screens).where(eq(screens.id, screenId)))[0]!;
}
async function makeMedia(name: string) {
  const id = nextId(b.mock.state, "media");
  b.mock.state.media.set(id, {
    mediaId: id, name: `tevee-media-${name}`, mediaType: "image", storedAs: `${id}.bin`, fileName: name, fileSize: 10,
    duration: 10, retired: 0, folderId: 1, tags: null, contentType: "image/png", bytes: new Uint8Array([1]),
  });
  const values = { clientId: b.ids.A, name, type: "image" as const, sizeBytes: 10, mimeType: "image/png", xiboMediaId: id };
  return (await b.handle.db.insert(media).values(values).returning())[0]!;
}

const formA = (patch: Form = {}): CampaignFormInput => ({
  name: "Happy hour", frequency: "daily", allDay: false, startTime: "17:00", endTime: "19:00",
  startDate: "2026-12-01", endDate: "2026-12-31", mode: "replace", mediaIds: [m1.id], screenIds: [s1.id, s3.id], ...patch,
});
const rowOf = async (id: string) => (await b.handle.db.select().from(campaigns).where(eq(campaigns.id, id)))[0]!;
const jobRow = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const lastSync = async () =>
  (await b.handle.db.select().from(jobs).where(eq(jobs.type, "sync_campaign"))).sort((x, y) => +y.createdAt - +x.createdAt)[0]!;
const recorded = async (id: string) =>
  (await b.handle.db.select().from(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, id))).map((r) => r.xiboEventId).sort((x, y) => x - y);
const warns = () => b.logs.filter((l) => l.level === "warn").map((l) => l.message);
const leftLogs = () => warns().filter((m) => m.includes("ancien contenu pas encore retiré"));
const uncheckedLogs = () => warns().filter((m) => m.includes("restes d'un ancien contenu non vérifiés"));
const mediaDeps = () => ({ data, storageDir: b.deps.config.storageDir }) as Parameters<typeof deleteMedia>[2];

async function createdA() {
  const { campaign } = await createCampaign(b.ctx.a, formA(), { data, now: NOW });
  await runAll();
  const row = await rowOf(campaign.id);
  expect(row.xiboLayoutIds).toHaveLength(1);
  return { id: campaign.id, old: row.xiboCampaignId!, oldLayout: row.xiboLayoutIds[0]! };
}

/** Tout ce que Xibo a pour cette campagne (numéros), passages compris. */
function contentsOf(id: string) {
  const s = b.mock.state;
  const xibo = [...s.campaigns.values()].filter((c) => c.name?.includes(id)).map((c) => c.campaignId).sort((x, y) => x - y);
  return {
    campaigns: xibo,
    layouts: [...s.layouts.values()].filter((l) => l.layout.includes(id)).map((l) => l.layoutId).sort((x, y) => x - y),
    playlists: [...s.playlists.values()].filter((p) => p.name.includes(id)).map((p) => p.playlistId).sort((x, y) => x - y),
    events: [...s.events.values()].filter((e) => xibo.includes(e.campaignId!)).map((e) => e.eventId).sort((x, y) => x - y),
  };
}

/** Remise à l'écran propre : un passage par écran, sur le contenu des médias `on`, rien d'autre. */
async function expectCleanRestart(id: string, on: Media[]) {
  const row = await rowOf(id);
  const events = await recorded(id);
  expect(events).toHaveLength(2);
  for (const e of events) expect(b.mock.state.events.get(e)?.campaignId).toBe(row.xiboCampaignId);
  const groups = events.flatMap((e) => b.mock.state.events.get(e)!.displayGroupIds).sort();
  expect(groups).toEqual([s1.xiboDisplayGroupId!, s3.xiboDisplayGroupId!].sort());
  const now = contentsOf(id);
  expect(now.campaigns).toEqual([row.xiboCampaignId]);
  expect(now.layouts).toHaveLength(on.length);
  expect(now.playlists).toHaveLength(on.length);
  expect(row).toMatchObject({ xiboContentKey: `playlist:${on.map((m) => m.xiboMediaId).join(",")}`, xiboPreviousCampaigns: [] });
  const widgets = [...b.mock.state.widgets.values()].filter((w) => now.playlists.includes(w.playlistId));
  expect(widgets.flatMap((w) => w.mediaIds).sort()).toEqual(on.map((m) => m.xiboMediaId).sort());
}

const STOPS: [string, (id: string) => Promise<unknown>, (id: string) => Promise<unknown>][] = [
  ["pause", (id) => pauseCampaign(b.ctx.a, id, { data }), (id) => resumeCampaign(b.ctx.a, id, { data, now: NOW })],
  [
    "client désactivé",
    () => setClientActive(b.ctx.admin, b.ids.A, false, { data, now: NOW }),
    () => setClientActive(b.ctx.admin, b.ids.A, true, { data, now: NOW }),
  ],
];

type Failure = { path: string; method: "PUT" | "POST" };
/** Panne après l'enregistrement du nouveau contenu (écriture des passages). */
const AFTER_SAVE: Failure = { path: "/api/schedule/*", method: "PUT" };
/** Panne avant l'enregistrement, nouveau contenu construit en partie (création de la campagne Xibo). */
const BEFORE_SAVE: Failure = { path: "/api/campaign", method: "POST" };
/** Panne avant toute construction du nouveau contenu (création de la playlist). */
const NOTHING_BUILT: Failure = { path: "/api/playlist", method: "POST" };

/** Mise à jour du visuel ratée : Xibo en panne à chaque essai (échec au 3e). */
async function failedUpdate(id: string, f: Failure, mediaIds: string[]) {
  b.mock.control({ type: "http", path: f.path, method: f.method, status: 503 });
  const { job } = await updateCampaign(b.ctx.a, id, formA({ mediaIds }), { data, now: NOW });
  await runAll();
  expect(await jobRow(job.id)).toMatchObject({ status: "failed", attempts: 3 });
  b.mock.clearFaults();
}

/** Toutes les suppressions demandées à Xibo à partir de maintenant. */
function recordDeletes() {
  const deleted: number[] = [];
  for (const what of ["deleteCampaign", "deleteLayout", "deletePlaylist"] as const) {
    const original = b.xibo[what].bind(b.xibo);
    vi.spyOn(b.xibo, what).mockImplementation(async (n: number) => {
      deleted.push(n);
      await original(n);
    });
  }
  return deleted;
}

/** Erreur de la base sur la lecture des médias de la campagne (`campaign_media`), tant que `armed.on`. */
function failCampaignMediaReads() {
  const armed = { on: true, hits: 0 };
  const db = b.handle.db;
  const select = db.select.bind(db);
  vi.spyOn(db, "select").mockImplementation(((...args: Parameters<typeof db.select>) => {
    const query = select(...args);
    const from = query.from.bind(query);
    (query as { from: unknown }).from = (table: unknown) => {
      if (armed.on && table === campaignMedia) {
        armed.hits++;
        throw new Error("base en panne (test T95)");
      }
      return from(table as never);
    };
    return query;
  }) as typeof db.select);
  return armed;
}

describe("T95 point 2 — médias pas prêts après une mise à jour ratée, puis arrêt", () => {
  it.each(STOPS)("%s après une panne une fois le nouveau contenu enregistré : l'ancien part, le nouveau reste ; reprise propre", async (_t, stop, restart) => {
    const { id, old, oldLayout } = await createdA();
    await failedUpdate(id, AFTER_SAVE, [m2.id]);
    const before = await rowOf(id);
    expect(before.xiboContentKey).toBe(`playlist:${m2.xiboMediaId}`);
    // Le nouveau média n'est plus prêt (par exemple renvoyé, en cours de traitement) : `wanted` est nul.
    await b.handle.db.update(media).set({ xiboMediaId: null }).where(eq(media.id, m2.id));
    await stop(id);
    await runAll();
    expect(await lastSync()).toMatchObject({ status: "succeeded", error: null });
    expect([...leftLogs(), ...uncheckedLogs()]).toEqual([]);
    // Contenu enregistré (celui de m2, que la reprise remettra à l'écran) gardé ; l'ancien (m1) effacé.
    expect(b.mock.state.campaigns.has(old)).toBe(false);
    expect(b.mock.state.layouts.has(oldLayout)).toBe(false);
    expect(contentsOf(id)).toEqual({
      campaigns: [before.xiboCampaignId],
      layouts: [before.xiboLayoutIds[0]],
      playlists: contentsOf(id).playlists,
      events: [],
    });
    expect(contentsOf(id).playlists).toHaveLength(1);
    expect(await rowOf(id)).toMatchObject({
      xiboCampaignId: before.xiboCampaignId,
      xiboLayoutIds: [before.xiboLayoutIds[0]],
      xiboContentKey: before.xiboContentKey,
      xiboPreviousCampaigns: [],
    });
    await b.handle.db.update(media).set({ xiboMediaId: m2.xiboMediaId }).where(eq(media.id, m2.id));
    await restart(id);
    await runAll();
    expect(await lastSync()).toMatchObject({ status: "succeeded", error: null });
    await expectCleanRestart(id, [m2]);
  });

  it.each(STOPS)("%s après une panne avant l'enregistrement : rien n'est effacé (ni l'ancien, ni le nouveau en partie construit)", async (_t, stop, restart) => {
    const { id, old, oldLayout } = await createdA();
    await failedUpdate(id, BEFORE_SAVE, [m2.id]);
    const before = await rowOf(id);
    const xibo = contentsOf(id);
    expect(xibo.layouts).toHaveLength(2);
    await b.handle.db.update(media).set({ xiboMediaId: null }).where(eq(media.id, m2.id));
    const deleted = recordDeletes();
    await stop(id);
    await runAll();
    expect(await lastSync()).toMatchObject({ status: "succeeded", error: null });
    expect([...leftLogs(), ...uncheckedLogs()]).toEqual([]);
    expect(deleted).toEqual([]);
    expect(contentsOf(id)).toEqual({ ...xibo, events: [] });
    expect(b.mock.state.campaigns.has(old)).toBe(true);
    expect(b.mock.state.layouts.has(oldLayout)).toBe(true);
    expect(await rowOf(id)).toMatchObject({
      xiboCampaignId: before.xiboCampaignId,
      xiboLayoutIds: before.xiboLayoutIds,
      xiboContentKey: before.xiboContentKey,
    });
    vi.restoreAllMocks();
    await b.handle.db.update(media).set({ xiboMediaId: m2.xiboMediaId }).where(eq(media.id, m2.id));
    await restart(id);
    await runAll();
    expect(await lastSync()).toMatchObject({ status: "succeeded", error: null });
    await expectCleanRestart(id, [m2]);
  });
});

describe("T95 point 3 — panne de la base en lisant les médias pendant l'arrêt", () => {
  it.each(STOPS)("%s : arrêt réussi du premier coup, une ligne au journal, restes toujours notés ; l'arrêt suivant fait le ménage", async (_t, stop, restart) => {
    const { id, old, oldLayout } = await createdA();
    await failedUpdate(id, AFTER_SAVE, [m2.id]);
    const before = await rowOf(id);
    const armed = failCampaignMediaReads();
    await stop(id);
    await runAll();
    armed.on = false;
    expect(armed.hits).toBeGreaterThan(0);
    expect(await lastSync()).toMatchObject({ status: "succeeded", error: null, attempts: 0 });
    expect(contentsOf(id).events).toEqual([]);
    expect(uncheckedLogs()).toHaveLength(1);
    expect(uncheckedLogs()[0]).toContain("base en panne (test T95)");
    expect(leftLogs()).toEqual([]);
    // Rien n'est effacé ni oublié : l'ancien contenu est toujours là et noté.
    expect(b.mock.state.campaigns.has(old)).toBe(true);
    expect(b.mock.state.layouts.has(oldLayout)).toBe(true);
    expect(await rowOf(id)).toMatchObject({
      xiboCampaignId: before.xiboCampaignId,
      xiboLayoutIds: before.xiboLayoutIds,
      xiboPreviousCampaigns: before.xiboPreviousCampaigns,
    });
    // Arrêt suivant (sans passer à l'écran) : ménage fait.
    await restart(id);
    await stop(id);
    await runAll();
    expect(await lastSync()).toMatchObject({ status: "succeeded", error: null });
    expect(b.mock.state.campaigns.has(old)).toBe(false);
    expect(b.mock.state.layouts.has(oldLayout)).toBe(false);
    expect(await rowOf(id)).toMatchObject({ xiboLayoutIds: [before.xiboLayoutIds[0]], xiboPreviousCampaigns: [] });
    await restart(id);
    await runAll();
    await expectCleanRestart(id, [m2]);
  });
});

describe("T95 point 4 — panne de Xibo pendant les lectures du ménage d'une simple modification en pause", () => {
  it.each([
    ["dossier du client", "/api/folders"],
    ["playlists", "/api/playlist"],
  ])("lecture %s en panne : modification réussie, rien d'effacé, la ligne dit « non vérifiés »", async (_w, path) => {
    const { id, old, oldLayout } = await createdA();
    await pauseCampaign(b.ctx.a, id, { data });
    await runAll();
    const xibo = contentsOf(id);
    expect([...leftLogs(), ...uncheckedLogs()]).toEqual([]);
    const folderFault = { armed: false, hits: 0 };
    if (path === "/api/folders") {
      // Le dossier est aussi lu avant le ménage (retrait des passages) : seule la lecture du ménage tombe en panne.
      // T96b : repère observable, sans nom de fonction : le ménage lit d'abord les médias de la campagne en base
      // (`campaign_media`), et le dossier seulement après. La panne est armée à cette lecture et tombe sur la
      // lecture du dossier qui suit (une seule fois : la reprise, plus loin, n'est pas touchée).
      const db = b.handle.db;
      const select = db.select.bind(db);
      vi.spyOn(db, "select").mockImplementation(((...args: Parameters<typeof db.select>) => {
        const query = select(...args);
        const from = query.from.bind(query);
        (query as { from: unknown }).from = (table: unknown) => {
          if (table === campaignMedia && folderFault.hits === 0) folderFault.armed = true;
          return from(table as never);
        };
        return query;
      }) as typeof db.select);
      const list = b.xibo.listFolders.bind(b.xibo);
      vi.spyOn(b.xibo, "listFolders").mockImplementation(async (filter) => {
        if (folderFault.armed) {
          folderFault.armed = false;
          folderFault.hits++;
          b.mock.control({ type: "http", path, method: "GET", status: 503, times: 1 });
        }
        return list(filter);
      });
    } else {
      b.mock.control({ type: "http", path, method: "GET", status: 503 });
    }
    const { job } = await updateCampaign(b.ctx.a, id, formA({ mediaIds: [m2.id] }), { data, now: NOW });
    await runAll();
    b.mock.clearFaults();
    // T96b : la panne du dossier a bien été posée, une seule fois (sinon le cas ne prouverait rien).
    if (path === "/api/folders") expect(folderFault.hits).toBe(1);
    expect(await jobRow(job.id)).toMatchObject({ status: "succeeded", error: null });
    expect(leftLogs()).toEqual([]);
    expect(uncheckedLogs()).toHaveLength(1);
    expect(contentsOf(id)).toEqual(xibo);
    expect(b.mock.state.campaigns.has(old)).toBe(true);
    expect(b.mock.state.layouts.has(oldLayout)).toBe(true);
    await resumeCampaign(b.ctx.a, id, { data, now: NOW });
    await runAll();
    await expectCleanRestart(id, [m2]);
  });

  it("sans panne : aucune ligne (rien à retirer)", async () => {
    const { id } = await createdA();
    await pauseCampaign(b.ctx.a, id, { data });
    await runAll();
    const { job } = await updateCampaign(b.ctx.a, id, formA({ mediaIds: [m2.id] }), { data, now: NOW });
    await runAll();
    expect(await jobRow(job.id)).toMatchObject({ status: "succeeded", error: null });
    expect([...leftLogs(), ...uncheckedLogs()]).toEqual([]);
  });
});

describe("T95 point 5 — contenu gardé enregistré en une seule écriture", () => {
  it.each(STOPS)("%s après une panne avant l'enregistrement : une seule écriture de la campagne une fois le ménage fait, état cohérent", async (_t, stop, restart) => {
    const { id, old, oldLayout } = await createdA();
    await failedUpdate(id, BEFORE_SAVE, [m2.id]);
    const built = contentsOf(id);
    const db = b.handle.db;
    const update = db.update.bind(db);
    // Écritures de la ligne campagne faites après la dernière suppression demandée à Xibo (fin du ménage).
    let afterDeletes: string[] | null = null;
    const original = b.xibo.deletePlaylist.bind(b.xibo);
    vi.spyOn(b.xibo, "deletePlaylist").mockImplementation(async (n: number) => {
      await original(n);
      afterDeletes = [];
    });
    vi.spyOn(db, "update").mockImplementation(((table: Parameters<typeof db.update>[0]) => {
      if (table === campaigns && afterDeletes !== null) afterDeletes.push("campaigns");
      return update(table);
    }) as typeof db.update);
    await stop(id);
    await runAll();
    expect(await lastSync()).toMatchObject({ status: "succeeded", error: null });
    expect(afterDeletes).toEqual(["campaigns"]);
    vi.restoreAllMocks();
    expect(b.mock.state.campaigns.has(old)).toBe(false);
    expect(b.mock.state.layouts.has(oldLayout)).toBe(false);
    const row = await rowOf(id);
    const kept = built.layouts.filter((l) => l !== oldLayout);
    expect(row).toMatchObject({ xiboCampaignId: null, xiboLayoutIds: kept, xiboContentKey: `playlist:${m2.xiboMediaId}`, xiboPreviousCampaigns: [] });
    await restart(id);
    await runAll();
    await expectCleanRestart(id, [m2]);
  });
});

describe("T95 point 6 — mise à jour ratée après enregistrement, puis une autre ratée avant toute construction, puis arrêt", () => {
  it.each(STOPS)("%s : rien n'est effacé, les anciennes photos restent refusées à la suppression jusqu'à la reprise", async (title, stop, restart) => {
    const { id, old, oldLayout } = await createdA();
    await failedUpdate(id, AFTER_SAVE, [m2.id]);
    const second = await rowOf(id);
    await failedUpdate(id, NOTHING_BUILT, [m3.id]);
    expect(await rowOf(id)).toMatchObject({ xiboContentKey: second.xiboContentKey, xiboLayoutIds: second.xiboLayoutIds });
    const xibo = contentsOf(id);
    const deleted = recordDeletes();
    await stop(id);
    await runAll();
    expect(await lastSync()).toMatchObject({ status: "succeeded", error: null });
    expect([...leftLogs(), ...uncheckedLogs()]).toEqual([]);
    // Rien n'est effacé : ni le visuel de m1, ni celui de m2 ; seuls les passages sont retirés.
    expect(deleted).toEqual([]);
    expect(contentsOf(id)).toEqual({ ...xibo, events: [] });
    expect(b.mock.state.campaigns.has(old)).toBe(true);
    expect(b.mock.state.layouts.has(oldLayout)).toBe(true);
    vi.restoreAllMocks();
    // Les photos de m1 et m2 sont encore utilisées dans Xibo : leur suppression est refusée.
    const who = title === "pause" ? b.ctx.a : b.ctx.admin;
    for (const m of [m1, m2]) {
      const removal = await deleteMedia(who, m.id, mediaDeps());
      await runAll();
      // T96b : refus de Xibo, message « encore utilisé » (`IN_USE_IN_XIBO`, texte exact du worker).
      expect(await jobRow(removal.id), m.name).toMatchObject({ status: "failed", error: IN_USE_IN_XIBO });
      expect(b.mock.state.media.has(m.xiboMediaId!), m.name).toBe(true);
    }
    // Reprise : le visuel de m3 est construit, tout le reste part ; les photos peuvent alors être supprimées.
    await restart(id);
    await runAll();
    expect(await lastSync()).toMatchObject({ status: "succeeded", error: null });
    await expectCleanRestart(id, [m3]);
    for (const m of [m1, m2]) {
      const removal = await deleteMedia(b.ctx.a, m.id, mediaDeps());
      await runAll();
      expect(await jobRow(removal.id), m.name).toMatchObject({ status: "succeeded", error: null });
      expect(b.mock.state.media.has(m.xiboMediaId!), m.name).toBe(false);
    }
  });
});
