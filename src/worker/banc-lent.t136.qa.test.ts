// QA T136 : banc du worker et Xibo simulé lent, cas limites.
// - Délai du client Xibo : défaut 1 s quand l'option est absente (sans 2e
//   argument, objet vide, `undefined`), valeur donnée vraiment appliquée.
// - Aide `campaignEventId` : échec clair sans tâche, tâche en attente, tâche
//   ratée, tâche réussie sans passage ; lit la DERNIÈRE tâche (pas la
//   première) et jamais celle d'une autre campagne (même client ou autre client).
// - Banc à 10 s comme `arret-incomplet.t88.qa` : une réponse lente à chaque
//   position possible de la tâche de campagne, et des réponses lentes avant
//   chaque `runAll()` (préparation, campagne, express) : tout arrive du premier
//   essai (`attempts` compte les essais ratés : 0).
// - Garde du critère 2 : chaque banc de `arret-incomplet.t88.qa` a au moins 10 s.
import { readFileSync } from "node:fs";
import path from "node:path";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { createCampaign, pauseCampaign } from "@/server/campaigns/service";
import { campaignXiboEvents, expressBroadcasts, jobs, screens } from "@/server/db/schema";
import { createExpressBroadcast } from "@/server/express/service";
import { assignScreen } from "@/server/screens/assignment";
import { XiboError } from "@/server/xibo";
import { campaignEventId } from "@/test-utils/campaign-on-screen";
import { expressWorkerHelpers } from "@/test-utils/express-worker";
import { BENCH_XIBO_TIMEOUT_MS, closeSharedDatabase, createBench, type Bench } from "./test-utils";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
/** Plus long que le défaut du banc (1 s), bien plus court que 10 s. */
const SLOW_MS = 1300;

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

/** Message d'échec de l'aide (ou `undefined` si elle a réussi). */
const failure = (campaignId: string) =>
  campaignEventId(db(), campaignId).then(
    () => undefined,
    (e: unknown) => (e instanceof Error ? e.message : `pas une Error : ${String(e)}`),
  );

/** Banc à 10 s (comme t88) ; écrans 1 et 3 au client A, écran 2 au client B. */
async function setup(slowBeforePrepare = 0) {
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
  if (slowBeforePrepare) b.mock.control({ type: "http", path: "/api/*", delayMs: SLOW_MS, times: slowBeforePrepare });
  await runAll();
  return { A: await makeMedia(b.ids.A, "PromoA"), B: await makeMedia(b.ids.B, "PromoB") };
}

const day = (d: number) => new Date(bench().deps.now().getTime() + d * DAY).toISOString().slice(0, 10);
/** Crée une campagne (sans lancer les tâches). */
async function newCampaign(name: string, mediaId: string, key: "A" | "B" = "A") {
  const { campaign } = await createCampaign(
    key === "A" ? bench().ctx.a : bench().ctx.b,
    {
      name, frequency: "daily", allDay: true, startTime: null, endTime: null, startDate: day(-1), endDate: day(30),
      mode: "replace", mediaIds: [mediaId], screenIds: [key === "A" ? bench().ids.screen1 : bench().ids.screen2],
    },
    { data, now: bench().deps.now() },
  );
  return campaign.id;
}
const jobsOf = (campaignId: string) =>
  db()
    .select()
    .from(jobs)
    .where(and(eq(jobs.type, "sync_campaign"), sql`${jobs.payload} ->> 'campaignId' = ${campaignId}`))
    .orderBy(jobs.createdAt, jobs.id);
const eventRow = async (campaignId: string) =>
  (await db().select().from(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, campaignId)))[0];
/** Création de passage refusée par le Xibo simulé (toutes les demandes). */
const refuseSchedule = () => bench().mock.control({ type: "http", method: "POST", path: "/api/schedule", status: 500, times: 1_000_000 });
/** Copie d'une tâche avec un autre statut, datée `shiftMs` après l'originale. */
async function copyJob(job: typeof jobs.$inferSelect, status: "failed" | "succeeded", shiftMs: number, clientId = job.clientId) {
  await db().insert(jobs).values({
    clientId, type: "sync_campaign", payload: job.payload, status, attempts: 3,
    error: status === "failed" ? "Panne simulée QA" : null, createdAt: new Date(job.createdAt.getTime() + shiftMs),
  });
}

describe("QA T136 : délai du client Xibo du banc", () => {
  /** Durée d'un appel du client dont la réponse met `delayMs`. */
  async function call(delayMs: number) {
    bench().mock.control({ type: "http", path: "/api/display", delayMs, times: 1 });
    const started = Date.now();
    const result = await bench().xibo.listDisplays().then(
      () => "ok" as const,
      (e: unknown) => e,
    );
    return { result, elapsed: Date.now() - started };
  }

  it.each([
    ["sans 2e argument", () => createBench({ jobRetryBaseMs: 0 })],
    ["objet vide", () => createBench({ jobRetryBaseMs: 0 }, {})],
    ["seulement collectDelayMs", () => createBench({ jobRetryBaseMs: 0 }, { collectDelayMs: 0 })],
    ["xiboTimeoutMs: undefined", () => createBench({ jobRetryBaseMs: 0 }, { collectDelayMs: 0, xiboTimeoutMs: undefined })],
  ])("option absente (%s) : coupure à 1 s", async (_name, make) => {
    expect(BENCH_XIBO_TIMEOUT_MS).toBe(1000);
    b = await make();
    const { result, elapsed } = await call(SLOW_MS + 700);
    expect(result).toBeInstanceOf(XiboError);
    expect(elapsed).toBeGreaterThanOrEqual(950);
    expect(elapsed).toBeLessThan(SLOW_MS + 700);
  });

  it("valeur donnée appliquée : 2 s coupe une réponse à 3 s après 2 s, laisse passer une réponse à 1,3 s", async () => {
    b = await createBench({ jobRetryBaseMs: 0 }, { collectDelayMs: 0, xiboTimeoutMs: 2000 });
    const slow = await call(3000);
    expect(slow.result).toBeInstanceOf(XiboError);
    expect(slow.elapsed).toBeGreaterThanOrEqual(1950);
    expect(slow.elapsed).toBeLessThan(3000);
    const ok = await call(SLOW_MS);
    expect(ok.result).toBe("ok");
    expect(ok.elapsed).toBeGreaterThanOrEqual(SLOW_MS - 50);
  });

  it("10 s : une réponse à 2,5 s passe", async () => {
    b = await createBench({ jobRetryBaseMs: 0 }, { collectDelayMs: 0, xiboTimeoutMs: 10_000 });
    const { result, elapsed } = await call(2500);
    expect(result).toBe("ok");
    expect(elapsed).toBeGreaterThanOrEqual(2450);
  });
});

describe("QA T136 : aide campaignEventId, échecs clairs", () => {
  it("aucune tâche de campagne : le message le dit, avec l'identifiant de la campagne", async () => {
    const m = await setup();
    const id = await newCampaign("Midi", m.A);
    await db().delete(jobs).where(sql`${jobs.payload} ->> 'campaignId' = ${id}`);
    const message = await failure(id);
    expect(message).toContain(id);
    expect(message).toContain("aucune tâche sync_campaign");
    expect(message).toContain("aucun passage enregistré");
    expect(message).not.toMatch(/undefined|null/);
  });

  it("tâche encore en attente (tâches pas lancées) : statut « pending », 0 essai", async () => {
    const m = await setup();
    const id = await newCampaign("Midi", m.A);
    const message = await failure(id);
    expect(message).toMatch(/statut « pending » après 0 essai\(s\), erreur : aucune/);
    expect(message).toContain("aucun passage enregistré");
  });

  it("tâche ratée (Xibo refuse le passage) : statut « failed », 3 essais, erreur de la tâche", async () => {
    const m = await setup();
    const id = await newCampaign("Midi", m.A);
    refuseSchedule();
    await runAll();
    const [job] = await jobsOf(id);
    expect(job).toMatchObject({ status: "failed", attempts: 3 });
    const message = await failure(id);
    expect(message).toContain(`statut « failed » après 3 essai(s), erreur : ${job!.error}`);
    expect(job!.error).toBeTruthy();
    expect(message).toContain("aucun passage enregistré");
    expect(message).not.toMatch(/undefined|null/);
  });

  it("tâche réussie mais aucun passage enregistré : échec, statut « succeeded »", async () => {
    const m = await setup();
    const id = await newCampaign("Midi", m.A);
    await runAll();
    await db().delete(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, id));
    const message = await failure(id);
    expect(message).toContain("aucun passage enregistré");
    expect(message).toContain("statut « succeeded »");
  });

  it("passage enregistré mais dernière tâche ratée (pause refusée par Xibo) : échec, l'aide ne se contente pas du passage", async () => {
    const m = await setup();
    const id = await newCampaign("Midi", m.A);
    await runAll();
    const before = await campaignEventId(db(), id);
    bench().mock.control({ type: "http", method: "DELETE", path: "/api/schedule/*", status: 500, times: 1_000_000 });
    await pauseCampaign(bench().ctx.a, id, { data });
    await runAll();
    const all = await jobsOf(id);
    expect(all.map((j) => j.status)).toEqual(["succeeded", "failed"]);
    expect((await eventRow(id))?.xiboEventId).toBe(before);
    const message = await failure(id);
    expect(message).toContain("passage enregistré");
    expect(message).not.toContain("aucun passage");
    expect(message).toContain("statut « failed » après 3 essai(s)");
  });
});

describe("QA T136 : aide campaignEventId, quelle tâche elle lit", () => {
  it("lit la dernière tâche : une tâche ratée PLUS ANCIENNE ne compte pas", async () => {
    const m = await setup();
    const id = await newCampaign("Midi", m.A);
    await runAll();
    const [job] = await jobsOf(id);
    await copyJob(job!, "failed", -60_000);
    expect((await jobsOf(id)).map((j) => j.status)).toEqual(["failed", "succeeded"]);
    expect(await campaignEventId(db(), id)).toBe((await eventRow(id))!.xiboEventId);
  });

  it("lit la dernière tâche : une tâche ratée PLUS RÉCENTE fait échouer", async () => {
    const m = await setup();
    const id = await newCampaign("Midi", m.A);
    await runAll();
    const [job] = await jobsOf(id);
    await copyJob(job!, "failed", 60_000);
    expect(await failure(id)).toMatch(/statut « failed » après 3 essai\(s\), erreur : Panne simulée QA/);
  });

  it("deux campagnes du même client, la seconde ratée : la première reste lue comme à l'écran, la seconde échoue avec SON identifiant", async () => {
    const m = await setup();
    const ok = await newCampaign("Midi", m.A);
    await runAll();
    const bad = await newCampaign("Soir", m.A);
    refuseSchedule();
    await runAll();
    bench().mock.clearFaults();
    // La tâche ratée de « Soir » est la plus récente de toutes : elle ne doit pas être lue pour « Midi ».
    expect(await campaignEventId(db(), ok)).toBe((await eventRow(ok))!.xiboEventId);
    const message = await failure(bad);
    expect(message).toContain(bad);
    expect(message).not.toContain(ok);
    expect(message).toContain("statut « failed »");
  });

  it("la campagne ratée d'abord, l'autre réussie ensuite : la ratée échoue toujours, la réussie passe", async () => {
    const m = await setup();
    const bad = await newCampaign("Soir", m.A);
    refuseSchedule();
    await runAll();
    bench().mock.clearFaults();
    const ok = await newCampaign("Midi", m.A);
    await runAll();
    expect(await failure(bad)).toContain("statut « failed »");
    expect(await campaignEventId(db(), ok)).toBe((await eventRow(ok))!.xiboEventId);
  });

  it("tâche réussie sans passage, une AUTRE campagne a un passage : échec (le passage est lu par campagne)", async () => {
    const m = await setup();
    const other = await newCampaign("Midi", m.A);
    const id = await newCampaign("Soir", m.A);
    await runAll();
    await db().delete(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, id));
    expect(await eventRow(other)).toBeDefined();
    expect(await failure(id)).toContain("aucun passage enregistré");
  });

  it("campagne ratée d'un autre client (B), plus récente : la campagne de A est lue comme à l'écran", async () => {
    const m = await setup();
    const mine = await newCampaign("Midi", m.A);
    await runAll();
    const theirs = await newCampaign("Comptoir", m.B, "B");
    refuseSchedule();
    await runAll();
    expect(await campaignEventId(db(), mine)).toBe((await eventRow(mine))!.xiboEventId);
    expect(await failure(theirs)).toContain("statut « failed »");
  });
});

describe("QA T136 : banc à 10 s, réponses lentes", () => {
  it("une réponse lente à chaque position de la tâche de campagne : la campagne arrive du premier essai", async () => {
    const m = await setup();
    let position = 0;
    let lastRequests = 0;
    for (; position < 60; position++) {
      bench().mock.clearFaults();
      const id = await newCampaign(`C${position}`, m.A);
      const before = bench().mock.requests().length;
      bench().mock.control({ type: "http", path: "/api/*", delayMs: SLOW_MS, times: 1, skip: position });
      const started = Date.now();
      await runAll();
      const elapsed = Date.now() - started;
      lastRequests = bench().mock.requests().length - before;
      const hit = elapsed >= SLOW_MS - 50;
      await campaignEventId(db(), id);
      const [job] = await jobsOf(id);
      expect(job, `position ${position}`).toMatchObject({ status: "succeeded", attempts: 0 });
      if (!hit) break;
    }
    // Toutes les requêtes d'une tâche de campagne ont été rendues lentes, une à une.
    expect(position).toBeGreaterThanOrEqual(10);
    expect(position).toBe(lastRequests);
  }, 120_000);

  it("réponses lentes avant chaque runAll (préparation des écrans, campagne, diffusion express) : tout arrive du premier essai", async () => {
    const m = await setup(3);
    const prepares = await db().select().from(jobs).where(eq(jobs.type, "prepare_screen"));
    expect(prepares.map((j) => [j.status, j.attempts])).toEqual(prepares.map(() => ["succeeded", 0]));

    const id = await newCampaign("Midi", m.A);
    bench().mock.control({ type: "http", path: "/api/*", delayMs: SLOW_MS, times: 4 });
    await runAll();
    const eventId = await campaignEventId(db(), id);
    expect(bench().mock.state.events.get(eventId)).toBeDefined();
    expect((await jobsOf(id)).map((j) => j.attempts)).toEqual([0]);

    const { broadcast } = await createExpressBroadcast(
      bench().ctx.a,
      { mediaId: m.A, screenIds: [bench().ids.screen3], endsAt: new Date(bench().deps.now().getTime() + 3 * HOUR) },
      { data, now: bench().deps.now() },
    );
    bench().mock.control({ type: "http", path: "/api/*", delayMs: SLOW_MS, times: 3 });
    await runAll();
    const [row] = await db().select().from(expressBroadcasts).where(eq(expressBroadcasts.id, broadcast.id));
    expect(row!.xiboEventId).toEqual(expect.any(Number));
    const [expressJob] = await db().select().from(jobs).where(and(eq(jobs.type, "sync_express"), sql`${jobs.payload} ->> 'broadcastId' = ${broadcast.id}`));
    expect(expressJob).toMatchObject({ status: "succeeded", attempts: 0 });
  }, 120_000);
});

describe("QA T136 : garde du critère 2", () => {
  it("chaque banc de arret-incomplet.t88.qa a un délai du client Xibo d'au moins 10 s", () => {
    const source = readFileSync(path.join(__dirname, "arret-incomplet.t88.qa.test.ts"), "utf8");
    const calls = source.match(/createBench\([^;]*\);/g) ?? [];
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      const value = /xiboTimeoutMs:\s*([\d_]+)/.exec(call)?.[1];
      expect(value, call).toBeDefined();
      expect(Number(value!.replaceAll("_", ""))).toBeGreaterThanOrEqual(10_000);
    }
    // L'aide de campagne passe par campaignEventId (plus de lecture directe qui donnerait `undefined`).
    expect(source).toContain("campaignEventId(db(), c.id)");
    expect(source).not.toContain("event!.xiboEventId");
  });
});
