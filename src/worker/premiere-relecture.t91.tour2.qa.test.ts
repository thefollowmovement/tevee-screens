// QA T91, tour 2 : ménage des restes T91 (ancien contenu gardé faute de visuel
// vérifié) à la pause et à la désactivation du client.
// - panne pendant ce ménage, puis reprise / réactivation / nouvelle pause / suppression :
//   les restes partent, chaque objet n'est effacé qu'une fois, le contenu actuel resservi tel quel ;
// - campagne sans reste : aucun appel de ménage, même si une autre campagne du client en a ;
// - deux clients : rien de l'autre n'est touché, dans un sens comme dans l'autre ;
// - média de l'ancien contenu encore utilisé par une autre campagne à l'écran : rien d'autre ne bouge ;
// - désactivation puis réactivation avec un Xibo toujours muet ;
// - reste T91 puis mise à jour ratée, puis pause : tout part à la reprise.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { setClientActive } from "@/server/admin/management";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { createCampaign, deleteCampaign, pauseCampaign, resumeCampaign, updateCampaign, type CampaignFormInput } from "@/server/campaigns/service";
import { alerts, campaignXiboEvents, campaigns, jobs, media, screens } from "@/server/db/schema";
import { assignScreen } from "@/server/screens/assignment";
import type { XiboClient, XiboScheduleEvent } from "@/server/xibo";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
let data: DataAccess;
let s1: typeof screens.$inferSelect;
let s2: typeof screens.$inferSelect;
let s3: typeof screens.$inferSelect;
let m1: typeof media.$inferSelect;
let m2: typeof media.$inferSelect;
let mB: typeof media.$inferSelect;
let mB2: typeof media.$inferSelect;

const NOW = new Date("2026-10-01T10:00:00Z");
type Form = Partial<CampaignFormInput>;
type Row = XiboScheduleEvent;
type Filter = Parameters<XiboClient["listScheduleEvents"]>[0];

beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0, scheduleRecheckMs: 7 });
  data = createDataAccess(b.handle.db);
  s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
  s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir");
  s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
  m1 = await makeMedia("Promo café", b.ids.A);
  m2 = await makeMedia("Menu midi", b.ids.A);
  mB = await makeMedia("Baguette", b.ids.B);
  mB2 = await makeMedia("Croissant", b.ids.B);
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
async function makeMedia(name: string, clientId: string) {
  const id = nextId(b.mock.state, "media");
  b.mock.state.media.set(id, {
    mediaId: id, name: `tevee-media-${name}`, mediaType: "image", storedAs: `${id}.bin`, fileName: name, fileSize: 10,
    duration: 10, retired: 0, folderId: 1, tags: null, contentType: "image/png", bytes: new Uint8Array([1]),
  });
  const values = { clientId, name, type: "image" as const, sizeBytes: 10, mimeType: "image/png", xiboMediaId: id };
  return (await b.handle.db.insert(media).values(values).returning())[0]!;
}

const formA = (patch: Form = {}): CampaignFormInput => ({
  name: "Happy hour", frequency: "daily", allDay: false, startTime: "17:00", endTime: "19:00",
  startDate: "2026-12-01", endDate: "2026-12-31", mode: "replace", mediaIds: [m1.id], screenIds: [s1.id], ...patch,
});
const formB = (patch: Form = {}) => formA({ name: "Pain chaud", mediaIds: [mB.id], screenIds: [s2.id], ...patch });
const rowOf = async (id: string) => (await b.handle.db.select().from(campaigns).where(eq(campaigns.id, id)))[0]!;
const jobRow = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const recorded = async (id: string) =>
  (await b.handle.db.select().from(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, id))).map((r) => r.xiboEventId).sort((x, y) => x - y);
const openAlerts = async () => (await b.handle.db.select().from(alerts)).filter((a) => !a.resolved && a.type === "job_failed");
const syncJobs = async () => b.handle.db.select().from(jobs).where(eq(jobs.type, "sync_campaign"));
const leftLogs = () => b.logs.filter((l) => l.level === "warn" && l.message.includes("ancien contenu pas encore retiré"));

async function createdA(patch: Form = {}) {
  const { campaign } = await createCampaign(b.ctx.a, formA(patch), { data, now: NOW });
  await runAll();
  return campaign.id;
}
async function createdB(patch: Form = {}) {
  const { campaign } = await createCampaign(b.ctx.b, formB(patch), { data, now: NOW });
  await runAll();
  return campaign.id;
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
/**
 * Objets Xibo de la campagne `id` : ses campagnes Xibo, ses mises en page (et
 * leurs campagnes propres), ses playlists. À calculer AVANT l'action observée.
 */
function ownedBy(id: string) {
  const s = b.mock.state;
  const layouts = new Set([...s.layouts.values()].filter((l) => l.layout.includes(id)).map((l) => l.layoutId));
  const campaignIds = new Set(
    [...s.campaigns.values()].filter((c) => c.name?.includes(id) || c.layoutIds.some((l) => layouts.has(l))).map((c) => c.campaignId),
  );
  return { id, campaignIds, layouts, displayGroups: new Set<number>() };
}
/**
 * Copie de tout l'état Xibo qui n'appartient PAS à `owned` (ni les passages de
 * ses contenus, ni ceux des groupes d'écrans `displayGroups`, ex. les écrans du
 * client désactivé, que T32 vide exprès).
 */
function outside(owned: ReturnType<typeof ownedBy>) {
  const s = b.mock.state;
  return structuredClone({
    campaigns: [...s.campaigns.values()].filter((c) => !owned.campaignIds.has(c.campaignId)),
    layouts: [...s.layouts.values()].filter((l) => !owned.layouts.has(l.layoutId)),
    playlists: [...s.playlists.values()].filter((p) => !p.name.includes(owned.id)),
    events: [...s.events.values()].filter(
      (e) => !owned.campaignIds.has(e.campaignId!) && !(e.displayGroupIds ?? []).some((g) => owned.displayGroups.has(g)),
    ),
    media: [...s.media.values()].map((m) => ({ mediaId: m.mediaId, name: m.name, retired: m.retired })),
  });
}
/** Groupes d'écrans des écrans d'un client (passages retirés par T32 quand il est désactivé). */
const groupsOf = (...list: (typeof screens.$inferSelect)[]) => new Set(list.map((x) => x.xiboDisplayGroupId!));
/** Chaque passage vise une campagne Xibo existante, avec ses mises en page et leur playlist. */
function expectShown(eventIds: number[]) {
  const s = b.mock.state;
  for (const eventId of eventIds) {
    const target = s.campaigns.get(s.events.get(eventId)?.campaignId ?? -1);
    expect(target?.layoutIds.length, `événement ${eventId}`).toBeGreaterThan(0);
    for (const l of target!.layoutIds) expect(s.layouts.has(l), `mise en page ${l}`).toBe(true);
    expect([...s.playlists.values()].filter((p) => p.name.startsWith(target!.name!)).length, `playlist de ${target!.name}`).toBeGreaterThan(0);
  }
}
const target = (eventId: number) => b.mock.state.events.get(eventId)?.campaignId;

const ignorePut = () => b.mock.control({ type: "http", path: "/api/schedule/*", method: "PUT", body: "[]", contentType: "application/json" });
/** Relectures après modification toujours vides (le vrai Xibo qui ne rend rien avec ces filtres). */
function silentReads() {
  const list = b.xibo.listScheduleEvents.bind(b.xibo);
  vi.spyOn(b.xibo, "listScheduleEvents").mockImplementation(async (f: Filter): Promise<Row[]> => {
    const rows = await list(f);
    return f?.eventTypeId === undefined ? rows : [];
  });
}

/**
 * Laisse un reste T91 sur la campagne `id` (client A) : changement de visuel
 * ignoré par Xibo, relectures muettes → « à jour », ancien contenu gardé.
 * `keepFaults` : Xibo reste muet et ignore les modifications après.
 */
async function leaveLeftover(id: string, patch: Form = {}, keepFaults = false) {
  const before = await rowOf(id);
  ignorePut();
  silentReads();
  const { job } = await updateCampaign(b.ctx.a, id, formA({ ...patch, mediaIds: [m2.id] }), { data, now: NOW });
  await runAll();
  const done = await jobRow(job.id);
  expect(done).toMatchObject({ status: "succeeded", attempts: 0, error: null });
  expect(done.steps.find((s) => s.key === "cleanup")?.status).toBe("skipped");
  const after = await rowOf(id);
  expect(after.xiboLayoutIds).toHaveLength(2);
  expect(contentsOf(id).campaigns).toHaveLength(2);
  if (!keepFaults) {
    b.mock.clearFaults();
    vi.restoreAllMocks();
  }
  return { old: before.xiboCampaignId!, oldLayout: before.xiboLayoutIds[0]!, current: after.xiboCampaignId!, currentLayout: after.xiboLayoutIds[0]! };
}

/** Enregistre chaque effacement demandé à Xibo (campagne, mise en page, playlist), réussi ou non. */
function recordDeletes() {
  const calls: { what: string; id: number; ok: boolean }[] = [];
  for (const what of ["deleteCampaign", "deleteLayout", "deletePlaylist"] as const) {
    const original = b.xibo[what].bind(b.xibo);
    vi.spyOn(b.xibo, what).mockImplementation(async (id: number) => {
      try {
        await original(id);
        calls.push({ what, id, ok: true });
      } catch (error) {
        calls.push({ what, id, ok: false });
        throw error;
      }
    });
  }
  return calls;
}
const succeededTwice = (calls: { what: string; id: number; ok: boolean }[]) => {
  const keys = calls.filter((c) => c.ok).map((c) => `${c.what}:${c.id}`);
  return keys.filter((k, i) => keys.indexOf(k) !== i);
};

const STOPS: [string, (id: string) => Promise<unknown>, (id: string) => Promise<unknown>][] = [
  ["pause", (id) => pauseCampaign(b.ctx.a, id, { data }), (id) => resumeCampaign(b.ctx.a, id, { data, now: NOW })],
  [
    "client désactivé",
    () => setClientActive(b.ctx.admin, b.ids.A, false, { data, now: NOW }),
    () => setClientActive(b.ctx.admin, b.ids.A, true, { data, now: NOW }),
  ],
];
const PANNES = [
  ["effacement de la mise en page", "/api/layout/*"],
  ["effacement de la playlist", "/api/playlist/*"],
  ["effacement de la campagne Xibo", "/api/campaign/*"],
] as const;

describe("QA T91 tour 2 — panne pendant le ménage d'arrêt, puis la suite", () => {
  it.each(STOPS.flatMap(([t, stop, restart]) => PANNES.map(([w, path]) => [t, w, stop, restart, path] as const)))(
    "%s, panne (%s) une seule fois : arrêt réussi ; à la reprise les restes partent une fois, le contenu actuel resservi ; suppression ensuite propre",
    async (_t, _w, stop, restart, path) => {
      const id = await createdA();
      const { old, oldLayout, current, currentLayout } = await leaveLeftover(id);
      b.mock.control({ type: "http", path, method: "DELETE", status: 500, times: 1 });
      await stop(id);
      await runAll();
      expect((await syncJobs()).every((j) => j.status === "succeeded")).toBe(true);
      expect(contentsOf(id).events).toEqual([]);
      expect(leftLogs()).toHaveLength(1);
      expect(await openAlerts()).toEqual([]);
      // Le contenu actuel n'a jamais été touché par ce ménage raté.
      expect(b.mock.state.campaigns.get(current)?.layoutIds).toEqual([currentLayout]);
      expect(b.mock.state.layouts.has(currentLayout)).toBe(true);

      const deletes = recordDeletes();
      await restart(id);
      await runAll();
      const events = await recorded(id);
      expect(events).toHaveLength(1);
      expect(target(events[0]!)).toBe(current);
      expectShown(events);
      expect(contentsOf(id)).toEqual({ campaigns: [current], layouts: 1, playlists: 1, events });
      expect(b.mock.state.layouts.has(oldLayout)).toBe(false);
      expect(b.mock.state.campaigns.has(old)).toBe(false);
      // Contenu actuel réutilisé, jamais effacé ni reconstruit.
      expect(await rowOf(id)).toMatchObject({ xiboCampaignId: current, xiboLayoutIds: [currentLayout], xiboPreviousCampaigns: [] });
      expect(deletes.filter((d) => d.id === current || d.id === currentLayout)).toEqual([]);
      expect(succeededTwice(deletes)).toEqual([]);

      // Nouvel arrêt : plus aucun reste, aucun effacement.
      const n = deletes.length;
      await stop(id);
      await runAll();
      expect(deletes.slice(n)).toEqual([]);
      await restart(id);
      await runAll();

      await deleteCampaign(b.ctx.a, id, { data });
      await runAll();
      expect(contentsOf(id)).toEqual({ campaigns: [], layouts: 0, playlists: 0, events: [] });
      expect(succeededTwice(deletes)).toEqual([]);
      expect(await openAlerts()).toEqual([]);
    },
  );

  it.each(STOPS)("%s avec panne persistante pendant le ménage, puis suppression : plus rien, aucun objet effacé deux fois", async (_t, stop) => {
    const id = await createdA();
    await leaveLeftover(id);
    b.mock.control({ type: "http", path: "/api/layout/*", method: "DELETE", status: 500 });
    await stop(id);
    await runAll();
    expect(leftLogs()).toHaveLength(1);
    b.mock.clearFaults();
    const deletes = recordDeletes();
    await deleteCampaign(b.ctx.admin, id, { data });
    await runAll();
    expect(contentsOf(id)).toEqual({ campaigns: [], layouts: 0, playlists: 0, events: [] });
    expect(await b.handle.db.select().from(campaigns).where(eq(campaigns.id, id))).toEqual([]);
    expect(succeededTwice(deletes)).toEqual([]);
  });
});

describe("QA T91 tour 2 — seules les campagnes avec un reste T91 font un ménage", () => {
  it("client A : pause d'une campagne propre alors qu'une autre a un reste : aucun effacement, l'autre garde tout et passe toujours", async () => {
    const dirty = await createdA();
    const clean = await createdA({ name: "Brunch", mediaIds: [m2.id], screenIds: [s3.id] });
    const { old } = await leaveLeftover(dirty);
    const dirtyEvents = await recorded(dirty);
    const dirtyBefore = structuredClone(contentsOf(dirty));
    const deletes = recordDeletes();
    await pauseCampaign(b.ctx.a, clean, { data });
    await runAll();
    expect(deletes).toEqual([]);
    expect(contentsOf(clean).events).toEqual([]);
    expect(contentsOf(dirty)).toEqual(dirtyBefore);
    // L'autre campagne : son écran montre toujours l'ancien visuel (modification ignorée), complet.
    expect(target(dirtyEvents[0]!)).toBe(old);
    expectShown(dirtyEvents);
  });

  it("client A désactivé, deux campagnes dont une seule avec un reste : seul ce reste est effacé, les contenus actuels restent", async () => {
    const dirty = await createdA();
    const clean = await createdA({ name: "Brunch", mediaIds: [m2.id], screenIds: [s3.id] });
    const { old, oldLayout, current } = await leaveLeftover(dirty);
    const cleanBefore = structuredClone(contentsOf(clean));
    const deletes = recordDeletes();
    await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: NOW });
    await runAll();
    expect(deletes.map(({ what, id, ok }) => ({ what, id: what === "deletePlaylist" ? "?" : id, ok }))).toEqual([
      { what: "deleteCampaign", id: old, ok: true },
      { what: "deleteLayout", id: oldLayout, ok: true },
      { what: "deletePlaylist", id: "?", ok: true },
    ]);
    expect(contentsOf(dirty)).toEqual({ campaigns: [current], layouts: 1, playlists: 1, events: [] });
    expect(contentsOf(clean)).toEqual({ ...cleanBefore, events: [] });
  });

  it("campagne en pause déjà nettoyée, puis client désactivé : aucun effacement de plus", async () => {
    const id = await createdA();
    await leaveLeftover(id);
    await pauseCampaign(b.ctx.a, id, { data });
    await runAll();
    const deletes = recordDeletes();
    await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: NOW });
    await runAll();
    expect(deletes).toEqual([]);
    expect(contentsOf(id).layouts).toBe(1);
  });
});

describe("QA T91 tour 2 — isolation entre clients", () => {
  it("client A désactivé avec un reste : rien ne bouge chez le client B, qui passe toujours ; B ne peut rien sur la campagne de A", async () => {
    const a = await createdA();
    const other = await createdB();
    await leaveLeftover(a);
    const ownedA = { ...ownedBy(a), displayGroups: groupsOf(s1, s3) };
    const beforeB = outside(ownedA);
    const eventsB = await recorded(other);
    await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: NOW });
    await runAll();
    expect(outside(ownedA)).toEqual(beforeB);
    expectShown(eventsB);
    expect(contentsOf(a)).toMatchObject({ campaigns: [(await rowOf(a)).xiboCampaignId], layouts: 1, events: [] });
    await expect(pauseCampaign(b.ctx.b, a, { data })).rejects.toThrow();
    await expect(resumeCampaign(b.ctx.b, a, { data, now: NOW })).rejects.toThrow();
    await expect(deleteCampaign(b.ctx.b, a, { data })).rejects.toThrow();
  });

  it("client B désactivé (ou sa campagne en pause) pendant que A a un reste : aucun effacement, l'écran de A garde son contenu", async () => {
    const a = await createdA();
    const other = await createdB();
    const { old } = await leaveLeftover(a);
    const eventsA = await recorded(a);
    const ownedB = { ...ownedBy(other), displayGroups: groupsOf(s2) };
    const beforeA = outside(ownedB);
    const deletes = recordDeletes();
    await pauseCampaign(b.ctx.b, other, { data });
    await runAll();
    await setClientActive(b.ctx.admin, b.ids.B, false, { data, now: NOW });
    await runAll();
    expect(deletes).toEqual([]);
    expect(outside(ownedB)).toEqual(beforeA);
    expect(target(eventsA[0]!)).toBe(old);
    expectShown(eventsA);
    expect(contentsOf(a).layouts).toBe(2);
  });

  it("les deux clients ont un reste ; seul A est désactivé : le reste de B est gardé, son écran passe toujours", async () => {
    const a = await createdA();
    const other = await createdB();
    await leaveLeftover(a);
    // Reste T91 chez B aussi.
    const oldB = (await rowOf(other)).xiboCampaignId!;
    ignorePut();
    silentReads();
    const { job } = await updateCampaign(b.ctx.b, other, formB({ mediaIds: [mB2.id] }), { data, now: NOW });
    await runAll();
    expect(await jobRow(job.id)).toMatchObject({ status: "succeeded", attempts: 0 });
    b.mock.clearFaults();
    vi.restoreAllMocks();
    const eventsB = await recorded(other);
    expect(target(eventsB[0]!)).toBe(oldB);
    const beforeB = structuredClone(contentsOf(other));
    await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: NOW });
    await runAll();
    expect(contentsOf(other)).toEqual(beforeB);
    expect(contentsOf(other).layouts).toBe(2);
    expect(target(eventsB[0]!)).toBe(oldB);
    expectShown(eventsB);
    expect(contentsOf(a).layouts).toBe(1);
  });
});

describe("QA T91 tour 2 — média de l'ancien contenu encore utilisé ailleurs", () => {
  it.each(STOPS.slice(0, 1))("%s : l'autre campagne qui passe le même design n'est pas touchée, le design reste dans Xibo", async (_t, stop) => {
    const dirty = await createdA();
    const shared = await createdA({ name: "Café du matin", mediaIds: [m1.id], screenIds: [s3.id] });
    await leaveLeftover(dirty);
    const sharedEvents = await recorded(shared);
    const owned = ownedBy(dirty);
    const others = outside(owned);
    await stop(dirty);
    await runAll();
    expect(outside(owned)).toEqual(others);
    expect(b.mock.state.media.has(m1.xiboMediaId!)).toBe(true);
    expect(target(sharedEvents[0]!)).toBe((await rowOf(shared)).xiboCampaignId);
    expectShown(sharedEvents);
    expect(contentsOf(dirty).layouts).toBe(1);
  });
});

describe("QA T91 tour 2 — désactivation puis réactivation", () => {
  it("Xibo toujours muet et qui ignore les modifications : réactivé, un seul passage sur le contenu actuel, rien en trop, aucune alerte", async () => {
    const id = await createdA({ screenIds: [s1.id, s3.id] });
    const { current } = await leaveLeftover(id, { screenIds: [s1.id, s3.id] }, true);
    await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: NOW });
    await runAll();
    expect(contentsOf(id)).toEqual({ campaigns: [current], layouts: 1, playlists: 1, events: [] });
    await setClientActive(b.ctx.admin, b.ids.A, true, { data, now: NOW });
    await runAll();
    const events = await recorded(id);
    expect(events).toHaveLength(2);
    for (const e of events) expect(target(e)).toBe(current);
    expectShown(events);
    expect(contentsOf(id)).toEqual({ campaigns: [current], layouts: 1, playlists: 1, events });
    expect(await openAlerts()).toEqual([]);
    expect((await syncJobs()).every((j) => j.status === "succeeded")).toBe(true);
  });

  it("désactivé, panne pendant le ménage, réactivé avec panne encore là : les deux réussissent l'arrêt / la remise, écran jamais vide ; ménage fini plus tard", async () => {
    const id = await createdA();
    const { current } = await leaveLeftover(id);
    b.mock.control({ type: "http", path: "/api/layout/*", method: "DELETE", status: 500 });
    await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: NOW });
    await runAll();
    expect(leftLogs()).toHaveLength(1);
    await setClientActive(b.ctx.admin, b.ids.A, true, { data, now: NOW });
    await runAll();
    // Réactivé : l'écran repasse le contenu actuel, complet, même si le ménage échoue encore.
    const events = await recorded(id);
    expect(events).toHaveLength(1);
    expect(target(events[0]!)).toBe(current);
    expectShown(events);
    b.mock.clearFaults();
    const { job } = await updateCampaign(b.ctx.a, id, formA({ mediaIds: [m2.id], startTime: "08:00" }), { data, now: NOW });
    await runAll();
    expect(await jobRow(job.id)).toMatchObject({ status: "succeeded" });
    expect(contentsOf(id)).toEqual({ campaigns: [current], layouts: 1, playlists: 1, events: await recorded(id) });
    expect(await openAlerts()).toEqual([]);
  });
});

describe("QA T91 tour 2 — reste T91 puis mise à jour ratée", () => {
  it.each(STOPS)("puis %s, puis remise : tout ce qui n'est pas le contenu actuel finit retiré", async (_t, stop, restart) => {
    const id = await createdA();
    const m3 = await makeMedia("Dessert", b.ids.A);
    await leaveLeftover(id);
    b.mock.control({ type: "http", path: "/api/schedule/*", method: "PUT", status: 503 });
    const { job } = await updateCampaign(b.ctx.a, id, formA({ mediaIds: [m3.id] }), { data, now: NOW });
    await runAll();
    expect((await jobRow(job.id)).status).toBe("failed");
    b.mock.clearFaults();
    await stop(id);
    await runAll();
    expect(contentsOf(id).events).toEqual([]);
    await restart(id);
    await runAll();
    const events = await recorded(id);
    expect(events).toHaveLength(1);
    const current = (await rowOf(id)).xiboCampaignId!;
    expect(target(events[0]!)).toBe(current);
    expect(contentsOf(id)).toEqual({ campaigns: [current], layouts: 1, playlists: 1, events });
    expect((await rowOf(id)).xiboPreviousCampaigns).toEqual([]);
  });
});

describe("QA T91 tour 2 — autres pannes de Xibo pendant le ménage de pause", () => {
  it.each<[string, () => unknown, number]>([
    ["coupure réseau sur l'effacement de la mise en page", () => b.mock.control({ type: "http", path: "/api/layout/*", method: "DELETE", network: true, times: 1 }), 1],
    ["délai plus long que la limite", () => b.mock.control({ type: "http", path: "/api/layout/*", method: "DELETE", delayMs: 1500, times: 1 }), 1],
    [
      "effacement fait mais réponse perdue",
      () => b.mock.control({ type: "http", path: "/api/layout/*", method: "DELETE", status: 500, afterHandler: true, times: 1 }),
      1,
    ],
    ["jeton expiré", () => b.mock.control({ type: "expireTokens" }), 0],
    ["écran hors ligne", () => b.mock.control({ type: "displayOffline", displayId: 1 }), 0],
  ])("%s : pause réussie, puis reprise : un seul passage, plus aucun reste", async (_t, fault, warnings) => {
    const id = await createdA();
    const { current, currentLayout } = await leaveLeftover(id);
    await fault();
    await pauseCampaign(b.ctx.a, id, { data });
    await runAll();
    expect((await syncJobs()).every((j) => j.status === "succeeded")).toBe(true);
    expect(contentsOf(id).events).toEqual([]);
    expect(leftLogs()).toHaveLength(warnings);
    expect(b.mock.state.layouts.has(currentLayout)).toBe(true);
    b.mock.clearFaults();
    await resumeCampaign(b.ctx.a, id, { data, now: NOW });
    await runAll();
    const events = await recorded(id);
    expect(events).toHaveLength(1);
    expect(target(events[0]!)).toBe(current);
    expectShown(events);
    expect(contentsOf(id)).toEqual({ campaigns: [current], layouts: 1, playlists: 1, events });
    expect(await rowOf(id)).toMatchObject({ xiboLayoutIds: [currentLayout], xiboPreviousCampaigns: [] });
    expect(await openAlerts()).toEqual([]);
  });

  it("Xibo ne rend plus le dossier des campagnes : à la pause, l'ancienne est quand même reconnue (numéro enregistré) et retirée", async () => {
    const id = await createdA();
    const { old, current } = await leaveLeftover(id);
    const list = b.xibo.listCampaigns.bind(b.xibo);
    vi.spyOn(b.xibo, "listCampaigns").mockImplementation(async (f) =>
      (await list(f)).map((c) => {
        const row = { ...c };
        delete (row as { folderId?: unknown }).folderId;
        return row;
      }),
    );
    await pauseCampaign(b.ctx.a, id, { data });
    await runAll();
    expect(b.mock.state.campaigns.has(old)).toBe(false);
    expect(contentsOf(id)).toEqual({ campaigns: [current], layouts: 1, playlists: 1, events: [] });
    expect(leftLogs()).toEqual([]);
  });
});

describe("QA T91 tour 2 — ménage de pause interrompu au milieu, mises en page cachées comme sur le vrai Xibo", () => {
  it("ancien contenu à deux designs, la 2e mise en page refuse une fois : pause réussie, reste noté ; reprise : tout part, rien en double", async () => {
    b.mock.state.hideFullscreenLayouts = true;
    const id = await createdA({ mediaIds: [m1.id, m2.id] });
    const before = await rowOf(id);
    expect(before.xiboLayoutIds).toHaveLength(2);
    ignorePut();
    silentReads();
    const { job } = await updateCampaign(b.ctx.a, id, formA({ mediaIds: [m2.id] }), { data, now: NOW });
    await runAll();
    expect(await jobRow(job.id)).toMatchObject({ status: "succeeded", attempts: 0 });
    b.mock.clearFaults();
    vi.restoreAllMocks();
    const { xiboCampaignId: current, xiboLayoutIds } = await rowOf(id);
    expect(xiboLayoutIds).toHaveLength(3);
    b.mock.control({ type: "http", path: "/api/layout/*", method: "DELETE", status: 500, skip: 1, times: 1 });
    await pauseCampaign(b.ctx.a, id, { data });
    await runAll();
    expect((await syncJobs()).every((j) => j.status === "succeeded")).toBe(true);
    expect(leftLogs()).toHaveLength(1);
    expect(contentsOf(id)).toMatchObject({ layouts: 2, events: [] });
    expect((await rowOf(id)).xiboLayoutIds).toEqual(xiboLayoutIds);
    const deletes = recordDeletes();
    await resumeCampaign(b.ctx.a, id, { data, now: NOW });
    await runAll();
    const events = await recorded(id);
    expect(target(events[0]!)).toBe(current);
    expectShown(events);
    expect(contentsOf(id)).toEqual({ campaigns: [current], layouts: 1, playlists: 1, events });
    expect(b.mock.state.layouts.has(before.xiboLayoutIds[0]!)).toBe(false);
    expect(b.mock.state.layouts.has(before.xiboLayoutIds[1]!)).toBe(false);
    expect(succeededTwice(deletes)).toEqual([]);
    expect(deletes.some((d) => d.what === "deleteLayout" && d.id === xiboLayoutIds[0])).toBe(false);
  });
});
