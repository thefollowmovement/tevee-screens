// T174 : les cinq dernières marques d'une tâche (`saveAiring` d'une campagne,
// `noteEventMaybe` / `forgetEventMaybe` d'une diffusion express,
// `recordWaitStart` de l'attente de conversion, `rememberCreatedLayout` du
// contenu plein écran) ne sont écrites que si ce worker détient encore le bail
// (`run.writePayloadKey`, T125). Pour chacune : bail repris par un autre worker
// juste avant l'écriture (`run_after` changé en base) → payload inchangé, une
// ligne de journal, aucun appel Xibo qui dépend de la marque ensuite ; bail
// détenu → écrite comme avant ; après un renouvellement réussi → écrite.
// Les deux fusions JSON gardent deux ajouts de suite. L'attente sur place de
// la publication s'arrête si le bail est perdu (pas de capture).
// Vrai worker, Xibo simulé, aucune date fixe (dates relatives au banc).
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import type { RecordedRequest } from "../../mock-xibo/server";
import { createDataAccess, EXPRESS_EVENT_MAYBE_KEY, type DataAccess } from "@/server/auth";
import { AIRING_KEY } from "@/server/campaigns/airing";
import { addDays, parisDayOf } from "@/server/campaigns/calendar";
import { createCampaign } from "@/server/campaigns/service";
import { campaigns, campaignXiboEvents, expressBroadcasts, jobs, media, screens } from "@/server/db/schema";
import { createExpressBroadcast } from "@/server/express/service";
import { assignScreen } from "@/server/screens/assignment";
import { createdLayoutIds, CREATED_LAYOUTS_KEY, rememberCreatedLayout } from "./jobs/fullscreen-content";
import { JOB_HANDLERS } from "./jobs/handlers";
import { conversionWaitActive, MEDIA_CONVERSION_KEY, startConversionWait } from "./jobs/media-ready";
import { createPublishHandler, PUBLISH_WAIT_KEY } from "./jobs/publish";
import { runNextJob, type JobHandler, type JobRun, type JobWriteDb } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const HOUR = 3_600_000;

let b: Bench;
let data: DataAccess;
beforeEach(async () => {
  b = await createBench({ publishPollMs: 10, publishRecheckMs: 10, offlineAfterMinutes: 7 * 24 * 60 });
  data = createDataAccess(b.handle.db);
  await b.handle.db.update(screens).set({ clientId: null });
  await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", { data, storageDir: b.deps.config.storageDir });
  for (let i = 0; i < 40; i++) if (!(await runNextJob(b.deps, JOB_HANDLERS))) break;
  b.mock.control({ type: "displayOnline", displayId: 1 });
  b.logs.length = 0;
});
afterEach(() => b?.close());
afterAll(closeSharedDatabase);

const row = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const STOLEN = () => new Date(Date.now() + HOUR);

/** Image du client A, déjà dans Xibo ; `released: 0` : encore en conversion dans Xibo. */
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

async function expressJob(released = 1) {
  const img = await makeImage("promo", released);
  const now = b.deps.now();
  const { broadcast, job } = await createExpressBroadcast(
    b.ctx.a,
    { mediaId: img.id, screenIds: [b.ids.screen1], endsAt: new Date(now.getTime() + HOUR) },
    { data, now },
  );
  return { id: job.id, broadcastId: broadcast.id, xiboMediaId: img.xiboMediaId };
}

async function campaignJob(images = 1) {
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
      screenIds: [b.ids.screen1],
    },
    { data, now: b.deps.now() },
  );
  return { id: job.id, campaignId: campaign.id };
}

type Variant = "repris" | "détenu" | "renouvelé";
const VARIANTS: Variant[] = ["repris", "détenu", "renouvelé"];
type Target = { key: string; remove: boolean };

/**
 * Fait tourner la tâche `type` (file générale) avec le vrai handler ; juste
 * avant la première écriture de `target` par l'aide du runner, applique la
 * variante. Renvoie le payload en base juste avant (`before`) et juste après
 * (`after`, absent si l'écriture n'a pas abouti) cette écriture, et le nombre
 * d'appels au Xibo simulé à ce moment (`calls`).
 */
async function runWith(type: "sync_express" | "sync_campaign", target: Target, variant: Variant) {
  const handler = JOB_HANDLERS[type]!;
  let reached = false;
  let before: Record<string, unknown> | undefined;
  let after: Record<string, unknown> | undefined;
  let calls = 0;
  const wrapped: JobHandler = {
    verifyUncertain: handler.verifyUncertain,
    run: (run) =>
      handler.run({
        ...run,
        async writePayloadKey(key: string, value: unknown, tx?: JobWriteDb) {
          const hit = !reached && key === target.key && (value === undefined) === target.remove;
          if (!hit) return run.writePayloadKey(key, value, tx);
          reached = true;
          before = (await row(run.job.id)).payload;
          calls = b.mock.requests().length;
          if (variant === "repris") {
            await b.handle.db.update(jobs).set({ runAfter: STOLEN() }).where(eq(jobs.id, run.job.id));
          } else if (variant === "renouvelé") {
            const was = (await row(run.job.id)).runAfter!.getTime();
            b.shift(5_000);
            expect(await run.extendLease()).toBe(true);
            expect((await row(run.job.id)).runAfter!.getTime()).toBeGreaterThan(was);
          }
          await run.writePayloadKey(key, value, tx);
          after = (await row(run.job.id)).payload;
        },
      } satisfies JobRun),
  };
  expect(await runNextJob(b.deps, { ...JOB_HANDLERS, [type]: wrapped }, { queue: "general" })).toBe(true);
  expect(reached).toBe(true);
  return { before: before!, after, calls };
}

/** Appels au Xibo simulé faits après le n-ième. */
const requestsAfter = (calls: number): RecordedRequest[] => b.mock.requests().slice(calls);
/** Écritures dans Xibo (tout sauf les lectures) faites après le n-ième appel. */
const writesAfter = (calls: number) => requestsAfter(calls).filter((r) => r.method !== "GET");

/** Bail repris : payload inchangé, tâche laissée à l'autre worker, une seule ligne de journal. */
async function expectUntouched(id: string, payloadBefore: Record<string, unknown>, key: string) {
  const job = await row(id);
  expect(job.payload).toEqual(payloadBefore);
  expect(job.status).toBe("running");
  const lines = b.logs.map((l) => l.message).filter((m) => m.startsWith(`Tâche ${id}`));
  expect(lines).toEqual([`Tâche ${id}\u00a0: reprise par un autre worker, marque « ${key} » non écrite.`]);
  expect(b.logs.some((l) => l.message.includes("en erreur"))).toBe(false);
}

describe("saveAiring (campagne : horaire noté avant l'écriture de l'événement)", () => {
  it.each(VARIANTS)("bail %s", async (variant) => {
    const { id, campaignId } = await campaignJob();
    const { before, after, calls } = await runWith("sync_campaign", { key: AIRING_KEY, remove: false }, variant);
    expect(before).not.toHaveProperty(AIRING_KEY);
    const events = () => b.handle.db.select().from(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, campaignId));
    if (variant === "repris") {
      await expectUntouched(id, before, AIRING_KEY);
      // Aucun événement écrit sans sa note, aucun ménage : seuls les écrans déjà touchés sont prévenus
      // (`finally` de la synchro ; collectNow ne dépend pas de la note).
      expect(writesAfter(calls).filter((r) => !/\/collectNow$/.test(r.path))).toEqual([]);
      expect(requestsAfter(calls).some((r) => r.path.startsWith("/api/schedule"))).toBe(false);
      expect(await events()).toEqual([]);
      return;
    }
    expect(after?.[AIRING_KEY]).toEqual([expect.objectContaining({ group: expect.any(Number) })]);
    const done = await row(id);
    expect(done.status).toBe("succeeded");
    expect(done.payload[AIRING_KEY]).toHaveLength(1);
    expect(await events()).toHaveLength(1);
  });
});

describe("noteEventMaybe (diffusion express : marque posée avant la création de l'événement)", () => {
  it.each(VARIANTS)("bail %s", async (variant) => {
    const { id, broadcastId } = await expressJob();
    const { before, after, calls } = await runWith("sync_express", { key: EXPRESS_EVENT_MAYBE_KEY, remove: false }, variant);
    expect(before).not.toHaveProperty(EXPRESS_EVENT_MAYBE_KEY);
    const [broadcast] = await b.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.id, broadcastId));
    if (variant === "repris") {
      await expectUntouched(id, before, EXPRESS_EVENT_MAYBE_KEY);
      // Pas de création d'événement (ni d'autre appel) après la marque non écrite.
      expect(requestsAfter(calls)).toEqual([]);
      expect(broadcast!.status).toBe("pending");
      expect(broadcast!.xiboEventId).toBeNull();
      return;
    }
    expect(after?.[EXPRESS_EVENT_MAYBE_KEY]).toBe(true);
    expect((await row(id)).status).toBe("succeeded");
    expect(broadcast!.status).toBe("active");
    expect(broadcast!.xiboEventId).not.toBeNull();
  });

  it("bail perdu au dernier essai permis : la diffusion n'est pas marquée « échouée »", async () => {
    const { id, broadcastId } = await expressJob();
    await b.handle.db.update(jobs).set({ attempts: b.deps.config.jobMaxAttempts - 1 }).where(eq(jobs.id, id));
    const { before, calls } = await runWith("sync_express", { key: EXPRESS_EVENT_MAYBE_KEY, remove: false }, "repris");
    await expectUntouched(id, before, EXPRESS_EVENT_MAYBE_KEY);
    expect(requestsAfter(calls)).toEqual([]);
    const [broadcast] = await b.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.id, broadcastId));
    expect(broadcast!.status).toBe("pending");
  });
});

describe("forgetEventMaybe (diffusion express : création refusée par Xibo, marque retirée)", () => {
  it.each(VARIANTS)("bail %s", async (variant) => {
    const { id, broadcastId } = await expressJob();
    b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 422, times: 1 });
    const { before, after, calls } = await runWith("sync_express", { key: EXPRESS_EVENT_MAYBE_KEY, remove: true }, variant);
    // La marque posée juste avant la demande refusée est encore là.
    expect(before[EXPRESS_EVENT_MAYBE_KEY]).toBe(true);
    const [broadcast] = await b.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.id, broadcastId));
    if (variant === "repris") {
      await expectUntouched(id, before, EXPRESS_EVENT_MAYBE_KEY);
      expect(requestsAfter(calls)).toEqual([]);
      // `JobLeaseLostError` remplace le refus, et n'est pas définitive : rien n'est marqué « échoué ».
      expect(broadcast!.status).toBe("pending");
      return;
    }
    expect(after).not.toHaveProperty(EXPRESS_EVENT_MAYBE_KEY);
    const done = await row(id);
    expect(done.payload).not.toHaveProperty(EXPRESS_EVENT_MAYBE_KEY);
    // Refus de Xibo : échec définitif, comme avant.
    expect(done.status).toBe("failed");
    expect(broadcast!.status).toBe("failed");
  });
});

describe("recordWaitStart (diffusion express : visuel encore en conversion dans Xibo)", () => {
  it.each(VARIANTS)("bail %s", async (variant) => {
    const { id, xiboMediaId } = await expressJob(0);
    const { before, after, calls } = await runWith("sync_express", { key: MEDIA_CONVERSION_KEY, remove: false }, variant);
    expect(before).not.toHaveProperty(MEDIA_CONVERSION_KEY);
    if (variant === "repris") {
      await expectUntouched(id, before, MEDIA_CONVERSION_KEY);
      // Pas d'attente sans son début écrit, plus rien demandé à Xibo.
      expect(requestsAfter(calls)).toEqual([]);
      return;
    }
    expect(after?.[MEDIA_CONVERSION_KEY]).toEqual({ [String(xiboMediaId)]: expect.any(String) });
    const done = await row(id);
    expect(done.status).toBe("waiting");
    expect(done.payload[MEDIA_CONVERSION_KEY]).toEqual(after?.[MEDIA_CONVERSION_KEY]);
  });
});

describe("rememberCreatedLayout (contenu plein écran : layout noté avant son renommage)", () => {
  it.each(VARIANTS)("bail %s", async (variant) => {
    const { id } = await expressJob();
    const { before, after, calls } = await runWith("sync_express", { key: CREATED_LAYOUTS_KEY, remove: false }, variant);
    expect(before).not.toHaveProperty(CREATED_LAYOUTS_KEY);
    // Le layout vient d'être créé (dernier appel avant la marque).
    const created = b.mock.requests()[calls - 1]!;
    expect(created).toMatchObject({ method: "POST", path: "/api/layout/fullscreen" });
    if (variant === "repris") {
      await expectUntouched(id, before, CREATED_LAYOUTS_KEY);
      // Ni renommage, ni publication, ni événement après la marque non écrite.
      expect(requestsAfter(calls)).toEqual([]);
      return;
    }
    const layoutIds = after?.[CREATED_LAYOUTS_KEY];
    expect(layoutIds).toEqual([expect.any(Number)]);
    expect(b.mock.state.layouts.has((layoutIds as number[])[0]!)).toBe(true);
    expect((await row(id)).status).toBe("succeeded");
  });

  it("campagne de deux visuels : les deux layouts créés dans le même passage sont gardés", async () => {
    const { id } = await campaignJob(2);
    expect(await runNextJob(b.deps, JOB_HANDLERS, { queue: "general" })).toBe(true);
    const done = await row(id);
    expect(done.status).toBe("succeeded");
    const layoutIds = done.payload[CREATED_LAYOUTS_KEY] as number[];
    expect(layoutIds).toHaveLength(2);
    expect(new Set(layoutIds).size).toBe(2);
    for (const layoutId of layoutIds) expect(b.mock.state.layouts.has(layoutId)).toBe(true);
  });
});

/**
 * Vidéo du client A dont la version longue (déjà faite, prête) est dans Xibo :
 * la diffusion ou la campagne essaie d'abord la version longue (`withLoopFallback`).
 */
async function makeVideoWithLoop(name: string) {
  const s = b.mock.state;
  const ids: number[] = [];
  for (const suffix of ["", "-longue"]) {
    const xiboMediaId = nextId(s, "media");
    s.media.set(xiboMediaId, {
      mediaId: xiboMediaId,
      name: `tevee-media-video-${xiboMediaId}${suffix}`,
      mediaType: "video",
      storedAs: `${xiboMediaId}.mp4`,
      fileName: `${name}${suffix}.mp4`,
      fileSize: 12_000,
      duration: 2,
      retired: 0,
      folderId: 1,
      tags: null,
      contentType: "video/mp4",
      bytes: new Uint8Array([1]),
      released: 1,
    });
    ids.push(xiboMediaId);
  }
  const [m] = await b.handle.db
    .insert(media)
    .values({
      clientId: b.ids.A,
      name,
      type: "video",
      sizeBytes: 12_000,
      mimeType: "video/mp4",
      durationMs: 2000,
      xiboMediaId: ids[0]!,
      loopXiboMediaId: ids[1]!,
    })
    .returning();
  return { ...m!, original: ids[0]!, loop: ids[1]! };
}

describe("withLoopFallback : bail perdu à la note du layout du repli sur l'original", () => {
  const CASES = [
    {
      label: "diffusion express",
      type: "sync_express" as const,
      async make() {
        const video = await makeVideoWithLoop("promo");
        const now = b.deps.now();
        const { broadcast, job } = await createExpressBroadcast(
          b.ctx.a,
          { mediaId: video.id, screenIds: [b.ids.screen1], endsAt: new Date(now.getTime() + HOUR) },
          { data, now },
        );
        const state = async () =>
          (await b.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.id, broadcast.id)))[0]!;
        return { id: job.id, video, state };
      },
    },
    {
      label: "campagne",
      type: "sync_campaign" as const,
      async make() {
        const video = await makeVideoWithLoop("affiche");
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
            mediaIds: [video.id],
            screenIds: [b.ids.screen1],
          },
          { data, now: b.deps.now() },
        );
        const state = async () => (await b.handle.db.select().from(campaigns).where(eq(campaigns.id, campaign.id)))[0]!;
        return { id: job.id, video, state };
      },
    },
  ];

  it.each(CASES)("$label : la tâche s'arrête en silence (pas d'échec à tort, pas d'appel Xibo ensuite)", async ({ type, make }) => {
    const { id, video, state } = await make();
    const was = await state();
    // La version longue est refusée par Xibo à son ajout dans la playlist : repli sur l'original.
    b.mock.control({ type: "http", path: "/api/playlist/library/assign/*", method: "POST", status: 422, times: 1 });
    const { before, calls } = await runWith(type, { key: CREATED_LAYOUTS_KEY, remove: false }, "repris");
    // La version longue a bien été essayée puis refusée, et le layout du repli vient d'être créé.
    const assigns = b.mock.requests().slice(0, calls).filter((r) => r.path.startsWith("/api/playlist/library/assign/"));
    expect(assigns).toHaveLength(2);
    expect(b.logs.some((l) => l.message.includes(`version longue ${video.loop} non utilisable`))).toBe(true);
    expect(b.mock.requests()[calls - 1]).toMatchObject({ method: "POST", path: "/api/layout/fullscreen" });

    const job = await row(id);
    expect(job.payload).toEqual(before);
    expect(job.status).toBe("running");
    expect(requestsAfter(calls)).toEqual([]);
    expect(b.logs.map((l) => l.message)).toContain(
      `Tâche ${id}\u00a0: reprise par un autre worker, marque « ${CREATED_LAYOUTS_KEY} » non écrite.`,
    );
    expect(b.logs.some((l) => l.message.includes("en erreur"))).toBe(false);
    expect(b.logs.some((l) => l.message.includes("non remis en place"))).toBe(false);
    // Rien n'est marqué « échoué » par le worker qui n'a plus la tâche.
    expect(await state()).toEqual(was);
  });
});

describe("fusions JSON sous bail : deux ajouts de suite, rien de perdu, rien de changé en mémoire", () => {
  /** Tâche de publication fictive : `work` est exécuté par le vrai runner, bail détenu. */
  async function runCustom(payload: Record<string, unknown>, work: (run: JobRun) => Promise<void>) {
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
    let failure: unknown = null;
    const handler: JobHandler = {
      run: async (run) => {
        try {
          await work(run);
        } catch (error) {
          failure = error;
        }
        return { status: "succeeded" };
      },
    };
    expect(await runNextJob(b.deps, { ...JOB_HANDLERS, publish: handler })).toBe(true);
    if (failure) throw failure;
    return row(job!.id);
  }

  it("rememberCreatedLayout : liste déjà notée + deux ajouts de suite + deux ajouts lancés ensemble", async () => {
    const done = await runCustom({ [CREATED_LAYOUTS_KEY]: [7], other: "x" }, async (run) => {
      await rememberCreatedLayout(run, 11);
      await rememberCreatedLayout(run, 12);
      await Promise.all([rememberCreatedLayout(run, 13), rememberCreatedLayout(run, 14)]);
      // Ce que le reste du code lit en mémoire ne change pas (payload pris avec la tâche).
      expect([...createdLayoutIds(run)]).toEqual([7]);
      expect(run.job.payload[CREATED_LAYOUTS_KEY]).toEqual([7]);
    });
    expect(done.payload[CREATED_LAYOUTS_KEY]).toEqual([7, 11, 12, 13, 14]);
    expect(done.payload.other).toBe("x");
  });

  it("rememberCreatedLayout : valeur abîmée (pas un tableau) → remplacée, comme avant", async () => {
    const done = await runCustom({ [CREATED_LAYOUTS_KEY]: "abîmé" }, async (run) => {
      await rememberCreatedLayout(run, 21);
      await rememberCreatedLayout(run, 22);
    });
    expect(done.payload[CREATED_LAYOUTS_KEY]).toEqual([21, 22]);
  });

  it("recordWaitStart (startConversionWait) : deux médias de suite, attente déjà notée gardée", async () => {
    const old = new Date(Date.now() - 60_000).toISOString();
    const done = await runCustom({ [MEDIA_CONVERSION_KEY]: { "3": old } }, async (run) => {
      await startConversionWait(run, 4);
      await startConversionWait(run, 5);
      // Mémoire inchangée : seule l'attente notée à la prise de la tâche y est vue.
      expect(conversionWaitActive(run, 3)).toBe(true);
      expect(conversionWaitActive(run, 4)).toBe(false);
      expect(run.job.payload[MEDIA_CONVERSION_KEY]).toEqual({ "3": old });
    });
    const waits = done.payload[MEDIA_CONVERSION_KEY] as Record<string, string>;
    expect(Object.keys(waits).sort()).toEqual(["3", "4", "5"]);
    expect(waits["3"]).toBe(old);
    expect(Number.isNaN(new Date(waits["4"]!).getTime())).toBe(false);
  });

  it("recordWaitStart : valeur abîmée (tableau) → remplacée par un objet, comme avant", async () => {
    const done = await runCustom({ [MEDIA_CONVERSION_KEY]: [1, 2] }, async (run) => {
      await startConversionWait(run, 8);
    });
    expect(Object.keys(done.payload[MEDIA_CONVERSION_KEY] as object)).toEqual(["8"]);
  });

  it("bail perdu entre deux ajouts : le second n'est pas écrit, le premier reste", async () => {
    let id = "";
    let lost: unknown = null;
    await runCustom({}, async (run) => {
      id = run.job.id;
      await rememberCreatedLayout(run, 31);
      await b.handle.db.update(jobs).set({ runAfter: STOLEN() }).where(eq(jobs.id, run.job.id));
      try {
        await rememberCreatedLayout(run, 32);
      } catch (error) {
        lost = error;
      }
      expect((await row(run.job.id)).payload[CREATED_LAYOUTS_KEY]).toEqual([31]);
    });
    expect((lost as Error | null)?.name).toBe("JobLeaseLostError");
    expect((await row(id)).payload[CREATED_LAYOUTS_KEY]).toEqual([31]);
    expect((await row(id)).status).toBe("running");
  });
});

describe("publication : bail perdu pendant l'attente sur place de l'écran", () => {
  /**
   * Publication réelle ; l'écran télécharge encore (état figé). `onSleep(n)` :
   * appelé à la n-ième pause de l'attente sur place (après l'attente écrite).
   */
  async function publishWith(onSleep: (n: number, run: JobRun) => Promise<void>) {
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
    b.mock.control({ type: "mediaInventoryStatus", displayId: 1, status: 2, hold: true });
    const handler = createPublishHandler();
    let sleeps = 0;
    let callsAtFirstSleep = -1;
    const wrapped: JobHandler = {
      run: (run) =>
        handler.run({
          ...run,
          deps: {
            ...run.deps,
            async sleep(ms: number) {
              if ((await row(run.job.id)).payload[PUBLISH_WAIT_KEY] !== undefined) {
                sleeps += 1;
                if (sleeps === 1) callsAtFirstSleep = b.mock.requests().length;
                await onSleep(sleeps, run);
              }
              return run.deps.sleep(ms);
            },
          },
        } satisfies JobRun),
    };
    expect(await runNextJob(b.deps, { ...JOB_HANDLERS, publish: wrapped })).toBe(true);
    expect(sleeps).toBeGreaterThan(0);
    return { id: job!.id, calls: callsAtFirstSleep };
  }
  const screenshots = (calls: number) => requestsAfter(calls).filter((r) => r.path.startsWith("/api/display/requestscreenshot"));
  /** Deuxième pause : l'écran a fini de télécharger (sans l'arrêt, la capture suivrait). */
  const downloaded = () => b.mock.control({ type: "mediaInventoryStatus", displayId: 1, status: 1 });

  it("bail repris : la tâche s'arrête au renouvellement manqué, aucune capture demandée", async () => {
    const { id, calls } = await publishWith(async (n, run) => {
      if (n === 1) await b.handle.db.update(jobs).set({ runAfter: STOLEN() }).where(eq(jobs.id, run.job.id));
      if (n === 2) downloaded();
    });
    expect(screenshots(calls)).toEqual([]);
    // Seule une lecture de l'écran a eu lieu après la reprise.
    expect(writesAfter(calls)).toEqual([]);
    const job = await row(id);
    expect(job.status).toBe("running");
    expect(job.payload[PUBLISH_WAIT_KEY]).toBeDefined();
    const lines = b.logs.map((l) => l.message).filter((m) => m.startsWith(`Tâche ${id}`));
    expect(lines).toEqual([`Tâche ${id}\u00a0: bail perdu (reprise par un autre worker).`]);
    expect(b.logs.some((l) => l.message.includes("en erreur"))).toBe(false);
  });

  it("bail détenu : le bail est renouvelé pendant l'attente, la capture est prise comme avant", async () => {
    const { id, calls } = await publishWith(async (n) => {
      if (n === 2) downloaded();
    });
    expect(screenshots(calls)).not.toEqual([]);
    expect((await row(id)).status).toBe("succeeded");
  });
});
