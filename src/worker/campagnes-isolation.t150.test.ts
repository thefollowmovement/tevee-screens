// T150 — ce que le worker prépare pour Xibo quand une campagne (ou une
// diffusion express) du client A est liée par erreur à l'écran du client B
// (lien posé en base avant le passage du worker, comme après la course
// « l'admin retire l'écran pendant que A l'ajoute ») : l'écran de B est
// écarté, la campagne passe sur les écrans de A, rien n'est écrit pour B.
// Dates relatives à l'horloge du banc (règle T38) : aucune date fixe.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { addDays, parisDayOf } from "@/server/campaigns/calendar";
import { createCampaign, type CampaignFormInput } from "@/server/campaigns/service";
import { campaignScreens, expressBroadcastScreens, expressBroadcasts, jobs, screens } from "@/server/db/schema";
import { createExpressBroadcast } from "@/server/express/service";
import { assignScreen } from "@/server/screens/assignment";
import { XIBO_EVENT_TYPE } from "@/server/xibo";
import { expressWorkerHelpers } from "@/test-utils/express-worker";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const HOUR = 3_600_000;
let b: Bench;
let data: DataAccess;
const db = () => b.handle.db;
const now = () => b.deps.now();
const { runAll, makeMedia } = expressWorkerHelpers(() => b, () => data);
const group = { A: 0, B: 0 };

beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0 }, { collectDelayMs: 0 });
  data = createDataAccess(db());
  for (const [screenId, clientId, name] of [
    [b.ids.screen1, b.ids.A, "Vitrine"],
    [b.ids.screen2, b.ids.B, "Comptoir B"],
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
/** Groupes d'écrans visés par les passages Xibo du type donné. */
const groupsOfEvents = (type: number) =>
  [...b.mock.state.events.values()].filter((e) => e.eventTypeId === type).flatMap((e) => e.displayGroupIds);

describe("T150 : le worker écarte l'écran d'un autre client lié par erreur", () => {
  it("campagne de A liée aussi à l'écran de B : réussie, passage sur l'écran de A seulement, rien pour B", async () => {
    const today = parisDayOf(now());
    const mediaId = await makeMedia(b.ids.A, "promo-a");
    const input = {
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
    const { campaign, job: j } = await createCampaign(b.ctx.a, input, { data, now: now() });
    // Lien posé avant le passage du worker.
    await db().insert(campaignScreens).values({ campaignId: campaign.id, screenId: b.ids.screen2 });
    await runAll();
    const done = await job(j.id);
    expect(done.status, done.error ?? "").toBe("succeeded");
    const groups = groupsOfEvents(XIBO_EVENT_TYPE.campaign);
    expect(groups).toContain(group.A);
    expect(groups).not.toContain(group.B);
  });

  it("diffusion express de A liée aussi à l'écran de B : lancée, passage sur l'écran de A seulement, rien pour B", async () => {
    const mediaId = await makeMedia(b.ids.A, "flash-a");
    const { broadcast, job: j } = await createExpressBroadcast(
      b.ctx.a,
      { mediaId, screenIds: [b.ids.screen1], endsAt: new Date(now().getTime() + 2 * HOUR) },
      { data, now: now() },
    );
    await db().insert(expressBroadcastScreens).values({ broadcastId: broadcast.id, screenId: b.ids.screen2 });
    await runAll();
    const done = await job(j.id);
    expect(done.status, done.error ?? "").toBe("succeeded");
    const [row] = await db().select().from(expressBroadcasts).where(eq(expressBroadcasts.id, broadcast.id));
    expect(row!.status).toBe("active");
    const event = b.mock.state.events.get(row!.xiboEventId!);
    expect(event?.displayGroupIds).toEqual([group.A]);
  });
});
