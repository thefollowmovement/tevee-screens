// T185 (QA) : cas limites des aides `campaignEventId` et `expressEventId`
// (src/test-utils/campaign-on-screen.ts).
// - Deux tâches du bon client à la même date : départagées par l'identifiant
//   (le plus grand est la plus récente), dans les deux sens.
// - Campagne supprimée après son passage (ligne retirée par la tâche) :
//   message « introuvable » qui la nomme.
// - Vraie panne du Xibo simulé chez le bon client, tâche réussie d'un autre
//   client plus récente : échec avec l'erreur du bon client.
// - Tâches sans `campaignId` / `broadcastId` dans le payload, ou avec celui
//   d'un autre objet : ignorées.
// - Campagne du client B : sa tâche est lue, pas une tâche piégée de A.
// - Plusieurs diffusions express du même client : chacune son passage ; une
//   diffusion ratée ne prend pas la tâche réussie d'une autre, ni la tâche
//   ratée d'un autre client qui porte le même `broadcastId`.
// Rien ne dépend de la vraie date (règle T38, vert avec TEST_AVANCE_JOURS=366).
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { createCampaign, deleteCampaign } from "@/server/campaigns/service";
import { campaigns, campaignXiboEvents, expressBroadcasts, jobs, screens } from "@/server/db/schema";
import { createExpressBroadcast } from "@/server/express/service";
import { assignScreen } from "@/server/screens/assignment";
import { closeSharedDatabase, createBench, type Bench } from "@/worker/test-utils";
import { campaignEventId, expressEventId } from "./campaign-on-screen";
import { expressWorkerHelpers } from "./express-worker";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

let b: Bench | undefined;
let data: DataAccess;
const bench = () => b!;
const db = () => bench().handle.db;
const { runAll, makeMedia } = expressWorkerHelpers(bench, () => data);

afterEach(async () => {
  await b?.close();
  b = undefined;
});
afterAll(closeSharedDatabase);

const failure = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: unknown) => (e instanceof Error ? e.message : `pas une Error : ${String(e)}`),
  );

/** Écrans 1 et 3 au client A, écran 2 au client B ; un média par client. */
async function setup() {
  b = await createBench({ jobRetryBaseMs: 0 }, { collectDelayMs: 0, xiboTimeoutMs: 10_000 });
  data = createDataAccess(db());
  for (const [screenId, clientId, name] of [
    [b.ids.screen1, b.ids.A, "Vitrine"],
    [b.ids.screen3, b.ids.A, "Caisse"],
    [b.ids.screen2, b.ids.B, "Comptoir"],
  ] as const) {
    await db().update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
    await assignScreen(b.ctx.admin, screenId, clientId, name, { data, storageDir: b.deps.config.storageDir });
  }
  await runAll();
  return { mediaA: await makeMedia(b.ids.A, "PromoA"), mediaB: await makeMedia(b.ids.B, "PromoB") };
}

const day = (d: number) => new Date(bench().deps.now().getTime() + d * DAY).toISOString().slice(0, 10);
async function campaignOf(ctx: Bench["ctx"]["a"], mediaId: string, screenIds: string[]) {
  const { campaign } = await createCampaign(
    ctx,
    {
      name: "Midi", frequency: "daily", allDay: true, startTime: null, endTime: null, startDate: day(-1), endDate: day(30),
      mode: "replace", mediaIds: [mediaId], screenIds,
    },
    { data, now: bench().deps.now() },
  );
  await runAll();
  return campaign.id;
}
const campaignJobs = (campaignId: string) =>
  db().select().from(jobs).where(and(eq(jobs.type, "sync_campaign"), sql`${jobs.payload} ->> 'campaignId' = ${campaignId}`));
const eventsOf = (campaignId: string) => db().select().from(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, campaignId));
const failSchedule = () =>
  bench().mock.control({ type: "http", method: "POST", path: "/api/schedule", status: 500, times: 1_000_000 });

type JobInsert = typeof jobs.$inferInsert;
const insertJob = (values: JobInsert) => db().insert(jobs).values(values);

describe("T185 QA : campaignEventId, tâches du bon client à la même date", () => {
  it("même createdAt : la tâche au plus grand identifiant compte (ratée) → échec avec son erreur", async () => {
    const { mediaA } = await setup();
    const id = await campaignOf(bench().ctx.a, mediaA, [bench().ids.screen1]);
    const [job] = await campaignJobs(id);
    const at = new Date(job!.createdAt.getTime() + 60_000);
    const common = { clientId: bench().ids.A, type: "sync_campaign" as const, payload: job!.payload, attempts: 2, createdAt: at };
    await insertJob({ ...common, id: "t185qa-job-a", status: "succeeded" });
    await insertJob({ ...common, id: "t185qa-job-b", status: "failed", error: "Panne de la tâche B" });
    for (let i = 0; i < 3; i++) {
      const message = await failure(campaignEventId(db(), id));
      expect(message).toBe(
        `Campagne ${id} pas à l'écran après les tâches (passage enregistré) : dernière tâche sync_campaign au statut « failed » après 2 essai(s), erreur : Panne de la tâche B`,
      );
    }
  });

  it("même createdAt, sens inverse : la tâche au plus grand identifiant a réussi → le passage est rendu", async () => {
    const { mediaA } = await setup();
    const id = await campaignOf(bench().ctx.a, mediaA, [bench().ids.screen1]);
    const [job] = await campaignJobs(id);
    const at = new Date(job!.createdAt.getTime() + 60_000);
    const common = { clientId: bench().ids.A, type: "sync_campaign" as const, payload: job!.payload, attempts: 2, createdAt: at };
    await insertJob({ ...common, id: "t185qa-job-a", status: "failed", error: "Panne de la tâche A" });
    await insertJob({ ...common, id: "t185qa-job-b", status: "succeeded" });
    const [event] = await eventsOf(id);
    for (let i = 0; i < 3; i++) expect(await campaignEventId(db(), id)).toBe(event!.xiboEventId);
  });

  it("une tâche plus ancienne ratée ne compte pas : seule la plus récente du client", async () => {
    const { mediaA } = await setup();
    const id = await campaignOf(bench().ctx.a, mediaA, [bench().ids.screen1]);
    const [job] = await campaignJobs(id);
    await insertJob({
      clientId: bench().ids.A, type: "sync_campaign", payload: job!.payload, status: "failed", attempts: 3, error: "Vieille panne",
      createdAt: new Date(job!.createdAt.getTime() - HOUR),
    });
    const [event] = await eventsOf(id);
    expect(await campaignEventId(db(), id)).toBe(event!.xiboEventId);
  });
});

describe("T185 QA : campaignEventId, campagne supprimée ou sans tâche", () => {
  it("campagne supprimée après son passage (ligne retirée par la tâche) : message « introuvable » qui la nomme", async () => {
    const { mediaA } = await setup();
    const id = await campaignOf(bench().ctx.a, mediaA, [bench().ids.screen1]);
    const [event] = await eventsOf(id);
    expect(await campaignEventId(db(), id)).toBe(event!.xiboEventId);
    await deleteCampaign(bench().ctx.a, id, { data });
    await runAll();
    expect(await db().select().from(campaigns).where(eq(campaigns.id, id))).toHaveLength(0);
    expect(bench().mock.state.events.has(event!.xiboEventId)).toBe(false);
    // Des tâches de la campagne restent en base : l'aide ne s'en sert pas sans la campagne.
    expect((await campaignJobs(id)).length).toBeGreaterThan(0);
    expect(await failure(campaignEventId(db(), id))).toBe(`Campagne ${id} introuvable : aucune ligne dans la table campaigns`);
  });

  it("aucune tâche du client (payload sans campaignId, tâche d'un autre client) : « aucune tâche sync_campaign »", async () => {
    const { mediaA } = await setup();
    const id = await campaignOf(bench().ctx.a, mediaA, [bench().ids.screen1]);
    const [job] = await campaignJobs(id);
    // La tâche du client perd son campaignId ; une tâche de B garde le campaignId.
    await db().update(jobs).set({ payload: {} }).where(eq(jobs.id, job!.id));
    await insertJob({ clientId: bench().ids.B, type: "sync_campaign", payload: { campaignId: id }, status: "succeeded", attempts: 1 });
    expect(await failure(campaignEventId(db(), id))).toBe(
      `Campagne ${id} pas à l'écran après les tâches (passage enregistré) : aucune tâche sync_campaign`,
    );
  });

  it("tâches plus récentes du client sans campaignId, ou pour une autre campagne, ou d'un autre type : ignorées", async () => {
    const { mediaA } = await setup();
    const id = await campaignOf(bench().ctx.a, mediaA, [bench().ids.screen1]);
    const [job] = await campaignJobs(id);
    const later = (n: number) => new Date(job!.createdAt.getTime() + n * 60_000);
    const trap = { clientId: bench().ids.A, status: "failed" as const, attempts: 3, error: "Piège" };
    await insertJob({ ...trap, type: "sync_campaign", payload: {}, createdAt: later(1) });
    await insertJob({ ...trap, type: "sync_campaign", payload: { campaignId: `${id}-autre` }, createdAt: later(2) });
    await insertJob({ ...trap, type: "sync_campaign", payload: { campaign_id: id }, createdAt: later(3) });
    await insertJob({ ...trap, type: "sync_express", payload: { campaignId: id }, createdAt: later(4) });
    const [event] = await eventsOf(id);
    expect(await campaignEventId(db(), id)).toBe(event!.xiboEventId);
  });
});

describe("T185 QA : campaignEventId, vraies pannes et autre client", () => {
  it("Xibo simulé en panne chez le bon client, tâche réussie d'un autre client plus récente : échec avec la vraie erreur", async () => {
    const { mediaA } = await setup();
    failSchedule();
    const id = await campaignOf(bench().ctx.a, mediaA, [bench().ids.screen1]);
    const [job] = await campaignJobs(id);
    expect(job!.status).not.toBe("succeeded");
    expect(job!.error).toBeTruthy();
    expect(await eventsOf(id)).toHaveLength(0);
    await insertJob({
      clientId: bench().ids.B, type: "sync_campaign", payload: job!.payload, status: "succeeded", attempts: 1,
      createdAt: new Date(job!.createdAt.getTime() + 60_000),
    });
    const message = await failure(campaignEventId(db(), id));
    expect(message).toBe(
      `Campagne ${id} pas à l'écran après les tâches (aucun passage enregistré) : dernière tâche sync_campaign au statut « ${job!.status} » après ${job!.attempts} essai(s), erreur : ${job!.error}`,
    );
    expect(message).not.toMatch(/undefined|null/);
  });

  it("campagne du client B : sa tâche est lue, une tâche ratée de A plus récente avec son campaignId est ignorée", async () => {
    const { mediaB } = await setup();
    const id = await campaignOf(bench().ctx.b, mediaB, [bench().ids.screen2]);
    const [job] = await campaignJobs(id);
    expect(job).toMatchObject({ clientId: bench().ids.B, status: "succeeded" });
    await insertJob({
      clientId: bench().ids.A, type: "sync_campaign", payload: job!.payload, status: "failed", attempts: 3, error: "Piège de A",
      createdAt: new Date(job!.createdAt.getTime() + 60_000),
    });
    const [event] = await eventsOf(id);
    expect(await campaignEventId(db(), id)).toBe(event!.xiboEventId);
  });

  it("tâche du client réussie mais aucun passage enregistré : échec qui le dit (pas un undefined)", async () => {
    const { mediaA } = await setup();
    const id = await campaignOf(bench().ctx.a, mediaA, [bench().ids.screen1]);
    await db().delete(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, id));
    const [job] = await campaignJobs(id);
    expect(await failure(campaignEventId(db(), id))).toBe(
      `Campagne ${id} pas à l'écran après les tâches (aucun passage enregistré) : dernière tâche sync_campaign au statut « succeeded » après ${job!.attempts} essai(s), erreur : aucune`,
    );
  });

  it("passages de deux écrans : toujours le plus ancien, quel que soit l'ordre d'insertion, et il suit un changement de date", async () => {
    const { mediaA } = await setup();
    const id = await campaignOf(bench().ctx.a, mediaA, [bench().ids.screen1, bench().ids.screen3]);
    const events = await eventsOf(id);
    expect(events).toHaveLength(2);
    const base = bench().deps.now().getTime();
    // Le premier inséré devient le plus récent, le second le plus ancien.
    await db().update(campaignXiboEvents).set({ createdAt: new Date(base + HOUR) }).where(eq(campaignXiboEvents.id, events[0]!.id));
    await db().update(campaignXiboEvents).set({ createdAt: new Date(base - HOUR) }).where(eq(campaignXiboEvents.id, events[1]!.id));
    for (let i = 0; i < 5; i++) expect(await campaignEventId(db(), id)).toBe(events[1]!.xiboEventId);
    await db().update(campaignXiboEvents).set({ createdAt: new Date(base - 2 * HOUR) }).where(eq(campaignXiboEvents.id, events[0]!.id));
    for (let i = 0; i < 5; i++) expect(await campaignEventId(db(), id)).toBe(events[0]!.xiboEventId);
  });
});

describe("T185 QA : expressEventId, plusieurs diffusions du même client", () => {
  async function launch(mediaId: string, screenId: string) {
    const { broadcast } = await createExpressBroadcast(
      bench().ctx.a,
      { mediaId, screenIds: [screenId], endsAt: new Date(bench().deps.now().getTime() + 3 * HOUR) },
      { data, now: bench().deps.now() },
    );
    await runAll();
    return broadcast.id;
  }
  const expressJobs = (broadcastId: string) =>
    db()
      .select()
      .from(jobs)
      .where(and(eq(jobs.type, "sync_express"), sql`${jobs.payload} ->> 'broadcastId' = ${broadcastId}`))
      .orderBy(jobs.createdAt, jobs.id);
  const rowOf = async (id: string) => (await db().select().from(expressBroadcasts).where(eq(expressBroadcasts.id, id)))[0]!;

  it("deux diffusions lancées sur deux écrans : chacune rend son propre passage", async () => {
    const { mediaA } = await setup();
    const first = await launch(mediaA, bench().ids.screen1);
    const second = await launch(mediaA, bench().ids.screen3);
    const [e1, e2] = [await expressEventId(db(), first), await expressEventId(db(), second)];
    expect(e1).toBe((await rowOf(first)).xiboEventId);
    expect(e2).toBe((await rowOf(second)).xiboEventId);
    expect(e1).not.toBe(e2);
  });

  it("la seconde diffusion ratée ne prend pas la tâche réussie de la première, et la première reste lisible", async () => {
    const { mediaA } = await setup();
    const first = await launch(mediaA, bench().ids.screen1);
    failSchedule();
    const second = await launch(mediaA, bench().ids.screen3);
    const row = await rowOf(second);
    expect(row.xiboEventId).toBeNull();
    const last = (await expressJobs(second)).at(-1)!;
    expect(last.status).not.toBe("succeeded");
    // Tâche réussie de la première diffusion rendue plus récente : sans effet sur la seconde.
    const [okJob] = await expressJobs(first);
    await db().update(jobs).set({ createdAt: new Date(last.createdAt.getTime() + HOUR) }).where(eq(jobs.id, okJob!.id));
    const message = await failure(expressEventId(db(), second));
    expect(message).toBe(
      `Diffusion express ${second} sans passage après les tâches (diffusion « ${row.status} ») : dernière tâche sync_express au statut « ${last.status} » après ${last.attempts} essai(s), erreur : ${last.error}`,
    );
    expect(message).not.toMatch(/undefined|null/);
    expect(await expressEventId(db(), first)).toBe((await rowOf(first)).xiboEventId);
  });

  it("tâches plus récentes du client sans broadcastId, ou d'un autre type : ignorées dans le message", async () => {
    const { mediaA } = await setup();
    failSchedule();
    const id = await launch(mediaA, bench().ids.screen3);
    const last = (await expressJobs(id)).at(-1)!;
    const later = (n: number) => new Date(last.createdAt.getTime() + n * 60_000);
    const trap = { clientId: bench().ids.A, status: "succeeded" as const, attempts: 9 };
    await insertJob({ ...trap, type: "sync_express", payload: {}, createdAt: later(1) });
    await insertJob({ ...trap, type: "sync_express", payload: { broadcastId: `${id}-autre` }, createdAt: later(2) });
    await insertJob({ ...trap, type: "sync_campaign", payload: { broadcastId: id }, createdAt: later(3) });
    const message = await failure(expressEventId(db(), id));
    expect(message).toContain(`dernière tâche sync_express au statut « ${last.status} » après ${last.attempts} essai(s)`);
    expect(message).not.toContain("9 essai(s)");
  });

  it("tâche ratée d'un autre client, même broadcastId, plus récente : le message garde l'erreur du bon client", async () => {
    const { mediaA } = await setup();
    failSchedule();
    const id = await launch(mediaA, bench().ids.screen3);
    const last = (await expressJobs(id)).at(-1)!;
    await insertJob({
      clientId: bench().ids.B, type: "sync_express", payload: last.payload, status: "failed", attempts: 9, error: "Piège de B",
      createdAt: new Date(last.createdAt.getTime() + HOUR),
    });
    const message = await failure(expressEventId(db(), id));
    expect(message).toContain(`après ${last.attempts} essai(s), erreur : ${last.error}`);
    expect(message).not.toContain("Piège de B");
  });

  it("diffusion sans aucune tâche à elle : « aucune tâche sync_express » avec le statut de la diffusion", async () => {
    const { mediaA } = await setup();
    failSchedule();
    const id = await launch(mediaA, bench().ids.screen3);
    await db().update(jobs).set({ payload: {} }).where(and(eq(jobs.type, "sync_express"), sql`${jobs.payload} ->> 'broadcastId' = ${id}`));
    const row = await rowOf(id);
    expect(await failure(expressEventId(db(), id))).toBe(
      `Diffusion express ${id} sans passage après les tâches (diffusion « ${row.status} ») : aucune tâche sync_express`,
    );
  });

  it("même createdAt pour deux tâches de la diffusion : le plus grand identifiant compte", async () => {
    const { mediaA } = await setup();
    failSchedule();
    const id = await launch(mediaA, bench().ids.screen3);
    const last = (await expressJobs(id)).at(-1)!;
    const at = new Date(last.createdAt.getTime() + 60_000);
    const common = { clientId: bench().ids.A, type: "sync_express" as const, payload: last.payload, createdAt: at };
    await insertJob({ ...common, id: "t185qa-x-b", status: "failed", attempts: 7, error: "Panne B" });
    await insertJob({ ...common, id: "t185qa-x-a", status: "failed", attempts: 6, error: "Panne A" });
    for (let i = 0; i < 3; i++) {
      const message = await failure(expressEventId(db(), id));
      expect(message).toContain("après 7 essai(s), erreur : Panne B");
    }
  });
});
