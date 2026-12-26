// QA T90a : cas limites de la seconde relecture qui ne dit pas quel visuel est visé.
// - vraies réponses HTTP vides ou incomplètes : après chaque essai, chaque écran a
//   de quoi afficher et un seul passage ;
// - plusieurs écrans dans des cas différents pendant le même essai ;
// - pause, suppression, écran retiré, client désactivé, autre visuel pendant les essais ;
// - passage recréé : réponse perdue, planning vide un instant, changement d'heure ;
// - rien ne change chez un autre client ni pour une autre campagne du même écran.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { setClientActive } from "@/server/admin/management";
import { loadClientAlerts } from "@/server/alerts/view";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { listCampaignRows } from "@/server/campaigns/overview";
import { createCampaign, deleteCampaign, pauseCampaign, resumeCampaign, updateCampaign, type CampaignFormInput } from "@/server/campaigns/service";
import { CAMPAIGN_MESSAGES } from "@/server/campaigns/sync-messages";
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
  b.deps.sleep = async () => undefined;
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
const jobRow = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const xiboCampaignOf = async (id: string) =>
  (await b.handle.db.select().from(campaigns).where(eq(campaigns.id, id)))[0]!.xiboCampaignId!;
const recorded = async (id: string) =>
  (await b.handle.db.select().from(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, id))).map((r) => r.xiboEventId).sort((x, y) => x - y);
const openAlerts = async () => (await b.handle.db.select().from(alerts)).filter((a) => !a.resolved && a.type === "job_failed");
const syncKind = async (id: string) =>
  (await listCampaignRows(b.ctx.a, NOW, { data, library: [] })).find((r) => r.id === id)?.sync?.kind ?? null;

async function created(patch: Form = {}) {
  const { campaign: c } = await createCampaign(b.ctx.a, form(patch), { data, now: NOW });
  await runAll();
  return { id: c.id, eventIds: await recorded(c.id), old: await xiboCampaignOf(c.id) };
}
async function edit(id: string, patch: Form, afterEachRun?: () => unknown) {
  const { job } = await updateCampaign(b.ctx.a, id, form(patch), { data, now: NOW });
  await runAll(afterEachRun);
  return jobRow(job.id);
}
const ignorePut = (path = "/api/schedule/*") =>
  b.mock.control({ type: "http", path, method: "PUT", body: "[]", contentType: "application/json" });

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
/** Chaque écran a de quoi afficher : son événement vise une campagne qui existe, avec toutes ses mises en page et leurs médias. */
function expectShown(eventIds: number[]) {
  const s = b.mock.state;
  for (const eventId of eventIds) {
    const target = s.campaigns.get(s.events.get(eventId)?.campaignId ?? -1);
    expect(target?.layoutIds.length, `événement ${eventId}`).toBeGreaterThan(0);
    for (const l of target!.layoutIds) expect(s.layouts.has(l), `mise en page ${l}`).toBe(true);
    const name = target!.name!;
    expect([...s.playlists.values()].filter((p) => p.name.startsWith(name)).length, `playlist de ${name}`).toBeGreaterThan(0);
  }
}
const clean = (current: number, eventIds: number[]) => ({ campaigns: [current], layouts: 1, playlists: 1, events: eventIds });

type Kind = "before" | "first" | "second";
/**
 * Change les lectures du planning. `before` : celle d'avant les modifications ;
 * `first` : relecture après elles ; `second` : seconde relecture (écrans ET type).
 * `n` : numéro de cette lecture.
 */
function changeReads(change: Partial<Record<Kind, (rows: Row[], n: number) => Row[]>>) {
  const list = b.xibo.listScheduleEvents.bind(b.xibo);
  const seen = { before: 0, first: 0, second: 0 };
  vi.spyOn(b.xibo, "listScheduleEvents").mockImplementation(async (f: Filter) => {
    const kind: Kind = f?.eventTypeId === undefined ? "before" : f.displayGroupIds !== undefined ? "second" : "first";
    const rows = await list(f);
    seen[kind]++;
    return change[kind]?.(rows, seen[kind]) ?? rows;
  });
  return seen;
}
/** Vraie réponse HTTP 200 du Xibo simulé, seulement à la seconde relecture. */
function answerSecond(body: string) {
  const list = b.xibo.listScheduleEvents.bind(b.xibo);
  const seen = { count: 0 };
  vi.spyOn(b.xibo, "listScheduleEvents").mockImplementation(async (f: Filter) => {
    if (f?.displayGroupIds !== undefined && f.eventTypeId !== undefined) {
      seen.count++;
      b.mock.control({ type: "http", path: "/api/schedule", method: "GET", times: 1, body, contentType: "application/json" });
    }
    return list(f);
  });
  return seen;
}
const target = (eventId: number) => b.mock.state.events.get(eventId)?.campaignId;
const eventOf = async (id: string, screen: typeof screens.$inferSelect) =>
  (await b.handle.db.select().from(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, id))).find((e) => e.displayGroupId === screen.xiboDisplayGroupId)!
    .xiboEventId;
/** Tout est propre : un seul contenu, et un seul passage par écran, qui le vise. */
async function expectClean(id: string, count: number) {
  const eventIds = await recorded(id);
  expect(eventIds).toHaveLength(count);
  const current = await xiboCampaignOf(id);
  expect(contentsOf(id)).toEqual(clean(current, eventIds));
  for (const e of eventIds) expect(target(e)).toBe(current);
  expectShown(eventIds);
  expect(await openAlerts()).toEqual([]);
}
/** Un premier essai qui finit sans conclure : la tâche attend le suivant. */
async function firstTryInDoubt(patch: Form = {}) {
  const c = await created(patch);
  ignorePut();
  changeReads({ second: () => [] });
  const { job } = await updateCampaign(b.ctx.a, c.id, form({ ...patch, mediaIds: [m2.id] }), { data, now: NOW });
  await runNextJob(b.deps, JOB_HANDLERS);
  expect(await jobRow(job.id)).toMatchObject({ status: "pending", attempts: 1 });
  expectShown(c.eventIds);
  for (const e of c.eventIds) expect(target(e)).toBe(c.old);
  return { ...c, jobId: job.id };
}
const nothing = { campaigns: [], layouts: 0, playlists: 0, events: [] };

describe("QA T90a — vraies réponses de Xibo à la seconde relecture", () => {
  it.each([
    ["liste vide", () => "[]"],
    ["passages sans visuel", (ids: number[]) => JSON.stringify(ids.map((eventId) => ({ eventId, eventTypeId: 5 })))],
    ["visuel vide", (ids: number[]) => JSON.stringify(ids.map((eventId) => ({ eventId, eventTypeId: 5, campaignId: "" })))],
    ["visuel zéro", (ids: number[]) => JSON.stringify(ids.map((eventId) => ({ eventId, eventTypeId: 5, campaignId: 0 })))],
    ["numéros de passage illisibles", () => JSON.stringify([{ eventId: null, campaignId: 1 }, { eventId: "abc", campaignId: 2 }])],
  ])("%s à chaque essai, deux écrans : rien d'effacé ni en double après chaque essai, une alerte, pas un mot de plus au commerçant", async (_t, body) => {
    const { id, eventIds, old } = await created({ screenIds: [s1.id, s3.id] });
    ignorePut();
    const seen = answerSecond(body(eventIds));
    const states: string[] = [];
    const job = await edit(id, { mediaIds: [m2.id], screenIds: [s1.id, s3.id] }, async () => {
      expectShown(eventIds);
      for (const e of eventIds) expect(target(e)).toBe(old);
      expect(contentsOf(id)).toEqual({ campaigns: [old, await xiboCampaignOf(id)], layouts: 2, playlists: 2, events: eventIds });
      expect(await recorded(id)).toEqual(eventIds);
      states.push((await syncKind(id)) ?? "à jour");
    });
    expect(job).toMatchObject({ status: "failed", attempts: 3, error: CAMPAIGN_MESSAGES.failed });
    expect(seen.count).toBe(3);
    expect(states).toEqual(["running", "running", "failed"]);
    expect(await openAlerts()).toHaveLength(1);
    const visible = JSON.stringify([
      await data.jobs.list(b.ctx.a, {}),
      await listCampaignRows(b.ctx.a, NOW, { data, library: [] }),
      await loadClientAlerts(b.ctx.a, b.deps.now(), { data }),
    ]);
    expect(visible).not.toMatch(/non vérifié|ancien contenu|seconde lecture|événement\(s\)/);
    const log = JSON.stringify(b.logs);
    expect(log).toContain("absent(s) ou au visuel illisible");
    for (const name of ["Happy hour", "Vitrine", "Caisse", "Promo café", "Menu midi"]) expect(log, name).not.toContain(name);
  });
});

describe("QA T90a — plusieurs écrans dans des cas différents", () => {
  it.each<[string, string, boolean]>([
    ["un pris, un absent, un prouvé ignoré", "proved", true],
    ["un pris, un absent, un aux lignes contradictoires", "mixed", false],
    ["un pris, un absent, un montré à jour", "fresh", false],
  ])("%s : aucun n'est effacé ; tout accepté ensuite, à jour avec un passage par écran", async (_t, third, precise) => {
    s2 = await prepare(b.ids.screen2, b.ids.A, "Comptoir");
    const all = { screenIds: [s1.id, s2.id, s3.id] };
    const { id, eventIds, old } = await created(all);
    const [taken, absent, other] = [await eventOf(id, s1), await eventOf(id, s2), await eventOf(id, s3)];
    ignorePut(`/api/schedule/${absent}`);
    if (third !== "fresh") ignorePut(`/api/schedule/${other}`);
    changeReads({
      first: (rows) => rows.map((e) => (third === "fresh" && e.eventId === other ? { ...e, campaignId: old } : e)),
      second: (rows) =>
        rows
          .filter((e) => e.eventId !== absent)
          .flatMap((e) => (third === "mixed" && e.eventId === other ? [e, { ...e, campaignId: old + 9000 }] : [e])),
    });
    const job = await edit(id, { ...all, mediaIds: [m2.id] }, () => {
      expectShown(eventIds);
      expect(target(absent)).toBe(old);
    });
    expect(job).toMatchObject({ status: "failed", attempts: 3 });
    expect(target(taken)).toBe(await xiboCampaignOf(id));
    expect((await openAlerts()).map((a) => a.message.includes("il a gardé"))).toEqual([precise]);
    b.mock.clearFaults();
    vi.restoreAllMocks();
    expect((await edit(id, { ...all, mediaIds: [m2.id] })).status).toBe("succeeded");
    expect(await recorded(id)).toEqual(eventIds);
    await expectClean(id, 3);
  });

  it("visuel absent sur un écran, horaire seul prouvé ignoré sur l'autre : en échec, rien d'effacé", async () => {
    const both = { screenIds: [s1.id, s3.id] };
    const { id, eventIds, old } = await created(both);
    const [timing, absent] = [await eventOf(id, s1), await eventOf(id, s3)];
    const { fromDt, toDt } = b.mock.state.events.get(timing)!;
    const put = b.xibo.updateScheduleEvent.bind(b.xibo);
    vi.spyOn(b.xibo, "updateScheduleEvent").mockImplementation(async (...args) => {
      const result = await put(...args);
      Object.assign(b.mock.state.events.get(args[0])!, args[0] === timing ? { fromDt, toDt } : { campaignId: old });
      return result;
    });
    changeReads({ second: (rows) => rows.filter((e) => e.eventId !== absent) });
    const job = await edit(id, { ...both, mediaIds: [m2.id], startTime: "08:00", endTime: "09:00" }, () => expectShown(eventIds));
    expect(job.status).toBe("failed");
    expect(target(absent)).toBe(old);
    expect((await openAlerts())[0]!.message).toContain("il a gardé\u00a0: l'ancien horaire");
  });

  it("les passages des deux écrans ont disparu : recréés, un par écran", async () => {
    const both = { screenIds: [s1.id, s3.id] };
    const { id, eventIds } = await created(both);
    ignorePut();
    changeReads({
      second: () => {
        for (const e of eventIds) b.mock.state.events.delete(e);
        return [];
      },
    });
    expect(await edit(id, { ...both, mediaIds: [m2.id] })).toMatchObject({ status: "succeeded", attempts: 1 });
    await expectClean(id, 2);
  });

  it.each([
    ["absent, absent, prouvé", (n: number) => n < 3, true],
    ["prouvé, prouvé, absent", (n: number) => n === 3, false],
  ])("%s : l'alerte ne dit que ce que le dernier essai a prouvé", async (_t, empty, precise) => {
    const { id, eventIds } = await created();
    ignorePut();
    changeReads({ second: (rows, n) => (empty(n) ? [] : rows) });
    expect(await edit(id, { mediaIds: [m2.id] }, () => expectShown(eventIds))).toMatchObject({ status: "failed", attempts: 3 });
    expect((await openAlerts())[0]!.message.includes("il a gardé")).toBe(precise);
  });
});

describe("QA T90a — le commerçant ou l'équipe agit pendant les essais", () => {
  it("pause : plus rien de programmé, aucune alerte ; reprise : un seul passage, ménage fait", async () => {
    const { id } = await firstTryInDoubt({ screenIds: [s1.id, s3.id] });
    await pauseCampaign(b.ctx.a, id, { data });
    await runAll();
    expect(contentsOf(id).events).toEqual([]);
    expect(await recorded(id)).toEqual([]);
    expect(await openAlerts()).toEqual([]);
    await resumeCampaign(b.ctx.a, id, { data, now: NOW });
    await runAll();
    await expectClean(id, 2);
  });

  it("suppression : plus rien dans Xibo, ni ancien ni nouveau contenu", async () => {
    const { id } = await firstTryInDoubt({ screenIds: [s1.id, s3.id] });
    await deleteCampaign(b.ctx.a, id, { data });
    await runAll();
    expect(contentsOf(id)).toEqual(nothing);
    expect(await b.handle.db.select().from(campaigns).where(eq(campaigns.id, id))).toEqual([]);
    expect(await openAlerts()).toEqual([]);
  });

  it("client désactivé : plus rien de programmé ; réactivé : un seul passage, ménage fait", async () => {
    const { id } = await firstTryInDoubt();
    await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: NOW });
    await runAll();
    expect(contentsOf(id).events).toEqual([]);
    await setClientActive(b.ctx.admin, b.ids.A, true, { data, now: NOW });
    await runAll();
    await expectClean(id, 1);
  });

  it("retour à l'ancien visuel : à jour, l'ancien contenu est gardé et le nouveau effacé", async () => {
    const { id, old, eventIds } = await firstTryInDoubt();
    await edit(id, {}, () => expectShown(eventIds));
    expect(await xiboCampaignOf(id)).toBe(old);
    expect(await recorded(id)).toEqual(eventIds);
    await expectClean(id, 1);
  });

  it("troisième visuel, toujours en doute, puis accepté : l'écran a toujours quelque chose, il ne reste que le dernier", async () => {
    const { id, eventIds, old, jobId } = await firstTryInDoubt();
    const m3 = await makeMedia("Dessert", b.ids.A);
    const again = await updateCampaign(b.ctx.a, id, form({ mediaIds: [m3.id] }), { data, now: NOW });
    expect(again.job.id).toBe(jobId);
    await runAll(() => expectShown(eventIds));
    expect((await jobRow(jobId)).status).toBe("failed");
    expect(target(eventIds[0]!)).toBe(old);
    b.mock.clearFaults();
    vi.restoreAllMocks();
    expect((await edit(id, { mediaIds: [m3.id] }, () => expectShown(eventIds))).status).toBe("succeeded");
    expect(await recorded(id)).toEqual(eventIds);
    await expectClean(id, 1);
  });

  it("l'écran en doute est retiré : son passage part, l'autre finit à jour", async () => {
    const both = { screenIds: [s1.id, s3.id] };
    const { id } = await created(both);
    const absent = await eventOf(id, s3);
    ignorePut(`/api/schedule/${absent}`);
    changeReads({ second: (rows) => rows.filter((e) => e.eventId !== absent) });
    await updateCampaign(b.ctx.a, id, form({ ...both, mediaIds: [m2.id] }), { data, now: NOW });
    await runNextJob(b.deps, JOB_HANDLERS);
    expect((await edit(id, { screenIds: [s1.id], mediaIds: [m2.id] })).status).toBe("succeeded");
    expect(b.mock.state.events.has(absent)).toBe(false);
    await expectClean(id, 1);
  });
});

describe("QA T90a — passage recréé, jamais en double", () => {
  it.each([
    ["erreur 500 après création", { status: 500 }],
    ["connexion coupée après création", { network: true }],
  ])("%s : le passage créé est repris, un seul à la fin", async (_t, fault) => {
    const { id, eventIds } = await created();
    ignorePut();
    changeReads({
      second: () => {
        b.mock.state.events.delete(eventIds[0]!);
        b.mock.clearFaults();
        b.mock.control({ type: "http", path: "/api/schedule", method: "POST", times: 1, afterHandler: true, ...fault });
        return [];
      },
    });
    expect((await edit(id, { mediaIds: [m2.id] })).status).toBe("succeeded");
    await expectClean(id, 1);
  });

  it("planning vide un instant aussi à l'essai suivant, passage pourtant là : un seul passage à la fin", async () => {
    const { id } = await created({ screenIds: [s1.id, s3.id] });
    ignorePut("/api/schedule/*");
    changeReads({ before: (rows, n) => (n === 2 ? [] : rows), second: () => [] });
    expect((await edit(id, { screenIds: [s1.id, s3.id], mediaIds: [m2.id] })).status).toBe("succeeded");
    await expectClean(id, 2);
  });

  it.each([
    ["passage à l'heure d'hiver", "2027-10-30", "2027-11-02"],
    ["passage à l'heure d'été", "2027-03-27", "2027-03-30"],
  ])("%s, de 22:30 à minuit : le passage recréé a exactement le même horaire", async (_t, startDate, endDate) => {
    const dates = { startDate, endDate, startTime: "22:30", endTime: "24:00" };
    const { id, eventIds } = await created(dates);
    const timing = () => [...b.mock.state.events.values()].filter((e) => contentsOf(id).events.includes(e.eventId)).map((e) => [e.fromDt, e.toDt, e.recurrenceType, e.recurrenceRange]);
    const before = structuredClone(timing());
    expect(before).toHaveLength(1);
    ignorePut();
    changeReads({
      second: () => {
        b.mock.state.events.delete(eventIds[0]!);
        return [];
      },
    });
    expect((await edit(id, { ...dates, mediaIds: [m2.id] })).status).toBe("succeeded");
    expect(timing()).toEqual(before);
    await expectClean(id, 1);
  });
});

describe("QA T90a — aucun faux échec", () => {
  it("première relecture toujours en cache et seconde toujours vide, modifications prises : trois changements de suite tous à jour", async () => {
    const { id, eventIds } = await created();
    let stale = await xiboCampaignOf(id);
    changeReads({ first: (rows) => rows.map((e) => ({ ...e, campaignId: stale })), second: () => [] });
    for (const m of [m2, m1, m2]) {
      stale = await xiboCampaignOf(id);
      const job = await edit(id, { mediaIds: [m.id] });
      expect(job.status).toBe("succeeded");
      expect(job.attempts).toBeLessThanOrEqual(1);
      expect(await recorded(id)).toEqual(eventIds);
      await expectClean(id, 1);
    }
  });

  it("autre campagne sur le même écran, seule rendue par la seconde relecture : elle ne compte pas et ne bouge pas", async () => {
    const other = await created({ name: "Soirée", startTime: "18:00", endTime: "20:00" });
    const { id, eventIds, old } = await created();
    ignorePut(`/api/schedule/${eventIds[0]}`);
    changeReads({ second: (rows) => rows.filter((e) => e.eventId === other.eventIds[0]) });
    const before = structuredClone([contentsOf(other.id), b.mock.state.events.get(other.eventIds[0]!)]);
    expect(before[1]).toBeDefined();
    expect((await edit(id, { mediaIds: [m2.id] }, () => expectShown([...eventIds, ...other.eventIds]))).status).toBe("failed");
    expect(target(eventIds[0]!)).toBe(old);
    expect([contentsOf(other.id), b.mock.state.events.get(other.eventIds[0]!)]).toEqual(before);
  });
});

describe("QA T90a — isolation", () => {
  it("la seconde relecture ne rend que le passage d'un autre client : rien ne bouge chez lui, il ne peut rien toucher", async () => {
    const other = await createCampaign(b.ctx.b, { ...form(), mediaIds: [mB.id], screenIds: [s2.id] }, { data, now: NOW });
    await runAll();
    const photo = () =>
      structuredClone({ xibo: contentsOf(other.campaign.id), events: [...b.mock.state.events.values()].filter((e) => e.displayGroupIds.includes(s2.xiboDisplayGroupId!)) });
    const before = photo();
    expect(before.xibo.events).toHaveLength(1);
    const { id, eventIds } = await created();
    ignorePut(`/api/schedule/${eventIds[0]}`);
    changeReads({ second: () => structuredClone(before.events) as unknown as Row[] });
    const job = await edit(id, { mediaIds: [m2.id] }, () => expectShown(eventIds));
    expect(job.status).toBe("failed");
    expect(photo()).toEqual(before);
    await expect(data.jobs.get(b.ctx.b, job.id)).rejects.toThrow();
    await expect(pauseCampaign(b.ctx.b, id, { data })).rejects.toThrow();
    await expect(deleteCampaign(b.ctx.b, id, { data })).rejects.toThrow();
    expect(JSON.stringify(await loadClientAlerts(b.ctx.b, b.deps.now(), { data }))).not.toContain(id);
  });
});
