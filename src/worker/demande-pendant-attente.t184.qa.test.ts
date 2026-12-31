// T184 QA : cas limites de la règle « demande arrivée pendant le passage d'une
// tâche qui se met à attendre son visuel → revue tout de suite » (campagnes,
// attentes de visuel des publications). Contre le Xibo simulé et le vrai
// worker ; demandes faites par les vrais chemins de l'application (garde
// d'accès) PENDANT le passage. Horloge du worker figée sur l'heure réelle du
// moment, ou sur le prochain changement d'heure de Paris (aucune date fixe,
// T38 : vert avec TEST_AVANCE_JOURS=366).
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
import { createCampaign, deleteCampaign, pauseCampaign, updateCampaign } from "@/server/campaigns/service";
import { CAMPAIGN_MESSAGES } from "@/server/campaigns/sync-messages";
import { campaignXiboEvents, campaigns, jobs, media, screens } from "@/server/db/schema";
import { mediaFilePath, xiboMediaName } from "@/server/media/paths";
import { HAS_FFMPEG, TEST_FFMPEG } from "@/server/media/test-samples";
import { addScreenItem, requestPublish } from "@/server/publish";
import { PUBLISH_WAITING_MEDIA } from "@/server/publish/state";
import { assignScreen } from "@/server/screens/assignment";
import { formatXiboDate } from "@/server/xibo";
import { createSyncCampaignHandler } from "./jobs/campaign";
import { JOB_HANDLERS } from "./jobs/handlers";
import { createPublishHandler, PUBLISH_DOWNLOADING } from "./jobs/publish";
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

/** Design « prêt » dans le Xibo simulé. */
function release(m: MediaRow) {
  b.mock.state.media.get(m.xiboMediaId!)!.released = 1;
}

/**
 * Handlers du worker : `during` est appelé à la fin du passage de la tâche
 * `jobId` (décision prise, résultat pas encore écrit), `times` premiers passages.
 */
function duringPassOf(jobId: string, during: (run: JobRun) => Promise<void>, base: JobHandlers = JOB_HANDLERS, times = 1): JobHandlers {
  let left = times;
  const wrapped: JobHandlers = {};
  for (const type of Object.keys(base) as (keyof JobHandlers)[]) {
    const real = base[type]!;
    wrapped[type] = {
      ...real,
      run: async (run) => {
        const outcome = await real.run(run);
        if (left > 0 && run.job.id === jobId) {
          left -= 1;
          expect((await job(jobId)).status).toBe("running");
          await during(run);
        }
        return outcome;
      },
    };
  }
  return wrapped;
}

async function passOnce(handlers: JobHandlers = JOB_HANDLERS) {
  expect(await runNextJob(b.deps, handlers)).toBe(true);
}

/** Fait tourner le worker (les autres tâches dues passent aussi) jusqu'à un passage de la tâche `jobId`. */
async function passJob(jobId: string, handlers: JobHandlers = JOB_HANDLERS) {
  let seen = false;
  const watched: JobHandlers = {};
  for (const type of Object.keys(handlers) as (keyof JobHandlers)[]) {
    const real = handlers[type]!;
    watched[type] = {
      ...real,
      run: async (run) => {
        if (run.job.id === jobId) seen = true;
        return real.run(run);
      },
    };
  }
  for (let i = 0; i < 40 && !seen; i++) if (!(await runNextJob(b.deps, watched))) break;
  expect(seen).toBe(true);
}

/**
 * Demande faite AU MILIEU du passage de `jobId` : depuis la première lecture
 * des médias dans Xibo (avant que la tâche ne décide d'attendre). Distingue un
 * compteur lu au début du passage d'un compteur relu juste avant de rendre la main.
 */
function duringXiboRead(jobId: string, during: () => Promise<void>): { fired: () => boolean } {
  const listMedia = b.deps.xibo.listMedia.bind(b.deps.xibo);
  let fired = false;
  vi.spyOn(b.deps.xibo, "listMedia").mockImplementation(async (filter) => {
    const answer = await listMedia(filter);
    if (!fired && (await job(jobId)).status === "running") {
      fired = true;
      await during();
    }
    return answer;
  });
  return { fired: () => fired };
}

/** Dernier dimanche du mois (0 = janvier), à l'heure UTC donnée. */
function lastSundayUtc(year: number, monthIndex: number, hours: number, minutes: number, seconds: number): Date {
  const d = new Date(Date.UTC(year, monthIndex + 1, 0, hours, minutes, seconds));
  d.setUTCDate(d.getUTCDate() - d.getUTCDay());
  return d;
}

// ── Campagnes ──

describe("T184 QA — campagne dont un design est en préparation", () => {
  let vitrine: ScreenRow;
  let ready: MediaRow;
  let campaignId: string;
  let input: Parameters<typeof createCampaign>[1];

  async function setUp(now: Date) {
    vitrine = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    ready = await makeImage("pret.jpg", 1);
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
  }

  async function eventsInXibo(id = campaignId): Promise<number[]> {
    const rows = await b.handle.db.select().from(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, id));
    return rows.map((r) => r.xiboEventId).filter((e) => b.mock.state.events.has(e));
  }
  const stillInXibo = (ids: number[]) => ids.filter((id) => b.mock.state.events.has(id));

  async function updateWithPreparingDesign() {
    const fresh = await makeImage("neuf.jpg", 0);
    const at = freezeNow();
    const mediaIds = [ready.id, fresh.id];
    const { job: j } = await updateCampaign(b.ctx.a, campaignId, { ...input, mediaIds }, { data, now: at });
    expect(j.payload[CAMPAIGN_SYNC_REQUESTS_KEY]).toBe(0);
    return { at, jobId: j.id, mediaIds, fresh };
  }

  describe("heure réelle", () => {
    beforeEach(async () => setUp(b.deps.now()));

    it("plusieurs demandes pendant un même passage (modification, puis pause) : revue tout de suite, la DERNIÈRE (pause) est appliquée au passage suivant", async () => {
      const { at, jobId, mediaIds } = await updateWithPreparingDesign();
      const before = await eventsInXibo();
      await passOnce(
        duringPassOf(jobId, async () => {
          await updateCampaign(b.ctx.a, campaignId, { ...input, name: "Happy hour du soir", mediaIds }, { data, now: at });
          await pauseCampaign(b.ctx.a, campaignId, { data });
        }),
      );
      const waiting = await job(jobId);
      expect(waiting.status).toBe("waiting");
      expect(waiting.error).toBe(CAMPAIGN_MESSAGES.mediaPreparing);
      expect(waiting.payload[CAMPAIGN_SYNC_REQUESTS_KEY]).toBe(2);
      expect(waiting.runAfter!.getTime()).toBeLessThanOrEqual(at.getTime());
      expect(waiting.attempts).toBe(0);

      await passOnce();
      expect(await job(jobId)).toMatchObject({ status: "succeeded", error: null });
      expect(stillInXibo(before)).toEqual([]);
      expect((await data.campaigns.get(b.ctx.a, campaignId)).status).toBe("paused");
    });

    it("demande pendant le passage, puis aucune au passage suivant (design toujours en préparation) : délai habituel, pas de boucle de reprises immédiates", async () => {
      const { at, jobId, mediaIds, fresh } = await updateWithPreparingDesign();
      const before = await eventsInXibo();
      await passOnce(
        duringPassOf(jobId, async () => {
          await updateCampaign(b.ctx.a, campaignId, { ...input, name: "Happy hour du soir", mediaIds }, { data, now: at });
        }),
      );
      expect((await job(jobId)).runAfter!.getTime()).toBeLessThanOrEqual(at.getTime());

      // Passage suivant à la même heure, sans demande : attente habituelle.
      await passOnce(duringPassOf(jobId, async () => {}));
      const again = await job(jobId);
      expect(again.status).toBe("waiting");
      expect(again.error).toBe(CAMPAIGN_MESSAGES.mediaPreparing);
      expect(again.payload[CAMPAIGN_SYNC_REQUESTS_KEY]).toBe(1);
      expect(again.runAfter!.getTime()).toBe(at.getTime() + recheck());
      expect(again.attempts).toBe(0);
      // Plus rien n'est dû à cette heure-là (aucune reprise en boucle).
      expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(false);
      expect(await eventsInXibo()).toEqual(before);

      // Le design est prêt, l'heure passe : la modification la plus récente est mise en place.
      release(fresh);
      frozen = new Date(at.getTime() + recheck());
      await passOnce();
      expect(await job(jobId)).toMatchObject({ status: "succeeded", error: null });
      expect((await b.handle.db.select().from(campaigns).where(eq(campaigns.id, campaignId)))[0]!.name).toBe("Happy hour du soir");
    });

    it("campagne supprimée pendant le passage : revue tout de suite, tout est retiré de Xibo et la ligne disparaît au passage suivant", async () => {
      const { at, jobId } = await updateWithPreparingDesign();
      const before = await eventsInXibo();
      await passOnce(duringPassOf(jobId, async () => void (await deleteCampaign(b.ctx.a, campaignId, { data }))));
      const waiting = await job(jobId);
      expect(waiting.status).toBe("waiting");
      expect(waiting.payload[CAMPAIGN_SYNC_REQUESTS_KEY]).toBe(1);
      expect(waiting.runAfter!.getTime()).toBeLessThanOrEqual(at.getTime());
      // Rien n'est retiré pendant ce passage-là.
      expect(stillInXibo(before)).toEqual(before);

      await passOnce();
      expect((await job(jobId)).status).toBe("succeeded");
      expect(stillInXibo(before)).toEqual([]);
      expect(await b.handle.db.select().from(campaigns).where(eq(campaigns.id, campaignId))).toEqual([]);
    });

    it("suppression demandée AU MILIEU du passage (depuis une réponse de Xibo) : revue tout de suite, tout est retiré au passage suivant", async () => {
      const { at, jobId } = await updateWithPreparingDesign();
      const before = await eventsInXibo();
      const spy = duringXiboRead(jobId, async () => void (await deleteCampaign(b.ctx.a, campaignId, { data })));
      await passOnce();
      expect(spy.fired()).toBe(true);
      const waiting = await job(jobId);
      expect(waiting.status).toBe("waiting");
      expect(waiting.error).toBe(CAMPAIGN_MESSAGES.mediaPreparing);
      expect(waiting.payload[CAMPAIGN_SYNC_REQUESTS_KEY]).toBe(1);
      expect(waiting.runAfter!.getTime()).toBeLessThanOrEqual(at.getTime());
      vi.restoreAllMocks();
      await passOnce();
      expect((await job(jobId)).status).toBe("succeeded");
      expect(stillInXibo(before)).toEqual([]);
      expect(await b.handle.db.select().from(campaigns).where(eq(campaigns.id, campaignId))).toEqual([]);
    });

    it("client désactivé puis réactivé pendant le même passage : revue tout de suite, puis (client actif, design en préparation) délai habituel ; campagne toujours à l'écran", async () => {
      const { at, jobId } = await updateWithPreparingDesign();
      const before = await eventsInXibo();
      await passOnce(
        duringPassOf(jobId, async () => {
          await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: at });
          await setClientActive(b.ctx.admin, b.ids.A, true, { data, now: at });
        }),
      );
      const waiting = await job(jobId);
      expect(waiting.status).toBe("waiting");
      expect(waiting.payload[CAMPAIGN_SYNC_REQUESTS_KEY]).toBe(2);
      expect(waiting.runAfter!.getTime()).toBeLessThanOrEqual(at.getTime());

      await passJob(jobId);
      const again = await job(jobId);
      expect(again.status).toBe("waiting");
      expect(again.error).toBe(CAMPAIGN_MESSAGES.mediaPreparing);
      expect(again.runAfter!.getTime()).toBe(at.getTime() + recheck());
      expect((await data.campaigns.get(b.ctx.a, campaignId)).status).toBe("active");
      // La campagne n'a pas été retirée par sa propre tâche (client de nouveau actif).
      expect(stillInXibo(before)).toEqual(before);
    });

    it("même client : une demande sur UNE AUTRE de ses campagnes pendant le passage ne change pas le délai de celle-ci", async () => {
      const caisse = await prepare(b.ids.screen3, b.ids.A, "Caisse");
      const { campaign: other, job: jo } = await createCampaign(
        b.ctx.a,
        { ...input, name: "Brunch", screenIds: [caisse.id] },
        { data, now: b.deps.now() },
      );
      await runAll();
      expect((await job(jo.id)).status).toBe("succeeded");

      const { at, jobId } = await updateWithPreparingDesign();
      let otherJob: string | null = null;
      await passOnce(duringPassOf(jobId, async () => void (otherJob = (await pauseCampaign(b.ctx.a, other.id, { data })).job.id)));
      expect(otherJob).not.toBeNull();
      expect(otherJob).not.toBe(jobId);
      const waiting = await job(jobId);
      expect(waiting.status).toBe("waiting");
      expect(waiting.payload[CAMPAIGN_SYNC_REQUESTS_KEY]).toBe(0);
      expect(waiting.runAfter!.getTime()).toBe(at.getTime() + recheck());
      // L'autre campagne, elle, est bien arrêtée par sa propre tâche.
      await runAll();
      expect((await data.campaigns.get(b.ctx.a, other.id)).status).toBe("paused");
      expect(await eventsInXibo(other.id)).toEqual([]);
      expect((await job(jobId)).status).toBe("waiting");
    });

    it("isolation : B ne peut ni modifier, ni supprimer, ni arrêter la campagne de A pendant le passage ; la tâche de A garde son délai", async () => {
      const { at, jobId, mediaIds } = await updateWithPreparingDesign();
      const refused: unknown[] = [];
      const tryIt = (p: Promise<unknown>) => p.then(() => refused.push(null), (e: unknown) => refused.push(e));
      await passOnce(
        duringPassOf(jobId, async () => {
          await tryIt(updateCampaign(b.ctx.b, campaignId, { ...input, name: "Piratée", mediaIds }, { data, now: at }));
          await tryIt(deleteCampaign(b.ctx.b, campaignId, { data }));
          await tryIt(pauseCampaign(b.ctx.b, campaignId, { data }));
        }),
      );
      expect(refused).toHaveLength(3);
      for (const e of refused) expect(e).toBeInstanceOf(Error);
      const waiting = await job(jobId);
      expect(waiting.payload[CAMPAIGN_SYNC_REQUESTS_KEY]).toBe(0);
      expect(waiting.runAfter!.getTime()).toBe(at.getTime() + recheck());
      const row = (await b.handle.db.select().from(campaigns).where(eq(campaigns.id, campaignId)))[0]!;
      expect(row).toMatchObject({ name: "Happy hour", status: "active", deletingAt: null });
    });

    for (const [label, fault, proof] of [
      ["erreur 500 sur la lecture des médias", () => b.mock.control({ type: "http", method: "GET", path: "/api/library", status: 500, times: 1 }), /^GET \/api\/library$/],
      ["coupure réseau sur la lecture des médias", () => b.mock.control({ type: "http", method: "GET", path: "/api/library", network: true, times: 1 }), /^GET \/api\/library$/],
      ["jeton expiré", () => b.mock.control({ type: "expireTokens" }), /^POST \/api\/authorize\/access_token$/],
    ] as const) {
      it(`Xibo en panne passagère au passage suivant (${label}) : jamais d'échec définitif, puis attente habituelle, puis mise en place`, async () => {
        const { at, jobId, mediaIds, fresh } = await updateWithPreparingDesign();
        await passOnce(
          duringPassOf(jobId, async () => {
            await updateCampaign(b.ctx.a, campaignId, { ...input, name: "Happy hour du soir", mediaIds }, { data, now: at });
          }),
        );
        expect((await job(jobId)).runAfter!.getTime()).toBeLessThanOrEqual(at.getTime());

        const mark = b.mock.requests().length;
        fault();
        await passOnce();
        // La panne a bien été rencontrée pendant ce passage.
        expect(b.mock.requests().slice(mark).some((r) => proof.test(`${r.method} ${r.path}`))).toBe(true);
        const afterFault = await job(jobId);
        expect(afterFault.status).not.toBe("failed");
        expect(["pending", "waiting"]).toContain(afterFault.status);
        // Au plus un essai compté, jamais de message technique.
        expect(afterFault.attempts).toBeLessThanOrEqual(1);
        if (afterFault.error !== null) expect(afterFault.error).not.toMatch(/500|HTTP|ECONN|token|jeton/i);

        // Xibo revenu : attente habituelle (pas de reprise immédiate en boucle).
        if (afterFault.runAfter!.getTime() <= at.getTime()) await passOnce();
        const again = await job(jobId);
        expect(again.status).toBe("waiting");
        expect(again.error).toBe(CAMPAIGN_MESSAGES.mediaPreparing);
        expect(again.runAfter!.getTime()).toBe(at.getTime() + recheck());
        expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(false);

        release(fresh);
        frozen = new Date(at.getTime() + recheck());
        await runAll();
        expect((await job(jobId)).status).toBe("succeeded");
      });
    }
  });

  // Changement d'heure de Paris : la campagne couvre le jour du changement,
  // l'horloge du worker est figée 10 s avant 02:00 (mars) ou 03:00 (octobre).
  for (const [label, month, hourUtc] of [
    ["dernier dimanche de mars (02:00 → 03:00)", 2, 0],
    ["dernier dimanche d'octobre (03:00 → 02:00)", 9, 0],
  ] as const) {
    describe(`changement d'heure : ${label}`, () => {
      let at: Date;
      beforeEach(async () => {
        const year = new Date(Date.now()).getUTCFullYear() + 1;
        at = lastSundayUtc(year, month, hourUtc, 59, 50);
        const paris = formatXiboDate(at, "Europe/Paris");
        expect(paris).toMatch(month === 2 ? /-03-\d\d 01:59:50$/ : /-10-\d\d 02:59:50$/);
        expect(formatXiboDate(new Date(at.getTime() + 20_000), "Europe/Paris")).toMatch(
          month === 2 ? /-03-\d\d 03:00:10$/ : /-10-\d\d 02:00:10$/,
        );
        // Campagne créée deux jours avant (du jour même à J+30 : couvre le changement d'heure).
        frozen = new Date(at.getTime() - 2 * 24 * HOUR);
        await setUp(frozen);
        expect((input.endDate ?? "") > parisDayOf(at)).toBe(true);
      });

      for (const demand of [true, false]) {
        it(demand
          ? "pause pendant le passage : revue tout de suite (run_after = l'instant du passage)"
          : "sans demande : exactement 20 s plus tard (heure réelle écoulée, pas l'heure affichée)", async () => {
          const fresh = await makeImage("neuf.jpg", 0);
          frozen = at;
          const { job: j } = await updateCampaign(b.ctx.a, campaignId, { ...input, mediaIds: [ready.id, fresh.id] }, { data, now: at });
          await passOnce(
            duringPassOf(j.id, async () => {
              if (demand) await pauseCampaign(b.ctx.a, campaignId, { data });
            }),
          );
          const waiting = await job(j.id);
          expect(waiting.status).toBe("waiting");
          expect(waiting.error).toBe(CAMPAIGN_MESSAGES.mediaPreparing);
          if (demand) {
            expect(waiting.runAfter!.getTime()).toBe(at.getTime());
            await passOnce();
            expect((await job(j.id)).status).toBe("succeeded");
            expect(await eventsInXibo()).toEqual([]);
          } else {
            expect(waiting.runAfter!.getTime()).toBe(at.getTime() + 20_000);
            expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(false);
          }
        });
      }
    });
  }
});

// ── Publications ──

describe("T184 QA — publication d'un écran qui attend un visuel", () => {
  let vitrine: ScreenRow;
  beforeEach(async () => {
    vitrine = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
  });

  async function publishWith(m: MediaRow, screen = vitrine) {
    await addScreenItem(b.ctx.a, screen.id, { mediaId: m.id }, data);
    const at = freezeNow();
    const { job: j } = await requestPublish(b.ctx.a, screen.id, data);
    return { at, jobId: j.id };
  }

  it("première tâche sans compteur ({ screenId }) : deux demandes pendant le 1er passage, une au 2e, aucune au 3e → tout de suite, tout de suite, puis délai habituel", async () => {
    const fresh = await makeImage("neuf.jpg", 0);
    const { at, jobId } = await publishWith(fresh);
    expect((await job(jobId)).payload).toEqual({ screenId: vitrine.id });

    await passOnce(
      duringPassOf(jobId, async () => {
        await requestPublish(b.ctx.a, vitrine.id, data);
        await requestPublish(b.ctx.a, vitrine.id, data);
      }),
    );
    let w = await job(jobId);
    expect(w).toMatchObject({ status: "waiting", error: PUBLISH_WAITING_MEDIA, attempts: 0 });
    expect(w.payload[PUBLISH_REQUESTS_KEY]).toBe(2);
    expect(w.runAfter!.getTime()).toBeLessThanOrEqual(at.getTime());

    await passOnce(duringPassOf(jobId, async () => void (await requestPublish(b.ctx.a, vitrine.id, data))));
    w = await job(jobId);
    expect(w.payload[PUBLISH_REQUESTS_KEY]).toBe(3);
    expect(w.runAfter!.getTime()).toBeLessThanOrEqual(at.getTime());

    await passOnce();
    w = await job(jobId);
    expect(w.status).toBe("waiting");
    expect(w.runAfter!.getTime()).toBe(at.getTime() + recheck());
    expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(false);
    // Rien d'écrit dans la liste de l'écran pendant l'attente.
    expect([...b.mock.state.widgets.values()].filter((x) => x.playlistId === vitrine.xiboPlaylistId)).toEqual([]);

    // Le média est prêt : la publication va au bout, une seule fois.
    release(fresh);
    b.deps.config.publishPollMs = 20;
    b.deps.config.screenshotWaitMs = 500;
    frozen = new Date(at.getTime() + recheck());
    await passOnce();
    expect((await job(jobId)).status).not.toBe("failed");
    const widgets = [...b.mock.state.widgets.values()].filter((x) => x.playlistId === vitrine.xiboPlaylistId);
    expect(widgets.map((x) => x.mediaIds)).toEqual([[fresh.xiboMediaId]]);
  });

  it("média en préparation, nouvelle demande AU MILIEU du passage (depuis une réponse de Xibo) : revue tout de suite, puis délai habituel", async () => {
    const fresh = await makeImage("neuf.jpg", 0);
    const { at, jobId } = await publishWith(fresh);
    const spy = duringXiboRead(jobId, async () => void (await requestPublish(b.ctx.a, vitrine.id, data)));
    await passOnce();
    expect(spy.fired()).toBe(true);
    let w = await job(jobId);
    expect(w).toMatchObject({ status: "waiting", error: PUBLISH_WAITING_MEDIA, attempts: 0 });
    expect(w.payload[PUBLISH_REQUESTS_KEY]).toBe(1);
    expect(w.runAfter!.getTime()).toBeLessThanOrEqual(at.getTime());
    vi.restoreAllMocks();
    await passOnce();
    w = await job(jobId);
    expect(w.status).toBe("waiting");
    expect(w.runAfter!.getTime()).toBe(at.getTime() + recheck());
  });

  it("même client : une publication demandée sur un AUTRE de ses écrans pendant le passage ne change pas le délai de celui-ci", async () => {
    const caisse = await prepare(b.ids.screen3, b.ids.A, "Caisse");
    await addScreenItem(b.ctx.a, caisse.id, { mediaId: (await makeImage("caisse.jpg", 1)).id }, data);
    const fresh = await makeImage("neuf.jpg", 0);
    const { at, jobId } = await publishWith(fresh);
    let other: string | null = null;
    await passOnce(duringPassOf(jobId, async () => void (other = (await requestPublish(b.ctx.a, caisse.id, data)).job.id)));
    expect(other).not.toBeNull();
    expect(other).not.toBe(jobId);
    const w = await job(jobId);
    expect(w.status).toBe("waiting");
    expect(w.payload[PUBLISH_REQUESTS_KEY]).toBeUndefined();
    expect(w.runAfter!.getTime()).toBe(at.getTime() + recheck());
  });

  it("même écran, autre type de demande (campagne mise en place sur cet écran) pendant le passage : le délai de la publication ne change pas", async () => {
    const ready = await makeImage("pret.jpg", 1);
    const fresh = await makeImage("neuf.jpg", 0);
    const { at, jobId } = await publishWith(fresh);
    const today = parisDayOf(at);
    await passOnce(
      duringPassOf(jobId, async () => {
        await createCampaign(
          b.ctx.a,
          { name: "Happy hour", frequency: "daily", allDay: true, startDate: today, endDate: addDays(today, 3), mode: "replace", mediaIds: [ready.id], screenIds: [vitrine.id] },
          { data, now: at },
        );
      }),
    );
    const w = await job(jobId);
    expect(w.status).toBe("waiting");
    expect(w.runAfter!.getTime()).toBe(at.getTime() + recheck());
  });

  it("téléchargement en cours par l'écran et nouvelle demande pendant le passage : délai habituel (inchangé, pas revue tout de suite)", async () => {
    b.deps.config.publishPollMs = 1;
    b.deps.config.publishInlineWaitMs = 3;
    b.mock.control({ type: "mediaInventoryStatus", displayId: vitrine.xiboDisplayId, status: 2, hold: true });
    const ok = await makeImage("pret.jpg", 1);
    const { at, jobId } = await publishWith(ok);
    await passOnce(duringPassOf(jobId, async () => void (await requestPublish(b.ctx.a, vitrine.id, data))));
    const w = await job(jobId);
    expect(w.status).toBe("waiting");
    expect(w.error).toBe(PUBLISH_DOWNLOADING);
    expect(w.payload[PUBLISH_REQUESTS_KEY]).toBe(1);
    expect(w.runAfter!.getTime()).toBe(
      at.getTime() + Math.max(1, Math.min(b.deps.config.publishRecheckMs, b.deps.config.publishDownloadTimeoutMs)),
    );
    expect(w.runAfter!.getTime()).toBeGreaterThan(at.getTime());
  });

  for (const [label, fault, proof] of [
    ["erreur 500 sur la lecture des médias", () => b.mock.control({ type: "http", method: "GET", path: "/api/library", status: 500, times: 1 }), /^GET \/api\/library$/],
    ["jeton expiré", () => b.mock.control({ type: "expireTokens" }), /^POST \/api\/authorize\/access_token$/],
  ] as const) {
    it(`Xibo en panne passagère au passage suivant (${label}) : jamais d'échec définitif, puis attente habituelle`, async () => {
      const fresh = await makeImage("neuf.jpg", 0);
      const { at, jobId } = await publishWith(fresh);
      await passOnce(duringPassOf(jobId, async () => void (await requestPublish(b.ctx.a, vitrine.id, data))));
      expect((await job(jobId)).runAfter!.getTime()).toBeLessThanOrEqual(at.getTime());
      const mark = b.mock.requests().length;
      fault();
      await passOnce();
      expect(b.mock.requests().slice(mark).some((r) => proof.test(`${r.method} ${r.path}`))).toBe(true);
      const afterFault = await job(jobId);
      expect(["pending", "waiting"]).toContain(afterFault.status);
      expect(afterFault.attempts).toBeLessThanOrEqual(1);
      if (afterFault.runAfter!.getTime() <= at.getTime()) await passOnce();
      const again = await job(jobId);
      expect(again.status).toBe("waiting");
      expect(again.error).toBe(PUBLISH_WAITING_MEDIA);
      expect(again.runAfter!.getTime()).toBe(at.getTime() + recheck());
      expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(false);
    });
  }

  it("isolation : la tâche de B qui attend son propre visuel n'est pas revue par une demande de A (et inversement)", async () => {
    const comptoirB = await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    const freshB = await makeImage("pain.jpg", 0, b.ids.B);
    await addScreenItem(b.ctx.b, comptoirB.id, { mediaId: freshB.id }, data);
    const fresh = await makeImage("neuf.jpg", 0);
    const { at, jobId } = await publishWith(fresh);
    const { job: jb } = await requestPublish(b.ctx.b, comptoirB.id, data);
    // Pendant le passage de A, B redemande la publication de SON écran ; pendant celui de B, A redemande le sien.
    const handlers = duringPassOf(
      jb.id,
      async () => void (await requestPublish(b.ctx.a, vitrine.id, data)),
      duringPassOf(jobId, async () => void (await requestPublish(b.ctx.b, comptoirB.id, data))),
    );
    await passOnce(handlers);
    await passOnce(handlers);
    const a = await job(jobId);
    const bJob = await job(jb.id);
    // Chaque demande a touché la tâche de son propre écran, jamais celle qui passait.
    for (const x of [a, bJob]) {
      expect(x.status).toBe("waiting");
      expect(x.error).toBe(PUBLISH_WAITING_MEDIA);
      expect(x.payload[PUBLISH_REQUESTS_KEY]).toBe(1);
      expect(x.runAfter!.getTime()).toBe(at.getTime() + recheck());
    }
    expect(a.clientId).toBe(b.ids.A);
    expect(bJob.clientId).toBe(b.ids.B);
  });
});

// ── Vidéo seule : file vidéo (campagne), version longue (publication) ──

describe.skipIf(!HAS_FFMPEG)("T184 QA — vidéo seule (vrai ffmpeg)", () => {
  const LIMITS: VideoLoopLimits = { targetSeconds: 10, maxBytes: 50_000_000, maxSourceSeconds: 300 };
  let workDir: string;
  let sample: string;

  beforeAll(async () => {
    workDir = await mkdtemp(path.join(tmpdir(), "tevee-t184qa-"));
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

  async function makeVideo(name: string, released: number): Promise<MediaRow> {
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
      released,
    });
    await b.handle.db.update(media).set({ xiboMediaId }).where(eq(media.id, m!.id));
    return { ...m!, xiboMediaId };
  }

  const handlers = (): JobHandlers => ({
    ...JOB_HANDLERS,
    publish: createPublishHandler({ limits: LIMITS }),
    sync_campaign: createSyncCampaignHandler({ limits: LIMITS }),
  });
  async function runQueues(h: JobHandlers = handlers(), maxRuns = 40) {
    for (let i = 0; i < maxRuns; i++) {
      const general = await runNextJob(b.deps, h, { queue: "general" });
      const video = await runNextJob(b.deps, h, { queue: "video" });
      if (!general && !video) return;
    }
  }
  const eventsOf = async (id: string) =>
    (await b.handle.db.select().from(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, id)))
      .map((r) => r.xiboEventId)
      .filter((e) => b.mock.state.events.has(e));

  function campaignInput(mediaId: string, screenId: string, now: Date) {
    const today = parisDayOf(now);
    return {
      name: "Clip",
      frequency: "daily" as const,
      allDay: true,
      startDate: today,
      endDate: addDays(today, 30),
      mode: "replace" as const,
      mediaIds: [mediaId],
      screenIds: [screenId],
    };
  }

  it("campagne à une seule vidéo encore en préparation dans Xibo, pause pendant le passage : revue tout de suite, puis arrêt sans rien fabriquer", async () => {
    const vitrine = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("clip", 0);
    const at = freezeNow();
    const { campaign, job: j } = await createCampaign(b.ctx.a, campaignInput(v.id, vitrine.id, at), { data, now: at });
    await passOnce(duringPassOf(j.id, async () => void (await pauseCampaign(b.ctx.a, campaign.id, { data })), handlers()));
    const w = await job(j.id);
    expect(w.status).toBe("waiting");
    expect(w.error).toBe(CAMPAIGN_MESSAGES.mediaPreparing);
    expect(w.runAfter!.getTime()).toBeLessThanOrEqual(at.getTime());
    await runQueues();
    expect((await job(j.id)).status).toBe("succeeded");
    expect(await eventsOf(campaign.id)).toEqual([]);
    // Aucune version longue envoyée pour une campagne en pause.
    expect([...b.mock.state.media.values()].filter((m) => m.name !== xiboMediaName(v.id) && m.mediaType === "video")).toEqual([]);
  });

  it("campagne à une seule vidéo, changement de file (version longue à fabriquer) avec pause pendant le passage : reprise immédiate, la pause est appliquée, rien n'est fabriqué", async () => {
    const vitrine = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("clip", 1);
    const at = freezeNow();
    const { campaign, job: j } = await createCampaign(b.ctx.a, campaignInput(v.id, vitrine.id, at), { data, now: at });
    await passOnce(duringPassOf(j.id, async () => void (await pauseCampaign(b.ctx.a, campaign.id, { data })), handlers()));
    const w = await job(j.id);
    expect(w.status).toBe("waiting");
    expect(w.runAfter!.getTime()).toBeLessThanOrEqual(at.getTime());
    await runQueues();
    expect((await job(j.id)).status).toBe("succeeded");
    expect((await data.campaigns.get(b.ctx.a, campaign.id)).status).toBe("paused");
    expect(await eventsOf(campaign.id)).toEqual([]);
    expect([...b.mock.state.media.values()].filter((m) => m.name !== xiboMediaName(v.id) && m.mediaType === "video")).toEqual([]);
  });

  it("publication : version longue en préparation, deux demandes pendant le passage puis aucune : tout de suite, puis délai habituel (pas de boucle)", async () => {
    const vitrine = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("v", 1);
    await addScreenItem(b.ctx.a, vitrine.id, { mediaId: v.id }, data);
    b.mock.control({ type: "mediaConversion", ms: HOUR });
    const at = freezeNow();
    const { job: j } = await requestPublish(b.ctx.a, vitrine.id, data);
    await passOnce(
      duringPassOf(
        j.id,
        async () => {
          await requestPublish(b.ctx.a, vitrine.id, data);
          await requestPublish(b.ctx.a, vitrine.id, data);
        },
        handlers(),
      ),
    );
    let w = await job(j.id);
    expect(w.status).toBe("waiting");
    expect(w.error).toBe(PUBLISH_WAITING_MEDIA);
    expect(w.payload[PUBLISH_REQUESTS_KEY]).toBe(2);
    expect(w.runAfter!.getTime()).toBeLessThanOrEqual(at.getTime());

    await passOnce(handlers());
    w = await job(j.id);
    expect(w.status).toBe("waiting");
    expect(w.error).toBe(PUBLISH_WAITING_MEDIA);
    expect(w.runAfter!.getTime()).toBe(at.getTime() + recheck());
    expect(await runNextJob(b.deps, handlers())).toBe(false);
    expect([...b.mock.state.widgets.values()].filter((x) => x.playlistId === vitrine.xiboPlaylistId)).toEqual([]);
  });

  it("publication : version longue en préparation, nouvelle demande AU MILIEU du passage (depuis une réponse de Xibo) : revue tout de suite", async () => {
    const vitrine = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("v", 1);
    await addScreenItem(b.ctx.a, vitrine.id, { mediaId: v.id }, data);
    b.mock.control({ type: "mediaConversion", ms: HOUR });
    const at = freezeNow();
    const { job: j } = await requestPublish(b.ctx.a, vitrine.id, data);
    const spy = duringXiboRead(j.id, async () => void (await requestPublish(b.ctx.a, vitrine.id, data)));
    await passOnce(handlers());
    expect(spy.fired()).toBe(true);
    const w = await job(j.id);
    expect(w.status).toBe("waiting");
    expect(w.error).toBe(PUBLISH_WAITING_MEDIA);
    expect(w.payload[PUBLISH_REQUESTS_KEY]).toBe(1);
    expect(w.runAfter!.getTime()).toBeLessThanOrEqual(at.getTime());
  });
});
