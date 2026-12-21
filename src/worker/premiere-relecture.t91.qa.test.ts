// QA T91 : cas limites du ménage quand le nouveau visuel n'est pas clairement relu.
// - changements successifs avec relectures muettes, puis pause, suppression, client
//   désactivé, retrait d'écran, panne : l'écran a toujours son contenu, et rien ne reste à la fin ;
// - plusieurs écrans dans des cas différents pendant le même essai ;
// - Xibo qui ne rend jamais rien : aucun faux échec, chez aucun client ;
// - suppression de l'ancien média alors qu'il est peut-être encore à l'écran.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { setClientActive } from "@/server/admin/management";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { listCampaignRows } from "@/server/campaigns/overview";
import { createCampaign, deleteCampaign, pauseCampaign, resumeCampaign, updateCampaign, type CampaignFormInput } from "@/server/campaigns/service";
import { CAMPAIGN_MESSAGES } from "@/server/campaigns/sync-messages";
import { alerts, campaignXiboEvents, campaigns, jobs, media, screens } from "@/server/db/schema";
import { deleteMedia } from "@/server/media/delete";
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
const nothing = { campaigns: [], layouts: 0, playlists: 0, events: [] };
const SILENT = { first: () => [], second: () => [] };
const UP_TO_DATE = { status: "succeeded", attempts: 0, error: null };
const hear = () => {
  b.mock.clearFaults();
  vi.restoreAllMocks();
};
const cleanupOf = (job: typeof jobs.$inferSelect) => job.steps.find((s) => s.key === "cleanup")?.status;

/** Trois changements de visuel ignorés par un Xibo muet : l'écran garde le tout premier, complet. */
async function pile(patch: Form = {}) {
  const c = await created(patch);
  const m3 = await makeMedia("Dessert", b.ids.A);
  ignorePut();
  changeReads(SILENT);
  for (const m of [m2, m3, m2]) {
    const job = await edit(c.id, { ...patch, mediaIds: [m.id] });
    expect(job).toMatchObject(UP_TO_DATE);
    expect(cleanupOf(job)).toBe("skipped");
    for (const e of c.eventIds) expect(target(e)).toBe(c.old);
    expectShown(c.eventIds);
    expect(await recorded(c.id)).toEqual(c.eventIds);
  }
  expect(contentsOf(c.id)).toMatchObject({ layouts: 3, playlists: 3, events: c.eventIds });
  return { ...c, m3 };
}

describe("QA T91 — changements successifs, relectures muettes, modifications ignorées", () => {
  it("un autre changement enfin pris et relu : tous les anciens contenus partent", async () => {
    const { id, eventIds, m3 } = await pile();
    hear();
    expect(await edit(id, { mediaIds: [m3.id] })).toMatchObject(UP_TO_DATE);
    expect(await recorded(id)).toEqual(eventIds);
    await expectClean(id, 1);
  });

  it("deux écrans, puis l'un retiré : son passage part, l'autre garde son visuel ; ménage au changement suivant", async () => {
    const both = { screenIds: [s1.id, s3.id] };
    const { id, old } = await pile(both);
    const [stays, leaves] = [await eventOf(id, s1), await eventOf(id, s3)];
    expect(await edit(id, { mediaIds: [m2.id] })).toMatchObject(UP_TO_DATE);
    expect(b.mock.state.events.has(leaves)).toBe(false);
    expect(target(stays)).toBe(old);
    expectShown([stays]);
    hear();
    expect(await edit(id, { mediaIds: [m2.id] })).toMatchObject(UP_TO_DATE);
    await expectClean(id, 1);
  });

  it("pause puis reprise, Xibo toujours muet : un seul passage, ménage fait", async () => {
    const { id } = await pile();
    await pauseCampaign(b.ctx.a, id, { data });
    await runAll();
    expect(contentsOf(id).events).toEqual([]);
    // Xibo reste muet aux relectures, mais prend de nouveau ce qu'on lui envoie.
    b.mock.clearFaults();
    await resumeCampaign(b.ctx.a, id, { data, now: NOW });
    await runAll();
    await expectClean(id, 1);
  });

  it.each([
    ["directement", async () => undefined],
    ["après une pause", async (id: string) => void (await pauseCampaign(b.ctx.a, id, { data }))],
    ["client désactivé", async () => void (await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: NOW }))],
  ])("suppression %s, Xibo toujours muet : plus rien dans Xibo ni en base", async (_t, before) => {
    const { id } = await pile();
    b.mock.clearFaults();
    await before(id);
    await runAll();
    await deleteCampaign(b.ctx.admin, id, { data });
    await runAll();
    expect(contentsOf(id)).toEqual(nothing);
    expect(await recorded(id)).toEqual([]);
    expect(await b.handle.db.select().from(campaigns).where(eq(campaigns.id, id))).toEqual([]);
  });

  it("client désactivé : aucun passage ; réactivé : un seul passage, ménage fait", async () => {
    const { id } = await pile();
    hear();
    await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: NOW });
    await runAll();
    expect(contentsOf(id).events).toEqual([]);
    await setClientActive(b.ctx.admin, b.ids.A, true, { data, now: NOW });
    await runAll();
    await expectClean(id, 1);
  });

  it("Xibo ne rend plus le dossier des campagnes : tous les anciens contenus sont quand même reconnus et retirés", async () => {
    const { id } = await pile();
    hear();
    const list = b.xibo.listCampaigns.bind(b.xibo);
    vi.spyOn(b.xibo, "listCampaigns").mockImplementation(async (f) =>
      (await list(f)).map((c) => {
        const row = { ...c };
        delete (row as { folderId?: unknown }).folderId;
        return row;
      }),
    );
    expect(await edit(id, { mediaIds: [m2.id], startTime: "08:00" })).toMatchObject(UP_TO_DATE);
    await expectClean(id, 1);
  });

  it("panne pendant la mise à jour suivante, puis pendant son ménage : rien n'est perdu, ménage fini", async () => {
    const { id, eventIds, old, m3 } = await pile();
    hear();
    b.mock.control({ type: "http", path: "/api/schedule/*", method: "PUT", status: 500, times: 1 });
    const { job } = await updateCampaign(b.ctx.a, id, form({ mediaIds: [m3.id] }), { data, now: NOW });
    await runNextJob(b.deps, JOB_HANDLERS);
    expect(await jobRow(job.id)).toMatchObject({ status: "pending", attempts: 1 });
    expect(target(eventIds[0]!)).toBe(old);
    expectShown(eventIds);
    b.mock.control({ type: "http", path: "/api/campaign/*", method: "DELETE", status: 500, times: 1 });
    await runAll(() => expectShown(eventIds));
    expect((await jobRow(job.id)).status).toBe("succeeded");
    await expectClean(id, 1);
  });
});

describe("QA T91 — plusieurs écrans dans des cas différents", () => {
  /** Chaque écran : [modification prise ?, première relecture, seconde]. */
  type Say = "old" | "none" | "new" | "third";
  type Case = [boolean, Say, Say];
  it.each<[string, [Case, Case, Case], "à jour, ménage" | "à jour, gardé" | "échec"]>([
    ["pris / pris mais muet au début / pris mais ancien au début", [[true, "new", "new"], [true, "none", "new"], [true, "old", "new"]], "à jour, ménage"],
    ["pris / muet ignoré / muet pris", [[true, "new", "new"], [false, "none", "none"], [true, "none", "none"]], "à jour, gardé"],
    ["muet ignoré / pris mais muet au début / pris, relu une fois puis muet", [[false, "none", "none"], [true, "none", "new"], [true, "new", "none"]], "à jour, gardé"],
    ["pris / muet ignoré / ancien prouvé", [[true, "new", "new"], [false, "none", "none"], [false, "none", "old"]], "échec"],
    ["pris / muet ignoré / troisième visuel", [[true, "new", "new"], [false, "none", "none"], [false, "none", "third"]], "échec"],
    ["muet ignoré / troisième puis muet / pris", [[false, "none", "none"], [false, "third", "none"], [true, "new", "new"]], "échec"],
  ])("%s", async (_t, cases, expected) => {
    s2 = await prepare(b.ids.screen2, b.ids.A, "Comptoir");
    const all = { screenIds: [s1.id, s2.id, s3.id] };
    const { id, eventIds, old } = await created(all);
    const events = [await eventOf(id, s1), await eventOf(id, s2), await eventOf(id, s3)];
    events.forEach((e, i) => void (cases[i]![0] ? 0 : ignorePut(`/api/schedule/${e}`)));
    const answer = (which: 1 | 2) => (rows: Row[]) => {
      const sample = rows[0]!;
      const wanted = Math.max(...[...b.mock.state.campaigns.values()].filter((c) => c.name?.includes(id)).map((c) => c.campaignId));
      return events.flatMap((eventId, i) => {
        const what = cases[i]![which];
        const row = rows.find((e) => e.eventId === eventId) ?? { ...sample, eventId };
        return what === "none" ? [] : [{ ...row, campaignId: what === "old" ? old : what === "third" ? 987_654 : wanted }];
      });
    };
    const list = b.xibo.listScheduleEvents.bind(b.xibo);
    vi.spyOn(b.xibo, "listScheduleEvents").mockImplementation(async (f: Filter) => {
      if (f?.eventTypeId === undefined) return list(f);
      return answer(f.displayGroupIds !== undefined ? 2 : 1)(await list({ displayGroupIds: [s1, s2, s3].map((s) => s.xiboDisplayGroupId!) }));
    });
    const job = await edit(id, { ...all, mediaIds: [m2.id] }, () => {
      expectShown(eventIds);
      events.forEach((e, i) => void (cases[i]![0] ? 0 : expect(target(e)).toBe(old)));
    });
    if (expected === "échec") expect(job).toMatchObject({ status: "failed", attempts: 3, error: CAMPAIGN_MESSAGES.failed });
    else {
      expect(job).toMatchObject(UP_TO_DATE);
      expect(cleanupOf(job)).toBe(expected === "à jour, ménage" ? "succeeded" : "skipped");
    }
    expect(await openAlerts()).toHaveLength(expected === "échec" ? 1 : 0);
    hear();
    if (expected === "à jour, ménage") return expectClean(id, 3);
    expect(await edit(id, { ...all, mediaIds: [m2.id], startTime: "08:00" })).toMatchObject(UP_TO_DATE);
    expect(await recorded(id)).toEqual(eventIds);
    await expectClean(id, 3);
  });

  it("un écran ajouté en même temps que le visuel change, l'autre muet et ignoré : un passage chacun, rien d'effacé", async () => {
    const { id, eventIds, old } = await created();
    const both = { screenIds: [s1.id, s3.id], mediaIds: [m2.id] };
    ignorePut(`/api/schedule/${eventIds[0]!}`);
    changeReads(SILENT);
    expect(await edit(id, both)).toMatchObject(UP_TO_DATE);
    expect(target(eventIds[0]!)).toBe(old);
    expect(target(await eventOf(id, s3))).toBe(await xiboCampaignOf(id));
    expectShown(await recorded(id));
    expect(contentsOf(id).events).toEqual(await recorded(id));
    hear();
    expect(await edit(id, both)).toMatchObject(UP_TO_DATE);
    await expectClean(id, 2);
  });
});

describe("QA T91 — essais et demandes qui se croisent", () => {
  it("troisième visuel au premier essai, puis plus rien : à jour, l'écran garde l'ancien visuel, aucune alerte", async () => {
    const { id, eventIds, old } = await created();
    ignorePut();
    changeReads({ first: () => [], second: (rows, n) => (n === 1 ? rows.map((e) => ({ ...e, campaignId: 987_654 })) : []) });
    const job = await edit(id, { mediaIds: [m2.id] }, () => expectShown(eventIds));
    expect(job).toMatchObject({ status: "succeeded", attempts: 1 });
    expect(target(eventIds[0]!)).toBe(old);
    expect(await openAlerts()).toEqual([]);
    hear();
    expect(await edit(id, { mediaIds: [m2.id] })).toMatchObject(UP_TO_DATE);
    await expectClean(id, 1);
  });

  it("nouvelle demande pendant l'attente de la seconde relecture : une seule tâche, un seul passage, rien d'effacé tant que Xibo est muet", async () => {
    const { id, eventIds, old } = await created();
    const m3 = await makeMedia("Dessert", b.ids.A);
    ignorePut();
    changeReads(SILENT);
    let asked = false;
    b.deps.sleep = async () => {
      if (asked) return;
      asked = true;
      await updateCampaign(b.ctx.a, id, form({ mediaIds: [m3.id] }), { data, now: NOW });
    };
    const job = await edit(id, { mediaIds: [m2.id] }, () => expectShown(eventIds));
    expect(asked).toBe(true);
    expect(job.status).toBe("succeeded");
    expect(target(eventIds[0]!)).toBe(old);
    expect(contentsOf(id)).toMatchObject({ layouts: 3, playlists: 3, events: eventIds });
    hear();
    expect(await edit(id, { mediaIds: [m3.id] })).toMatchObject(UP_TO_DATE);
    await expectClean(id, 1);
  });

  it("suppression de l'ancien média quand il est peut-être encore à l'écran : refusée, l'écran garde tout ; possible après le ménage", async () => {
    const { id, eventIds, old } = await created();
    ignorePut();
    changeReads(SILENT);
    expect(await edit(id, { mediaIds: [m2.id] })).toMatchObject(UP_TO_DATE);
    const remove = async () => {
      const job = await deleteMedia(b.ctx.a, m1.id, { data, storageDir: b.deps.config.storageDir } as Parameters<typeof deleteMedia>[2]);
      await runAll();
      return jobRow(job.id);
    };
    const refused = await remove();
    expect(refused.status).toBe("failed");
    expect(refused.error).not.toMatch(/campagne Xibo|layout|playlist|événement/i);
    expect(b.mock.state.media.has(m1.xiboMediaId!)).toBe(true);
    expect(target(eventIds[0]!)).toBe(old);
    expectShown(eventIds);
    hear();
    expect(await edit(id, { mediaIds: [m2.id], startTime: "08:00" })).toMatchObject(UP_TO_DATE);
    expect((await remove()).status).toBe("succeeded");
    expect(b.mock.state.media.has(m1.xiboMediaId!)).toBe(false);
  });
});

describe("QA T91 — l'ancien contenu gardé part aussi quand la campagne quitte les écrans (critère 3)", () => {
  it.each([
    ["pause", async (id: string) => void (await pauseCampaign(b.ctx.a, id, { data }))],
    ["client désactivé", async () => void (await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: NOW }))],
  ])("%s : plus aucun passage, l'ancien contenu est retiré et son média peut être supprimé", async (_t, stop) => {
    const { id, old } = await created();
    changeReads(SILENT);
    expect(await edit(id, { mediaIds: [m2.id] })).toMatchObject(UP_TO_DATE);
    hear();
    await stop(id);
    await runAll();
    expect(contentsOf(id).events).toEqual([]);
    expect(b.mock.state.campaigns.has(old)).toBe(false);
    const job = await deleteMedia(b.ctx.admin, m1.id, { data, storageDir: b.deps.config.storageDir } as Parameters<typeof deleteMedia>[2]);
    await runAll();
    expect(await jobRow(job.id)).toMatchObject({ status: "succeeded", error: null });
  });
});

describe("QA T91 — Xibo qui ne rend jamais rien à ces filtres : aucun faux échec, chacun chez soi", () => {
  it("deux clients, plusieurs changements pris : toujours à jour du premier coup, aucune alerte, jamais le contenu de l'autre", async () => {
    changeReads(SILENT);
    const { id } = await created({ screenIds: [s1.id, s3.id] });
    const mB2 = await makeMedia("Croissant", b.ids.B);
    const formB = (mediaId: string) => form({ mediaIds: [mediaId], screenIds: [s2.id] });
    const other = (await createCampaign(b.ctx.b, formB(mB.id), { data, now: NOW })).campaign.id;
    await runAll();
    const photo = (of: string) => structuredClone({ xibo: contentsOf(of), events: contentsOf(of).events.map((e) => b.mock.state.events.get(e)) });
    for (const [mine, theirs] of [[m2, mB2], [m1, mB], [m2, mB2]] as const) {
      const beforeB = photo(other);
      expect(await edit(id, { screenIds: [s1.id, s3.id], mediaIds: [mine.id] })).toMatchObject(UP_TO_DATE);
      expect(photo(other)).toEqual(beforeB);
      const beforeA = photo(id);
      const { job } = await updateCampaign(b.ctx.b, other, formB(theirs.id), { data, now: NOW });
      await runAll();
      expect(await jobRow(job.id)).toMatchObject(UP_TO_DATE);
      expect(photo(id)).toEqual(beforeA);
      for (const of of [id, other]) {
        for (const e of await recorded(of)) expect(target(e)).toBe(await xiboCampaignOf(of));
        expectShown(await recorded(of));
      }
    }
    expect(await openAlerts()).toEqual([]);
    expect(await syncKind(id)).toBeNull();
    await expect(updateCampaign(b.ctx.b, id, formB(mB.id), { data, now: NOW })).rejects.toThrow();
    await expect(deleteCampaign(b.ctx.b, id, { data })).rejects.toThrow();
    const beforeA = photo(id);
    await deleteCampaign(b.ctx.b, other, { data });
    await runAll();
    expect(contentsOf(other)).toEqual(nothing);
    expect(photo(id)).toEqual(beforeA);
  });
});
