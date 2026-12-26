// T86 : une modification d'événement ignorée par Xibo (`PUT` qui répond `[]`
// sans rien changer) ne finit jamais « à jour », et le doute ne fait jamais
// échouer la tâche. Parcours complets contre le Xibo simulé.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { listCampaignRows } from "@/server/campaigns/overview";
import { createCampaign, updateCampaign, type CampaignFormInput } from "@/server/campaigns/service";
import { alerts, campaignXiboEvents, campaigns, expressBroadcasts, jobs, media, screens } from "@/server/db/schema";
import { createExpressBroadcast } from "@/server/express/service";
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
/** Attentes demandées par le worker (aucune vraie attente). */
let sleeps: number[];

beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0, scheduleRecheckMs: 1234 });
  data = createDataAccess(b.handle.db);
  s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
  s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir");
  s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
  m1 = await makeMedia("Promo café", b.ids.A);
  m2 = await makeMedia("Menu midi", b.ids.A);
  sleeps = [];
  b.deps.sleep = async (ms) => {
    sleeps.push(ms);
  };
});
afterEach(async () => {
  vi.restoreAllMocks();
  await b?.close();
});
afterAll(closeSharedDatabase);

const NOW = new Date("2026-10-01T10:00:00Z");
const JARGON = /xibo|eventId|schedule|http|\b[1-5]\d\d\b|campagne n°|layout/i;

const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const row = async (id: string) => (await b.handle.db.select().from(campaigns).where(eq(campaigns.id, id)))[0]!;
const recorded = async (id: string) =>
  (await b.handle.db.select().from(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, id))).sort((x, y) => x.xiboEventId - y.xiboEventId);
const event = (id: number) => b.mock.state.events.get(id);
const since = (from: number) => b.mock.requests().slice(from);
const scheduleReads = (from: number) => since(from).filter((r) => r.method === "GET" && r.path === "/api/schedule").length;
const scheduleWrites = (from: number) =>
  since(from)
    .filter((r) => r.method !== "GET" && r.path.startsWith("/api/schedule"))
    .map((r) => `${r.method} ${r.path}`);
const openAlerts = async () => (await b.handle.db.select().from(alerts)).filter((a) => !a.resolved && a.type === "job_failed");

async function runAll(max = 40) {
  for (let i = 0; i < max; i++) if (!(await runNextJob(b.deps, JOB_HANDLERS))) return;
}

async function prepare(screenId: string, clientId: string, name: string) {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
  await assignScreen(b.ctx.admin, screenId, clientId, name, { data, storageDir: b.deps.config.storageDir });
  await runAll();
  return (await b.handle.db.select().from(screens).where(eq(screens.id, screenId)))[0]!;
}

async function makeMedia(name: string, clientId: string) {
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

const form = (patch: Partial<CampaignFormInput> = {}): CampaignFormInput => ({
  name: "Happy hour",
  frequency: "daily",
  allDay: false,
  startTime: "17:00",
  endTime: "19:00",
  startDate: "2026-12-01",
  endDate: "2026-12-31",
  mode: "replace",
  mediaIds: [m1.id],
  screenIds: [s1.id],
  ...patch,
});
const MORNING = { startTime: "08:00", endTime: "09:00" };

async function created(patch: Partial<CampaignFormInput> = {}) {
  const { campaign } = await createCampaign(b.ctx.a, form(patch), { data, now: NOW });
  await runAll();
  return { id: campaign.id, eventIds: (await recorded(campaign.id)).map((r) => r.xiboEventId) };
}
async function edit(id: string, patch: Partial<CampaignFormInput>) {
  const { job: j } = await updateCampaign(b.ctx.a, id, form(patch), { data, now: NOW });
  await runAll();
  return job(j.id);
}
/** Xibo répond `[]` (200) sans appliquer la modification. */
const ignorePut = (path = "/api/schedule/*", times?: number) =>
  b.mock.control({ type: "http", path, method: "PUT", body: "[]", contentType: "application/json", ...(times ? { times } : {}) });
const syncState = async (id: string) =>
  (await listCampaignRows(b.ctx.a, NOW, { data, library: [] })).find((r) => r.id === id)?.sync;

type Filter = Parameters<XiboClient["listScheduleEvents"]>[0];
/** Transforme ce que le worker relit APRÈS chaque PUT (jamais la lecture d'avant). */
function changeReadsAfterPut(change: (rows: XiboScheduleEvent[], n: number) => XiboScheduleEvent[]) {
  const list = b.xibo.listScheduleEvents.bind(b.xibo);
  const put = b.xibo.updateScheduleEvent.bind(b.xibo);
  let after = false;
  let n = 0;
  vi.spyOn(b.xibo, "updateScheduleEvent").mockImplementation(async (...args) => {
    after = true;
    return put(...args);
  });
  vi.spyOn(b.xibo, "listScheduleEvents").mockImplementation(async (f: Filter) => {
    const rows = await list(f);
    return after ? change(rows, ++n) : rows;
  });
}

describe("T86 — campagne", () => {
  it("horaire ignoré : essais, échec, une alerte ; rien de doublé ni supprimé, rien chez B ; détail au journal du worker", async () => {
    const pain = await makeMedia("Pain", b.ids.B);
    await createCampaign(b.ctx.b, form({ mediaIds: [pain.id], screenIds: [s2.id] }), { data, now: NOW });
    const { id, eventIds } = await created();
    const before = structuredClone([...b.mock.state.events.values()]);
    ignorePut();
    const from = b.mock.requests().length;
    const done = await edit(id, MORNING);

    expect(done.status).toBe("failed");
    expect(done.attempts).toBe(3);
    expect(done.error).not.toMatch(JARGON);
    expect((await syncState(id))?.kind).toBe("failed");
    expect(await openAlerts()).toHaveLength(1);
    // Seul l'événement de A reçoit des PUT, un par essai.
    expect(scheduleWrites(from)).toEqual(Array(3).fill(`PUT /api/schedule/${eventIds[0]}`));
    expect([...b.mock.state.events.values()]).toEqual(before);
    expect(sleeps).toEqual([1234, 1234, 1234]);
    expect(b.logs.some((l) => l.message.includes(`n° ${eventIds[0]} `) && l.message.includes("début 2026-12-01T17:00"))).toBe(true);
  });

  it("design ignoré : l'ancien contenu reste en place ; accepté ensuite, tout finit à jour et l'ancien est retiré", async () => {
    const { id, eventIds } = await created();
    const old = (await row(id)).xiboCampaignId!;
    const oldLayouts = [...b.mock.state.campaigns.get(old)!.layoutIds];
    ignorePut();
    expect((await edit(id, { mediaIds: [m2.id] })).status).toBe("failed");
    expect(event(eventIds[0]!)).toMatchObject({ campaignId: old });
    expect(b.mock.state.campaigns.get(old)?.layoutIds).toEqual(oldLayouts);
    for (const l of oldLayouts) expect(b.mock.state.layouts.has(l)).toBe(true);

    b.mock.clearFaults();
    expect((await edit(id, { mediaIds: [m2.id] })).status).toBe("succeeded");
    const current = (await row(id)).xiboCampaignId!;
    expect(current).not.toBe(old);
    expect(event(eventIds[0]!)).toMatchObject({ campaignId: current });
    expect(b.mock.state.campaigns.has(old)).toBe(false);
    for (const l of oldLayouts) expect(b.mock.state.layouts.has(l)).toBe(false);
    expect(await openAlerts()).toHaveLength(0);
  });

  it("ignoré une fois puis accepté : à jour au 2e essai, un seul événement, ancien contenu retiré", async () => {
    const { id, eventIds } = await created();
    const old = (await row(id)).xiboCampaignId!;
    ignorePut("/api/schedule/*", 1);
    const done = await edit(id, { ...MORNING, mediaIds: [m2.id] });
    expect(done).toMatchObject({ status: "succeeded", attempts: 1, error: null });
    expect(await syncState(id)).toBeNull();
    const current = (await row(id)).xiboCampaignId;
    expect([...b.mock.state.events.values()].filter((e) => e.campaignId === current).map((e) => e.eventId)).toEqual(eventIds);
    expect(event(eventIds[0]!)).toMatchObject({ fromDt: "2026-12-01 08:00:00" });
    expect(b.mock.state.campaigns.has(old)).toBe(false);
    expect(await openAlerts()).toHaveLength(0);
  });

  it("nombre de lectures du planning : aucune de plus quand tout va bien, une seule en cas de soupçon", async () => {
    const { id } = await created({ screenIds: [s1.id, s3.id] });
    const both = { screenIds: [s1.id, s3.id] };
    // Comme avant T86 : le planning, puis une lecture par campagne Xibo de cette campagne.
    let from = b.mock.requests().length;
    expect((await edit(id, { ...both, ...MORNING })).status).toBe("succeeded");
    expect(scheduleReads(from)).toBe(2);
    from = b.mock.requests().length;
    expect((await edit(id, { ...both, ...MORNING, mediaIds: [m2.id] })).status).toBe("succeeded");
    expect(scheduleReads(from)).toBe(3);
    expect(sleeps).toEqual([]);
    // Deux écrans ignorés : une seule lecture de plus par essai.
    ignorePut();
    from = b.mock.requests().length;
    expect((await edit(id, { ...both, mediaIds: [m2.id] })).status).toBe("failed");
    expect(scheduleReads(from)).toBe(3 * 3);
  });

  it("plusieurs écrans, un seul ignoré : échec qui ne nomme que lui ; l'autre est modifié", async () => {
    const screenIds = [s1.id, s3.id];
    const { id, eventIds } = await created({ screenIds });
    ignorePut(`/api/schedule/${eventIds[1]}`);
    const done = await edit(id, { ...MORNING, screenIds });
    expect(done.status).toBe("failed");
    expect(event(eventIds[0]!)).toMatchObject({ fromDt: "2026-12-01 08:00:00" });
    expect(event(eventIds[1]!)).toMatchObject({ fromDt: "2026-12-01 17:00:00" });
    const detail = b.logs.find((l) => l.message.includes("a ignoré la modification"))!.message;
    expect(detail).toContain(`n° ${eventIds[1]} `);
    expect(detail).not.toContain(`n° ${eventIds[0]} `);
    expect((await recorded(id)).map((r) => r.xiboEventId)).toEqual(eventIds);
  });

  it("première relecture en cache (ancienne valeur), la suivante à jour : réussite du premier coup", async () => {
    const { id, eventIds } = await created();
    const old = await b.xibo.listScheduleEvents({});
    changeReadsAfterPut((rows, n) => (n === 1 ? old : rows));
    const done = await edit(id, MORNING);
    expect(done).toMatchObject({ status: "succeeded", attempts: 0 });
    expect(sleeps).toEqual([1234]);
    expect(event(eventIds[0]!)).toMatchObject({ fromDt: "2026-12-01 08:00:00" });
  });

  it.each<[string, (rows: XiboScheduleEvent[], n: number) => XiboScheduleEvent[]]>([
    ["événement absent de la liste", () => []],
    ["dates absentes", (rows) => rows.map((e) => ({ ...e, fromDt: undefined, toDt: undefined }) as unknown as XiboScheduleEvent)],
    ["dates au format inattendu", (rows) => rows.map((e) => ({ ...e, fromDt: "bientôt", toDt: {} }) as unknown as XiboScheduleEvent)],
    ["autre horaire que les deux", (rows) => rows.map((e) => ({ ...e, fromDt: 1_796_126_400, toDt: 1_796_130_000 }))],
    [
      "2e lecture en panne",
      (rows, n) => {
        if (n === 2) throw new Error("panne");
        return rows;
      },
    ],
  ])("doute (%s) alors que Xibo a ignoré : pas d'échec, comme avant T86", async (_t, change) => {
    const { id } = await created();
    ignorePut();
    changeReadsAfterPut(change);
    expect(await edit(id, MORNING)).toMatchObject({ status: "succeeded", attempts: 0 });
  });

  it("Xibo rend toujours les heures décalées : modifications acceptées et mêmes horaires renvoyés, jamais d'échec", async () => {
    const list = b.xibo.listScheduleEvents.bind(b.xibo);
    vi.spyOn(b.xibo, "listScheduleEvents").mockImplementation(async (f: Filter) =>
      (await list(f)).map((e) => ({ ...e, fromDt: e.fromDt && e.fromDt + 7200, toDt: e.toDt && e.toDt + 7200 })),
    );
    const { id } = await created();
    expect(await edit(id, { screenIds: [s1.id, s3.id] })).toMatchObject({ status: "succeeded", attempts: 0 });
    expect(await edit(id, { ...MORNING, mediaIds: [m2.id] })).toMatchObject({ status: "succeeded", attempts: 0 });
    expect(await edit(id, { mode: "rotation" })).toMatchObject({ status: "succeeded", attempts: 0 });
    expect(await openAlerts()).toHaveLength(0);
  });

  it.each<[string, Partial<CampaignFormInput>, Partial<CampaignFormInput>]>([
    ["« une seule fois » → « tous les jours »", { frequency: "once", endDate: "2026-12-01" }, { endDate: null }],
    ["date de fin ajoutée", { endDate: null }, {}],
  ])("Xibo rend toujours la répétition et sa fin vides (%s) : à jour du premier coup", async (_t, first, second) => {
    const list = b.xibo.listScheduleEvents.bind(b.xibo);
    vi.spyOn(b.xibo, "listScheduleEvents").mockImplementation(async (f: Filter) =>
      (await list(f)).map((e) => ({ ...e, recurrenceType: null, recurrenceRange: null })),
    );
    const { id } = await created(first);
    const from = b.mock.requests().length;
    expect(await edit(id, second)).toMatchObject({ status: "succeeded", attempts: 0, error: null });
    expect(await syncState(id)).toBeNull();
    expect(scheduleWrites(from)).toHaveLength(1);
    expect(scheduleReads(from)).toBe(2);
    expect(sleeps).toEqual([]);
    expect(await openAlerts()).toHaveLength(0);
    expect(b.logs.filter((l) => l.message.includes("modification non vérifiée"))).toHaveLength(1);
  });

  it.each<[string, Partial<CampaignFormInput>, Partial<CampaignFormInput>, string]>([
    [
      "« certains jours » → « une seule fois »",
      { frequency: "weekdays", weekdays: [2, 4] },
      { frequency: "once", endDate: "2026-12-01" },
      "répétition Week",
    ],
    ["date de fin retirée", {}, { endDate: null }, "fin de répétition 2026-12-31T23:59"],
  ])("ancienne valeur non vide gardée (%s) : échec", async (_t, first, second, proof) => {
    const { id } = await created(first);
    ignorePut();
    expect((await edit(id, second)).status).toBe("failed");
    expect(b.logs.some((l) => l.message.includes(`toujours à\u00a0: ${proof}`))).toBe(true);
  });

  it("tous les filtres du planning ignorés : l'événement de B, au même ancien horaire, ne compte pas", async () => {
    const pain = await makeMedia("Pain", b.ids.B);
    await createCampaign(b.ctx.b, form({ mediaIds: [pain.id], screenIds: [s2.id] }), { data, now: NOW });
    const { id } = await created();
    b.mock.state.scheduleFiltersIgnored = true;
    const from = b.mock.requests().length;
    expect(await edit(id, MORNING)).toMatchObject({ status: "succeeded", attempts: 0 });
    expect(scheduleWrites(from)).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it.each([
    ["mars", "2027-03-28", { startTime: "01:30", endTime: "04:00" }, { startTime: "03:30", endTime: "05:00" }],
    ["octobre", "2027-10-31", { startTime: "02:30", endTime: "04:00" }, { startTime: "01:30", endTime: "03:00" }],
  ])("changement d'heure de %s : pris → à jour ; ignoré → échec", async (_t, day, first, second) => {
    const once = { frequency: "once" as const, startDate: day, endDate: day };
    const { id, eventIds } = await created({ ...once, ...first });
    expect(await edit(id, { ...once, ...second })).toMatchObject({ status: "succeeded", attempts: 0 });
    expect(event(eventIds[0]!)).toMatchObject({ fromDt: `${day} ${second.startTime}:00` });
    ignorePut();
    expect((await edit(id, { ...once, ...first })).status).toBe("failed");
  });
});

describe("T86 — diffusion express qui rend un écran", () => {
  const express = async (id: string) => (await b.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.id, id)))[0]!;
  const launch = (m: typeof media.$inferSelect, screenIds: string[], now: Date) =>
    createExpressBroadcast(b.ctx.a, { mediaId: m.id, screenIds, endsAt: new Date(now.getTime() + 3_600_000) }, { data, now });
  const jobsOf = async (id: string) =>
    (await b.handle.db.select().from(jobs).where(eq(jobs.type, "sync_express")).orderBy(jobs.createdAt, jobs.id)).filter(
      (j) => j.payload.broadcastId === id,
    );

  /** Une diffusion sur deux écrans, puis une autre qui reprend la Caisse. */
  async function takeOver() {
    const t0 = new Date();
    const first = (await launch(m1, [s1.id, s3.id], t0)).broadcast.id;
    await runAll();
    const eventId = (await express(first)).xiboEventId!;
    const from = b.mock.requests().length;
    const second = (await launch(m2, [s3.id], new Date(t0.getTime() + 60_000))).broadcast.id;
    return { first, second, eventId, from };
  }

  it("ignoré : la première finit en échec avec une alerte, son événement et son visuel restent ; la seconde passe", async () => {
    const { first, second, eventId, from } = await takeOver();
    ignorePut(`/api/schedule/${eventId}`);
    await runAll();
    expect((await jobsOf(first)).at(-1)).toMatchObject({ status: "failed", attempts: 3 });
    expect((await jobsOf(first)).at(-1)!.error).not.toMatch(JARGON);
    expect((await express(second)).status).toBe("active");
    expect(event(eventId)?.displayGroupIds).toEqual([s1.xiboDisplayGroupId, s3.xiboDisplayGroupId]);
    expect(scheduleWrites(from).filter((w) => w.startsWith("DELETE"))).toEqual([]);
    expect(await openAlerts()).toHaveLength(1);
    expect(b.logs.some((l) => l.message.includes(`toujours sur\u00a0: groupe d'écrans ${s3.xiboDisplayGroupId}`))).toBe(true);
  });

  it("ignoré une fois puis accepté : les deux en cours, un événement chacune", async () => {
    const { first, eventId } = await takeOver();
    ignorePut(`/api/schedule/${eventId}`, 1);
    await runAll();
    expect((await jobsOf(first)).at(-1)).toMatchObject({ status: "succeeded", attempts: 1 });
    expect(event(eventId)?.displayGroupIds).toEqual([s1.xiboDisplayGroupId]);
    expect(await openAlerts()).toHaveLength(0);
  });

  it("accepté : deux lectures de plus au total, aucune attente", async () => {
    const { first, eventId, from } = await takeOver();
    await runAll();
    expect((await jobsOf(first)).at(-1)).toMatchObject({ status: "succeeded", attempts: 0 });
    expect(event(eventId)?.displayGroupIds).toEqual([s1.xiboDisplayGroupId]);
    // Avant et après la modification, plus celle que fait toute création (la seconde diffusion).
    expect(scheduleReads(from)).toBe(3);
    expect(sleeps).toEqual([]);
  });

  it("ancienne mise en page (avant T22), bascule ignorée : elle n'est pas supprimée ; acceptée ensuite, elle l'est", async () => {
    const id = (await launch(m1, [s1.id], new Date())).broadcast.id;
    await runAll();
    const eventId = (await express(id)).xiboEventId!;
    const name = `tevee-express-${id}`;
    const folderId = [...b.mock.state.layouts.values()].find((l) => l.layout === name)!.folderId;
    // État laissé par une version d'avant T22 : l'événement vise un layout `type=media`.
    const legacy = await b.xibo.createFullscreenLayout({ id: m1.xiboMediaId!, type: "media", backgroundColor: "#000000" });
    b.mock.state.events.get(eventId)!.campaignId = legacy.campaignId;
    for (const l of [...b.mock.state.layouts.values()]) if (l.layout === name) await b.xibo.deleteLayout(l.layoutId);
    for (const p of [...b.mock.state.playlists.values()]) if (p.name === name) await b.xibo.deletePlaylist(p.playlistId);
    await b.xibo.editLayout(legacy.layoutId, { name, folderId });
    await b.xibo.publishLayout(legacy.layoutId);
    const again = async () => {
      const values = { type: "sync_express" as const, clientId: b.ids.A, createdByRole: "system" as const, payload: { broadcastId: id, syncRequests: 0 } };
      const [j] = await b.handle.db.insert(jobs).values(values).returning();
      await runAll();
      return job(j!.id);
    };

    ignorePut();
    expect((await again()).status).toBe("failed");
    expect(event(eventId)).toMatchObject({ campaignId: legacy.campaignId });
    expect(b.mock.state.layouts.has(legacy.layoutId)).toBe(true);

    b.mock.clearFaults();
    expect((await again()).status).toBe("succeeded");
    expect(event(eventId)!.campaignId).not.toBe(legacy.campaignId);
    expect(b.mock.state.layouts.has(legacy.layoutId)).toBe(false);
  });

  it.each([
    ["groupes non renvoyés", async (rows: XiboScheduleEvent[]) => rows.map((e) => ({ ...e, displayGroups: undefined }))],
    ["lecture en panne", async () => Promise.reject(new Error("panne"))],
  ])("doute (%s) : pas d'échec", async (_t, change) => {
    const { first, eventId } = await takeOver();
    ignorePut(`/api/schedule/${eventId}`);
    const list = b.xibo.listScheduleEvents.bind(b.xibo);
    // Seulement les lectures par groupes d'écrans (celles de la vérification).
    vi.spyOn(b.xibo, "listScheduleEvents").mockImplementation(async (f: Filter) => (f?.displayGroupIds ? change(await list(f)) : list(f)));
    await runAll();
    expect((await jobsOf(first)).at(-1)).toMatchObject({ status: "succeeded", attempts: 0 });
  });
});
