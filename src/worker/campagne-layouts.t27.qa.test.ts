// QA T27 (tour 1) : cas limites de la remise en état de la liste des layouts
// d'une campagne Xibo réutilisée. Contre le Xibo simulé, parcours complets par
// les services (création, pause, reprise, modification, suppression) puis le
// worker. Complète src/worker/campagne-layouts.t27.test.ts (développeur).
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type DataAccess } from "@/server/auth";
import {
  createCampaign,
  deleteCampaign,
  pauseCampaign,
  resumeCampaign,
  updateCampaign,
  type CampaignFormInput,
} from "@/server/campaigns/service";
import { campaignXiboEvents, campaigns, jobs, media, screens } from "@/server/db/schema";
import { assignScreen } from "@/server/screens/assignment";
import { XIBO_EVENT_TYPE } from "@/server/xibo";
import { campaignObjectPrefix } from "./jobs/campaign";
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
const campaignRow = async (id: string) => (await b.handle.db.select().from(campaigns).where(eq(campaigns.id, id)))[0];
const row = async (id: string) => (await campaignRow(id))!;
const eventsOf = (id: string) => b.handle.db.select().from(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, id));
const xiboCampaign = (id: number) => b.mock.state.campaigns.get(id);

const COLLECT = /^\/api\/displaygroup\/(\d+)\/action\/collectNow$/;
const mark = () => b.mock.requests().length;
const since = (from: number) => b.mock.requests().slice(from);
const collected = (from: number) =>
  since(from).flatMap((r) => {
    const m = r.method === "POST" ? COLLECT.exec(r.path) : null;
    return m ? [Number(m[1])] : [];
  });
const campaignWrites = (from: number) =>
  since(from)
    .filter((r) => r.method !== "GET" && /^\/api\/campaign(\/|$)/.test(r.path))
    .map((r) => `${r.method} ${r.path}`);
const sorted = (xs: number[]) => [...xs].sort((x, y) => x - y);

/** Objets Xibo restants d'une campagne Tevee (préfixe `tevee-campagne-<id>-`). */
function leftovers(campaignId: string) {
  const prefix = campaignObjectPrefix(campaignId);
  const s = b.mock.state;
  return {
    campaigns: [...s.campaigns.values()].filter((c) => !c.isLayoutSpecific && (c.name ?? "").startsWith(prefix)),
    layouts: [...s.layouts.values()].filter((l) => l.layout.startsWith(prefix)),
    playlists: [...s.playlists.values()].filter((p) => p.name.startsWith(prefix)),
  };
}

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

async function createAndSync(mediaIds: string[], screenIds: string[], ctx = b.ctx.a) {
  const { campaign, job: j } = await createCampaign(ctx, form(mediaIds, screenIds), { data, now: NOW });
  await runAll();
  expect((await job(j.id)).status).toBe("succeeded");
  return campaign;
}

async function resync(campaignId: string, clientId = b.ids.A) {
  const [j] = await b.handle.db
    .insert(jobs)
    .values({ type: "sync_campaign", clientId, createdByRole: "system", payload: { campaignId, syncRequests: 0 } })
    .returning();
  await runAll();
  return (await job(j!.id)).status;
}

/** Tâche de synchro insérée mais PAS exécutée (pour un seul passage piloté). */
async function queueSync(campaignId: string) {
  const [j] = await b.handle.db
    .insert(jobs)
    .values({ type: "sync_campaign", clientId: b.ids.A, createdByRole: "system", payload: { campaignId, syncRequests: 0 } })
    .returning();
  return j!.id;
}

/** La campagne Xibo enregistrée diffuse exactement les layouts enregistrés, et ils existent tous. */
async function expectCoherent(campaignId: string) {
  const r = await row(campaignId);
  const xc = xiboCampaign(r.xiboCampaignId!);
  expect(xc, "campagne Xibo enregistrée absente").toBeDefined();
  expect(xc!.layoutIds).toEqual(r.xiboLayoutIds);
  expect(r.xiboLayoutIds.length).toBeGreaterThan(0);
  for (const id of r.xiboLayoutIds) expect(b.mock.state.layouts.has(id), `layout ${id} absent`).toBe(true);
  // Chaque événement enregistré existe et vise cette campagne Xibo.
  for (const e of await eventsOf(campaignId)) {
    expect(b.mock.state.events.get(e.xiboEventId)?.campaignId).toBe(r.xiboCampaignId);
  }
  return r;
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

describe("QA T27 — layouts supprimés à la main", () => {
  it("TOUS les layouts supprimés (3 designs) : même campagne Xibo, 3 nouveaux layouts dans l'ordre, une écriture, rien d'orphelin", async () => {
    const ms = [await makeMedia("Un", b.ids.A), await makeMedia("Deux", b.ids.A), await makeMedia("Trois", b.ids.A)];
    const campaign = await createAndSync(
      ms.map((m) => m.id),
      [s1.id, s3.id],
    );
    const before = await row(campaign.id);
    for (const id of before.xiboLayoutIds) await b.xibo.deleteLayout(id);
    expect(xiboCampaign(before.xiboCampaignId!)!.layoutIds).toEqual([]);

    const from = mark();
    expect(await resync(campaign.id)).toBe("succeeded");
    const after = await expectCoherent(campaign.id);
    expect(after.xiboCampaignId).toBe(before.xiboCampaignId);
    expect(after.xiboLayoutIds).toHaveLength(3);
    for (const id of after.xiboLayoutIds) expect(before.xiboLayoutIds).not.toContain(id);
    // L'ordre suit les designs : chaque layout n diffuse la playlist `…-n`.
    after.xiboLayoutIds.forEach((id, i) => expect(b.mock.state.layouts.get(id)!.layout.endsWith(`-${i + 1}`)).toBe(true));
    expect(campaignWrites(from)).toEqual([`PUT /api/campaign/${before.xiboCampaignId}`]);
    expect(sorted(collected(from))).toEqual(sorted([g(s1), g(s3)]));
    const left = leftovers(campaign.id);
    expect(left.campaigns.map((c) => c.campaignId)).toEqual([before.xiboCampaignId]);
    expect(sorted(left.layouts.map((l) => l.layoutId))).toEqual(sorted(after.xiboLayoutIds));
    expect(left.playlists).toHaveLength(3);
  });

  it("deux passages de suite après réparation : le second ne relit qu'une fois, n'écrit rien, un seul collectNow par groupe", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const m2 = await makeMedia("Croissant", b.ids.A);
    const campaign = await createAndSync([m1.id, m2.id], [s1.id, s3.id]);
    await b.xibo.deleteLayout((await row(campaign.id)).xiboLayoutIds[1]!);

    const first = mark();
    expect(await resync(campaign.id)).toBe("succeeded");
    // Premier passage : collectNow exactement une fois par groupe (pas une fois pour la liste + une pour les événements).
    expect(sorted(collected(first))).toEqual(sorted([g(s1), g(s3)]));
    expect(campaignWrites(first)).toHaveLength(1);

    const setLayouts = vi.spyOn(b.xibo, "setCampaignLayouts");
    const second = mark();
    expect(await resync(campaign.id)).toBe("succeeded");
    expect(setLayouts).not.toHaveBeenCalled();
    expect(campaignWrites(second)).toEqual([]);
    // Le collectNow du second passage vient des événements (T24), pas de la liste : une fois par groupe.
    expect(sorted(collected(second))).toEqual(sorted([g(s1), g(s3)]));
    expect(b.logs.filter((l) => l.message.includes("liste rétablie"))).toHaveLength(1);
    await expectCoherent(campaign.id);
  });

  it("layout supprimé pendant la pause : rien n'est écrit en pause ; la reprise rétablit la liste et remet les passages", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const m2 = await makeMedia("Croissant", b.ids.A);
    const campaign = await createAndSync([m1.id, m2.id], [s1.id]);
    const before = await row(campaign.id);

    const { job: pause } = await pauseCampaign(b.ctx.a, campaign.id, { data, now: NOW });
    await runAll();
    expect((await job(pause.id)).status).toBe("succeeded");
    expect(await eventsOf(campaign.id)).toEqual([]);
    await b.xibo.deleteLayout(before.xiboLayoutIds[0]!);

    const from = mark();
    const { job: resume } = await resumeCampaign(b.ctx.a, campaign.id, { data, now: NOW });
    await runAll();
    expect((await job(resume.id)).status).toBe("succeeded");
    const after = await expectCoherent(campaign.id);
    expect(after.xiboCampaignId).toBe(before.xiboCampaignId);
    expect(after.xiboLayoutIds[0]).not.toBe(before.xiboLayoutIds[0]);
    expect(after.xiboLayoutIds[1]).toBe(before.xiboLayoutIds[1]);
    expect(campaignWrites(from)).toEqual([`PUT /api/campaign/${before.xiboCampaignId}`]);
    const evs = await eventsOf(campaign.id);
    expect(evs.map((e) => e.displayGroupId)).toEqual([g(s1)]);
    expect(collected(from)).toEqual([g(s1)]);
    // L'événement remis vise la campagne réparée, et l'événement est créé APRÈS la réécriture de la liste.
    const reqs = since(from);
    const putAt = reqs.findIndex((r) => r.method === "PUT" && r.path === `/api/campaign/${before.xiboCampaignId}`);
    const scheduleAt = reqs.findIndex((r) => r.method === "POST" && r.path === "/api/schedule");
    expect(putAt).toBeGreaterThanOrEqual(0);
    expect(scheduleAt).toBeGreaterThan(putAt);
  });

  it("changement de designs ET layout de l'ancien contenu supprimé dans le même passage : nouvelle campagne Xibo, ancien contenu entièrement retiré", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const m2 = await makeMedia("Croissant", b.ids.A);
    const m3 = await makeMedia("Thé", b.ids.A);
    const campaign = await createAndSync([m1.id, m2.id], [s1.id]);
    const before = await row(campaign.id);
    await b.xibo.deleteLayout(before.xiboLayoutIds[0]!);

    const from = mark();
    const { job: j } = await updateCampaign(b.ctx.a, campaign.id, form([m2.id, m3.id], [s1.id]), { data, now: NOW });
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    const after = await expectCoherent(campaign.id);
    expect(after.xiboCampaignId).not.toBe(before.xiboCampaignId);
    // Nouvelle campagne créée avec ses layouts : pas de PUT, l'ancienne supprimée.
    expect(campaignWrites(from)).toEqual(["POST /api/campaign", `DELETE /api/campaign/${before.xiboCampaignId}`]);
    expect(xiboCampaign(before.xiboCampaignId!)).toBeUndefined();
    for (const id of before.xiboLayoutIds) expect(b.mock.state.layouts.has(id)).toBe(false);
    const left = leftovers(campaign.id);
    expect(left.campaigns.map((c) => c.campaignId)).toEqual([after.xiboCampaignId]);
    expect(sorted(left.layouts.map((l) => l.layoutId))).toEqual(sorted(after.xiboLayoutIds));
    expect(left.playlists).toHaveLength(2);
  });

  it("suppression de la campagne Tevee après réparation : ménage complet (campagne, layouts, playlists, événements), B intact", async () => {
    const mB = await makeMedia("Pain", b.ids.B);
    const campaignB = await createAndSync([mB.id], [s2.id], b.ctx.b);
    const rowB = await row(campaignB.id);
    const eventsB = (await eventsOf(campaignB.id)).map((e) => e.xiboEventId);

    const m1 = await makeMedia("Café", b.ids.A);
    const m2 = await makeMedia("Croissant", b.ids.A);
    const campaign = await createAndSync([m1.id, m2.id], [s1.id, s3.id]);
    await b.xibo.deleteLayout((await row(campaign.id)).xiboLayoutIds[0]!);
    expect(await resync(campaign.id)).toBe("succeeded");
    const repaired = await expectCoherent(campaign.id);
    const eventIds = (await eventsOf(campaign.id)).map((e) => e.xiboEventId);

    const from = mark();
    const { job: del } = await deleteCampaign(b.ctx.a, campaign.id, { data, now: NOW });
    await runAll();
    expect((await job(del.id)).status).toBe("succeeded");
    expect(await campaignRow(campaign.id)).toBeUndefined();
    const left = leftovers(campaign.id);
    expect(left).toEqual({ campaigns: [], layouts: [], playlists: [] });
    for (const id of eventIds) expect(b.mock.state.events.has(id)).toBe(false);
    expect([...b.mock.state.events.values()].filter((e) => e.campaignId === repaired.xiboCampaignId)).toEqual([]);
    expect(collected(from)).not.toContain(g(s2));
    // B : rien touché.
    expect(xiboCampaign(rowB.xiboCampaignId!)!.layoutIds).toEqual(rowB.xiboLayoutIds);
    for (const id of eventsB) expect(b.mock.state.events.has(id)).toBe(true);
  });
});

// =====================================================================================

describe("QA T27 — campagne Xibo supprimée à la main", () => {
  it("campagne Xibo (et un layout) supprimés : une nouvelle est créée avec tous les layouts, passages remis ; le passage suivant n'écrit rien", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const m2 = await makeMedia("Croissant", b.ids.A);
    const campaign = await createAndSync([m1.id, m2.id], [s1.id, s3.id]);
    const before = await row(campaign.id);
    await b.xibo.deleteCampaign(before.xiboCampaignId!);
    await b.xibo.deleteLayout(before.xiboLayoutIds[1]!);

    const from = mark();
    expect(await resync(campaign.id)).toBe("succeeded");
    const after = await expectCoherent(campaign.id);
    expect(after.xiboCampaignId).not.toBe(before.xiboCampaignId);
    expect(after.xiboLayoutIds[0]).toBe(before.xiboLayoutIds[0]);
    expect(campaignWrites(from)).toEqual(["POST /api/campaign"]);
    expect(sorted((await eventsOf(campaign.id)).map((e) => e.displayGroupId))).toEqual(sorted([g(s1), g(s3)]));
    expect(sorted(collected(from))).toEqual(sorted([g(s1), g(s3)]));

    const again = mark();
    expect(await resync(campaign.id)).toBe("succeeded");
    expect(campaignWrites(again)).toEqual([]);
    await expectCoherent(campaign.id);
  });
});

// =====================================================================================

describe("QA T27 — pannes de Xibo", () => {
  it("collectNow en panne pendant la réparation : la campagne réussit, la liste est rétablie, l'échec est au journal", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const campaign = await createAndSync([m1.id], [s1.id, s3.id]);
    await b.xibo.deleteLayout((await row(campaign.id)).xiboLayoutIds[0]!);
    b.mock.control({ type: "http", path: `/api/displaygroup/${g(s1)}/action/collectNow`, method: "POST", status: 500 });
    b.mock.control({ type: "displayOffline", displayId: s3.xiboDisplayId! });

    expect(await resync(campaign.id)).toBe("succeeded");
    await expectCoherent(campaign.id);
    expect(b.logs.some((l) => l.level === "warn" && l.message.includes(`collectNow impossible sur le groupe ${g(s1)}`))).toBe(true);
  });

  it("panne après la réécriture (retrait d'un écran) : la tâche échoue, mais les écrans de la liste rétablie sont quand même prévenus", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const campaign = await createAndSync([m1.id], [s1.id, s3.id]);
    const before = await row(campaign.id);
    const evS3 = (await eventsOf(campaign.id)).find((e) => e.displayGroupId === g(s3))!;
    await b.xibo.deleteLayout(before.xiboLayoutIds[0]!);
    // s3 retiré de la campagne ; la suppression de son événement tombe en panne.
    const { job: j } = await updateCampaign(b.ctx.a, campaign.id, form([m1.id], [s1.id]), { data, now: NOW });
    b.mock.control({ type: "http", path: `/api/schedule/${evS3.xiboEventId}`, method: "DELETE", status: 500 });

    const from = mark();
    await runNextJob(b.deps, JOB_HANDLERS);
    expect((await job(j.id)).status).not.toBe("succeeded");
    // La liste a été rétablie AVANT la panne…
    expect(campaignWrites(from)).toEqual([`PUT /api/campaign/${before.xiboCampaignId}`]);
    // … et l'écran restant (s1) en est prévenu malgré la panne (pas seulement s3, dont l'événement était en cours de retrait).
    expect(collected(from)).toContain(g(s1));
    expect(collected(from)).not.toContain(g(s2));

    b.mock.clearFaults();
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    await expectCoherent(campaign.id);
    expect((await eventsOf(campaign.id)).map((e) => e.displayGroupId)).toEqual([g(s1)]);
  });

  it("lecture de la liste en délai dépassé : pas d'écriture à l'aveugle, tâche réessayée, puis réparée", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const campaign = await createAndSync([m1.id], [s1.id]);
    const before = await row(campaign.id);
    await b.xibo.deleteLayout(before.xiboLayoutIds[0]!);
    // 1re lecture GET /campaign (recherche par nom) normale ; la 2e (embed=layouts) dépasse le délai du client.
    b.mock.control({ type: "http", path: "/api/campaign", method: "GET", delayMs: 1500, skip: 1, times: 1 });
    const j = await queueSync(campaign.id);

    const from = mark();
    await runNextJob(b.deps, JOB_HANDLERS);
    expect((await job(j)).status).not.toBe("succeeded");
    expect(campaignWrites(from)).toEqual([]);
    expect(xiboCampaign(before.xiboCampaignId!)!.layoutIds).toEqual([]);

    b.mock.clearFaults();
    await runAll();
    expect((await job(j)).status).toBe("succeeded");
    await expectCoherent(campaign.id);
  });

  it("lecture en erreur 500 : pas d'écriture à l'aveugle (seule une réponse illisible déclenche la réécriture complète)", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const campaign = await createAndSync([m1.id], [s1.id]);
    const before = await row(campaign.id);
    b.mock.control({ type: "http", path: "/api/campaign", method: "GET", status: 500, skip: 1, times: 1 });
    const j = await queueSync(campaign.id);
    const from = mark();
    await runNextJob(b.deps, JOB_HANDLERS);
    expect((await job(j)).status).not.toBe("succeeded");
    expect(campaignWrites(from)).toEqual([]);
    b.mock.clearFaults();
    await runAll();
    expect((await job(j)).status).toBe("succeeded");
    expect(xiboCampaign(before.xiboCampaignId!)!.layoutIds).toEqual(before.xiboLayoutIds);
  });

  it("réponse de la réécriture perdue (Xibo a écrit) : le nouvel essai relit une liste correcte et n'écrit pas une 2e fois", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const m2 = await makeMedia("Croissant", b.ids.A);
    const campaign = await createAndSync([m1.id, m2.id], [s1.id]);
    const before = await row(campaign.id);
    await b.xibo.deleteLayout(before.xiboLayoutIds[1]!);
    b.mock.control({
      type: "http",
      path: `/api/campaign/${before.xiboCampaignId}`,
      method: "PUT",
      network: true,
      afterHandler: true,
      times: 1,
    });
    const j = await queueSync(campaign.id);
    const from = mark();
    await runAll();
    expect((await job(j)).status).toBe("succeeded");
    expect(campaignWrites(from)).toEqual([`PUT /api/campaign/${before.xiboCampaignId}`]);
    await expectCoherent(campaign.id);
  });

  it("token expiré juste avant la relecture : renouvelé, liste rétablie", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const campaign = await createAndSync([m1.id], [s1.id]);
    await b.xibo.deleteLayout((await row(campaign.id)).xiboLayoutIds[0]!);
    b.mock.control({ type: "expireTokens" });
    expect(await resync(campaign.id)).toBe("succeeded");
    await expectCoherent(campaign.id);
  });

  it("réponse de lecture illisible ET réécriture refusée par Xibo (422) : la tâche échoue, jamais de faux « réussi »", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const campaign = await createAndSync([m1.id], [s1.id]);
    const before = await row(campaign.id);
    b.mock.control({
      type: "http",
      path: "/api/campaign",
      method: "GET",
      status: 200,
      body: JSON.stringify([{ campaignId: before.xiboCampaignId, campaign: "x", isLayoutSpecific: 0 }]),
      contentType: "application/json",
      skip: 1,
    });
    b.mock.control({
      type: "http",
      path: `/api/campaign/${before.xiboCampaignId}`,
      method: "PUT",
      status: 422,
      body: JSON.stringify({ error: { message: "Refusé", code: 422, data: [] } }),
      contentType: "application/json",
    });
    const j = await queueSync(campaign.id);
    await runAll();
    expect((await job(j)).status).toBe("failed");
  });
});

// =====================================================================================

describe("QA T27 — identifiants en texte (réponse brute du Xibo simulé)", () => {
  it("liste correcte renvoyée en texte, dans le désordre mais avec displayOrder : aucune écriture", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const m2 = await makeMedia("Croissant", b.ids.A);
    const campaign = await createAndSync([m1.id, m2.id], [s1.id]);
    const r = await row(campaign.id);
    const [l1, l2] = r.xiboLayoutIds as [number, number];
    b.mock.control({
      type: "http",
      path: "/api/campaign",
      method: "GET",
      status: 200,
      body: JSON.stringify([
        {
          campaignId: String(r.xiboCampaignId),
          campaign: "x",
          isLayoutSpecific: "0",
          numberLayouts: "2",
          layouts: [
            { layoutId: String(l2), displayOrder: "2" },
            { layoutId: String(l1), displayOrder: "1" },
          ],
        },
      ]),
      contentType: "application/json",
      skip: 1,
      times: 1,
    });
    const from = mark();
    expect(await resync(campaign.id)).toBe("succeeded");
    expect(campaignWrites(from)).toEqual([]);
  });

  it("liste en texte dans le mauvais ordre (displayOrder) : réécrite dans l'ordre des designs", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const m2 = await makeMedia("Croissant", b.ids.A);
    const campaign = await createAndSync([m1.id, m2.id], [s1.id]);
    const r = await row(campaign.id);
    const [l1, l2] = r.xiboLayoutIds as [number, number];
    b.mock.control({
      type: "http",
      path: "/api/campaign",
      method: "GET",
      status: 200,
      body: JSON.stringify([
        {
          campaignId: String(r.xiboCampaignId),
          campaign: "x",
          isLayoutSpecific: "0",
          layouts: [
            { layoutId: String(l1), displayOrder: "2" },
            { layoutId: String(l2), displayOrder: "1" },
          ],
        },
      ]),
      contentType: "application/json",
      skip: 1,
      times: 1,
    });
    const setLayouts = vi.spyOn(b.xibo, "setCampaignLayouts");
    expect(await resync(campaign.id)).toBe("succeeded");
    expect(setLayouts).toHaveBeenCalledTimes(1);
    expect(setLayouts.mock.calls[0]![1].layoutIds).toEqual([l1, l2]);
    expect(xiboCampaign(r.xiboCampaignId!)!.layoutIds).toEqual([l1, l2]);
  });
});

// =====================================================================================

describe("QA T27 — isolation entre clients", () => {
  it("la réparation de A ne lit ni ne modifie la campagne Xibo de B, ne prévient pas l'écran de B ; un layout de B ajouté à la main chez A est seulement retiré", async () => {
    const mB = await makeMedia("Pain", b.ids.B);
    const campaignB = await createAndSync([mB.id], [s2.id], b.ctx.b);
    const rowB = await row(campaignB.id);
    const eventsB = (await eventsOf(campaignB.id)).map((e) => e.xiboEventId);

    const m1 = await makeMedia("Café", b.ids.A);
    const campaign = await createAndSync([m1.id], [s1.id]);
    const before = await row(campaign.id);
    // À la main dans Xibo : le layout de B glissé dans la campagne Xibo de A, et le layout de A supprimé.
    xiboCampaign(before.xiboCampaignId!)!.layoutIds.push(rowB.xiboLayoutIds[0]!);
    await b.xibo.deleteLayout(before.xiboLayoutIds[0]!);

    const read = vi.spyOn(b.xibo, "getCampaignLayoutIds");
    const setLayouts = vi.spyOn(b.xibo, "setCampaignLayouts");
    const from = mark();
    expect(await resync(campaign.id)).toBe("succeeded");
    expect(read.mock.calls.map(([id]) => id)).toEqual([before.xiboCampaignId]);
    expect(setLayouts.mock.calls.map(([id]) => id)).toEqual([before.xiboCampaignId]);
    await expectCoherent(campaign.id);
    expect(xiboCampaign(before.xiboCampaignId!)!.layoutIds).not.toContain(rowB.xiboLayoutIds[0]);
    // B intact : layout, campagne Xibo, événements ; jamais prévenu.
    expect(b.mock.state.layouts.has(rowB.xiboLayoutIds[0]!)).toBe(true);
    expect(xiboCampaign(rowB.xiboCampaignId!)!.layoutIds).toEqual(rowB.xiboLayoutIds);
    for (const id of eventsB) expect(b.mock.state.events.has(id)).toBe(true);
    expect(collected(from)).not.toContain(g(s2));
    expect(since(from).some((r) => r.path === `/api/campaign/${rowB.xiboCampaignId}`)).toBe(false);
  });

  it("une tâche de A visant la campagne de B (payload forgé) ne touche rien chez B", async () => {
    const mB = await makeMedia("Pain", b.ids.B);
    const campaignB = await createAndSync([mB.id], [s2.id], b.ctx.b);
    const rowB = await row(campaignB.id);
    await b.xibo.deleteLayout(rowB.xiboLayoutIds[0]!);
    const from = mark();
    const status = await resync(campaignB.id, b.ids.A);
    // Campagne introuvable pour A : rien fait (réussie sans action, ou refusée), surtout aucune écriture chez B.
    expect(["succeeded", "failed"]).toContain(status);
    expect(since(from).filter((r) => r.method !== "GET")).toEqual([]);
    expect(xiboCampaign(rowB.xiboCampaignId!)!.layoutIds).toEqual([]);
  });

  it("Xibo qui ignore les filtres de GET /schedule : la reprise d'un événement perdu ne prend ni l'événement d'un autre client ni un autre type", async () => {
    const m1 = await makeMedia("Café", b.ids.A);
    const campaign = await createAndSync([m1.id], [s1.id]);
    const r = await row(campaign.id);
    const xc = r.xiboCampaignId!;
    // L'événement de s1 a disparu (Xibo ET base) ; layout supprimé aussi.
    const [ev] = await eventsOf(campaign.id);
    await b.xibo.deleteScheduleEvent(ev!.xiboEventId);
    await b.handle.db.delete(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, campaign.id));
    await b.xibo.deleteLayout(r.xiboLayoutIds[0]!);
    // Vrais événements dans le Xibo simulé, qui visent la campagne Xibo de A :
    // un sur l'écran de B, un de type « layout » sur l'écran s1.
    const base = {
      fromDt: null,
      toDt: null,
      isPriority: 1,
      displayOrder: 0,
      dayPartId: 2,
      syncTimezone: 0,
      recurrenceType: null,
      recurrenceDetail: null,
      recurrenceRange: null,
      recurrenceRepeatsOn: null,
    };
    const onB = nextId(b.mock.state, "event");
    b.mock.state.events.set(onB, { ...base, eventId: onB, eventTypeId: XIBO_EVENT_TYPE.campaign, campaignId: xc, displayGroupIds: [g(s2)] } as never);
    const layoutType = nextId(b.mock.state, "event");
    b.mock.state.events.set(layoutType, {
      ...base,
      eventId: layoutType,
      eventTypeId: XIBO_EVENT_TYPE.layout,
      campaignId: xc,
      displayGroupIds: [g(s1)],
    } as never);
    b.mock.state.scheduleFiltersIgnored = true;
    const update = vi.spyOn(b.xibo, "updateScheduleEvent");
    const from = mark();

    expect(await resync(campaign.id)).toBe("succeeded");
    const recorded = await eventsOf(campaign.id);
    expect(recorded).toHaveLength(1);
    expect([onB, layoutType]).not.toContain(recorded[0]!.xiboEventId);
    expect(b.mock.state.events.get(recorded[0]!.xiboEventId)!.displayGroupIds).toEqual([g(s1)]);
    expect(update.mock.calls.map(([id]) => id)).not.toContain(onB);
    expect(update.mock.calls.map(([id]) => id)).not.toContain(layoutType);
    // L'écran de B n'est jamais prévenu, même si un événement de son groupe visait notre campagne.
    expect(collected(from)).not.toContain(g(s2));
    await expectCoherent(campaign.id);
  });
});
