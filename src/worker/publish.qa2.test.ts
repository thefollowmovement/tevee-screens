// QA T08a (tour 2) : cas limites des correctifs — fin de tâche atomique
// (republication injectée à chaque moment de la fin de tâche, pendant la
// remise « à faire », bail repris par un autre worker), demande arrivée juste
// après la fin d'une tâche, republication en continu (progrès garanti, jamais
// d'échec), collectNow en échec puis réussite (compteur de modifications à
// chaque étape), bornes des dates (fin 2037), ordre stable à égalité.
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, ValidationError, type DataAccess } from "@/server/auth";
import type { Database } from "@/server/db";
import { alerts, jobs, media, screenItems, screens } from "@/server/db/schema";
import {
  addScreenItem,
  getPendingChanges,
  getPublicationState,
  getScreenContent,
  reorderScreenItems,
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
const publishJobs = () => b.handle.db.select().from(jobs).where(eq(jobs.type, "publish"));
const activePublishJobs = () =>
  b.handle.db
    .select()
    .from(jobs)
    .where(and(eq(jobs.type, "publish"), inArray(jobs.status, ["pending", "running", "waiting"])));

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
const playlistWrites = (since: number) =>
  b.mock
    .requests()
    .slice(since)
    .filter((r) => r.method !== "GET" && r.path.startsWith("/api/playlist"));

/** Remplace la base du worker par un proxy ; renvoie la fonction de restauration. */
function wrapWorkerDb(make: (real: Database) => Database) {
  const real = b.deps.db;
  b.deps.db = make(real);
  return () => {
    b.deps.db = real;
  };
}

const passThrough = (target: object, prop: string | symbol) => {
  const value = Reflect.get(target, prop, target) as unknown;
  return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
};

/** `hook(n)` après chaque lecture du compteur de demandes par la tâche (requête `select({ payload })`). */
function onCounterRead(hook: (n: number) => Promise<void>) {
  let reads = 0;
  return wrapWorkerDb(
    (real) =>
      new Proxy(real, {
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
                    await hook(reads);
                    return rows;
                  },
                }),
              };
            };
          }
          return passThrough(target, prop);
        },
      }) as Database,
  );
}

/** `hook` juste avant l'écriture qui passe une tâche à « réussi » (une fois). */
function beforeSucceededWrite(hook: () => Promise<void>) {
  let fired = false;
  return wrapWorkerDb(
    (real) =>
      new Proxy(real, {
        get(target, prop) {
          if (prop === "update") {
            return (table: typeof jobs) => {
              const builder = target.update(table);
              if (table !== jobs) return builder;
              return {
                set: (patch: Partial<typeof jobs.$inferInsert>) => {
                  if (fired || patch.status !== "succeeded") return builder.set(patch);
                  return {
                    where: (condition: Parameters<ReturnType<typeof builder.set>["where"]>[0]) => ({
                      returning: async (fields: { id: typeof jobs.id }) => {
                        fired = true;
                        await hook();
                        return target.update(jobs).set(patch).where(condition).returning(fields);
                      },
                    }),
                  };
                },
              };
            };
          }
          return passThrough(target, prop);
        },
      }) as Database,
  );
}

// ---------------------------------------------------------------------------
describe("QA tour 2 : republication injectée à chaque moment de la fin de tâche", () => {
  it("après la 1re lecture du compteur (avant l'envoi) : le contenu le plus récent part, réussite, une seule tâche", async () => {
    const s1 = await prepareScreen1();
    const img = await makeMedia(b.ids.A, "a.png");
    const img2 = await makeMedia(b.ids.A, "b.png");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: img.id }, data);
    const { job: j } = await requestPublish(b.ctx.a, s1.id, data);
    const restore = onCounterRead(async (n) => {
      if (n !== 1) return;
      await addScreenItem(b.ctx.a, s1.id, { mediaId: img2.id }, data);
      expect(await requestPublish(b.ctx.a, s1.id, data)).toMatchObject({ created: false, job: { id: j.id } });
      expect(await activePublishJobs()).toHaveLength(1);
    });
    const done = await runUntilDone(j.id);
    restore();
    expect(done.status).toBe("succeeded");
    expect(widgetsOf(s1.xiboPlaylistId!).map((w) => w.mediaIds[0])).toEqual([img.xiboMediaId, img2.xiboMediaId]);
    expect(await getPendingChanges(b.ctx.a, s1.id, data)).toBe(0);
    expect(await publishJobs()).toHaveLength(1);
  });

  it("juste avant l'écriture du succès (après la dernière relecture) : jamais « publié » sans le dernier contenu", async () => {
    const s1 = await prepareScreen1();
    const img = await makeMedia(b.ids.A, "a.png");
    const img2 = await makeMedia(b.ids.A, "b.png");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: img.id }, data);
    const { job: j } = await requestPublish(b.ctx.a, s1.id, data);
    const restore = beforeSucceededWrite(async () => {
      await addScreenItem(b.ctx.a, s1.id, { mediaId: img2.id }, data);
      expect(await requestPublish(b.ctx.a, s1.id, data)).toMatchObject({ created: false, job: { id: j.id } });
    });
    expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
    restore();
    const after = await job(j.id);
    expect(after.status).toBe("pending");
    expect(after.finishedAt).toBeNull();
    expect(after.attempts).toBe(0);
    expect((await getPublicationState(b.ctx.a, s1.id, data)).status).toBe("in_progress");
    expect(await getPendingChanges(b.ctx.a, s1.id, data)).toBe(1);
    expect(await activePublishJobs()).toHaveLength(1);

    expect((await runUntilDone(j.id)).status).toBe("succeeded");
    expect(widgetsOf(s1.xiboPlaylistId!).map((w) => w.mediaIds[0])).toEqual([img.xiboMediaId, img2.xiboMediaId]);
    expect(await getPendingChanges(b.ctx.a, s1.id, data)).toBe(0);
    expect(await publishJobs()).toHaveLength(1);
    expect(await b.handle.db.select().from(alerts).where(eq(alerts.targetId, j.id))).toEqual([]);
  });

  it("bail repris par un autre worker juste avant le succès : l'ancien worker n'écrit ni « réussi » ni « à faire »", async () => {
    const s1 = await prepareScreen1();
    await addScreenItem(b.ctx.a, s1.id, { mediaId: (await makeMedia(b.ids.A, "a.png")).id }, data);
    const { job: j } = await requestPublish(b.ctx.a, s1.id, data);
    const otherLease = new Date(Date.now() + 3_600_000);
    const restore = beforeSucceededWrite(async () => {
      await b.handle.db.update(jobs).set({ runAfter: otherLease }).where(eq(jobs.id, j.id));
    });
    await runNextJob(b.deps, JOB_HANDLERS);
    restore();
    const after = await job(j.id);
    expect(after.status).toBe("running");
    expect(after.runAfter?.getTime()).toBe(otherLease.getTime());
    expect(after.finishedAt).toBeNull();
  });

  it("republication pendant la remise « à faire » (tâche redemandée 3 fois de suite) : même tâche, rien de perdu", async () => {
    const s1 = await prepareScreen1();
    const img = await makeMedia(b.ids.A, "a.png");
    const item = await addScreenItem(b.ctx.a, s1.id, { mediaId: img.id, durationSeconds: 5 }, data);
    const { job: j } = await requestPublish(b.ctx.a, s1.id, data);
    // Une demande (avec une nouvelle durée) après CHAQUE lecture du compteur : les 3 tours sont redemandés.
    let duration = 5;
    const restore = onCounterRead(async () => {
      duration += 1;
      await updateScreenItem(b.ctx.a, item.id, { durationSeconds: duration }, data);
      await requestPublish(b.ctx.a, s1.id, data);
    });
    expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
    restore();
    const requeued = await job(j.id);
    expect(requeued.status).toBe("pending");
    expect(requeued.attempts).toBe(0);
    expect(requeued.finishedAt).toBeNull();
    const state = await getPublicationState(b.ctx.a, s1.id, data);
    expect(state.status).toBe("in_progress");
    expect(state.canRetry).toBe(false);
    // Le dernier tour a envoyé la durée lue à son début (avant-dernière demande).
    expect(widgetsOf(s1.xiboPlaylistId!)[0]!.duration).toBe(duration - 1);
    expect(await getPendingChanges(b.ctx.a, s1.id, data)).toBe(1);

    // Demande pendant que la tâche est « à faire » (remise en file) : même tâche, pas de doublon.
    await updateScreenItem(b.ctx.a, item.id, { durationSeconds: 42 }, data);
    expect(await requestPublish(b.ctx.a, s1.id, data)).toMatchObject({ created: false, job: { id: j.id } });
    expect(await activePublishJobs()).toHaveLength(1);

    expect((await runUntilDone(j.id)).status).toBe("succeeded");
    expect(widgetsOf(s1.xiboPlaylistId!)[0]!.duration).toBe(42);
    expect(await getPendingChanges(b.ctx.a, s1.id, data)).toBe(0);
    expect(await publishJobs()).toHaveLength(1);
  });

  it("republication en continu : jamais en échec ni « interrompue », chaque exécution envoie le contenu récent, finit dès l'arrêt des clics", async () => {
    const s1 = await prepareScreen1();
    const item = await addScreenItem(b.ctx.a, s1.id, { mediaId: (await makeMedia(b.ids.A, "a.png")).id, durationSeconds: 5 }, data);
    const { job: j } = await requestPublish(b.ctx.a, s1.id, data);
    let duration = 5;
    const restore = onCounterRead(async () => {
      duration += 1;
      await updateScreenItem(b.ctx.a, item.id, { durationSeconds: duration }, data);
      await requestPublish(b.ctx.a, s1.id, data);
    });
    // Plus d'exécutions que jobMaxAttempts : une remise en file ne compte pas comme un essai.
    const runs = b.deps.config.jobMaxAttempts + 2;
    for (let i = 0; i < runs; i++) {
      expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
      const current = await job(j.id);
      expect(current.status).toBe("pending");
      expect(current.attempts).toBe(0);
      // Progrès : Xibo a la durée lue au début du dernier tour de cette exécution.
      expect(widgetsOf(s1.xiboPlaylistId!)[0]!.duration).toBe(duration - 1);
      expect(await activePublishJobs()).toHaveLength(1);
    }
    restore();
    expect((await runUntilDone(j.id)).status).toBe("succeeded");
    expect(widgetsOf(s1.xiboPlaylistId!)[0]!.duration).toBe(duration);
    expect(await getPendingChanges(b.ctx.a, s1.id, data)).toBe(0);
    expect(await b.handle.db.select().from(alerts).where(eq(alerts.targetId, j.id))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
describe("QA tour 2 : demande au moment où la tâche se termine", () => {
  it("tâche terminée entre la lecture de la tâche active et l'incrément : nouvelle tâche, pas d'erreur d'index unique", async () => {
    const s1 = await prepareScreen1();
    await addScreenItem(b.ctx.a, s1.id, { mediaId: (await makeMedia(b.ids.A, "a.png")).id }, data);
    const { job: first } = await requestPublish(b.ctx.a, s1.id, data);
    await b.handle.db.update(jobs).set({ status: "running" }).where(eq(jobs.id, first.id));

    // Base qui, dans la transaction de la demande, termine la tâche active juste avant l'incrément.
    const real = b.handle.db;
    let fired = false;
    const racing = new Proxy(real, {
      get(target, prop) {
        if (prop === "transaction") {
          return (cb: (tx: unknown) => Promise<unknown>, config?: unknown) =>
            target.transaction(
              (tx) =>
                cb(
                  new Proxy(tx, {
                    get(t, p) {
                      if (p === "update") {
                        return (table: typeof jobs) => {
                          if (table !== jobs || fired) return t.update(table);
                          return {
                            set: (patch: Partial<typeof jobs.$inferInsert>) => ({
                              where: (condition: Parameters<ReturnType<ReturnType<typeof t.update>["set"]>["where"]>[0]) => ({
                                returning: async () => {
                                  fired = true;
                                  await t
                                    .update(jobs)
                                    .set({ status: "succeeded", finishedAt: new Date(), runAfter: null })
                                    .where(eq(jobs.id, first.id));
                                  return t.update(jobs).set(patch).where(condition).returning();
                                },
                              }),
                            }),
                          };
                        };
                      }
                      return passThrough(t, p);
                    },
                  }),
                ),
              config as never,
            );
        }
        return passThrough(target, prop);
      },
    }) as Database;

    const second = await requestPublish(b.ctx.a, s1.id, createDataAccess(racing));
    expect(fired).toBe(true);
    expect(second.created).toBe(true);
    expect(second.job.id).not.toBe(first.id);
    expect((await job(first.id)).status).toBe("succeeded");
    expect((await job(first.id)).payload).not.toHaveProperty("publishRequests");
    expect(await activePublishJobs()).toHaveLength(1);
    expect((await runUntilDone(second.job.id)).status).toBe("succeeded");
  });

  it("demande juste après la fin (réussie, en échec) : à chaque fois une nouvelle tâche, une seule active", async () => {
    const s1 = await prepareScreen1();
    await addScreenItem(b.ctx.a, s1.id, { mediaId: (await makeMedia(b.ids.A, "a.png")).id }, data);
    const ok = await requestPublish(b.ctx.a, s1.id, data);
    expect((await runUntilDone(ok.job.id)).status).toBe("succeeded");
    b.mock.control({ type: "http", path: `/api/displaygroup/${s1.xiboDisplayGroupId}/action/collectNow`, method: "POST", status: 500 });
    await addScreenItem(b.ctx.a, s1.id, { mediaId: (await makeMedia(b.ids.A, "b.png")).id }, data);
    const ko = await requestPublish(b.ctx.a, s1.id, data);
    expect(ko.created).toBe(true);
    expect((await runUntilDone(ko.job.id)).status).toBe("failed");
    b.mock.clearFaults();
    const again = await requestPublish(b.ctx.a, s1.id, data);
    const twice = await requestPublish(b.ctx.a, s1.id, data);
    expect(again.created).toBe(true);
    expect(twice).toMatchObject({ created: false, job: { id: again.job.id } });
    expect(await activePublishJobs()).toHaveLength(1);
    expect((await runUntilDone(again.job.id)).status).toBe("succeeded");
    expect(await getPendingChanges(b.ctx.a, s1.id, data)).toBe(0);
  });
});

// ---------------------------------------------------------------------------
describe("QA tour 2 : collectNow en échec puis réussite, compteur de modifications à chaque étape", () => {
  it("500 une fois sur collectNow (nouvel essai automatique) + modification entre-temps : compte juste à chaque étape", async () => {
    const s1 = await prepareScreen1();
    const img = await makeMedia(b.ids.A, "a.png");
    const img2 = await makeMedia(b.ids.A, "b.png");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: img.id }, data);
    expect(await getPendingChanges(b.ctx.a, s1.id, data)).toBe(1);
    b.mock.control({
      type: "http",
      path: `/api/displaygroup/${s1.xiboDisplayGroupId}/action/collectNow`,
      method: "POST",
      status: 500,
      times: 1,
    });
    const { job: j } = await requestPublish(b.ctx.a, s1.id, data);
    await runNextJob(b.deps, JOB_HANDLERS);
    const retrying = await job(j.id);
    expect(retrying.status).toBe("pending");
    expect(retrying.attempts).toBe(1);
    // Le contenu est dans la playlist mais l'écran n'a pas été prévenu : toujours « 1 modification ».
    expect(widgetsOf(s1.xiboPlaylistId!)).toHaveLength(1);
    expect(await getPendingChanges(b.ctx.a, s1.id, data)).toBe(1);
    expect((await screen(s1.id)).publishedAt).toBeNull();
    expect((await getPublicationState(b.ctx.a, s1.id, data)).status).toBe("in_progress");

    // Modification sans republier pendant l'attente du nouvel essai.
    await addScreenItem(b.ctx.a, s1.id, { mediaId: img2.id }, data);
    expect(await getPendingChanges(b.ctx.a, s1.id, data)).toBe(2);

    expect((await runUntilDone(j.id)).status).toBe("succeeded");
    // Le nouvel essai relit la liste : les deux éléments sont publiés.
    expect(widgetsOf(s1.xiboPlaylistId!).map((w) => w.mediaIds[0])).toEqual([img.xiboMediaId, img2.xiboMediaId]);
    expect(await getPendingChanges(b.ctx.a, s1.id, data)).toBe(0);
    expect((await screen(s1.id)).publishedAt).not.toBeNull();
  });

  it("collectNow trop lent (délai dépassé) puis rétabli : pas de « publié » ni de compteur à 0 avant la réussite", async () => {
    const s1 = await prepareScreen1();
    await addScreenItem(b.ctx.a, s1.id, { mediaId: (await makeMedia(b.ids.A, "a.png")).id }, data);
    b.mock.control({
      type: "http",
      path: `/api/displaygroup/${s1.xiboDisplayGroupId}/action/collectNow`,
      method: "POST",
      delayMs: 1500,
      times: 1,
    });
    const { job: j } = await requestPublish(b.ctx.a, s1.id, data);
    await runNextJob(b.deps, JOB_HANDLERS);
    const after = await job(j.id);
    expect(["pending", "failed"]).toContain(after.status);
    expect(await getPendingChanges(b.ctx.a, s1.id, data)).toBe(1);
    expect((await getPublicationState(b.ctx.a, s1.id, data)).status).not.toBe("succeeded");
    if (after.status === "pending") {
      expect((await runUntilDone(j.id)).status).toBe("succeeded");
    } else {
      expect((await runUntilDone((await requestPublish(b.ctx.a, s1.id, data)).job.id)).status).toBe("succeeded");
    }
    expect(widgetsOf(s1.xiboPlaylistId!)).toHaveLength(1);
    expect(await getPendingChanges(b.ctx.a, s1.id, data)).toBe(0);
  });
});

// ---------------------------------------------------------------------------
describe("QA tour 2 : bornes des dates (fin 2037, heure de Paris)", () => {
  it("31/12/2037 23:59 accepté (début et fin), publié une fois sans renvoi ; 01/01/2038 00:00 refusé", async () => {
    const s1 = await prepareScreen1();
    const img = await makeMedia(b.ids.A, "a.png");
    const img2 = await makeMedia(b.ids.A, "b.png");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: img.id, toAt: new Date("2037-12-31T23:59:00+01:00") }, data);
    await addScreenItem(
      b.ctx.a,
      s1.id,
      { mediaId: img2.id, fromAt: new Date("2037-12-31T23:00:00+01:00"), toAt: new Date("2037-12-31T23:59:00+01:00") },
      data,
    );
    // T08c : le 01/01/2038 00:00 (heure de Paris) est refusé, comme le dit le message.
    for (const bad of [new Date("2038-01-01T00:00:00+01:00"), new Date("2038-01-01T00:00:01+01:00"), new Date("2038-01-19T03:14:08Z"), new Date("2100-01-01T00:00:00Z")]) {
      await expect(addScreenItem(b.ctx.a, s1.id, { mediaId: img.id, toAt: bad }, data)).rejects.toThrow(ValidationError);
      await expect(addScreenItem(b.ctx.a, s1.id, { mediaId: img.id, fromAt: bad }, data)).rejects.toThrow(
        /31 décembre 2037/,
      );
    }
    const { job: j } = await requestPublish(b.ctx.a, s1.id, data);
    expect((await runUntilDone(j.id)).status).toBe("succeeded");
    const w = widgetsOf(s1.xiboPlaylistId!);
    expect(w.map((x) => [x.fromDt, x.toDt])).toEqual([
      [null, "2037-12-31 23:59:00"],
      ["2037-12-31 23:00:00", "2037-12-31 23:59:00"],
    ]);
    const since = b.mock.requests().length;
    const { job: j2 } = await requestPublish(b.ctx.a, s1.id, data);
    expect((await runUntilDone(j2.id)).status).toBe("succeeded");
    expect(playlistWrites(since)).toEqual([]);
  });

  it("modifier une période existante au-delà de 2037 : refus, rien de changé en base", async () => {
    const s1 = await prepareScreen1();
    const item = await addScreenItem(
      b.ctx.a,
      s1.id,
      { mediaId: (await makeMedia(b.ids.A, "a.png")).id, fromAt: new Date("2037-06-01T00:00:00+02:00") },
      data,
    );
    await expect(
      updateScreenItem(b.ctx.a, item.id, { toAt: new Date("2038-01-01T00:00:01+01:00") }, data),
    ).rejects.toThrow(ValidationError);
    const [row] = await b.handle.db.select().from(screenItems).where(eq(screenItems.id, item.id));
    expect(row!.toAt).toBeNull();
  });
});

// ---------------------------------------------------------------------------
describe("QA tour 2 : ordre stable à positions égales", () => {
  it("positions égales : la publication suit l'ordre de la liste, et republier n'envoie aucun réordonnancement", async () => {
    const s1 = await prepareScreen1();
    const m = [await makeMedia(b.ids.A, "a.png"), await makeMedia(b.ids.A, "b.png"), await makeMedia(b.ids.A, "c.png")];
    for (const x of m) await data.screenItems.add(b.ctx.a, s1.id, { mediaId: x.id, position: 0 });
    const listed = (await data.screenItems.list(b.ctx.a, s1.id)).map((i) => i.mediaId);
    expect((await getScreenContent(b.ctx.a, s1.id, data)).items.map((i) => i.mediaId)).toEqual(listed);
    const byId = new Map(m.map((x) => [x.id, x.xiboMediaId]));

    const { job: j } = await requestPublish(b.ctx.a, s1.id, data);
    expect((await runUntilDone(j.id)).status).toBe("succeeded");
    expect(widgetsOf(s1.xiboPlaylistId!).map((w) => w.mediaIds[0])).toEqual(listed.map((id) => byId.get(id)));
    expect(await getPendingChanges(b.ctx.a, s1.id, data)).toBe(0);

    for (let i = 0; i < 2; i++) {
      const since = b.mock.requests().length;
      const { job: again } = await requestPublish(b.ctx.a, s1.id, data);
      expect((await runUntilDone(again.id)).status).toBe("succeeded");
      expect(playlistWrites(since)).toEqual([]);
    }
  });

  it("positions égales puis réordonner : l'ordre demandé est appliqué tel quel", async () => {
    const s1 = await prepareScreen1();
    const m = [await makeMedia(b.ids.A, "a.png"), await makeMedia(b.ids.A, "b.png")];
    const items = [];
    for (const x of m) items.push(await data.screenItems.add(b.ctx.a, s1.id, { mediaId: x.id, position: 3 }));
    const reversed = [items[1]!.id, items[0]!.id];
    await reorderScreenItems(b.ctx.a, s1.id, reversed, data);
    expect((await data.screenItems.list(b.ctx.a, s1.id)).map((i) => i.id)).toEqual(reversed);
    const { job: j } = await requestPublish(b.ctx.a, s1.id, data);
    expect((await runUntilDone(j.id)).status).toBe("succeeded");
    expect(widgetsOf(s1.xiboPlaylistId!).map((w) => w.mediaIds[0])).toEqual([m[1]!.xiboMediaId, m[0]!.xiboMediaId]);
  });
});
