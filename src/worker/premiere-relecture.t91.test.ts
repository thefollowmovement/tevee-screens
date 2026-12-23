// T91 : après un changement de visuel, l'ancien contenu n'est retiré que si le
// visuel demandé est clairement relu. Deux cas : la première relecture ne dit
// rien, ou la seconde montre un troisième visuel. Si aucune des deux ne dit
// rien, la campagne finit à jour sans rien effacer. Parcours complets contre le
// Xibo simulé.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { setClientActive } from "@/server/admin/management";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { createCampaign, deleteCampaign, pauseCampaign, resumeCampaign, updateCampaign, type CampaignFormInput } from "@/server/campaigns/service";
import { CAMPAIGN_MESSAGES } from "@/server/campaigns/sync-messages";
import { alerts, campaignXiboEvents, campaigns, jobs, media, screens } from "@/server/db/schema";
import { assignScreen } from "@/server/screens/assignment";
import { XiboUnavailableError, type XiboClient, type XiboScheduleEvent } from "@/server/xibo";
import { campaignObjectPrefix } from "./jobs/campaign";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

type Form = Partial<CampaignFormInput>;
type Row = XiboScheduleEvent;
type Filter = Parameters<XiboClient["listScheduleEvents"]>[0];

const NOW = new Date("2026-10-01T10:00:00Z");
let b: Bench;
let data: DataAccess;
let s1: typeof screens.$inferSelect;
let s2: typeof screens.$inferSelect;
let s3: typeof screens.$inferSelect;
let m1: typeof media.$inferSelect;
let m2: typeof media.$inferSelect;
let waits: number[];

beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0, scheduleRecheckMs: 7 });
  data = createDataAccess(b.handle.db);
  s1 = await prepare(b.ids.screen1, "Vitrine");
  s2 = await prepare(b.ids.screen2, "Comptoir", b.ids.B);
  s3 = await prepare(b.ids.screen3, "Caisse");
  m1 = await makeMedia("Promo café");
  m2 = await makeMedia("Menu midi");
  waits = [];
  b.deps.sleep = async (ms) => void waits.push(ms);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await b?.close();
});
afterAll(closeSharedDatabase);

async function runAll(afterEachRun: () => unknown = () => undefined, max = 40) {
  for (let i = 0; i < max; i++) {
    if (!(await runNextJob(b.deps, JOB_HANDLERS))) return;
    await afterEachRun();
  }
  throw new Error("file de tâches jamais vide");
}
async function prepare(screenId: string, name: string, clientId = b.ids.A) {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
  await assignScreen(b.ctx.admin, screenId, clientId, name, { data, storageDir: b.deps.config.storageDir });
  await runAll();
  return (await b.handle.db.select().from(screens).where(eq(screens.id, screenId)))[0]!;
}
async function makeMedia(name: string, clientId = b.ids.A) {
  const id = nextId(b.mock.state, "media");
  b.mock.state.media.set(id, {
    mediaId: id, name: `tevee-media-${name}`, mediaType: "image", storedAs: `${id}.bin`, fileName: name, fileSize: 10,
    duration: 10, retired: 0, folderId: 1, tags: null, contentType: "image/png", bytes: new Uint8Array([1]),
  });
  const values = { clientId, name, type: "image" as const, sizeBytes: 10, mimeType: "image/png", xiboMediaId: id };
  return (await b.handle.db.insert(media).values(values).returning())[0]!;
}

const form = (patch: Form = {}): CampaignFormInput => ({
  name: "Happy hour", frequency: "daily", allDay: false, startTime: "17:00", endTime: "19:00",
  startDate: "2026-12-01", endDate: "2026-12-31", mode: "replace", mediaIds: [m1.id], screenIds: [s1.id], ...patch,
});
const rowOf = async (id: string) => (await b.handle.db.select().from(campaigns).where(eq(campaigns.id, id)))[0]!;
const xiboCampaignOf = async (id: string) => (await rowOf(id)).xiboCampaignId!;
/** Numéro de l'événement enregistré pour cet écran. */
const eventOf = async (id: string, screen: typeof screens.$inferSelect) =>
  (await b.handle.db.select().from(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, id))).find(
    (e) => e.displayGroupId === screen.xiboDisplayGroupId,
  )!.xiboEventId;
const openAlerts = async () => (await b.handle.db.select().from(alerts)).filter((a) => !a.resolved && a.type === "job_failed");

async function created(patch: Form = {}) {
  const { campaign: c } = await createCampaign(b.ctx.a, form(patch), { data, now: NOW });
  await runAll();
  return { id: c.id, old: await xiboCampaignOf(c.id) };
}
async function edit(id: string, patch: Form, afterEachRun?: () => unknown) {
  const { job } = await updateCampaign(b.ctx.a, id, form(patch), { data, now: NOW });
  await runAll(afterEachRun);
  return (await b.handle.db.select().from(jobs).where(eq(jobs.id, job.id)))[0]!;
}
/** Xibo répond `[]` (200) sans appliquer la modification. */
const ignorePut = (path = "/api/schedule/*", times?: number) =>
  b.mock.control({ type: "http", path, method: "PUT", body: "[]", contentType: "application/json", ...(times ? { times } : {}) });

/**
 * Change les relectures faites après une modification. `second` : la seconde
 * relecture, seule à filtrer par écrans ET par type ; `first` : la première.
 * `n` : numéro de cette relecture depuis le début.
 */
function changeReads({ first, second }: Partial<Record<"first" | "second", (rows: Row[], n: number) => Row[]>>) {
  const list = b.xibo.listScheduleEvents.bind(b.xibo);
  const seen = { first: 0, second: 0 };
  vi.spyOn(b.xibo, "listScheduleEvents").mockImplementation(async (f: Filter) => {
    const rows = await list(f);
    if (f?.eventTypeId === undefined) return rows; // planning lu avant les modifications
    const kind = f.displayGroupIds !== undefined ? "second" : "first";
    seen[kind]++;
    return (kind === "second" ? second : first)?.(rows, seen[kind]) ?? rows;
  });
  return seen;
}

/** Tout ce que Xibo a pour cette campagne. */
function contentsOf(id: string) {
  const s = b.mock.state;
  const xibo = [...s.campaigns.values()].filter((c) => c.name?.includes(id)).map((c) => c.campaignId);
  return {
    campaigns: xibo,
    layouts: [...s.layouts.values()].filter((l) => l.layout.includes(id)).length,
    playlists: [...s.playlists.values()].filter((p) => p.name.includes(id)).length,
    events: [...s.events.values()].filter((e) => xibo.includes(e.campaignId!)).map((e) => e.eventId).sort((x, y) => x - y),
  };
}
/** Ménage fait : seulement le contenu actuel, et un seul passage par écran, qui le vise. */
async function expectClean(id: string, old: number, on: (typeof screens.$inferSelect)[]) {
  const current = await xiboCampaignOf(id);
  expect(current).not.toBe(old);
  const eventIds = await Promise.all(on.map((s) => eventOf(id, s)));
  expect(contentsOf(id)).toEqual({ campaigns: [current], layouts: 1, playlists: 1, events: eventIds.sort((x, y) => x - y) });
  for (const s of on) {
    expect(b.mock.state.events.get(await eventOf(id, s))).toMatchObject({ campaignId: current, displayGroupIds: [s.xiboDisplayGroupId] });
  }
  expect(await openAlerts()).toEqual([]);
}
/** L'événement vise encore l'ancien contenu, qui est complet. */
function expectOldShown(eventId: number, old: number) {
  expect(b.mock.state.events.get(eventId)).toMatchObject({ campaignId: old });
  const layoutIds = b.mock.state.campaigns.get(old)?.layoutIds ?? [];
  expect(layoutIds.length).toBeGreaterThan(0);
  for (const l of layoutIds) expect(b.mock.state.layouts.has(l)).toBe(true);
}

const withContent = (value: unknown) => (rows: Row[]) => rows.map((e) => ({ ...e, campaignId: value }) as unknown as Row);
const DOUBTS: [string, (rows: Row[]) => Row[]][] = [
  ["liste vide", () => []],
  ["passage absent, un autre à sa place", (rows) => rows.map((e) => ({ ...e, eventId: e.eventId + 100_000 }))],
  ["visuel absent de la réponse", withContent(undefined)],
  ["visuel illisible", withContent("bientôt")],
  ["lignes contradictoires", (rows) => rows.flatMap((e) => [e, { ...e, campaignId: e.campaignId! + 100_000 }])],
];

/** Un visuel qui n'est ni l'ancien ni celui demandé (réponse périmée). */
const third = withContent(987_654);
const UP_TO_DATE = { status: "succeeded", attempts: 0, error: null };
const quietLogs = () => b.logs.filter((l) => l.level === "warn" && l.message.includes("visuel absent ou illisible aux deux lectures"));

describe("T91 — première relecture qui ne dit pas quel visuel est visé", () => {
  it.each(DOUBTS)("%s, modification ignorée : l'ancien visuel vu à la seconde est une preuve, rien d'effacé ; acceptée ensuite, ménage fait", async (_t, first) => {
    const { id, old } = await created();
    const eventId = await eventOf(id, s1);
    ignorePut();
    const seen = changeReads({ first });
    const done = await edit(id, { mediaIds: [m2.id] }, () => expectOldShown(eventId, old));
    expect(done).toMatchObject({ status: "failed", attempts: 3, error: CAMPAIGN_MESSAGES.failed });
    expect(seen.second).toBe(3);
    expect((await openAlerts()).map((a) => a.message)).toEqual([expect.stringContaining("il a gardé\u00a0: l'ancien visuel.")]);

    b.mock.clearFaults();
    expect(await edit(id, { mediaIds: [m2.id] })).toMatchObject(UP_TO_DATE);
    expect(await eventOf(id, s1)).toBe(eventId);
    await expectClean(id, old, [s1]);
  });

  it.each(DOUBTS)("%s, modification prise : une seule lecture et une seule attente de plus, à jour du premier coup, ménage fait", async (_t, first) => {
    const { id, old } = await created();
    const seen = changeReads({ first });
    waits = [];
    expect(await edit(id, { mediaIds: [m2.id] })).toMatchObject(UP_TO_DATE);
    expect(seen.second).toBe(1);
    expect(waits).toEqual([7]);
    await expectClean(id, old, [s1]);
  });

  it("seconde relecture en panne : la tâche réessaie, rien d'effacé, puis à jour", async () => {
    const { id, old } = await created();
    const eventId = await eventOf(id, s1);
    ignorePut("/api/schedule/*", 1);
    const seen = changeReads({
      first: () => [],
      second: (rows, n) => {
        if (n > 1) return rows;
        expectOldShown(eventId, old);
        throw new XiboUnavailableError("panne", { operation: "GET /schedule" });
      },
    });
    expect(await edit(id, { mediaIds: [m2.id] })).toMatchObject({ status: "succeeded", attempts: 1 });
    expect(seen.second).toBe(2);
    await expectClean(id, old, [s1]);
  });
});

describe("T91 — un troisième visuel ne prouve rien", () => {
  it.each<[string, (old: number) => (rows: Row[]) => Row[]]>([
    ["l'ancien visuel", (old) => withContent(old)],
    ["rien", () => () => []],
    ["un troisième visuel", () => third],
  ])("première relecture : %s ; seconde : un troisième visuel ; modification ignorée : en échec, rien d'effacé, puis ménage fait", async (_t, first) => {
    const { id, old } = await created();
    const eventId = await eventOf(id, s1);
    ignorePut();
    const seen = changeReads({ first: first(old), second: third });
    const done = await edit(id, { mediaIds: [m2.id] }, () => expectOldShown(eventId, old));
    expect(done).toMatchObject({ status: "failed", attempts: 3, error: CAMPAIGN_MESSAGES.failed });
    expect(seen.second).toBe(3);
    // Rien n'est prouvé : l'alerte garde le texte habituel.
    expect((await openAlerts()).map((a) => a.message)).toEqual([expect.not.stringContaining("il a gardé")]);

    b.mock.clearFaults();
    vi.restoreAllMocks();
    expect(await edit(id, { mediaIds: [m2.id] })).toMatchObject(UP_TO_DATE);
    await expectClean(id, old, [s1]);
  });

  it("troisième visuel puis rien, modification ignorée : en échec, rien d'effacé", async () => {
    const { id, old } = await created();
    const eventId = await eventOf(id, s1);
    ignorePut();
    changeReads({ first: third, second: () => [] });
    expect((await edit(id, { mediaIds: [m2.id] }, () => expectOldShown(eventId, old))).status).toBe("failed");
  });

  it("modification prise, troisième visuel à chaque relecture : jamais d'échec, à jour à l'essai suivant", async () => {
    const { id, old } = await created();
    changeReads({ first: third, second: third });
    expect(await edit(id, { mediaIds: [m2.id] })).toMatchObject({ status: "succeeded", attempts: 1 });
    await expectClean(id, old, [s1]);
  });
});

describe("T91 — aucune des deux relectures ne dit rien : à jour, sans rien effacer", () => {
  /** Changement de visuel ignoré par Xibo, relectures muettes : l'ancien contenu et sa trace en base restent. */
  async function unverified() {
    const { id, old } = await created();
    const eventId = await eventOf(id, s1);
    ignorePut();
    changeReads({ first: () => [], second: () => [] });
    const done = await edit(id, { mediaIds: [m2.id] });
    expect(done).toMatchObject(UP_TO_DATE);
    expect(done.steps.find((s) => s.key === "cleanup")?.status).toBe("skipped");
    expectOldShown(eventId, old);
    expect((await rowOf(id)).xiboPreviousCampaigns).toMatchObject([{ xiboCampaignId: old }]);
    expect(await openAlerts()).toEqual([]);
    expect(quietLogs()).toHaveLength(1);
    b.mock.clearFaults();
    vi.restoreAllMocks();
    return { id, old, eventId };
  }

  it("mise à jour suivante (horaire seul) : le visuel est repris et l'ancien contenu part", async () => {
    const { id, old, eventId } = await unverified();
    expect(await edit(id, { mediaIds: [m2.id], startTime: "08:00", endTime: "09:00" })).toMatchObject(UP_TO_DATE);
    expect(await eventOf(id, s1)).toBe(eventId);
    expect((await rowOf(id)).xiboPreviousCampaigns).toEqual([]);
    expect((await rowOf(id)).xiboLayoutIds).toHaveLength(1);
    await expectClean(id, old, [s1]);
  });

  it("retour à l'ancien visuel : il est gardé, l'autre part", async () => {
    const { id, old, eventId } = await unverified();
    expect(await edit(id, {})).toMatchObject(UP_TO_DATE);
    expectOldShown(eventId, old);
    expect(contentsOf(id)).toEqual({ campaigns: [old], layouts: 1, playlists: 1, events: [eventId] });
  });

  it("pause : plus aucun passage ; reprise : un seul passage, ménage fait", async () => {
    const { id, old } = await unverified();
    await pauseCampaign(b.ctx.a, id, { data });
    await runAll();
    expect(contentsOf(id).events).toEqual([]);
    await resumeCampaign(b.ctx.a, id, { data, now: NOW });
    await runAll();
    await expectClean(id, old, [s1]);
  });

  const STOPS: [string, (id: string) => Promise<unknown>, () => Promise<unknown>][] = [
    ["pause", (id) => pauseCampaign(b.ctx.a, id, { data }), async () => undefined],
    [
      "client désactivé",
      () => setClientActive(b.ctx.admin, b.ids.A, false, { data, now: NOW }),
      () => setClientActive(b.ctx.admin, b.ids.A, true, { data, now: NOW }),
    ],
  ];
  const lastSync = async () =>
    (await b.handle.db.select().from(jobs).where(eq(jobs.type, "sync_campaign"))).sort((x, y) => +y.createdAt - +x.createdAt)[0]!;
  const leftLogs = () => b.logs.filter((l) => l.level === "warn" && l.message.includes("ancien contenu pas encore retiré"));

  it.each(STOPS)("%s : l'ancien contenu part, l'actuel reste et sert à la reprise", async (_t, stop) => {
    b.mock.state.hideFullscreenLayouts = true;
    const { id, old } = await unverified();
    const { xiboCampaignId: current, xiboLayoutIds } = await rowOf(id);
    await stop(id);
    await runAll();
    expect(contentsOf(id)).toEqual({ campaigns: [current], layouts: 1, playlists: 1, events: [] });
    expect(b.mock.state.campaigns.has(old)).toBe(false);
    expect(b.mock.state.layouts.has(xiboLayoutIds[0]!)).toBe(true);
    expect(await rowOf(id)).toMatchObject({ xiboCampaignId: current, xiboLayoutIds: [xiboLayoutIds[0]], xiboPreviousCampaigns: [] });
    expect(await openAlerts()).toEqual([]);
    expect(leftLogs()).toEqual([]);
  });

  it.each(
    STOPS.flatMap(([title, stop, restart]) =>
      (
        [
          ["effacement de la campagne", "/api/campaign/*", "DELETE"],
          ["effacement de la mise en page", "/api/layout/*", "DELETE"],
          ["effacement de la playlist", "/api/playlist/*", "DELETE"],
          ["lecture des playlists", "/api/playlist", "GET"],
        ] as const
      )
        // Client désactivé : ses écrans lisent aussi leurs playlists, cette panne ferait échouer LEUR tâche.
        .filter(([, , method]) => title === "pause" || method === "DELETE")
        .map(([what, path, method]) => [title, what, stop, restart, path, method] as const),
    ),
  )("%s, Xibo en panne pendant le ménage (%s) : réussi quand même, restes notés, retirés ensuite", async (_t, _w, stop, restart, path, method) => {
    const { id, old } = await unverified();
    b.mock.control({ type: "http", path, method, status: 500 });
    await stop(id);
    await runAll();
    expect(await lastSync()).toMatchObject(UP_TO_DATE);
    expect(contentsOf(id).events).toEqual([]);
    expect(await openAlerts()).toEqual([]);
    expect(leftLogs()).toHaveLength(1);
    expect((await rowOf(id)).xiboPreviousCampaigns).toMatchObject([{ xiboCampaignId: old }]);
    b.mock.clearFaults();
    await restart();
    // Une nouvelle pause suffit : les restes sont toujours notés.
    await pauseCampaign(b.ctx.a, id, { data });
    await runAll();
    expect(contentsOf(id)).toEqual({ campaigns: [await xiboCampaignOf(id)], layouts: 1, playlists: 1, events: [] });
    expect((await rowOf(id)).xiboPreviousCampaigns).toEqual([]);
  });

  it("reprise demandée pendant le ménage de la pause : la même tâche recommence, la campagne repasse", async () => {
    const { id, old } = await unverified();
    const remove = b.xibo.deleteCampaign.bind(b.xibo);
    let asked = false;
    vi.spyOn(b.xibo, "deleteCampaign").mockImplementation(async (n) => {
      if (!asked) {
        asked = true;
        await resumeCampaign(b.ctx.a, id, { data, now: NOW });
      }
      return remove(n);
    });
    await pauseCampaign(b.ctx.a, id, { data });
    await runAll();
    expect(asked).toBe(true);
    await expectClean(id, old, [s1]);
  });

  // T93 (remplace « comme avant T91, l'ancien contenu reste noté jusqu'à la mise à jour suivante ») :
  // l'ancien contenu part dès l'arrêt, le contenu actuel reste ; la reprise est propre.
  it.each(STOPS)("mise à jour ratée, puis %s : l'ancien contenu part dès l'arrêt (T93), puis la reprise est propre", async (_t, stop, restart) => {
    const { id, old } = await created();
    b.mock.control({ type: "http", path: "/api/schedule/*", method: "PUT", status: 503 });
    expect((await edit(id, { mediaIds: [m2.id] })).status).toBe("failed");
    b.mock.clearFaults();
    const current = await xiboCampaignOf(id);
    await stop(id);
    await runAll();
    expect(await lastSync()).toMatchObject({ status: "succeeded" });
    expect(contentsOf(id)).toEqual({ campaigns: [current], layouts: 1, playlists: 1, events: [] });
    expect(b.mock.state.campaigns.has(old)).toBe(false);
    expect((await rowOf(id)).xiboPreviousCampaigns).toEqual([]);
    await restart();
    if ((await rowOf(id)).status === "paused") await resumeCampaign(b.ctx.a, id, { data, now: NOW });
    await runAll();
    await expectClean(id, old, [s1]);
  });

  it.each(STOPS)("%s sans ancien contenu : aucun appel de ménage à Xibo", async (_t, stop) => {
    const { id, old } = await created();
    const spies = (["listLayouts", "listLayoutsUsingPlaylist", "deleteCampaign", "deleteLayout", "deletePlaylist"] as const).map((m) => vi.spyOn(b.xibo, m));
    const playlists = vi.spyOn(b.xibo, "listPlaylists");
    await stop(id);
    await runAll();
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    // Seuls les écrans d'un client désactivé relisent leurs propres playlists.
    expect(playlists.mock.calls.filter(([f]) => f?.name !== undefined)).toEqual([]);
    expect(contentsOf(id)).toEqual({ campaigns: [old], layouts: 1, playlists: 1, events: [] });
  });

  it("suppression : plus rien dans Xibo", async () => {
    const { id } = await unverified();
    await deleteCampaign(b.ctx.a, id, { data });
    await runAll();
    expect(contentsOf(id)).toEqual({ campaigns: [], layouts: 0, playlists: 0, events: [] });
  });

  it("Xibo toujours muet, modifications prises : trois changements de suite à jour du premier coup, puis tout part au premier ménage", async () => {
    const { id, old } = await created();
    changeReads({ first: () => [], second: () => [] });
    const m3 = await makeMedia("Dessert");
    for (const m of [m2, m3, m2]) expect(await edit(id, { mediaIds: [m.id] })).toMatchObject(UP_TO_DATE);
    expect(contentsOf(id).campaigns).toHaveLength(3);
    // Horaire seul : rien à vérifier sur le visuel, le ménage se fait même si Xibo reste muet.
    expect(await edit(id, { mediaIds: [m2.id], startTime: "08:00", endTime: "09:00" })).toMatchObject(UP_TO_DATE);
    await expectClean(id, old, [s1]);
  });

  it("deux écrans, un seul muet : rien d'effacé, puis ménage fait", async () => {
    const both = { screenIds: [s1.id, s3.id] };
    const { id, old } = await created(both);
    const silent = await eventOf(id, s3);
    ignorePut(`/api/schedule/${silent}`);
    const hide = (rows: Row[]) => rows.filter((e) => e.eventId !== silent);
    changeReads({ first: hide, second: hide });
    expect(await edit(id, { ...both, mediaIds: [m2.id] })).toMatchObject(UP_TO_DATE);
    expectOldShown(silent, old);
    b.mock.clearFaults();
    vi.restoreAllMocks();
    expect(await edit(id, { ...both, mediaIds: [m2.id], startTime: "08:00" })).toMatchObject(UP_TO_DATE);
    await expectClean(id, old, [s1, s3]);
  });

  it("ancienne mise en page connue seulement par son numéro en base : gardée, puis retirée au ménage suivant", async () => {
    b.mock.state.hideFullscreenLayouts = true;
    const { id, old } = await created();
    const { folderId } = b.mock.state.campaigns.get(old)!;
    const layout = await b.xibo.createFullscreenLayout({ id: m1.xiboMediaId!, type: "media", backgroundColor: "#000000" });
    await b.xibo.editLayout(layout.layoutId, { name: `${campaignObjectPrefix(id)}0123456789-1`, folderId: folderId! });
    await b.handle.db.update(campaigns).set({ xiboLayoutIds: [...(await rowOf(id)).xiboLayoutIds, layout.layoutId] }).where(eq(campaigns.id, id));
    changeReads({ first: () => [], second: () => [] });
    expect(await edit(id, { mediaIds: [m2.id] })).toMatchObject(UP_TO_DATE);
    expect(b.mock.state.layouts.has(layout.layoutId)).toBe(true);
    vi.restoreAllMocks();
    expect(await edit(id, { mediaIds: [m2.id], startTime: "08:00" })).toMatchObject(UP_TO_DATE);
    expect(b.mock.state.layouts.has(layout.layoutId)).toBe(false);
    await expectClean(id, old, [s1]);
  });

  it("isolation : les relectures ne rendent que le passage d'un autre client ; rien ne bouge chez lui, il ne voit rien", async () => {
    const mB = await makeMedia("Baguette", b.ids.B);
    const other = await createCampaign(b.ctx.b, { ...form(), mediaIds: [mB.id], screenIds: [s2.id] }, { data, now: NOW });
    await runAll();
    const photo = () =>
      structuredClone({ xibo: contentsOf(other.campaign.id), events: [...b.mock.state.events.values()].filter((e) => e.displayGroupIds.includes(s2.xiboDisplayGroupId!)) });
    const before = photo();
    expect(before.xibo.events).toHaveLength(1);
    const { id, old } = await created();
    const eventId = await eventOf(id, s1);
    ignorePut(`/api/schedule/${eventId}`);
    const onlyB = () => structuredClone(before.events) as unknown as Row[];
    changeReads({ first: onlyB, second: onlyB });
    const done = await edit(id, { mediaIds: [m2.id] });
    expect(done).toMatchObject(UP_TO_DATE);
    expectOldShown(eventId, old);
    expect(photo()).toEqual(before);
    await expect(data.jobs.get(b.ctx.b, done.id)).rejects.toThrow();
    await expect(data.campaigns.get(b.ctx.b, id)).rejects.toThrow();
  });
});

describe("T91 — rien de plus quand il n'y a rien à vérifier", () => {
  it("première relecture qui montre le visuel demandé : aucune lecture ni attente de plus, ménage fait", async () => {
    const { id, old } = await created();
    const seen = changeReads({});
    waits = [];
    expect(await edit(id, { mediaIds: [m2.id], startTime: "08:00", endTime: "09:00" })).toMatchObject(UP_TO_DATE);
    expect(seen.second).toBe(0);
    expect(waits).toEqual([]);
    await expectClean(id, old, [s1]);
  });

  it.each(DOUBTS)("horaire seul changé, première relecture : %s : aucune lecture ni attente de plus, à jour", async (_t, first) => {
    const { id, old } = await created();
    const seen = changeReads({ first });
    waits = [];
    const done = await edit(id, { startTime: "08:00", endTime: "09:00" });
    expect(done).toMatchObject(UP_TO_DATE);
    expect(done.steps.find((s) => s.key === "cleanup")?.status).toBe("succeeded");
    expect(seen.second).toBe(0);
    expect(waits).toEqual([]);
    expect(quietLogs()).toEqual([]);
    expect(await xiboCampaignOf(id)).toBe(old);
  });
});
