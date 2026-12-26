// QA T86 : cas limites de « une modification ignorée par Xibo ne finit pas à jour ».
// - jamais de FAUX échec : suites de modifications acceptées, quelle que soit la
//   forme des dates relues ; réponse perdue ; cache ; pause/reprise ; tâche rejouée ;
// - jamais de faux « à jour » : chaque réglage ignoré, seul ou en partie ;
// - ancien contenu gardé tant que l'événement le vise, un seul événement par écran ;
// - rien ne change chez un autre client ; diffusion express qui rend un écran.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { listCampaignRows } from "@/server/campaigns/overview";
import { createCampaign, deleteCampaign, pauseCampaign, resumeCampaign, updateCampaign, type CampaignFormInput } from "@/server/campaigns/service";
import { alerts, campaignXiboEvents, campaigns, expressBroadcasts, jobs, media, screens } from "@/server/db/schema";
import { createExpressBroadcast, cancelExpressBroadcast } from "@/server/express/service";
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
let sleeps: number[];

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
  sleeps = [];
  b.deps.sleep = async (ms) => void sleeps.push(ms);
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

const form = (patch: Form = {}): CampaignFormInput => ({
  name: "Happy hour", frequency: "daily", allDay: false, startTime: "17:00", endTime: "19:00",
  startDate: "2026-12-01", endDate: "2026-12-31", mode: "replace", mediaIds: [m1.id], screenIds: [s1.id], ...patch,
});
const MORNING = { startTime: "08:00", endTime: "09:00" };
const jobRow = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const campaign = async (id: string) => (await b.handle.db.select().from(campaigns).where(eq(campaigns.id, id)))[0]!;
const recorded = async (id: string) =>
  (await b.handle.db.select().from(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, id))).map((r) => r.xiboEventId).sort((x, y) => x - y);
const event = (id: number) => b.mock.state.events.get(id);
/** Tous les événements Xibo de cette campagne, enregistrés ou non (par son contenu actuel ou ancien). */
const eventsOf = async (id: string) => {
  const ours = new Set([...b.mock.state.campaigns.values()].filter((c) => c.name?.includes(id)).map((c) => c.campaignId));
  return [...b.mock.state.events.values()].filter((e) => ours.has(e.campaignId!)).map((e) => e.eventId);
};
const openAlerts = async () => (await b.handle.db.select().from(alerts)).filter((a) => !a.resolved && a.type === "job_failed");
const sync = async (id: string) => (await listCampaignRows(b.ctx.a, NOW, { data, library: [] })).find((r) => r.id === id)?.sync;

async function created(patch: Form = {}) {
  const { campaign: c } = await createCampaign(b.ctx.a, form(patch), { data, now: NOW });
  await runAll();
  return { id: c.id, eventIds: await recorded(c.id) };
}
async function edit(id: string, patch: Form) {
  const { job } = await updateCampaign(b.ctx.a, id, form(patch), { data, now: NOW });
  await runAll();
  return jobRow(job.id);
}
/** Nouvelle tâche identique, comme une tâche rejouée ou créée par le système. */
async function replay(type: "sync_campaign" | "sync_express", payload: Record<string, unknown>) {
  const [j] = await b.handle.db.insert(jobs).values({ type, clientId: b.ids.A, createdByRole: "system", payload }).returning();
  await runAll();
  return jobRow(j!.id);
}
const ignorePut = (path = "/api/schedule/*", times?: number) =>
  b.mock.control({ type: "http", path, method: "PUT", body: "[]", contentType: "application/json", ...(times ? { times } : {}) });
/** Transforme TOUTES les lectures du planning (avant comme après). */
function reshapeReads(change: (row: Record<string, unknown>) => Record<string, unknown>) {
  const list = b.xibo.listScheduleEvents.bind(b.xibo);
  vi.spyOn(b.xibo, "listScheduleEvents").mockImplementation(async (f: Filter) =>
    (await list(f)).map((e) => change(e as unknown as Record<string, unknown>) as unknown as Row),
  );
}
const dates = (f: (seconds: number) => unknown) => (e: Record<string, unknown>) => ({
  ...e,
  ...Object.fromEntries(["fromDt", "toDt", "recurrenceRange"].map((k) => [k, typeof e[k] === "number" ? f(e[k] as number) : e[k]])),
});
const iso = (s: number) => new Date(s * 1000).toISOString();
const paris = (s: number) => new Date(s * 1000).toLocaleString("sv-SE", { timeZone: "Europe/Paris" });

/** Photo de tout ce que Xibo a pour le client B : événements de son écran et contenus de ses campagnes. */
function photoB(campaignId: string) {
  const s = b.mock.state;
  return structuredClone({
    events: [...s.events.values()].filter((e) => e.displayGroupIds.includes(s2.xiboDisplayGroupId!)),
    campaigns: [...s.campaigns.values()].filter((c) => c.name?.includes(campaignId)),
    layouts: [...s.layouts.values()].filter((l) => l.layout.includes(campaignId)),
    playlists: [...s.playlists.values()].filter((p) => p.name.includes(campaignId)),
  });
}

describe("QA T86 — jamais de faux échec quand Xibo prend les modifications", () => {
  it.each<[string, (row: Record<string, unknown>) => Record<string, unknown>]>([
    ["secondes Unix", (e) => e],
    ["tous les nombres en texte", (e) => ({ ...dates(String)(e), isPriority: String(e.isPriority), campaignId: String(e.campaignId), eventId: String(e.eventId) })],
    ["heure de Paris avec secondes", dates(paris)],
    ["heure de Paris sans secondes", dates((s) => paris(s).slice(0, 16))],
    ["ISO en UTC avec millisecondes", dates(iso)],
    ["heure UTC écrite sans fuseau (décalée)", dates((s) => iso(s).slice(0, 19).replace("T", " "))],
    ["une heure de trop", dates((s) => s + 3600)],
    ["à la seconde près (59 s en moins)", dates((s) => s - 59)],
    ["jour seul", dates((s) => paris(s).slice(0, 10))],
    ["fin de répétition arrondie à minuit", (e) => ({ ...e, recurrenceRange: typeof e.recurrenceRange === "number" ? `${paris(e.recurrenceRange).slice(0, 10)} 00:00:00` : null })],
    ["fin de répétition toujours vide, jours en liste", (e) => ({ ...e, recurrenceRange: 0, recurrenceRepeatsOn: String(e.recurrenceRepeatsOn ?? "").split(",").filter(Boolean) })],
    ["dates toujours nulles", dates(() => null)],
  ])("%s : une longue suite de modifications finit à jour à chaque fois, un seul événement", async (_t, shape) => {
    const { id, eventIds } = await created();
    reshapeReads(shape);
    const steps: Form[] = [
      MORNING,
      {}, // A → B → A
      { mode: "rotation" },
      { ...MORNING, mediaIds: [m2.id] },
      { mediaIds: [m2.id] },
      { mediaIds: [m1.id] },
      { allDay: true, startTime: null, endTime: null },
      { startTime: "23:00", endTime: "24:00" },
      { startTime: "23:30", endTime: "24:00" },
      { frequency: "weekdays", weekdays: [1, 3] },
      { frequency: "weekdays", weekdays: [1, 7] },
      { frequency: "once", endDate: "2026-12-01" },
      { endDate: null },
      { endDate: "2027-01-31" },
      { startDate: "2026-12-02" },
      {},
    ];
    for (const [i, step] of steps.entries()) {
      const done = await edit(id, step);
      expect({ i, status: done.status, attempts: done.attempts }).toEqual({ i, status: "succeeded", attempts: 0 });
      expect(await recorded(id)).toEqual(eventIds);
      expect(await eventsOf(id)).toEqual(eventIds);
    }
    expect(sleeps).toEqual([]);
    expect(await openAlerts()).toEqual([]);
    expect(event(eventIds[0]!)).toMatchObject({ fromDt: "2026-12-01 17:00:00", campaignId: (await campaign(id)).xiboCampaignId });
  });

  it("réponses gardées en cache pour toujours (même adresse) : modifications d'horaire rapprochées toutes à jour", async () => {
    const { id, eventIds } = await created();
    const list = b.xibo.listScheduleEvents.bind(b.xibo);
    const cache = new Map<string, Row[]>();
    vi.spyOn(b.xibo, "listScheduleEvents").mockImplementation(async (f: Filter) => {
      const key = JSON.stringify(f);
      if (!cache.has(key)) cache.set(key, structuredClone(await list(f)));
      return structuredClone(cache.get(key)!);
    });
    const NOON = { startTime: "12:00", endTime: "13:00" };
    for (const [i, step] of [MORNING, {}, NOON, MORNING, NOON, {}, MORNING].entries()) {
      const done = await edit(id, step);
      expect({ i, status: done.status, attempts: done.attempts }).toEqual({ i, status: "succeeded", attempts: 0 });
    }
    expect(await eventsOf(id)).toEqual(eventIds);
  });

  it.each([
    ["connexion coupée", { network: true }],
    ["erreur 500", { status: 500 }],
    ["erreur 504", { status: 504 }],
  ])("modification faite mais réponse perdue (%s) : reprise à jour, un seul événement, ancien contenu retiré", async (_t, fault) => {
    const { id, eventIds } = await created();
    const old = (await campaign(id)).xiboCampaignId!;
    b.mock.control({ type: "http", path: "/api/schedule/*", method: "PUT", afterHandler: true, times: 1, ...fault });
    expect((await edit(id, { ...MORNING, mediaIds: [m2.id] })).status).toBe("succeeded");
    expect(await eventsOf(id)).toEqual(eventIds);
    expect(event(eventIds[0]!)).toMatchObject({ fromDt: "2026-12-01 08:00:00" });
    expect(b.mock.state.campaigns.has(old)).toBe(false);
    expect(sleeps).toEqual([]);
    // Retour à l'ancien horaire juste après.
    expect(await edit(id, {})).toMatchObject({ status: "succeeded", attempts: 0 });
  });

  it("jeton expiré au moment de la modification : à jour, une seule modification faite", async () => {
    const { id, eventIds } = await created();
    b.mock.control({ type: "expireTokens" });
    expect(await edit(id, MORNING)).toMatchObject({ status: "succeeded", attempts: 0 });
    expect(event(eventIds[0]!)).toMatchObject({ fromDt: "2026-12-01 08:00:00" });
  });

  it("tâche rejouée sans rien changer, même si Xibo ignore tout : à jour, aucune attente", async () => {
    const { id, eventIds } = await created();
    await edit(id, { ...MORNING, mediaIds: [m2.id] });
    ignorePut();
    for (let i = 0; i < 3; i++) {
      expect(await replay("sync_campaign", { campaignId: id, syncRequests: 0 })).toMatchObject({ status: "succeeded", attempts: 0 });
    }
    expect(await edit(id, { ...MORNING, mediaIds: [m2.id], name: "Autre nom" })).toMatchObject({ status: "succeeded", attempts: 0 });
    expect(await eventsOf(id)).toEqual(eventIds);
    expect(sleeps).toEqual([]);
  });

  it("pause puis reprise avec un autre horaire, écran hors ligne, Xibo qui ignore les PUT : événement neuf, à jour", async () => {
    const { id } = await created();
    b.mock.control({ type: "displayOffline", displayId: s1.xiboDisplayId! });
    await pauseCampaign(b.ctx.a, id, { data });
    await runAll();
    expect(await eventsOf(id)).toEqual([]);
    ignorePut();
    expect((await edit(id, MORNING)).status).toBe("succeeded");
    await resumeCampaign(b.ctx.a, id, { data, now: NOW });
    await runAll();
    expect(await sync(id)).toBeNull();
    const now = await eventsOf(id);
    expect(now).toEqual(await recorded(id));
    expect(now).toHaveLength(1);
    expect(event(now[0]!)).toMatchObject({ fromDt: "2026-12-01 08:00:00" });
  });

  it.each([
    ["mars", "2027-03-28"],
    ["octobre", "2027-10-31"],
  ])("changement d'heure de %s : toutes les heures de la nuit, dans les deux sens et quelle que soit la forme relue", async (_t, day) => {
    // De 02:00 à 02:59 : refusé par le formulaire.
    const { id, eventIds } = await created({ startDate: day, endDate: "2027-12-31", startTime: "01:30", endTime: "05:00" });
    for (const shape of [(e: Record<string, unknown>) => e, dates(iso), dates(paris), dates((s) => iso(s).slice(0, 16))]) {
      vi.restoreAllMocks();
      reshapeReads(shape);
      for (const startTime of ["03:00", "01:00", "03:30", "01:59", "03:00", "00:30", "04:00", "01:30"]) {
        const done = await edit(id, { startDate: day, endDate: "2027-12-31", startTime, endTime: "05:00" });
        expect({ startTime, status: done.status, attempts: done.attempts }).toEqual({ startTime, status: "succeeded", attempts: 0 });
      }
    }
    expect(await eventsOf(id)).toEqual(eventIds);
  });
});

describe("QA T86 — jamais de faux « à jour »", () => {
  it.each<[string, Form, Form]>([
    ["toute la journée", {}, { allDay: true, startTime: null, endTime: null }],
    ["heure de fin seule", {}, { endTime: "20:00" }],
    ["fin à minuit", {}, { endTime: "24:00" }],
    ["une minute d'écart", {}, { startTime: "17:01" }],
    ["jour de début", {}, { startDate: "2026-12-02" }],
    ["date de fin repoussée", {}, { endDate: "2027-01-31" }],
    ["priorité (rotation → remplacer)", { mode: "rotation" }, {}],
    ["priorité (remplacer → rotation)", {}, { mode: "rotation" }],
    ["jours cochés", { frequency: "weekdays", weekdays: [2, 4] }, { frequency: "weekdays", weekdays: [2, 5] }],
    ["tous les jours → certains jours", {}, { frequency: "weekdays", weekdays: [2, 4] }],
    ["une seule fois, autre jour", { frequency: "once", endDate: "2026-12-01" }, { frequency: "once", startDate: "2026-12-03", endDate: "2026-12-03" }],
  ])("%s ignoré : en échec, une alerte, événement intact ; accepté ensuite → à jour", async (_t, first, second) => {
    const { id, eventIds } = await created(first);
    const before = structuredClone(event(eventIds[0]!));
    ignorePut();
    expect((await edit(id, second)).status).toBe("failed");
    expect((await sync(id))?.kind).toBe("failed");
    expect(event(eventIds[0]!)).toEqual(before);
    expect(await openAlerts()).toHaveLength(1);
    b.mock.clearFaults();
    expect(await edit(id, second)).toMatchObject({ status: "succeeded", attempts: 0 });
    expect(await sync(id)).toBeNull();
    expect(await openAlerts()).toHaveLength(0);
    expect(await eventsOf(id)).toEqual(eventIds);
    expect(event(eventIds[0]!)).not.toEqual(before);
  });

  it.each<[string, (row: Record<string, unknown>) => Record<string, unknown>]>([
    ["texte", (e) => ({ ...dates(String)(e), isPriority: String(e.isPriority) })],
    ["ISO", dates(iso)],
    ["heure de Paris sans secondes", dates((s) => paris(s).slice(0, 16))],
  ])("horaire ignoré et dates relues en %s : reconnu, en échec", async (_t, shape) => {
    const { id } = await created();
    reshapeReads(shape);
    ignorePut();
    expect((await edit(id, MORNING)).status).toBe("failed");
  });

  it.each(["design", "horaire"] as const)("Xibo ne prend pas le %s mais prend le reste : en échec, ancien contenu gardé, puis à jour", async (part) => {
    const { id, eventIds } = await created();
    const old = (await campaign(id)).xiboCampaignId!;
    const e = event(eventIds[0]!)!;
    const put = b.xibo.updateScheduleEvent.bind(b.xibo);
    const spy = vi.spyOn(b.xibo, "updateScheduleEvent").mockImplementation(async (...args) => {
      const keep = part === "design" ? { campaignId: e.campaignId } : { fromDt: e.fromDt, toDt: e.toDt };
      const result = await put(...args);
      Object.assign(e, keep);
      return result;
    });
    expect((await edit(id, { ...MORNING, mediaIds: [m2.id] })).status).toBe("failed");
    if (part === "design") expect(b.mock.state.campaigns.has(old)).toBe(true);
    spy.mockRestore();
    expect((await edit(id, { ...MORNING, mediaIds: [m2.id] })).status).toBe("succeeded");
    expect(b.mock.state.campaigns.has(old)).toBe(false);
    expect(await eventsOf(id)).toEqual(eventIds);
  });

  it("horaires B, C, D ignorés l'un après l'autre : chaque fois en échec ; retour à A : à jour sans alerte", async () => {
    const { id, eventIds } = await created();
    ignorePut();
    for (const startTime of ["08:00", "09:00", "10:00"]) expect((await edit(id, { startTime })).status).toBe("failed");
    expect(await edit(id, {})).toMatchObject({ status: "succeeded", attempts: 0 });
    expect(await sync(id)).toBeNull();
    expect(await openAlerts()).toHaveLength(0);
    expect(await eventsOf(id)).toEqual(eventIds);
  });

  it("horaire changé pendant l'attente de vérification : la dernière demande gagne, un seul événement", async () => {
    const { id, eventIds } = await created();
    ignorePut("/api/schedule/*", 1);
    let once = true;
    b.deps.sleep = async () => {
      if (!once) return;
      once = false;
      await updateCampaign(b.ctx.a, id, form({ startTime: "10:00", endTime: "11:00" }), { data, now: NOW });
    };
    await edit(id, MORNING);
    expect(once).toBe(false);
    expect(event(eventIds[0]!)).toMatchObject({ fromDt: "2026-12-01 10:00:00", toDt: "2026-12-01 11:00:00" });
    expect(await sync(id)).toBeNull();
    expect(await eventsOf(id)).toEqual(eventIds);
  });
});

describe("QA T86 — ancien contenu et autres clients", () => {
  it("plusieurs designs ignorés à la suite : celui de l'écran reste complet ; accepté, il ne reste que le bon", async () => {
    const m3 = await makeMedia("Dessert", b.ids.A);
    const { id, eventIds } = await created();
    const old = (await campaign(id)).xiboCampaignId!;
    const s = b.mock.state;
    const oldLayouts = [...s.campaigns.get(old)!.layoutIds];
    ignorePut();
    for (const mediaIds of [[m2.id], [m3.id], [m2.id, m3.id], [m1.id, m2.id]]) {
      expect((await edit(id, { mediaIds })).status).toBe("failed");
      expect(event(eventIds[0]!)).toMatchObject({ campaignId: old });
      expect(s.campaigns.get(old)?.layoutIds).toEqual(oldLayouts);
      for (const l of oldLayouts) expect(s.layouts.has(l)).toBe(true);
    }
    b.mock.clearFaults();
    expect((await edit(id, { mediaIds: [m3.id] })).status).toBe("succeeded");
    const current = (await campaign(id)).xiboCampaignId!;
    expect([...s.campaigns.values()].filter((c) => c.name?.includes(id)).map((c) => c.campaignId)).toEqual([current]);
    for (const l of oldLayouts) expect(s.layouts.has(l)).toBe(false);
    expect(event(eventIds[0]!)).toMatchObject({ campaignId: current });
    expect(await eventsOf(id)).toEqual(eventIds);
  });

  it("design pris sur un écran, ignoré sur l'autre : l'ancien contenu reste ; écran ignoré retiré ensuite : ménage fait", async () => {
    const { id, eventIds } = await created({ screenIds: [s1.id, s3.id] });
    const old = (await campaign(id)).xiboCampaignId!;
    const ignored = eventIds.find((e) => event(e)!.displayGroupIds.includes(s3.xiboDisplayGroupId!))!;
    ignorePut(`/api/schedule/${ignored}`);
    expect((await edit(id, { mediaIds: [m2.id], screenIds: [s1.id, s3.id] })).status).toBe("failed");
    expect(event(ignored)).toMatchObject({ campaignId: old });
    expect(b.mock.state.campaigns.has(old)).toBe(true);
    expect((await edit(id, { mediaIds: [m2.id], screenIds: [s1.id] })).status).toBe("succeeded");
    expect(event(ignored)).toBeUndefined();
    expect(b.mock.state.campaigns.has(old)).toBe(false);
    expect(await eventsOf(id)).toHaveLength(1);
  });

  it("après un design ignoré, pause puis reprise : à jour malgré tout ; suppression : plus rien dans Xibo", async () => {
    const { id } = await created();
    ignorePut();
    expect((await edit(id, { mediaIds: [m2.id] })).status).toBe("failed");
    await pauseCampaign(b.ctx.a, id, { data });
    await runAll();
    expect(await eventsOf(id)).toEqual([]);
    await resumeCampaign(b.ctx.a, id, { data, now: NOW });
    await runAll();
    expect(await sync(id)).toBeNull();
    const [only, ...others] = await eventsOf(id);
    expect(others).toEqual([]);
    expect(event(only!)).toMatchObject({ campaignId: (await campaign(id)).xiboCampaignId });
    expect((await edit(id, {})).status).toBe("failed");
    await deleteCampaign(b.ctx.a, id, { data });
    await runAll();
    expect(await campaign(id)).toBeUndefined();
    expect(event(only!)).toBeUndefined();
    expect([...b.mock.state.layouts.values()].filter((l) => l.layout.includes(id))).toEqual([]);
    expect(await openAlerts()).toHaveLength(0);
  });

  it.each([false, true])("client B, mêmes horaires (filtres du planning ignorés : %s) : rien ne bouge chez lui, B ne peut pas modifier A", async (all) => {
    const pain = await makeMedia("Pain", b.ids.B);
    const theirs = (await createCampaign(b.ctx.b, form({ mediaIds: [pain.id], screenIds: [s2.id] }), { data, now: NOW })).campaign.id;
    await runAll();
    const { id, eventIds } = await created();
    b.mock.state.scheduleFiltersIgnored = all;
    const before = photoB(theirs);
    expect(before.events.length).toBeGreaterThan(1);
    ignorePut(`/api/schedule/${eventIds[0]}`);
    expect((await edit(id, { ...MORNING, mediaIds: [m2.id] })).status).toBe("failed");
    expect(photoB(theirs)).toEqual(before);
    b.mock.clearFaults();
    expect((await edit(id, { ...MORNING, mediaIds: [m2.id] })).status).toBe("succeeded");
    expect(photoB(theirs)).toEqual(before);
    await expect(updateCampaign(b.ctx.b, id, form({ mediaIds: [pain.id], screenIds: [s2.id] }), { data, now: NOW })).rejects.toThrow();
    expect(event(eventIds[0]!)).toMatchObject({ fromDt: "2026-12-01 08:00:00" });
    // L'alerte et le journal ne parlent que de l'événement de A.
    for (const e of before.events) expect(b.logs.some((l) => l.message.includes("a ignoré") && l.message.includes(`n° ${e.eventId} `))).toBe(false);
  });
});

describe("QA T86 — diffusion express reprise", () => {
  const express = async (id: string) => (await b.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.id, id)))[0]!;
  const launch = async (m: typeof media.$inferSelect, screenIds: string[], now: Date) =>
    (await createExpressBroadcast(b.ctx.a, { mediaId: m.id, screenIds, endsAt: new Date(now.getTime() + 3_600_000) }, { data, now })).broadcast.id;
  const last = async (id: string) =>
    (await b.handle.db.select().from(jobs).where(eq(jobs.type, "sync_express")).orderBy(jobs.createdAt, jobs.id))
      .filter((j) => j.payload.broadcastId === id)
      .at(-1)!;
  const layoutOf = (id: string) => [...b.mock.state.layouts.values()].filter((l) => l.layout === `tevee-express-${id}`);
  async function takeOver() {
    const t0 = new Date();
    const first = await launch(m1, [s1.id, s3.id], t0);
    await runAll();
    const eventId = (await express(first)).xiboEventId!;
    const second = await launch(m2, [s3.id], new Date(t0.getTime() + 60_000));
    return { first, second, eventId, t0 };
  }

  it("reprise ignorée puis arrêt : la première est retirée, la seconde reste, plus d'alerte", async () => {
    const { first, second, eventId } = await takeOver();
    ignorePut(`/api/schedule/${eventId}`);
    await runAll();
    expect((await last(first)).status).toBe("failed");
    expect(layoutOf(first)).toHaveLength(1);
    await cancelExpressBroadcast(b.ctx.a, first, { data });
    await runAll();
    expect((await last(first)).status).toBe("succeeded");
    expect(event(eventId)).toBeUndefined();
    expect(layoutOf(first)).toHaveLength(0);
    expect(event((await express(second)).xiboEventId!)?.displayGroupIds).toEqual([s3.xiboDisplayGroupId]);
    expect(await openAlerts()).toHaveLength(0);
  });

  it("réponse perdue après la reprise, puis tâche rejouée alors que Xibo ignore tout : à jour, un seul événement", async () => {
    const { first, eventId } = await takeOver();
    b.mock.control({ type: "http", path: `/api/schedule/${eventId}`, method: "PUT", afterHandler: true, network: true, times: 1 });
    await runAll();
    expect((await last(first)).status).toBe("succeeded");
    ignorePut();
    expect(await replay("sync_express", { broadcastId: first, syncRequests: 0 })).toMatchObject({ status: "succeeded", attempts: 0 });
    expect(event(eventId)?.displayGroupIds).toEqual([s1.xiboDisplayGroupId]);
    const campaignIds = layoutOf(first).map((l) => l.campaignId);
    expect([...b.mock.state.events.values()].filter((e) => campaignIds.includes(e.campaignId!))).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it("première relecture en cache, événements et groupes en texte : à jour du premier coup après une attente", async () => {
    const { first, eventId } = await takeOver();
    const list = b.xibo.listScheduleEvents.bind(b.xibo);
    const put = b.xibo.updateScheduleEvent.bind(b.xibo);
    let stale: Row[] | null = null;
    vi.spyOn(b.xibo, "updateScheduleEvent").mockImplementation(async (...args) => {
      if (args[0] === eventId) stale = await list({});
      return put(...args);
    });
    vi.spyOn(b.xibo, "listScheduleEvents").mockImplementation(async (f: Filter) => {
      const rows = stale ?? (await list(f));
      stale = null;
      return rows.map((e) => ({ ...e, eventId: String(e.eventId), eventTypeId: String(e.eventTypeId) }) as unknown as Row);
    });
    await runAll();
    expect(await last(first)).toMatchObject({ status: "succeeded", attempts: 0 });
    expect(sleeps).toEqual([7]);
  });

  it("filtres du planning ignorés, diffusion de B en cours : rien ne bouge chez B, reprise acceptée à jour", async () => {
    const pain = await makeMedia("Pain", b.ids.B);
    const now = new Date();
    const theirs = (await createExpressBroadcast(b.ctx.b, { mediaId: pain.id, screenIds: [s2.id], endsAt: new Date(now.getTime() + 3_600_000) }, { data, now })).broadcast.id;
    await runAll();
    b.mock.state.scheduleFiltersIgnored = true;
    const before = photoB(theirs);
    const { first, eventId } = await takeOver();
    await runAll();
    expect(await last(first)).toMatchObject({ status: "succeeded", attempts: 0 });
    expect(event(eventId)?.displayGroupIds).toEqual([s1.xiboDisplayGroupId]);
    expect(photoB(theirs)).toEqual(before);
  });
});
