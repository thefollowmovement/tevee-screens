// T90a : l'ancien visuel semble encore visé, puis la seconde relecture ne
// permet pas de dire quel visuel est visé (passage absent, liste vide, valeur
// illisible, lignes contradictoires) : la tâche réessaie au lieu d'effacer
// l'ancien contenu. Parcours complets contre le Xibo simulé.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { createCampaign, updateCampaign, type CampaignFormInput } from "@/server/campaigns/service";
import { CAMPAIGN_MESSAGES } from "@/server/campaigns/sync-messages";
import { alerts, campaignXiboEvents, campaigns, jobs, media, screens } from "@/server/db/schema";
import { assignScreen } from "@/server/screens/assignment";
import type { XiboClient, XiboScheduleEvent } from "@/server/xibo";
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
let s3: typeof screens.$inferSelect;
let m1: typeof media.$inferSelect;
let m2: typeof media.$inferSelect;

beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0, scheduleRecheckMs: 7 });
  data = createDataAccess(b.handle.db);
  s1 = await prepare(b.ids.screen1, "Vitrine");
  s3 = await prepare(b.ids.screen3, "Caisse");
  m1 = await makeMedia("Promo café");
  m2 = await makeMedia("Menu midi");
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
async function prepare(screenId: string, name: string) {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
  await assignScreen(b.ctx.admin, screenId, b.ids.A, name, { data, storageDir: b.deps.config.storageDir });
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

const form = (patch: Form = {}): CampaignFormInput => ({
  name: "Happy hour", frequency: "daily", allDay: false, startTime: "17:00", endTime: "19:00",
  startDate: "2026-12-01", endDate: "2026-12-31", mode: "replace", mediaIds: [m1.id], screenIds: [s1.id], ...patch,
});
const xiboCampaignOf = async (id: string) =>
  (await b.handle.db.select().from(campaigns).where(eq(campaigns.id, id)))[0]!.xiboCampaignId!;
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
    if (f.displayGroupIds !== undefined) return second ? second(rows, ++seen.second) : rows;
    return first ? first(rows, ++seen.first) : rows;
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

describe("T90a — seconde relecture qui ne dit pas quel visuel est visé", () => {
  it.each(DOUBTS)("%s, modification ignorée à chaque essai : en échec, ancien visuel gardé ; puis à jour et ménage fait", async (_t, second) => {
    const { id, old } = await created();
    const eventId = await eventOf(id, s1);
    ignorePut();
    const seen = changeReads({ second });
    const done = await edit(id, { mediaIds: [m2.id] }, () => expectOldShown(eventId, old));
    expect(done).toMatchObject({ status: "failed", attempts: 3, error: CAMPAIGN_MESSAGES.failed });
    expect(seen.second).toBe(3);
    // Rien n'est prouvé : l'alerte garde le texte habituel.
    expect((await openAlerts()).map((a) => a.message)).toEqual([expect.not.stringContaining("il a gardé")]);

    b.mock.clearFaults();
    vi.restoreAllMocks();
    expect(await edit(id, { mediaIds: [m2.id] })).toMatchObject({ status: "succeeded", attempts: 0 });
    expect(await eventOf(id, s1)).toBe(eventId);
    await expectClean(id, old, [s1]);
  });

  it.each(DOUBTS)("%s, une seule fois : l'essai suivant est à jour, même passage, ménage fait", async (_t, change) => {
    const { id, old } = await created();
    const eventId = await eventOf(id, s1);
    ignorePut("/api/schedule/*", 1);
    changeReads({ second: (rows, n) => (n === 1 ? change(rows) : rows) });
    expect(await edit(id, { mediaIds: [m2.id] })).toMatchObject({ status: "succeeded", attempts: 1, error: null });
    expect(await eventOf(id, s1)).toBe(eventId);
    await expectClean(id, old, [s1]);
  });

  it("modification prise, première relecture en cache, seconde toujours vide : à jour à l'essai suivant, jamais d'échec", async () => {
    const { id, old } = await created();
    changeReads({ first: (rows, n) => (n <= 2 ? withContent(old)(rows) : rows), second: () => [] });
    expect(await edit(id, { mediaIds: [m2.id] })).toMatchObject({ status: "succeeded", attempts: 1 });
    await expectClean(id, old, [s1]);
  });

  it("passage vraiment disparu de Xibo : recréé avec le nouveau visuel, un seul passage", async () => {
    const { id, old } = await created();
    const eventId = await eventOf(id, s1);
    ignorePut();
    changeReads({
      second: () => {
        b.mock.state.events.delete(eventId);
        return [];
      },
    });
    expect(await edit(id, { mediaIds: [m2.id] })).toMatchObject({ status: "succeeded", attempts: 1 });
    expect(await eventOf(id, s1)).not.toBe(eventId);
    await expectClean(id, old, [s1]);
  });
});

describe("T90a — plusieurs écrans, un seul passage absent", () => {
  const both = () => ({ screenIds: [s1.id, s3.id] });

  it("l'autre écran a pris le visuel : seul le passage disparu est recréé, puis ménage fait", async () => {
    const { id, old } = await created(both());
    const [kept, lost] = [await eventOf(id, s1), await eventOf(id, s3)];
    ignorePut(`/api/schedule/${lost}`);
    changeReads({
      second: (rows) => {
        b.mock.state.events.delete(lost);
        return rows.filter((e) => e.eventId !== lost);
      },
    });
    expect(await edit(id, { ...both(), mediaIds: [m2.id] })).toMatchObject({ status: "succeeded", attempts: 1 });
    expect(await eventOf(id, s1)).toBe(kept);
    expect(await eventOf(id, s3)).not.toBe(lost);
    await expectClean(id, old, [s1, s3]);
  });

  it("l'autre écran l'a ignoré (prouvé) : en échec avec l'alerte précise, rien d'effacé", async () => {
    const { id, old } = await created(both());
    const [ignored, absent] = [await eventOf(id, s1), await eventOf(id, s3)];
    ignorePut();
    changeReads({ second: (rows) => rows.filter((e) => e.eventId !== absent) });
    const done = await edit(id, { ...both(), mediaIds: [m2.id] }, () => {
      expectOldShown(ignored, old);
      expectOldShown(absent, old);
    });
    expect(done).toMatchObject({ status: "failed", attempts: 3, error: CAMPAIGN_MESSAGES.failed });
    expect((await openAlerts()).map((a) => a.message)).toEqual([expect.stringContaining("il a gardé\u00a0: l'ancien visuel.")]);
    const proofs = b.logs.filter((l) => l.message.includes("a ignoré la modification"));
    expect(proofs.length).toBeGreaterThan(0);
    for (const l of proofs) {
      expect(l.message).toContain(`n° ${ignored} `);
      expect(l.message).not.toContain(`n° ${absent} `);
    }
  });
});

describe("T90a — aucun faux échec", () => {
  it("seconde relecture qui montre clairement le nouveau visuel : à jour du premier coup, ménage fait", async () => {
    const { id, old } = await created();
    const seen = changeReads({ first: withContent(old), second: (rows) => rows });
    expect(await edit(id, { mediaIds: [m2.id] })).toMatchObject({ status: "succeeded", attempts: 0 });
    expect(seen.second).toBe(1);
    await expectClean(id, old, [s1]);
  });

  it("Xibo ne rend jamais rien avec les filtres de la seconde relecture : elle n'est pas faite, à jour du premier coup", async () => {
    const { id, old } = await created();
    const seen = changeReads({ second: () => [] });
    expect(await edit(id, { mediaIds: [m2.id] })).toMatchObject({ status: "succeeded", attempts: 0 });
    expect(seen.second).toBe(0);
    await expectClean(id, old, [s1]);
  });

  it("horaire seul en doute (visuel pris), seconde relecture vide : à jour du premier coup, ménage fait", async () => {
    const { id, old } = await created();
    const { fromDt, toDt } = (await b.xibo.listScheduleEvents({})).find((e) => e.campaignId === old)!;
    const seen = changeReads({ first: (rows) => rows.map((e) => ({ ...e, fromDt, toDt })), second: () => [] });
    expect(await edit(id, { mediaIds: [m2.id], startTime: "08:00", endTime: "09:00" })).toMatchObject({ status: "succeeded", attempts: 0 });
    expect(seen.second).toBe(1);
    await expectClean(id, old, [s1]);
  });
});
