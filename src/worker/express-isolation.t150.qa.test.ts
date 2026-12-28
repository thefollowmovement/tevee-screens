// T150 (QA, tour 2) — parcours de bout en bout contre le Xibo simulé, avec un
// lien posé à la main d'une campagne ou d'une diffusion express de A vers
// l'écran de B : arrêt par l'admin dans l'espace de A, désactivation du client
// A, reprise d'une campagne en pause par l'admin dans l'espace de A. Le Xibo
// simulé ne reçoit jamais d'écriture sur le groupe de l'écran de B, les tâches
// de A ne citent jamais l'écran de B, et l'écran de B peut ensuite quitter B.
// Dates relatives à l'horloge du banc (règle T38) : aucune date fixe.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDataAccess, type DataAccess } from "@/server/auth";
import type { AccessContext } from "@/server/auth/context";
import { setClientActive } from "@/server/admin/management";
import { addDays, parisDayOf } from "@/server/campaigns/calendar";
import { createCampaign, pauseCampaign, resumeCampaign, type CampaignFormInput } from "@/server/campaigns/service";
import { campaignScreens, campaigns, expressBroadcastScreens, expressBroadcasts, jobs, screens } from "@/server/db/schema";
import { cancelExpressBroadcast, createExpressBroadcast } from "@/server/express/service";
import { assignScreen } from "@/server/screens/assignment";
import { XIBO_EVENT_TYPE } from "@/server/xibo";
import { expressWorkerHelpers } from "@/test-utils/express-worker";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const HOUR = 3_600_000;
const B_NAME = "Comptoir B";
let b: Bench;
let data: DataAccess;
let adminAsA: AccessContext;
const db = () => b.handle.db;
const now = () => b.deps.now();
const { runAll, settle, makeMedia } = expressWorkerHelpers(() => b, () => data);
const group = { A: 0, B: 0 };

beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0 }, { collectDelayMs: 0 });
  data = createDataAccess(db());
  adminAsA = { userId: b.ctx.admin.userId, role: "admin", clientId: null, actingAsClientId: b.ids.A };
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

const eventsOn = (g: number) => [...b.mock.state.events.values()].filter((e) => e.displayGroupIds.includes(g));
const priorityOn = (g: number) => eventsOn(g).filter((e) => Number(e.isPriority) > 0);
const snapshotB = () => JSON.stringify(eventsOn(group.B).map((e) => ({ ...e })).sort((x, y) => Number(x.eventId) - Number(y.eventId)));
const campaignGroups = () => [...b.mock.state.events.values()].filter((e) => e.eventTypeId === XIBO_EVENT_TYPE.campaign).flatMap((e) => e.displayGroupIds);
async function requests(): Promise<{ method: string; path: string }[]> {
  const r = await fetch(`${b.mock.url}/__control/requests`);
  return (await r.json()) as { method: string; path: string }[];
}
/** Écritures reçues par le Xibo simulé qui visent le groupe de l'écran de B. */
async function writesMentioningB(since: number): Promise<string[]> {
  return (await requests())
    .slice(since)
    .filter((q) => q.method !== "GET" && q.path.startsWith("/api/displaygroup/") && q.path.split("/").includes(String(group.B)))
    .map((q) => `${q.method} ${q.path}`);
}
async function failedJobs(): Promise<string[]> {
  return (await db().select().from(jobs)).filter((j) => j.status === "failed").map((j) => `${j.type}: ${j.error}`);
}
async function jobsOfA() {
  return db().select().from(jobs).where(eq(jobs.clientId, b.ids.A));
}
/** L'admin retire l'écran de B à B : jamais bloqué par une tâche ou un lien de A. */
async function adminReleasesScreenOfB() {
  await data.screens.assignWithXiboJob(b.ctx.admin, b.ids.screen2, null);
  await settle();
  const [row] = await db().select().from(screens).where(eq(screens.id, b.ids.screen2));
  expect(row!.clientId).toBeNull();
}

async function liveBroadcastOfALinkedToB() {
  const mediaId = await makeMedia(b.ids.A, "flash-a");
  const { broadcast } = await createExpressBroadcast(
    b.ctx.a,
    { mediaId, screenIds: [b.ids.screen1], endsAt: new Date(now().getTime() + 2 * HOUR) },
    { data, now: now() },
  );
  await db().insert(expressBroadcastScreens).values({ broadcastId: broadcast.id, screenId: b.ids.screen2 });
  await settle();
  expect(priorityOn(group.A)).toHaveLength(1);
  return broadcast;
}

describe("T150 QA tour 2 — diffusion express de A liée par erreur à l'écran de B (Xibo simulé)", () => {
  it("arrêt par l'admin dans l'espace de A : retirée de l'écran de A, rien écrit pour B, puis l'écran de B quitte B", async () => {
    const broadcast = await liveBroadcastOfALinkedToB();
    const beforeB = snapshotB();
    const since = (await requests()).length;
    const { job } = await cancelExpressBroadcast(adminAsA, broadcast.id, { data, now: now() });
    expect(job.payload.screenIds).toEqual([b.ids.screen1]);
    await settle();
    expect(priorityOn(group.A)).toEqual([]);
    expect(await failedJobs()).toEqual([]);
    expect(snapshotB()).toBe(beforeB);
    expect(await writesMentioningB(since)).toEqual([]);
    expect(JSON.stringify(await jobsOfA())).not.toContain(b.ids.screen2);
    await adminReleasesScreenOfB();
  });

  it("désactivation du client A : sa diffusion est retirée de l'écran de A seulement, rien pour B, puis l'écran de B quitte B", async () => {
    const broadcast = await liveBroadcastOfALinkedToB();
    const beforeB = snapshotB();
    const since = (await requests()).length;
    await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: now() });
    const syncs = (await jobsOfA()).filter((j) => j.type === "sync_express" && j.payload.broadcastId === broadcast.id && j.status !== "succeeded");
    expect(syncs.map((j) => j.payload.screenIds)).toEqual([[b.ids.screen1]]);
    await settle();
    expect((await db().select().from(expressBroadcasts).where(eq(expressBroadcasts.id, broadcast.id)))[0]!.status).toBe("cancelled");
    expect(priorityOn(group.A)).toEqual([]);
    expect(await failedJobs()).toEqual([]);
    expect(snapshotB()).toBe(beforeB);
    expect(await writesMentioningB(since)).toEqual([]);
    expect(JSON.stringify(await jobsOfA())).not.toContain(b.ids.screen2);
    await adminReleasesScreenOfB();
  });
});

describe("T150 QA tour 2 — reprise par l'admin dans l'espace de A (Xibo simulé)", () => {
  function input(mediaId: string): CampaignFormInput {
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
      screenIds: [b.ids.screen1],
    } as unknown as CampaignFormInput;
  }

  it("campagne en pause liée par erreur à l'écran de B (pas prêt) : reprise sur l'écran de A seulement, rien pour B", async () => {
    const mediaId = await makeMedia(b.ids.A, "promo-a");
    const { campaign } = await createCampaign(b.ctx.a, input(mediaId), { data, now: now() });
    await runAll();
    await pauseCampaign(adminAsA, campaign.id, { data, now: now() });
    await runAll();
    expect(campaignGroups()).toEqual([]);
    await db().insert(campaignScreens).values({ campaignId: campaign.id, screenId: b.ids.screen2 });
    await db().update(screens).set({ xiboPlaylistId: null }).where(eq(screens.id, b.ids.screen2));
    const beforeB = snapshotB();
    const since = (await requests()).length;
    const outcome = await resumeCampaign(adminAsA, campaign.id, { data, now: now() }).then(
      (r) => ({ ok: true as const, r }),
      (e: unknown) => ({ ok: false as const, message: (e as Error).message }),
    );
    expect(JSON.stringify(outcome)).not.toContain(B_NAME);
    expect(outcome.ok, outcome.ok ? "" : outcome.message).toBe(true);
    await runAll();
    expect((await db().select().from(campaigns).where(eq(campaigns.id, campaign.id)))[0]!.status).toBe("active");
    expect(campaignGroups()).toEqual([group.A]);
    expect(await failedJobs()).toEqual([]);
    expect(snapshotB()).toBe(beforeB);
    expect(await writesMentioningB(since)).toEqual([]);
  });
});
