// T08a, corrections du tour 2 : fin de tâche atomique (demande arrivée juste
// après la dernière relecture du compteur), instantané publié écrit après
// collectNow, panne de lecture de l'écran pendant l'étape 2, dates limites,
// ordre stable à égalité.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, ValidationError, type DataAccess } from "@/server/auth";
import { alerts, jobs, media, screens } from "@/server/db/schema";
import {
  addScreenItem,
  getPendingChanges,
  getPublicationState,
  requestPublish,
  updateScreenItem,
} from "@/server/publish";
import { assignScreen } from "@/server/screens/assignment";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
let data: DataAccess;
beforeEach(async () => {
  b = await createBench({ publishDownloadTimeoutMs: 400, publishPollMs: 20, screenshotWaitMs: 300 });
  data = createDataAccess(b.handle.db);
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const screen = async (id: string) => (await b.handle.db.select().from(screens).where(eq(screens.id, id)))[0]!;

async function runUntilDone(jobId: string, maxRuns = 12) {
  for (let i = 0; i < maxRuns; i++) {
    const current = await job(jobId);
    if (current.status === "succeeded" || current.status === "failed" || current.status === "waiting") return current;
    if (!(await runNextJob(b.deps, JOB_HANDLERS))) break;
  }
  return job(jobId);
}

async function prepareScreen1() {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, b.ids.screen1));
  const { job: j } = await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", {
    data,
    storageDir: b.deps.config.storageDir,
  });
  expect((await runUntilDone(j.id)).status).toBe("succeeded");
  return screen(b.ids.screen1);
}

async function makeMedia(clientId: string, name: string) {
  const s = b.mock.state;
  const xiboMediaId = nextId(s, "media");
  s.media.set(xiboMediaId, {
    mediaId: xiboMediaId,
    name: `tevee-media-${name}`,
    mediaType: "image",
    storedAs: `${xiboMediaId}.bin`,
    fileName: name,
    fileSize: 10,
    duration: 10,
    retired: 0,
    folderId: 1,
    tags: null,
    contentType: "image/png",
    bytes: new Uint8Array([1]),
  });
  const [row] = await b.handle.db
    .insert(media)
    .values({ clientId, name, type: "image", sizeBytes: 10, mimeType: "image/png", xiboMediaId })
    .returning();
  return row!;
}

const widgetsOf = (playlistId: number) =>
  [...b.mock.state.widgets.values()].filter((w) => w.playlistId === playlistId).sort((x, y) => x.displayOrder - y.displayOrder);

/**
 * Exécute `hook` juste après la n-ième lecture du compteur de demandes par la
 * tâche de publication (seule requête `select({ payload })` du worker).
 */
function afterCounterRead(n: number, hook: () => Promise<void>) {
  const real = b.deps.db;
  let reads = 0;
  b.deps.db = new Proxy(real, {
    get(target, prop) {
      if (prop === "select") {
        return (fields?: Record<string, unknown>) => {
          const query = target.select(fields as never);
          if (!fields || Object.keys(fields).join(",") !== "payload") return query;
          return {
            from: (table: typeof jobs) => ({
              where: async (condition: Parameters<ReturnType<typeof query.from>["where"]>[0]) => {
                const rows = await query.from(table).where(condition);
                reads += 1;
                if (reads === n) await hook();
                return rows;
              },
            }),
          };
        };
      }
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
  return () => {
    b.deps.db = real;
  };
}

describe("T08a tour 2 : fin de tâche atomique", () => {
  it("demande arrivée juste après la dernière relecture du compteur : pas de « publié » sans les dernières modifications", async () => {
    const s1 = await prepareScreen1();
    const img = await makeMedia(b.ids.A, "a.png");
    const img2 = await makeMedia(b.ids.A, "b.png");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: img.id }, data);
    const { job: j } = await requestPublish(b.ctx.a, s1.id, data);
    // Lecture 1 : début de l'envoi ; lecture 2 : relecture finale, juste avant le passage à « réussi ».
    const restore = afterCounterRead(2, async () => {
      await addScreenItem(b.ctx.a, s1.id, { mediaId: img2.id }, data);
      const again = await requestPublish(b.ctx.a, s1.id, data);
      expect(again).toMatchObject({ created: false, job: { id: j.id } });
    });
    expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
    restore();
    // La tâche n'est pas déclarée réussie : elle repart tout de suite.
    const after = await job(j.id);
    expect(after.status).toBe("pending");
    expect(after.finishedAt).toBeNull();
    expect((await getPublicationState(b.ctx.a, s1.id, data)).status).toBe("in_progress");
    expect(await getPendingChanges(b.ctx.a, s1.id, data)).toBe(1);

    expect((await runUntilDone(j.id)).status).toBe("succeeded");
    expect(widgetsOf(s1.xiboPlaylistId!).map((w) => w.mediaIds[0])).toEqual([img.xiboMediaId, img2.xiboMediaId]);
    expect(await getPendingChanges(b.ctx.a, s1.id, data)).toBe(0);
    expect(await b.handle.db.select().from(jobs).where(eq(jobs.type, "publish"))).toHaveLength(1);
    expect(await b.handle.db.select().from(alerts).where(eq(alerts.targetId, j.id))).toEqual([]);
  });

  it("chaque demande sur une tâche active incrémente le compteur (deux demandes rapprochées restent distinctes)", async () => {
    const s1 = await prepareScreen1();
    await addScreenItem(b.ctx.a, s1.id, { mediaId: (await makeMedia(b.ids.A, "a.png")).id }, data);
    const { job: j } = await requestPublish(b.ctx.a, s1.id, data);
    await b.handle.db.update(jobs).set({ status: "running" }).where(eq(jobs.id, j.id));
    await requestPublish(b.ctx.a, s1.id, data);
    await requestPublish(b.ctx.a, s1.id, data);
    expect((await job(j.id)).payload).toMatchObject({ screenId: s1.id, publishRequests: 2 });
  });

  it("demande sur une tâche déjà terminée : nouvelle tâche (jamais rattachée à une tâche finie)", async () => {
    const s1 = await prepareScreen1();
    await addScreenItem(b.ctx.a, s1.id, { mediaId: (await makeMedia(b.ids.A, "a.png")).id }, data);
    const first = await requestPublish(b.ctx.a, s1.id, data);
    expect((await runUntilDone(first.job.id)).status).toBe("succeeded");
    const second = await requestPublish(b.ctx.a, s1.id, data);
    expect(second.created).toBe(true);
    expect(second.job.id).not.toBe(first.job.id);
    expect((await job(first.job.id)).payload).not.toHaveProperty("publishRequests");
  });
});

describe("T08a tour 2 : instantané publié et pannes de l'étape 2", () => {
  it("collectNow en échec : « n'a pas pu être envoyé » et les modifications restent « à publier »", async () => {
    const s1 = await prepareScreen1();
    await addScreenItem(b.ctx.a, s1.id, { mediaId: (await makeMedia(b.ids.A, "a.png")).id }, data);
    b.mock.control({ type: "http", path: `/api/displaygroup/${s1.xiboDisplayGroupId}/action/collectNow`, method: "POST", status: 500 });
    const { job: j } = await requestPublish(b.ctx.a, s1.id, data);
    expect((await runUntilDone(j.id)).status).toBe("failed");
    const state = await getPublicationState(b.ctx.a, s1.id, data);
    expect(state).toMatchObject({ status: "failed", canRetry: true });
    expect(state.message).toMatch(/pas pu être envoyé/);
    expect(await getPendingChanges(b.ctx.a, s1.id, data)).toBe(1);
    expect((await screen(s1.id)).publishedAt).toBeNull();
    // Réessayer une fois Xibo revenu : publié, plus rien « à publier ».
    b.mock.clearFaults();
    const retry = await requestPublish(b.ctx.a, s1.id, data);
    expect((await runUntilDone(retry.job.id)).status).toBe("succeeded");
    expect(await getPendingChanges(b.ctx.a, s1.id, data)).toBe(0);
  });

  it("500 sur la lecture de l'écran pendant l'attente du téléchargement : échec sur « Téléchargée », alerte, pas de faux « publié »", async () => {
    const s1 = await prepareScreen1();
    await addScreenItem(b.ctx.a, s1.id, { mediaId: (await makeMedia(b.ids.A, "a.png")).id }, data);
    const { job: j } = await requestPublish(b.ctx.a, s1.id, data);
    const realSleep = b.deps.sleep;
    let armed = false;
    b.deps.sleep = async (ms) => {
      if (!armed) {
        armed = true;
        b.mock.control({ type: "http", path: "/api/display", method: "GET", status: 500 });
      }
      return realSleep(ms);
    };
    const done = await runUntilDone(j.id);
    b.deps.sleep = realSleep;
    expect(done.status).toBe("failed");
    const state = await getPublicationState(b.ctx.a, s1.id, data);
    expect(state.steps.map((s) => s.state)).toEqual(["done", "failed", "todo"]);
    expect(state.message).toMatch(/téléchargé/);
    expect(await b.handle.db.select().from(alerts).where(eq(alerts.targetId, j.id))).toHaveLength(1);
    expect((await screen(s1.id)).lastScreenshotAt).toBeNull();
  });
});

describe("T08a tour 2 : saisie", () => {
  it("dates après le 31 décembre 2037 23:59 refusées (limite des dates Xibo) ; 31/12/2037 accepté", async () => {
    const s1 = await prepareScreen1();
    const img = await makeMedia(b.ids.A, "a.png");
    await expect(
      addScreenItem(b.ctx.a, s1.id, { mediaId: img.id, toAt: new Date("2038-01-01T00:00:01+01:00") }, data),
    ).rejects.toThrow(ValidationError);
    await expect(
      addScreenItem(b.ctx.a, s1.id, { mediaId: img.id, fromAt: new Date("2040-06-01T00:00:00Z") }, data),
    ).rejects.toThrow(/31 décembre 2037/);
    const item = await addScreenItem(
      b.ctx.a,
      s1.id,
      { mediaId: img.id, toAt: new Date("2037-12-31T23:59:00+01:00") },
      data,
    );
    // T08c : le 01/01/2038 00:00 (heure de Paris) est refusé, comme le dit le message.
    await expect(
      addScreenItem(b.ctx.a, s1.id, { mediaId: img.id, toAt: new Date("2038-01-01T00:00:00+01:00") }, data),
    ).rejects.toThrow(/31 décembre 2037/);
    await expect(updateScreenItem(b.ctx.a, item.id, { toAt: new Date("2039-01-01T00:00:00Z") }, data)).rejects.toThrow(
      ValidationError,
    );
  });

  it("éléments à la même position : ordre stable (date d'ajout, puis identifiant)", async () => {
    const s1 = await prepareScreen1();
    const img = await makeMedia(b.ids.A, "a.png");
    const first = await data.screenItems.add(b.ctx.a, s1.id, { mediaId: img.id, position: 0 });
    const second = await data.screenItems.add(b.ctx.a, s1.id, { mediaId: img.id, position: 0 });
    for (let i = 0; i < 3; i++) {
      expect((await data.screenItems.list(b.ctx.a, s1.id)).map((x) => x.id)).toEqual([first.id, second.id]);
    }
  });
});
