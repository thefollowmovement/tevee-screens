// T184 : la règle T135 « une demande arrivée pendant le passage d'une tâche qui
// se met à attendre → revue tout de suite » vaut aussi pour les campagnes (toute
// attente) et pour les attentes de visuel des publications. Contre le Xibo
// simulé, avec le vrai worker ; les demandes passent par les vrais chemins de
// l'application (garde d'accès), faites PENDANT le passage : à la fin du handler
// (décision prise, résultat pas encore écrit) ou depuis une réponse de Xibo.
// Horloge du worker figée sur la vraie heure du moment (aucune date fixe, T38).
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { setClientActive } from "@/server/admin/management";
import { CAMPAIGN_SYNC_REQUESTS_KEY, createDataAccess, PUBLISH_REQUESTS_KEY, type DataAccess } from "@/server/auth";
import { addDays, parisDayOf } from "@/server/campaigns/calendar";
import { createCampaign, pauseCampaign, updateCampaign } from "@/server/campaigns/service";
import { CAMPAIGN_MESSAGES } from "@/server/campaigns/sync-messages";
import { campaignXiboEvents, jobs, media, screens } from "@/server/db/schema";
import { EXPRESS_MESSAGES } from "@/server/express/rules";
import { cancelExpressBroadcast, createExpressBroadcast } from "@/server/express/service";
import { mediaFilePath, xiboLoopMediaName, xiboMediaName } from "@/server/media/paths";
import { HAS_FFMPEG, TEST_FFMPEG } from "@/server/media/test-samples";
import { addScreenItem, requestPublish } from "@/server/publish";
import { PUBLISH_WAITING_MEDIA } from "@/server/publish/state";
import { assignScreen } from "@/server/screens/assignment";
import { JOB_HANDLERS } from "./jobs/handlers";
import { createPublishHandler, PUBLISH_OFFLINE } from "./jobs/publish";
import { runNextJob, type JobHandlers, type JobRun } from "./jobs/runner";
import type { VideoLoopLimits } from "./jobs/video-loop";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
let data: DataAccess;
/** Horloge du worker figée (null = heure du banc). */
let frozen: Date | null = null;
beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0 });
  data = createDataAccess(b.handle.db);
  frozen = null;
  const benchNow = b.deps.now;
  b.deps.now = () => frozen ?? benchNow();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await b?.close();
});
afterAll(closeSharedDatabase);

const MIN = 60_000;
const HOUR = 60 * MIN;

type ScreenRow = typeof screens.$inferSelect;
type MediaRow = typeof media.$inferSelect;

const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const recheck = () => b.deps.config.mediaConversionRecheckMs;

/** Heure du passage : maintenant (à la seconde), figée pour le worker. */
function freezeNow(): Date {
  const at = new Date(Math.floor(Date.now() / 1000) * 1000);
  frozen = at;
  return at;
}

async function runAll(handlers: JobHandlers = JOB_HANDLERS, maxRuns = 40) {
  for (let i = 0; i < maxRuns; i++) if (!(await runNextJob(b.deps, handlers))) return;
}

async function prepare(screenId: string, clientId: string, name: string): Promise<ScreenRow> {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
  const { job: j } = await assignScreen(b.ctx.admin, screenId, clientId, name, { data, storageDir: b.deps.config.storageDir });
  await runAll();
  expect((await job(j.id)).status).toBe("succeeded");
  return (await b.handle.db.select().from(screens).where(eq(screens.id, screenId)))[0]!;
}

/** Image du client déjà dans Xibo ; `released` 0 = encore en préparation dans Xibo, 1 = prête. */
async function makeImage(name: string, released: number, clientId = b.ids.A): Promise<MediaRow> {
  const s = b.mock.state;
  const xiboMediaId = nextId(s, "media");
  s.media.set(xiboMediaId, {
    mediaId: xiboMediaId,
    name: `tevee-media-${name}`,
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
    .values({ clientId, name, type: "image", sizeBytes: 10, mimeType: "image/jpeg", xiboMediaId })
    .returning();
  return m!;
}

/**
 * Handlers du worker : `during` est appelé une fois, à la fin du passage de la
 * tâche `jobId` (sa décision est prise, son résultat pas encore écrit), alors
 * qu'elle est « en cours ».
 */
function duringPassOf(jobId: string, during: (run: JobRun) => Promise<void>, base: JobHandlers = JOB_HANDLERS): JobHandlers {
  let done = false;
  const wrapped: JobHandlers = {};
  for (const type of Object.keys(base) as (keyof JobHandlers)[]) {
    const real = base[type]!;
    wrapped[type] = {
      ...real,
      run: async (run) => {
        const outcome = await real.run(run);
        if (!done && run.job.id === jobId) {
          done = true;
          expect((await job(jobId)).status).toBe("running");
          await during(run);
        }
        return outcome;
      },
    };
  }
  return wrapped;
}

/** Fait passer la seule tâche disponible (celle du test) une fois. */
async function passOnce(handlers: JobHandlers = JOB_HANDLERS) {
  expect(await runNextJob(b.deps, handlers)).toBe(true);
}

// ── Campagnes ──

describe("T184 — campagne dont un design est en préparation dans Xibo", () => {
  let vitrine: ScreenRow;
  let ready: MediaRow;
  let campaignId: string;
  let input: Parameters<typeof createCampaign>[1];

  beforeEach(async () => {
    vitrine = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    ready = await makeImage("pret.jpg", 1);
    const now = b.deps.now();
    const today = parisDayOf(now);
    input = {
      name: "Happy hour",
      frequency: "daily",
      allDay: true,
      startDate: today,
      endDate: addDays(today, 30),
      mode: "replace",
      mediaIds: [ready.id],
      screenIds: [vitrine.id],
    };
    const { campaign, job: j } = await createCampaign(b.ctx.a, input, { data, now });
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    campaignId = campaign.id;
    expect(await eventsInXibo()).not.toEqual([]);
  });

  /** Événements Xibo enregistrés pour la campagne, encore présents dans le Xibo simulé. */
  async function eventsInXibo(): Promise<number[]> {
    const rows = await b.handle.db.select().from(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, campaignId));
    return rows.map((r) => r.xiboEventId).filter((id) => b.mock.state.events.has(id));
  }
  const allCampaignEvents = () => [...b.mock.state.events.keys()];

  /** Modification qui ajoute un design encore en préparation : nouvelle tâche, horloge figée. */
  async function updateWithPreparingDesign() {
    const fresh = await makeImage("neuf.jpg", 0);
    const at = freezeNow();
    const mediaIds = [ready.id, fresh.id];
    const { job: j } = await updateCampaign(b.ctx.a, campaignId, { ...input, mediaIds }, { data, now: at });
    expect(j.payload[CAMPAIGN_SYNC_REQUESTS_KEY]).toBe(0);
    return { at, jobId: j.id, mediaIds };
  }

  it("pause arrivée pendant le passage qui se met à attendre : revue tout de suite, la pause est appliquée au passage suivant (sans avancer l'horloge)", async () => {
    const { at, jobId } = await updateWithPreparingDesign();
    const before = await eventsInXibo();
    expect(before).not.toEqual([]);
    await passOnce(duringPassOf(jobId, async () => void (await pauseCampaign(b.ctx.a, campaignId, { data }))));

    const waiting = await job(jobId);
    expect(waiting.status).toBe("waiting");
    expect(waiting.error).toBe(CAMPAIGN_MESSAGES.mediaPreparing);
    expect(waiting.attempts).toBe(0);
    // La pause a réutilisé la tâche en cours (compteur incrémenté), qui est revue tout de suite.
    expect(waiting.payload[CAMPAIGN_SYNC_REQUESTS_KEY]).toBe(1);
    expect(waiting.runAfter!.getTime()).toBeLessThanOrEqual(at.getTime());
    // Rien n'a encore été retiré pendant ce passage.
    expect(await eventsInXibo()).toEqual(before);

    await passOnce();
    const done = await job(jobId);
    expect(done.status).toBe("succeeded");
    expect(done.error).toBeNull();
    expect(before.filter((id) => allCampaignEvents().includes(id))).toEqual([]);
    expect(await eventsInXibo()).toEqual([]);
  });

  it("client désactivé pendant le passage (depuis une réponse de Xibo) : revue tout de suite, campagne retirée des écrans au passage suivant", async () => {
    const { at, jobId } = await updateWithPreparingDesign();
    const before = await eventsInXibo();
    const listMedia = b.deps.xibo.listMedia.bind(b.deps.xibo);
    let disabled = false;
    vi.spyOn(b.deps.xibo, "listMedia").mockImplementation(async (filter) => {
      const answer = await listMedia(filter);
      if (!disabled) {
        disabled = true;
        expect((await job(jobId)).status).toBe("running");
        await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: at });
      }
      return answer;
    });
    await passOnce();
    expect(disabled).toBe(true);
    const waiting = await job(jobId);
    expect(waiting.status).toBe("waiting");
    expect(waiting.error).toBe(CAMPAIGN_MESSAGES.mediaPreparing);
    expect(waiting.payload[CAMPAIGN_SYNC_REQUESTS_KEY]).toBe(1);
    expect(waiting.runAfter!.getTime()).toBeLessThanOrEqual(at.getTime());

    // Horloge toujours figée : la tâche (et les arrêts demandés avec la désactivation) passent.
    await runAll();
    expect((await job(jobId)).status).toBe("succeeded");
    expect(before.filter((id) => allCampaignEvents().includes(id))).toEqual([]);
  });

  it("sans demande pendant le passage : délai habituel (maintenant + 20 s), rien n'est revu avant", async () => {
    const { at, jobId } = await updateWithPreparingDesign();
    const before = await eventsInXibo();
    await passOnce(duringPassOf(jobId, async () => {}));
    const waiting = await job(jobId);
    expect(waiting.status).toBe("waiting");
    expect(recheck()).toBe(20_000);
    expect(waiting.runAfter!.getTime()).toBe(at.getTime() + recheck());
    // Horloge figée : la tâche n'est pas reprise avant son délai.
    expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(false);
    expect((await job(jobId)).status).toBe("waiting");
    expect(await eventsInXibo()).toEqual(before);
  });

  it("demande arrivée AVANT le passage (déjà dans le compteur lu au début) : délai habituel", async () => {
    const { at, jobId, mediaIds } = await updateWithPreparingDesign();
    await passOnce();
    expect((await job(jobId)).runAfter!.getTime()).toBe(at.getTime() + recheck());

    // Pendant l'attente : nouvelle modification (le design est toujours en préparation).
    await updateCampaign(b.ctx.a, campaignId, { ...input, name: "Happy hour du soir", mediaIds }, { data, now: at });
    expect((await job(jobId)).payload[CAMPAIGN_SYNC_REQUESTS_KEY]).toBe(1);
    expect((await job(jobId)).status).toBe("waiting");

    const t1 = new Date(at.getTime() + recheck());
    frozen = t1;
    await passOnce(duringPassOf(jobId, async () => {}));
    const waiting = await job(jobId);
    expect(waiting.status).toBe("waiting");
    expect(waiting.error).toBe(CAMPAIGN_MESSAGES.mediaPreparing);
    expect(waiting.runAfter!.getTime()).toBe(t1.getTime() + recheck());
  });

  it("isolation : une demande sur la campagne d'un autre client pendant le passage ne change pas le délai ; B ne peut pas arrêter la campagne de A", async () => {
    const comptoirB = await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    const mediaB = await makeImage("pain.jpg", 1, b.ids.B);
    const { campaign: campaignB, job: jb } = await createCampaign(
      b.ctx.b,
      { ...input, name: "Pain du jour", mediaIds: [mediaB.id], screenIds: [comptoirB.id] },
      { data, now: b.deps.now() },
    );
    await runAll();
    expect((await job(jb.id)).status).toBe("succeeded");

    const { at, jobId } = await updateWithPreparingDesign();
    let refused: unknown = null;
    await passOnce(
      duringPassOf(jobId, async () => {
        await pauseCampaign(b.ctx.b, campaignB.id, { data });
        refused = await pauseCampaign(b.ctx.b, campaignId, { data }).then(
          () => null,
          (e: unknown) => e,
        );
      }),
    );
    expect(refused).toBeInstanceOf(Error);
    const waiting = await job(jobId);
    expect(waiting.status).toBe("waiting");
    expect(waiting.payload[CAMPAIGN_SYNC_REQUESTS_KEY]).toBe(0);
    expect(waiting.runAfter!.getTime()).toBe(at.getTime() + recheck());
    // La campagne de A reste active et à l'écran.
    expect((await data.campaigns.get(b.ctx.a, campaignId)).status).toBe("active");
    expect(await eventsInXibo()).not.toEqual([]);
  });
});

// ── Publications ──

describe("T184 — publication d'un écran qui attend un visuel", () => {
  let vitrine: ScreenRow;
  beforeEach(async () => {
    vitrine = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
  });

  async function publishWith(m: MediaRow) {
    await addScreenItem(b.ctx.a, vitrine.id, { mediaId: m.id }, data);
    const at = freezeNow();
    const { job: j } = await requestPublish(b.ctx.a, vitrine.id, data);
    expect(j.payload[PUBLISH_REQUESTS_KEY]).toBeUndefined();
    return { at, jobId: j.id };
  }

  it("média en préparation et nouvelle demande de publication pendant le passage : revue tout de suite, puis délai habituel (pas de boucle)", async () => {
    const fresh = await makeImage("neuf.jpg", 0);
    const { at, jobId } = await publishWith(fresh);
    await passOnce(
      duringPassOf(jobId, async () => {
        const { job: again, created } = await requestPublish(b.ctx.a, vitrine.id, data);
        expect(created).toBe(false);
        expect(again.id).toBe(jobId);
      }),
    );
    const waiting = await job(jobId);
    expect(waiting.status).toBe("waiting");
    expect(waiting.error).toBe(PUBLISH_WAITING_MEDIA);
    expect(waiting.payload[PUBLISH_REQUESTS_KEY]).toBe(1);
    expect(waiting.runAfter!.getTime()).toBeLessThanOrEqual(at.getTime());

    // Passage suivant, sans autre demande : le compteur lu au début est le bon, délai habituel.
    await passOnce();
    const again = await job(jobId);
    expect(again.status).toBe("waiting");
    expect(again.runAfter!.getTime()).toBe(at.getTime() + recheck());
  });

  it("média en préparation sans demande ; isolation : B ne peut pas publier l'écran de A, sa propre publication ne change pas le délai de A", async () => {
    const comptoirB = await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    const mediaB = await makeImage("pain.jpg", 1, b.ids.B);
    await addScreenItem(b.ctx.b, comptoirB.id, { mediaId: mediaB.id }, data);
    const fresh = await makeImage("neuf.jpg", 0);
    const { at, jobId } = await publishWith(fresh);
    let refused: unknown = null;
    let jobB: string | null = null;
    await passOnce(
      duringPassOf(jobId, async () => {
        refused = await requestPublish(b.ctx.b, vitrine.id, data).then(
          () => null,
          (e: unknown) => e,
        );
        jobB = (await requestPublish(b.ctx.b, comptoirB.id, data)).job.id;
      }),
    );
    expect(refused).toBeInstanceOf(Error);
    expect(jobB).not.toBe(jobId);
    const waiting = await job(jobId);
    expect(waiting.status).toBe("waiting");
    expect(waiting.payload[PUBLISH_REQUESTS_KEY]).toBeUndefined();
    expect(waiting.runAfter!.getTime()).toBe(at.getTime() + recheck());
  });

  it("écran hors ligne et nouvelle demande pendant le passage : délai habituel (inchangé)", async () => {
    b.mock.control({ type: "displayOffline", displayId: vitrine.xiboDisplayId });
    const ok = await makeImage("pret.jpg", 1);
    const { at, jobId } = await publishWith(ok);
    await passOnce(duringPassOf(jobId, async () => void (await requestPublish(b.ctx.a, vitrine.id, data))));
    const waiting = await job(jobId);
    expect(waiting.status).toBe("waiting");
    expect(waiting.error).toBe(PUBLISH_OFFLINE);
    expect(waiting.payload[PUBLISH_REQUESTS_KEY]).toBe(1);
    expect(b.deps.config.waitingRecheckMs).toBeGreaterThan(0);
    expect(waiting.runAfter!.getTime()).toBe(at.getTime() + b.deps.config.waitingRecheckMs);
  });
});

describe.skipIf(!HAS_FFMPEG)("T184 — publication dont la version longue est en préparation (vrai ffmpeg)", () => {
  const LIMITS: VideoLoopLimits = { targetSeconds: 10, maxBytes: 50_000_000, maxSourceSeconds: 300 };
  let workDir: string;
  let sample: string;

  beforeAll(async () => {
    workDir = await mkdtemp(path.join(tmpdir(), "tevee-t184-"));
    sample = path.join(workDir, "court.mp4");
    const r = spawnSync(
      TEST_FFMPEG,
      [
        ...["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=size=64x48:rate=10"],
        ...["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=8000", "-t", "2"],
        ...["-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-movflags", "+faststart", sample],
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    if (r.status !== 0) throw new Error(`ffmpeg (échantillon) : ${r.stderr?.toString()}`);
  });
  afterAll(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  async function makeVideo(name: string): Promise<MediaRow> {
    const [m] = await b.handle.db
      .insert(media)
      .values({ clientId: b.ids.A, name, type: "video", sizeBytes: 12_000, mimeType: "video/mp4", durationMs: 2000 })
      .returning();
    const file = path.join(b.deps.config.storageDir, mediaFilePath(m!)!);
    await mkdir(path.dirname(file), { recursive: true });
    await copyFile(sample, file);
    const s = b.mock.state;
    const xiboMediaId = nextId(s, "media");
    s.media.set(xiboMediaId, {
      mediaId: xiboMediaId,
      name: xiboMediaName(m!.id),
      mediaType: "video",
      storedAs: `${xiboMediaId}.mp4`,
      fileName: `${name}.mp4`,
      fileSize: 12_000,
      duration: 2,
      retired: 0,
      folderId: 1,
      tags: null,
      contentType: "video/mp4",
      bytes: new Uint8Array([1]),
      released: 1,
    });
    await b.handle.db.update(media).set({ xiboMediaId }).where(eq(media.id, m!.id));
    return { ...m!, xiboMediaId };
  }

  const handlers = (): JobHandlers => ({ ...JOB_HANDLERS, publish: createPublishHandler({ limits: LIMITS }) });

  for (const demand of [true, false]) {
    it(demand
      ? "nouvelle demande pendant le passage : revue tout de suite"
      : "sans demande : délai habituel (maintenant + 20 s)", async () => {
      const vitrine = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
      const v = await makeVideo("v");
      await addScreenItem(b.ctx.a, vitrine.id, { mediaId: v.id }, data);
      // Les médias envoyés ensuite (la version longue) restent « en préparation » dans Xibo.
      b.mock.control({ type: "mediaConversion", ms: HOUR });
      const at = freezeNow();
      const { job: j } = await requestPublish(b.ctx.a, vitrine.id, data);
      await passOnce(
        duringPassOf(
          j.id,
          async () => {
            if (demand) await requestPublish(b.ctx.a, vitrine.id, data);
          },
          handlers(),
        ),
      );
      const [loop] = [...b.mock.state.media.values()].filter((m) => m.name === xiboLoopMediaName(v.id));
      expect(loop!.released).toBe(0);
      const waiting = await job(j.id);
      expect(waiting.status).toBe("waiting");
      expect(waiting.error).toBe(PUBLISH_WAITING_MEDIA);
      if (demand) expect(waiting.runAfter!.getTime()).toBeLessThanOrEqual(at.getTime());
      else expect(waiting.runAfter!.getTime()).toBe(at.getTime() + recheck());
      // Rien d'écrit dans la liste de l'écran pendant l'attente.
      expect([...b.mock.state.widgets.values()].filter((w) => w.playlistId === vitrine.xiboPlaylistId)).toEqual([]);
    });
  }
});

// ── Diffusion express (inchangée) ──

describe("T184 — diffusion express avec un visuel en préparation (inchangée)", () => {
  for (const demand of [true, false]) {
    it(demand ? "arrêt pendant le passage : revue tout de suite" : "sans demande : délai habituel (maintenant + 20 s)", async () => {
      const vitrine = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
      const fresh = await makeImage("promo.jpg", 0);
      const at = freezeNow();
      const { broadcast, job: j } = await createExpressBroadcast(
        b.ctx.a,
        { mediaId: fresh.id, screenIds: [vitrine.id], endsAt: new Date(at.getTime() + HOUR) },
        { data, now: at },
      );
      await passOnce(
        duringPassOf(j.id, async () => {
          if (demand) await cancelExpressBroadcast(b.ctx.a, broadcast.id, { data, now: at });
        }),
      );
      const waiting = await job(j.id);
      expect(waiting.status).toBe("waiting");
      expect(waiting.error).toBe(EXPRESS_MESSAGES.mediaPreparing);
      if (demand) expect(waiting.runAfter!.getTime()).toBeLessThanOrEqual(at.getTime());
      else expect(waiting.runAfter!.getTime()).toBe(at.getTime() + recheck());
    });
  }
});
