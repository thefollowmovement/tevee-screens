// T185 : aides `campaignEventId` et `expressEventId` (src/test-utils/campaign-on-screen.ts).
// - La tâche `sync_campaign` lue est celle du client de la campagne : une tâche
//   d'un autre client qui porte le même `campaignId`, plus récente, est ignorée.
// - Campagne sur deux écrans (deux passages) : toujours le même passage rendu
//   (le plus ancien, puis le plus petit identifiant).
// - Campagne ou diffusion inconnue : message clair qui nomme l'identifiant.
// - Diffusion express sans passage (Xibo simulé refuse la création) : message
//   clair avec le statut, les essais et l'erreur de la dernière tâche, pas `undefined`.
import { and, asc, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { createCampaign } from "@/server/campaigns/service";
import { campaignXiboEvents, expressBroadcasts, jobs, screens } from "@/server/db/schema";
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

/** Message d'échec d'une promesse (ou `undefined` si elle a réussi). */
const failure = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: unknown) => (e instanceof Error ? e.message : `pas une Error : ${String(e)}`),
  );

/** Banc comme `arret-incomplet.t88.qa` ; écrans 1 et 3 au client A, écran 2 au client B. */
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
  return makeMedia(b.ids.A, "PromoA");
}

const day = (d: number) => new Date(bench().deps.now().getTime() + d * DAY).toISOString().slice(0, 10);
/** Campagne du client A sur `screenIds`, tâches lancées. */
async function campaignOf(mediaId: string, screenIds: string[]) {
  const { campaign } = await createCampaign(
    bench().ctx.a,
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
/** Tâche `sync_campaign` piégée du client B qui porte le `campaignId` de A, datée `shiftMs` après `job`. */
async function trapJob(job: typeof jobs.$inferSelect, status: "failed" | "succeeded", shiftMs: number) {
  await db().insert(jobs).values({
    clientId: bench().ids.B, type: "sync_campaign", payload: job.payload, status, attempts: 3,
    error: status === "failed" ? "Panne piégée du client B" : null, createdAt: new Date(job.createdAt.getTime() + shiftMs),
  });
}

describe("T185 : campaignEventId lit la tâche du client de la campagne", () => {
  it("tâche ratée d'un autre client, même campaignId, plus récente : ignorée, le passage de la campagne est rendu", async () => {
    const mediaId = await setup();
    const id = await campaignOf(mediaId, [bench().ids.screen1]);
    const [job] = await campaignJobs(id);
    expect(job).toMatchObject({ clientId: bench().ids.A, status: "succeeded" });
    await trapJob(job!, "failed", 60_000);
    const all = await campaignJobs(id);
    expect(all.map((j) => j.clientId).toSorted()).toEqual([bench().ids.A, bench().ids.B].toSorted());
    expect(new Set(all.map((j) => j.createdAt.getTime())).size).toBe(2);
    const [event] = await eventsOf(id);
    expect(await campaignEventId(db(), id)).toBe(event!.xiboEventId);
  });

  it("tâche réussie d'un autre client, plus récente, et tâche du client ratée : échec avec la tâche du client", async () => {
    const mediaId = await setup();
    const id = await campaignOf(mediaId, [bench().ids.screen1]);
    const [job] = await campaignJobs(id);
    await db().update(jobs).set({ status: "failed", attempts: 3, error: "Panne du client A" }).where(eq(jobs.id, job!.id));
    await trapJob(job!, "succeeded", 60_000);
    const message = await failure(campaignEventId(db(), id));
    expect(message).toContain(id);
    expect(message).toContain("statut « failed » après 3 essai(s), erreur : Panne du client A");
    expect(message).not.toContain("piégée");
  });
});

describe("T185 : campaignEventId, campagne sur plusieurs écrans", () => {
  // Chaque cas se joue dans les deux sens (passage attendu au plus grand puis au
  // plus petit numéro Xibo). La ligne attendue est modifiée EN DERNIER : Postgres
  // réécrit une ligne modifiée en fin de table, donc sans le tri de
  // `campaignEventId` elle ressortirait la seconde et le test échouerait.
  const sens = [
    { attendu: "le plus grand numéro Xibo", high: true },
    { attendu: "le plus petit numéro Xibo", high: false },
  ];
  async function twoEvents() {
    const mediaId = await setup();
    const id = await campaignOf(mediaId, [bench().ids.screen1, bench().ids.screen3]);
    const events = await eventsOf(id);
    expect(events).toHaveLength(2);
    const [low, high] = events.toSorted((x, y) => x.xiboEventId - y.xiboEventId);
    expect(low!.xiboEventId).toBeLessThan(high!.xiboEventId);
    return { id, low: low!, high: high! };
  }

  it.each(sens)("deux passages : le plus ancien est rendu, à chaque appel (attendu : $attendu)", async (cas) => {
    const { id, low, high } = await twoEvents();
    const [expected, other] = cas.high ? [high, low] : [low, high];
    const base = bench().deps.now().getTime();
    await db().update(campaignXiboEvents).set({ createdAt: new Date(base) }).where(eq(campaignXiboEvents.id, other.id));
    await db().update(campaignXiboEvents).set({ createdAt: new Date(base - 60_000) }).where(eq(campaignXiboEvents.id, expected.id));
    for (let i = 0; i < 5; i++) expect(await campaignEventId(db(), id)).toBe(expected.xiboEventId);
  });

  it.each(sens)(
    "deux passages créés au même instant : départagés par l'identifiant (le plus petit), à chaque appel (attendu : $attendu)",
    async (cas) => {
      const { id, low, high } = await twoEvents();
      const [expected, other] = cas.high ? [high, low] : [low, high];
      const at = new Date(bench().deps.now().getTime());
      await db().update(campaignXiboEvents).set({ id: "t185-evt-b", createdAt: at }).where(eq(campaignXiboEvents.id, other.id));
      await db().update(campaignXiboEvents).set({ id: "t185-evt-a", createdAt: at }).where(eq(campaignXiboEvents.id, expected.id));
      for (let i = 0; i < 5; i++) expect(await campaignEventId(db(), id)).toBe(expected.xiboEventId);
    },
  );
});

describe("T185 : objets inconnus", () => {
  it("campagne inconnue : message clair qui nomme l'identifiant", async () => {
    await setup();
    const message = await failure(campaignEventId(db(), "campagne-inconnue-t185"));
    expect(message).toBe("Campagne campagne-inconnue-t185 introuvable : aucune ligne dans la table campaigns");
  });

  it("diffusion express inconnue : message clair qui nomme l'identifiant", async () => {
    await setup();
    const message = await failure(expressEventId(db(), "diffusion-inconnue-t185"));
    expect(message).toBe("Diffusion express diffusion-inconnue-t185 introuvable : aucune ligne dans la table express_broadcasts");
  });
});

describe("T185 : expressEventId (aide `launch()` de arret-incomplet.t88.qa)", () => {
  async function launch(mediaId: string) {
    const { broadcast } = await createExpressBroadcast(
      bench().ctx.a,
      { mediaId, screenIds: [bench().ids.screen3], endsAt: new Date(bench().deps.now().getTime() + 3 * HOUR) },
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
      .orderBy(asc(jobs.createdAt), asc(jobs.id));

  it("diffusion lancée : rend le numéro Xibo de son passage", async () => {
    const mediaId = await setup();
    const id = await launch(mediaId);
    const [row] = await db().select().from(expressBroadcasts).where(eq(expressBroadcasts.id, id));
    expect(row!.xiboEventId).toEqual(expect.any(Number));
    expect(await expressEventId(db(), id)).toBe(row!.xiboEventId);
    expect(bench().mock.state.events.has(row!.xiboEventId!)).toBe(true);
  });

  it("Xibo simulé refuse la création : échec clair avec le statut, les essais et l'erreur de la dernière tâche", async () => {
    const mediaId = await setup();
    bench().mock.control({ type: "http", method: "POST", path: "/api/schedule", status: 500, times: 1_000_000 });
    const id = await launch(mediaId);
    const [row] = await db().select().from(expressBroadcasts).where(eq(expressBroadcasts.id, id));
    expect(row!.xiboEventId).toBeNull();
    const last = (await expressJobs(id)).at(-1);
    expect(last).toBeDefined();
    expect(last!.error).toBeTruthy();
    const message = await failure(expressEventId(db(), id));
    expect(message).toContain(id);
    expect(message).toContain(`diffusion « ${row!.status} »`);
    expect(message).toContain(`dernière tâche sync_express au statut « ${last!.status} » après ${last!.attempts} essai(s), erreur : ${last!.error}`);
    expect(message).not.toMatch(/undefined|null/);
  });

  it("tâche d'un autre client qui porte le même broadcastId, plus récente : ignorée dans le message", async () => {
    const mediaId = await setup();
    bench().mock.control({ type: "http", method: "POST", path: "/api/schedule", status: 500, times: 1_000_000 });
    const id = await launch(mediaId);
    const last = (await expressJobs(id)).at(-1)!;
    await db().insert(jobs).values({
      clientId: bench().ids.B, type: "sync_express", payload: last.payload, status: "succeeded", attempts: 0,
      createdAt: new Date(last.createdAt.getTime() + 60_000),
    });
    const message = await failure(expressEventId(db(), id));
    expect(message).toContain(`statut « ${last.status} » après ${last.attempts} essai(s)`);
    expect(message).not.toContain("statut « succeeded »");
  });
});
