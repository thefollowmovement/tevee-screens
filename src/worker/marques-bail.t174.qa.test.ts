// T174 (QA) : cas limites des marques passées sous bail.
// - diffusion express : bail repris juste APRÈS la note (la création a lieu,
//   la note la signale au worker qui reprend : pas de doublon) ;
// - campagne sur deux écrans : bail perdu à la note du deuxième écran (un
//   seul événement écrit, aucun après) puis reprise sans doublon ;
// - campagne au dernier essai : bail perdu → ni échec, ni alerte ;
// - campagne de deux visuels : bail perdu juste après la création du 2e layout ;
// - `writeMergedPayloadKey` : valeurs abîmées, deux tâches en même temps,
//   tâche reprise plus tard par le même worker (aucune valeur d'un passage
//   précédent réutilisée), ajouts lancés ensemble avec un bail perdu ;
// - publication : bail perdu au 2e renouvellement de l'attente sur place.
// Partout : `JobLeaseLostError` n'ouvre aucune alerte et ne change pas le statut.
// Vrai worker, Xibo simulé, dates relatives au banc.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, EXPRESS_EVENT_MAYBE_KEY, type DataAccess } from "@/server/auth";
import { AIRING_KEY } from "@/server/campaigns/airing";
import { addDays, parisDayOf } from "@/server/campaigns/calendar";
import { createCampaign } from "@/server/campaigns/service";
import { alerts, campaigns, campaignXiboEvents, expressBroadcasts, jobs, media, screens } from "@/server/db/schema";
import { createExpressBroadcast } from "@/server/express/service";
import { assignScreen } from "@/server/screens/assignment";
import { CREATED_LAYOUTS_KEY, rememberCreatedLayout } from "./jobs/fullscreen-content";
import { JOB_HANDLERS } from "./jobs/handlers";
import { MEDIA_CONVERSION_KEY, startConversionWait } from "./jobs/media-ready";
import { createPublishHandler, PUBLISH_WAIT_KEY } from "./jobs/publish";
import { runNextJob, type JobHandler, type JobRun, type JobWriteDb } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const HOUR = 3_600_000;

let b: Bench;
let data: DataAccess;
beforeEach(async () => {
  b = await createBench({ publishPollMs: 10, publishRecheckMs: 10, publishInlineWaitMs: 5_000, offlineAfterMinutes: 7 * 24 * 60 });
  data = createDataAccess(b.handle.db);
  await b.handle.db.update(screens).set({ clientId: null });
  await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", { data, storageDir: b.deps.config.storageDir });
  await assignScreen(b.ctx.admin, b.ids.screen3, b.ids.A, "Caisse", { data, storageDir: b.deps.config.storageDir });
  for (let i = 0; i < 60; i++) if (!(await runNextJob(b.deps, JOB_HANDLERS))) break;
  b.mock.control({ type: "displayOnline", displayId: 1 });
  b.mock.control({ type: "displayOnline", displayId: 3 });
  b.logs.length = 0;
});
afterEach(() => b?.close());
afterAll(closeSharedDatabase);

const row = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const STOLEN = () => new Date(Date.now() + HOUR);
const steal = (id: string) => b.handle.db.update(jobs).set({ runAfter: STOLEN() }).where(eq(jobs.id, id));
/** Le bail de « l'autre worker » a expiré : la tâche peut être reprise par le banc. */
const expire = (id: string) => b.handle.db.update(jobs).set({ runAfter: new Date(Date.now() - 1_000) }).where(eq(jobs.id, id));
const openAlerts = async () => (await b.handle.db.select().from(alerts)).filter((a) => !a.resolved);
const writesAfter = (calls: number) => b.mock.requests().slice(calls).filter((r) => r.method !== "GET");
const schedulePosts = () => b.mock.requests().filter((r) => r.method === "POST" && r.path === "/api/schedule").length;
const groupOf = async (screenId: string) =>
  (await b.handle.db.select().from(screens).where(eq(screens.id, screenId)))[0]!.xiboDisplayGroupId!;

/** Bail perdu : rien d'écrit par ce worker, statut et essais intacts, aucune alerte, aucune ligne « en erreur ». */
async function expectLeftToOther(id: string, before: { payload: unknown; attempts: number }) {
  const job = await row(id);
  expect(job.payload).toEqual(before.payload);
  expect(job.status).toBe("running");
  expect(job.attempts).toBe(before.attempts);
  expect(job.error).toBeNull();
  expect(await openAlerts()).toEqual([]);
  expect(b.logs.some((l) => l.message.includes("en erreur"))).toBe(false);
}

async function makeImage(name: string, released = 1) {
  const s = b.mock.state;
  const xiboMediaId = nextId(s, "media");
  s.media.set(xiboMediaId, {
    mediaId: xiboMediaId,
    name: `tevee-media-image-${xiboMediaId}`,
    mediaType: "image",
    storedAs: `${xiboMediaId}.jpg`,
    fileName: name,
    fileSize: 10,
    duration: 10,
    retired: 0,
    folderId: 1,
    tags: null,
    contentType: "image/jpeg",
    bytes: new Uint8Array([1]),
    released,
  });
  const [m] = await b.handle.db
    .insert(media)
    .values({ clientId: b.ids.A, name, type: "image", sizeBytes: 10, mimeType: "image/jpeg", xiboMediaId })
    .returning();
  return { ...m!, xiboMediaId };
}

async function expressJob() {
  const img = await makeImage("promo");
  const now = b.deps.now();
  const { broadcast, job } = await createExpressBroadcast(
    b.ctx.a,
    { mediaId: img.id, screenIds: [b.ids.screen1], endsAt: new Date(now.getTime() + HOUR) },
    { data, now },
  );
  return { id: job.id, broadcastId: broadcast.id };
}

async function campaignJob(images: number, screenIds: string[]) {
  const list = [];
  for (let i = 0; i < images; i++) list.push(await makeImage(`affiche-${i}`));
  const today = parisDayOf(b.deps.now());
  const { campaign, job } = await createCampaign(
    b.ctx.a,
    {
      name: "Promo",
      frequency: "daily",
      allDay: true,
      startTime: null,
      endTime: null,
      startDate: today,
      endDate: addDays(today, 30),
      mode: "replace",
      mediaIds: list.map((m) => m.id),
      screenIds,
    },
    { data, now: b.deps.now() },
  );
  return { id: job.id, campaignId: campaign.id };
}

type Hook = {
  /** L'écriture visée (clé, valeur) ; la première qui répond oui déclenche `when`. */
  match: (key: string, value: unknown) => boolean;
  /** `before` : bail repris juste avant l'écriture ; `after` : juste après qu'elle a réussi. */
  when: "before" | "after";
};

/**
 * Fait tourner la tâche `type` (file générale, vrai handler). À l'écriture
 * visée, vole le bail (avant ou après l'écriture). Renvoie l'état en base et
 * le nombre d'appels Xibo juste avant cette écriture.
 */
async function runWith(type: "sync_express" | "sync_campaign", hook: Hook) {
  const handler = JOB_HANDLERS[type]!;
  let reached = false;
  let before: { payload: Record<string, unknown>; attempts: number } | undefined;
  let calls = 0;
  const wrapped: JobHandler = {
    verifyUncertain: handler.verifyUncertain,
    run: (run) =>
      handler.run({
        ...run,
        async writePayloadKey(key: string, value: unknown, tx?: JobWriteDb) {
          if (reached || !hook.match(key, value)) return run.writePayloadKey(key, value, tx);
          reached = true;
          calls = b.mock.requests().length;
          if (hook.when === "before") {
            const r = await row(run.job.id);
            before = { payload: r.payload, attempts: r.attempts };
            await steal(run.job.id);
            return run.writePayloadKey(key, value, tx);
          }
          await run.writePayloadKey(key, value, tx);
          const r = await row(run.job.id);
          before = { payload: r.payload, attempts: r.attempts };
          await steal(run.job.id);
        },
      } satisfies JobRun),
  };
  expect(await runNextJob(b.deps, { ...JOB_HANDLERS, [type]: wrapped }, { queue: "general" })).toBe(true);
  expect(reached).toBe(true);
  return { before: before!, calls };
}

describe("diffusion express : bail repris juste après la note (avant la création)", () => {
  it("la création a lieu une fois, la note la signale ; la reprise ne crée pas de doublon", async () => {
    const { id, broadcastId } = await expressJob();
    const eventsBefore = new Set(b.mock.state.events.keys());
    const postsBefore = schedulePosts();
    const { before } = await runWith("sync_express", { match: (k, v) => k === EXPRESS_EVENT_MAYBE_KEY && v === true, when: "after" });
    // Note écrite (bail encore détenu) : le worker qui reprend sait qu'un événement existe peut-être.
    expect(before.payload[EXPRESS_EVENT_MAYBE_KEY]).toBe(true);
    // Limite connue : aucune vérification du bail entre la note et la demande à Xibo.
    expect(schedulePosts() - postsBefore).toBe(1);
    await expectLeftToOther(id, before);
    const created = [...b.mock.state.events.keys()].filter((e) => !eventsBefore.has(e));
    expect(created).toHaveLength(1);

    // L'autre worker s'est arrêté : le banc reprend la tâche.
    await expire(id);
    b.logs.length = 0;
    expect(await runNextJob(b.deps, JOB_HANDLERS, { queue: "general" })).toBe(true);
    const done = await row(id);
    expect(done.status).toBe("succeeded");
    expect(schedulePosts() - postsBefore).toBe(1);
    expect([...b.mock.state.events.keys()].filter((e) => !eventsBefore.has(e))).toEqual(created);
    const [broadcast] = await b.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.id, broadcastId));
    expect(broadcast!.status).toBe("active");
    expect(broadcast!.xiboEventId).toBe(created[0]);
  });

  it("bail repris juste avant la note : aucun appel Xibo ensuite, ni alerte, ni essai compté", async () => {
    const { id, broadcastId } = await expressJob();
    const { before, calls } = await runWith("sync_express", { match: (k, v) => k === EXPRESS_EVENT_MAYBE_KEY && v === true, when: "before" });
    expect(b.mock.requests().slice(calls)).toEqual([]);
    await expectLeftToOther(id, before);
    const [broadcast] = await b.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.id, broadcastId));
    expect(broadcast!.status).toBe("pending");
  });
});

describe("campagne sur deux écrans : bail perdu à la note du deuxième écran", () => {
  it("un seul événement écrit, aucun après la note perdue, puis reprise sans doublon", async () => {
    const { id, campaignId } = await campaignJob(1, [b.ids.screen1, b.ids.screen3]);
    const g1 = await groupOf(b.ids.screen1);
    const g3 = await groupOf(b.ids.screen3);
    const postsBefore = schedulePosts();
    const { before, calls } = await runWith("sync_campaign", {
      match: (k, v) => k === AIRING_KEY && Array.isArray(v) && v.length === 2,
      when: "before",
    });
    // Le premier écran est noté et son événement écrit ; le second n'est pas noté.
    const airing = before.payload[AIRING_KEY] as { group: number }[];
    expect(airing.map((a) => a.group)).toHaveLength(1);
    expect(schedulePosts() - postsBefore).toBe(1);
    await expectLeftToOther(id, before);
    // Après la note perdue : seulement le signal aux écrans (`finally`), aucune écriture d'événement.
    const after = writesAfter(calls);
    expect(after.filter((r) => !/\/collectNow$/.test(r.path))).toEqual([]);
    expect(b.mock.requests().slice(calls).some((r) => r.path.startsWith("/api/schedule"))).toBe(false);
    const recorded = await b.handle.db.select().from(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, campaignId));
    expect(recorded.map((e) => e.displayGroupId)).toEqual([airing[0]!.group]);
    const [camp] = await b.handle.db.select().from(campaigns).where(eq(campaigns.id, campaignId));
    expect(camp!.status).toBe("active");

    // Reprise : les deux écrans ont chacun un seul événement de la campagne.
    await expire(id);
    b.logs.length = 0;
    expect(await runNextJob(b.deps, JOB_HANDLERS, { queue: "general" })).toBe(true);
    const done = await row(id);
    expect(done.status).toBe("succeeded");
    expect((done.payload[AIRING_KEY] as { group: number }[]).map((a) => a.group).sort()).toEqual([g1, g3].sort());
    const final = await b.handle.db.select().from(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, campaignId));
    expect(final.map((e) => e.displayGroupId).sort()).toEqual([g1, g3].sort());
    const [c2] = await b.handle.db.select().from(campaigns).where(eq(campaigns.id, campaignId));
    const inXibo = [...b.mock.state.events.values()].filter((e) => e.campaignId === c2!.xiboCampaignId);
    expect(inXibo).toHaveLength(2);
    expect(inXibo.map((e) => e.displayGroupIds).sort()).toEqual([[g1], [g3]].sort());
    expect(await openAlerts()).toEqual([]);
  });

  it("au dernier essai permis : ni échec définitif, ni alerte, campagne toujours active", async () => {
    const { id, campaignId } = await campaignJob(1, [b.ids.screen1]);
    await b.handle.db.update(jobs).set({ attempts: b.deps.config.jobMaxAttempts - 1 }).where(eq(jobs.id, id));
    const { before, calls } = await runWith("sync_campaign", { match: (k) => k === AIRING_KEY, when: "before" });
    await expectLeftToOther(id, before);
    expect(b.mock.requests().slice(calls).some((r) => r.path.startsWith("/api/schedule"))).toBe(false);
    const [camp] = await b.handle.db.select().from(campaigns).where(eq(campaigns.id, campaignId));
    expect(camp!.status).toBe("active");
  });
});

describe("plein écran : bail perdu juste après la création du 2e layout d'une campagne", () => {
  it("le 1er layout reste noté, le 2e n'est ni renommé ni publié, rien d'autre n'est demandé", async () => {
    const { id } = await campaignJob(2, [b.ids.screen1]);
    const { before, calls } = await runWith("sync_campaign", {
      match: (k, v) => k === CREATED_LAYOUTS_KEY && Array.isArray(v) && v.length === 2,
      when: "before",
    });
    const noted = before.payload[CREATED_LAYOUTS_KEY] as number[];
    expect(noted).toHaveLength(1);
    // Dernier appel avant la marque : la création du 2e layout.
    const creation = b.mock.requests()[calls - 1]!;
    expect(creation).toMatchObject({ method: "POST", path: "/api/layout/fullscreen" });
    expect(b.mock.requests().slice(calls)).toEqual([]);
    await expectLeftToOther(id, before);

    // Reprise : la campagne aboutit avec deux layouts distincts.
    await expire(id);
    expect(await runNextJob(b.deps, JOB_HANDLERS, { queue: "general" })).toBe(true);
    const done = await row(id);
    expect(done.status).toBe("succeeded");
    const ids = done.payload[CREATED_LAYOUTS_KEY] as number[];
    expect(ids.slice(0, 1)).toEqual(noted);
    expect(new Set(ids).size).toBe(ids.length);
    expect(await openAlerts()).toEqual([]);
  });
});

describe("writeMergedPayloadKey : valeurs abîmées, tâches parallèles, reprise", () => {
  async function insertJob(payload: Record<string, unknown>) {
    const [job] = await b.handle.db
      .insert(jobs)
      .values({
        clientId: b.ids.A,
        type: "publish",
        payload: { screenId: b.ids.screen1, ...payload },
        createdByRole: "client",
        requestedByUserId: b.ids.userA,
      })
      .returning();
    return job!.id;
  }
  /** Un passage du vrai runner ; `work` reçoit le run ; ses erreurs sont rendues (pas levées). */
  async function pass(work: (run: JobRun) => Promise<void>, outcome: "succeeded" | "requeue" = "succeeded") {
    let failure: unknown = null;
    const handler: JobHandler = {
      // Tâche reprise après un bail expiré : résultat « incertain », rien à vérifier ici.
      verifyUncertain: async () => "retry",
      run: async (run) => {
        try {
          await work(run);
        } catch (error) {
          failure = error;
        }
        return outcome === "succeeded" ? { status: "succeeded" } : { status: "requeue", message: "encore" };
      },
    };
    expect(await runNextJob(b.deps, { ...JOB_HANDLERS, publish: handler })).toBe(true);
    return failure;
  }

  it.each([null, 42, { a: 1 }, "x", true])("layouts créés abîmés (%j) → remplacés par une liste", async (bad) => {
    const id = await insertJob({ [CREATED_LAYOUTS_KEY]: bad, other: 1 });
    expect(await pass((run) => rememberCreatedLayout(run, 5))).toBeNull();
    const done = await row(id);
    expect(done.payload[CREATED_LAYOUTS_KEY]).toEqual([5]);
    expect(done.payload.other).toBe(1);
  });

  it.each([null, "x", 7, [["9", "t"]]])("attentes de conversion abîmées (%j) → remplacées par un objet", async (bad) => {
    const id = await insertJob({ [MEDIA_CONVERSION_KEY]: bad });
    expect(await pass((run) => startConversionWait(run, 9))).toBeNull();
    const waits = (await row(id)).payload[MEDIA_CONVERSION_KEY] as Record<string, string>;
    expect(Object.keys(waits)).toEqual(["9"]);
    expect(Number.isNaN(new Date(waits["9"]!).getTime())).toBe(false);
  });

  it("deux tâches en même temps, ajouts entremêlés : chacune ne garde que les siens", async () => {
    const first = await insertJob({ [CREATED_LAYOUTS_KEY]: [100] });
    // Une seule publication active par écran : la seconde vise l'autre écran du client.
    const second = await insertJob({ screenId: b.ids.screen3, [CREATED_LAYOUTS_KEY]: [200] });
    let arrived = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const handler: JobHandler = {
      run: async (run) => {
        const base = (run.job.payload[CREATED_LAYOUTS_KEY] as number[])[0]!;
        arrived += 1;
        if (arrived === 2) release();
        await gate;
        for (let i = 1; i <= 3; i++) {
          await rememberCreatedLayout(run, base + i);
          await new Promise((r) => setTimeout(r, 1));
        }
        return { status: "succeeded" };
      },
    };
    const handlers = { ...JOB_HANDLERS, publish: handler };
    expect(await Promise.all([runNextJob(b.deps, handlers), runNextJob(b.deps, handlers)])).toEqual([true, true]);
    expect((await row(first)).payload[CREATED_LAYOUTS_KEY]).toEqual([100, 101, 102, 103]);
    expect((await row(second)).payload[CREATED_LAYOUTS_KEY]).toEqual([200, 201, 202, 203]);
  });

  it("tâche reprise plus tard par le même worker : la valeur non écrite d'avant n'est pas reprise", async () => {
    const id = await insertJob({});
    // Passage 1 : 31 écrit, bail volé, 32 non écrit (mais calculé).
    const lost = await pass(async (run) => {
      await rememberCreatedLayout(run, 31);
      await steal(run.job.id);
      await rememberCreatedLayout(run, 32);
    });
    expect((lost as Error | null)?.name).toBe("JobLeaseLostError");
    expect((await row(id)).payload[CREATED_LAYOUTS_KEY]).toEqual([31]);
    expect(await openAlerts()).toEqual([]);
    // Passage 2 (même processus, bail de l'autre expiré) : part de la base, pas de la mémoire.
    await expire(id);
    let seen: unknown;
    expect(
      await pass(async (run) => {
        seen = run.job.payload[CREATED_LAYOUTS_KEY];
        await rememberCreatedLayout(run, 33);
      }),
    ).toBeNull();
    expect(seen).toEqual([31]);
    expect((await row(id)).payload[CREATED_LAYOUTS_KEY]).toEqual([31, 33]);
  });

  it("deux passages réussis de suite (requeue) : rien de perdu d'un passage à l'autre", async () => {
    const id = await insertJob({});
    expect(
      await pass(async (run) => {
        await rememberCreatedLayout(run, 41);
        await startConversionWait(run, 1);
      }, "requeue"),
    ).toBeNull();
    expect((await row(id)).status).toBe("pending");
    expect(
      await pass(async (run) => {
        await rememberCreatedLayout(run, 42);
        await startConversionWait(run, 2);
      }),
    ).toBeNull();
    const done = await row(id);
    expect(done.payload[CREATED_LAYOUTS_KEY]).toEqual([41, 42]);
    expect(Object.keys(done.payload[MEDIA_CONVERSION_KEY] as object).sort()).toEqual(["1", "2"]);
  });

  it("deux ajouts lancés ensemble, bail perdu avant : aucun écrit, les deux en `JobLeaseLostError`", async () => {
    const id = await insertJob({ [CREATED_LAYOUTS_KEY]: [1] });
    const results: PromiseSettledResult<void>[] = [];
    expect(
      await pass(async (run) => {
        await steal(run.job.id);
        results.push(...(await Promise.allSettled([rememberCreatedLayout(run, 2), startConversionWait(run, 3)])));
      }),
    ).toBeNull();
    expect(results.map((r) => r.status)).toEqual(["rejected", "rejected"]);
    for (const r of results) expect(((r as PromiseRejectedResult).reason as Error).name).toBe("JobLeaseLostError");
    const job = await row(id);
    expect(job.payload[CREATED_LAYOUTS_KEY]).toEqual([1]);
    expect(job.payload).not.toHaveProperty(MEDIA_CONVERSION_KEY);
    expect(job.status).toBe("running");
  });
});

describe("publication : bail perdu au 2e renouvellement de l'attente sur place", () => {
  it("1er renouvellement fait, 2e manqué : arrêt, aucune capture, ni alerte, ni statut changé", async () => {
    const [job] = await b.handle.db
      .insert(jobs)
      .values({
        clientId: b.ids.A,
        type: "publish",
        payload: { screenId: b.ids.screen1 },
        createdByRole: "client",
        requestedByUserId: b.ids.userA,
      })
      .returning();
    const id = job!.id;
    b.mock.control({ type: "mediaInventoryStatus", displayId: 1, status: 2, hold: true });
    const handler = createPublishHandler();
    const leases: number[] = [];
    let sleeps = 0;
    let callsAtSteal = -1;
    const wrapped: JobHandler = {
      run: (run) =>
        handler.run({
          ...run,
          deps: {
            ...run.deps,
            async sleep(ms: number) {
              const r = await row(run.job.id);
              if (r.payload[PUBLISH_WAIT_KEY] !== undefined) {
                sleeps += 1;
                leases.push(r.runAfter!.getTime());
                if (sleeps === 2) {
                  callsAtSteal = b.mock.requests().length;
                  await steal(run.job.id);
                }
                // Sans l'arrêt, la 3e lecture verrait l'écran à jour et la capture suivrait.
                if (sleeps === 3) b.mock.control({ type: "mediaInventoryStatus", displayId: 1, status: 1 });
              }
              return run.deps.sleep(ms);
            },
          },
        } satisfies JobRun),
    };
    expect(await runNextJob(b.deps, { ...JOB_HANDLERS, publish: wrapped })).toBe(true);
    expect(sleeps).toBe(2);
    // Le premier renouvellement a bien eu lieu entre les deux pauses.
    expect(leases[1]!).toBeGreaterThan(leases[0]!);
    const after = b.mock.requests().slice(callsAtSteal);
    expect(after.filter((r) => r.path.startsWith("/api/display/requestscreenshot"))).toEqual([]);
    expect(after.filter((r) => r.method !== "GET")).toEqual([]);
    const done = await row(id);
    expect(done.status).toBe("running");
    expect(done.attempts).toBe(job!.attempts);
    expect(done.payload[PUBLISH_WAIT_KEY]).toBeDefined();
    expect(await openAlerts()).toEqual([]);
    const lines = b.logs.map((l) => l.message).filter((m) => m.startsWith(`Tâche ${id}`));
    expect(lines).toEqual([`Tâche ${id}\u00a0: bail perdu (reprise par un autre worker).`]);
    expect(b.logs.some((l) => l.message.includes("en erreur"))).toBe(false);
  });
});
