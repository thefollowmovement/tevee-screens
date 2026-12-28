// T150 (QA) — parcours de bout en bout contre le Xibo simulé : une campagne
// (ou une diffusion express) de A liée par erreur à l'écran de B. Le worker
// ne vise que l'écran de A, n'écrit jamais rien sur le groupe de l'écran de B,
// à la création, en pause, à la reprise, à la suppression, après une panne de
// Xibo ; le commerçant de A ne voit jamais l'écran de B.
// Dates relatives à l'horloge du banc (règle T38) : aucune date fixe.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { addDays, parisDayOf } from "@/server/campaigns/calendar";
import { listCampaignRows } from "@/server/campaigns/overview";
import { createCampaign, deleteCampaign, pauseCampaign, resumeCampaign, type CampaignFormInput } from "@/server/campaigns/service";
import { campaignScreens, campaignXiboEvents, campaigns, expressBroadcastScreens, expressBroadcasts, jobs, screens } from "@/server/db/schema";
import { cancelExpressBroadcast, createExpressBroadcast } from "@/server/express/service";
import { assignScreen } from "@/server/screens/assignment";
import { XIBO_EVENT_TYPE } from "@/server/xibo";
import { expressWorkerHelpers } from "@/test-utils/express-worker";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const HOUR = 3_600_000;
const B_NAME = "Comptoir B";
let b: Bench;
let data: DataAccess;
const db = () => b.handle.db;
const now = () => b.deps.now();
const { runAll, settle, makeMedia } = expressWorkerHelpers(() => b, () => data);
const group = { A: 0, B: 0 };

beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0 }, { collectDelayMs: 0 });
  data = createDataAccess(db());
  for (const [screenId, clientId, name] of [
    [b.ids.screen1, b.ids.A, "Vitrine"],
    [b.ids.screen2, b.ids.B, B_NAME],
  ] as const) {
    await db().update(screens).set({ clientId: null, restaurantId: null }).where(eq(screens.id, screenId));
    await assignScreen(b.ctx.admin, screenId, clientId, name, { data, storageDir: b.deps.config.storageDir });
  }
  await runAll();
  const groupOf = async (id: string) => (await db().select().from(screens).where(eq(screens.id, id)))[0]!.xiboDisplayGroupId!;
  group.A = await groupOf(b.ids.screen1);
  group.B = await groupOf(b.ids.screen2);
  expect(group.A).toBeGreaterThan(0);
  expect(group.B).toBeGreaterThan(0);
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

const job = async (id: string) => (await db().select().from(jobs).where(eq(jobs.id, id)))[0]!;
const eventsOn = (g: number) => [...b.mock.state.events.values()].filter((e) => e.displayGroupIds.includes(g));
/** Instantané des passages Xibo du groupe de l'écran de B (doit rester identique). */
const snapshotB = () => JSON.stringify(eventsOn(group.B).map((e) => ({ ...e })).sort((x, y) => Number(x.eventId) - Number(y.eventId)));
const campaignGroups = () => [...b.mock.state.events.values()].filter((e) => e.eventTypeId === XIBO_EVENT_TYPE.campaign).flatMap((e) => e.displayGroupIds);
/** Écritures reçues par le Xibo simulé dont le chemin vise le groupe de l'écran de B (le journal ne garde que les noms des paramètres). */
async function writesMentioningB(since: number): Promise<string[]> {
  const r = await fetch(`${b.mock.url}/__control/requests`);
  const all = (await r.json()) as { method: string; path: string }[];
  return all
    .slice(since)
    .filter((q) => q.method !== "GET" && q.path.startsWith("/api/displaygroup/") && q.path.split("/").includes(String(group.B)))
    .map((q) => `${q.method} ${q.path}`);
}
async function requestCount(): Promise<number> {
  const r = await fetch(`${b.mock.url}/__control/requests`);
  return ((await r.json()) as unknown[]).length;
}

function input(mediaId: string, screenIds: string[]): CampaignFormInput {
  const today = parisDayOf(now());
  return {
    name: "Happy hour",
    frequency: "daily",
    allDay: true,
    startTime: "",
    endTime: "",
    startDate: today,
    endDate: addDays(today, 30),
    mode: "replace",
    mediaIds: [mediaId],
    screenIds,
  } as unknown as CampaignFormInput;
}

describe("T150 QA — campagne de A avec un écran de A et un lien vers l'écran de B", () => {
  it("création → pause → reprise → suppression : seul le groupe de l'écran de A reçoit l'événement, rien pour B", async () => {
    const mediaId = await makeMedia(b.ids.A, "promo-a");
    const beforeB = snapshotB();
    const since = await requestCount();
    const { campaign, job: created } = await createCampaign(b.ctx.a, input(mediaId, [b.ids.screen1]), { data, now: now() });
    await db().insert(campaignScreens).values({ campaignId: campaign.id, screenId: b.ids.screen2 });
    await runAll();
    expect((await job(created.id)).status).toBe("succeeded");
    expect(campaignGroups()).toEqual([group.A]);
    // Ce que voit A : seulement la Vitrine.
    const rows = await listCampaignRows(b.ctx.a, now(), { data, library: [] });
    const row = rows.find((r) => r.id === campaign.id)!;
    expect(row.screenNames).toEqual(["Vitrine"]);
    expect(JSON.stringify(rows)).not.toContain(B_NAME);
    expect(JSON.stringify(rows)).not.toContain(b.ids.screen2);

    const paused = await pauseCampaign(b.ctx.a, campaign.id, { data, now: now() });
    await runAll();
    expect((await job(paused.job.id)).status).toBe("succeeded");
    expect(campaignGroups()).toEqual([]);

    const resumed = await resumeCampaign(b.ctx.a, campaign.id, { data, now: now() });
    await runAll();
    expect((await job(resumed.job.id)).status).toBe("succeeded");
    expect(campaignGroups()).toEqual([group.A]);

    const deleted = await deleteCampaign(b.ctx.a, campaign.id, { data, now: now() });
    await runAll();
    expect((await job(deleted.job.id)).status).toBe("succeeded");
    expect(campaignGroups()).toEqual([]);
    expect(await db().select().from(campaigns).where(eq(campaigns.id, campaign.id))).toEqual([]);

    expect(snapshotB()).toBe(beforeB);
    expect(await writesMentioningB(since)).toEqual([]);
  });

  it("Xibo renvoie 500 puis le jeton expire pendant la mise en place : la tâche réessaie, toujours seulement l'écran de A", async () => {
    const mediaId = await makeMedia(b.ids.A, "promo-a");
    const beforeB = snapshotB();
    const { campaign, job: created } = await createCampaign(b.ctx.a, input(mediaId, [b.ids.screen1]), { data, now: now() });
    await db().insert(campaignScreens).values({ campaignId: campaign.id, screenId: b.ids.screen2 });
    b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 500, times: 1 });
    b.mock.control({ type: "expireTokens" });
    await runAll();
    const done = await job(created.id);
    expect(done.status, done.error ?? "").toBe("succeeded");
    expect(campaignGroups()).toEqual([group.A]);
    expect(snapshotB()).toBe(beforeB);
    // Aucune ligne enregistrée sur le groupe de B.
    const recorded = await db().select().from(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, campaign.id));
    expect(recorded.map((r) => r.displayGroupId)).toEqual([group.A]);
  });

  // DÉFAUT QA T150 n° 1 (rouge, laissé en `it.skip`) : `setStatusWithSyncJob` (reprise) lit les liens bruts et
  // `assertReadyForXibo` refuse en nommant l'écran de B. À remettre en `it` après correction.
  it.skip("[DÉFAUT QA T150 n° 1] reprise d'une campagne en pause alors que l'écran de B n'est pas prêt : ni son nom, ni refus à cause de lui", async () => {
    const mediaId = await makeMedia(b.ids.A, "promo-a");
    const { campaign } = await createCampaign(b.ctx.a, input(mediaId, [b.ids.screen1]), { data, now: now() });
    await runAll();
    await pauseCampaign(b.ctx.a, campaign.id, { data, now: now() });
    await runAll();
    await db().insert(campaignScreens).values({ campaignId: campaign.id, screenId: b.ids.screen2 });
    // L'écran de B n'est plus « prêt » (par exemple : remis en service chez B).
    await db().update(screens).set({ xiboPlaylistId: null }).where(eq(screens.id, b.ids.screen2));
    const outcome = await resumeCampaign(b.ctx.a, campaign.id, { data, now: now() }).then(
      (r) => ({ ok: true as const, r }),
      (e: unknown) => ({ ok: false as const, message: (e as Error).message }),
    );
    expect(JSON.stringify(outcome)).not.toContain(B_NAME);
    expect(outcome.ok, outcome.ok ? "" : outcome.message).toBe(true);
    await runAll();
    expect(campaignGroups()).toEqual([group.A]);
  });
});

describe("T150 QA — campagne dont tous les écrans sont étrangers", () => {
  it("la tâche n'écrit rien pour B, et son message ne cite pas l'écran de B", async () => {
    const mediaId = await makeMedia(b.ids.A, "promo-a");
    const beforeB = snapshotB();
    const since = await requestCount();
    const { campaign, job: created } = await createCampaign(b.ctx.a, input(mediaId, [b.ids.screen1]), { data, now: now() });
    // Avant le passage du worker, le seul lien devient celui de l'écran de B.
    await db().delete(campaignScreens).where(eq(campaignScreens.campaignId, campaign.id));
    await db().insert(campaignScreens).values({ campaignId: campaign.id, screenId: b.ids.screen2 });
    await runAll();
    const done = await job(created.id);
    expect(JSON.stringify(done)).not.toContain(B_NAME);
    expect(JSON.stringify(done)).not.toContain(b.ids.screen2);
    expect(campaignGroups()).toEqual([]);
    expect(snapshotB()).toBe(beforeB);
    expect(await writesMentioningB(since)).toEqual([]);
  });
});

describe("T150 QA — diffusion express de A liée par erreur à l'écran de B", () => {
  // DÉFAUT QA T150 n° 2 (rouge, laissé en `it.skip`) : l'ancienne diffusion reste « active », son passage reste sur
  // l'écran de A à côté du nouveau, et sa tâche échoue (« plus prêt »). À remettre en `it` après correction.
  it.skip("[DÉFAUT QA T150 n° 2] une nouvelle diffusion sur l'écran de A remplace l'ancienne : elle s'arrête, un seul passage sur l'écran de A, rien pour B", async () => {
    const mediaId = await makeMedia(b.ids.A, "flash-a");
    const beforeB = snapshotB();
    const first = await createExpressBroadcast(
      b.ctx.a,
      { mediaId, screenIds: [b.ids.screen1], endsAt: new Date(now().getTime() + 2 * HOUR) },
      { data, now: now() },
    );
    await db().insert(expressBroadcastScreens).values({ broadcastId: first.broadcast.id, screenId: b.ids.screen2 });
    await settle();
    const later = new Date(now().getTime() + 60_000);
    b.shift(60_000);
    const second = await createExpressBroadcast(
      b.ctx.a,
      { mediaId, screenIds: [b.ids.screen1], endsAt: new Date(later.getTime() + 2 * HOUR) },
      { data, now: later },
    );
    await settle();
    const rows = await db().select().from(expressBroadcasts);
    const old = rows.find((r) => r.id === first.broadcast.id)!;
    const fresh = rows.find((r) => r.id === second.broadcast.id)!;
    expect(fresh.status).toBe("active");
    // L'ancienne n'a plus aucun écran de A : remplacée partout (le lien vers l'écran de B est ignoré).
    expect(old.status).toBe("cancelled");
    const priority = eventsOn(group.A).filter((e) => Number(e.isPriority) > 0);
    expect(priority.map((e) => e.eventId)).toEqual([fresh.xiboEventId]);
    const failed = (await db().select().from(jobs)).filter((j) => j.status === "failed");
    expect(failed.map((j) => `${j.type}: ${j.error}`)).toEqual([]);
    expect(snapshotB()).toBe(beforeB);
  });

  it("arrêt par A d'une diffusion liée par erreur à l'écran de B : retirée de l'écran de A, tâche réussie, rien pour B", async () => {
    const mediaId = await makeMedia(b.ids.A, "flash-a");
    const beforeB = snapshotB();
    const { broadcast } = await createExpressBroadcast(
      b.ctx.a,
      { mediaId, screenIds: [b.ids.screen1], endsAt: new Date(now().getTime() + 2 * HOUR) },
      { data, now: now() },
    );
    await db().insert(expressBroadcastScreens).values({ broadcastId: broadcast.id, screenId: b.ids.screen2 });
    await settle();
    expect(eventsOn(group.A).filter((e) => Number(e.isPriority) > 0)).toHaveLength(1);
    await cancelExpressBroadcast(b.ctx.a, broadcast.id, { data, now: now() });
    await settle();
    expect(eventsOn(group.A).filter((e) => Number(e.isPriority) > 0)).toEqual([]);
    const failed = (await db().select().from(jobs)).filter((j) => j.status === "failed");
    expect(failed.map((j) => `${j.type}: ${j.error}`)).toEqual([]);
    expect(snapshotB()).toBe(beforeB);
  });
});
