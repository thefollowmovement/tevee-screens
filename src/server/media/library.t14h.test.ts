// T14h : dernières lectures non bornées de la médiathèque.
// - `mediaStateById` (dépôt de fichier) ne lit plus que la dernière tâche et la
//   tâche active du média (`jobs.latestMediaJobs`), même état qu'avant ;
// - `listBlockedDeletions` (admin global) ne lit plus que les médias « en cours
//   de suppression » (filtre de la base) et leurs dernières tâches de
//   suppression, même résultat qu'avant ;
// - après « Débloquer », la carte du commerçant repasse à « Prêt ».
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AccessDeniedError,
  createDataAccess,
  NotFoundError,
  ValidationError,
  type AccessContext,
  type DataAccess,
  type Job,
  type Media,
} from "@/server/auth";
import { jobs, media as mediaTable } from "@/server/db/schema";
import { createDeleteMediaHandler, createUploadMediaHandler } from "@/worker/jobs/media";
import { runNextJob, type JobHandlers } from "@/worker/jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "@/worker/test-utils";
import { deleteMedia } from "./delete";
import { importMedia, type MediaServiceDeps } from "./import";
import {
  listBlockedDeletions,
  listLibrary,
  mediaState,
  mediaStateById,
  unblockMedia,
  type BlockedDeletion,
  type MediaState,
} from "./library";
import { MAGIC } from "./test-samples";
import { NO_MEDIA_TOOLS } from "./tools";

let b: Bench;
let data: DataAccess;

beforeEach(async () => {
  b = await createBench();
  data = createDataAccess(b.handle.db);
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

const deps = (): MediaServiceDeps => ({ data, storageDir: b.deps.config.storageDir, tools: async () => NO_MEDIA_TOOLS });
const actingAs = (clientId: string): AccessContext => ({ ...b.ctx.admin, actingAsClientId: clientId });
const gerantOf = (clientId: string): AccessContext => ({
  userId: "gerant-t14h",
  role: "client",
  clientId,
  restaurantIds: [b.ids.restaurantA],
});
const T0 = new Date("2026-03-29T01:30:00+01:00").getTime(); // juste avant le passage à l'heure d'été
const MIN = 60_000;
/** Médias créés avant toutes leurs tâches (comme en vrai). */
const CREATED = new Date(T0 - 10_000 * MIN);

async function addMedia(clientId: string, name: string, extra: Partial<Media> = {}): Promise<Media> {
  const [row] = await b.handle.db
    .insert(mediaTable)
    .values({ clientId, name, type: "image", sizeBytes: 10, mimeType: "image/png", createdAt: CREATED, ...extra })
    .returning();
  return row!;
}

type JobSeed = {
  clientId: string;
  type: Job["type"];
  status: Job["status"];
  mediaId: unknown;
  at: number;
  error?: string | null;
};
async function addJobs(seeds: JobSeed[]): Promise<void> {
  for (let i = 0; i < seeds.length; i += 200) {
    await b.handle.db.insert(jobs).values(
      seeds.slice(i, i + 200).map((s) => ({
        clientId: s.clientId,
        type: s.type,
        status: s.status,
        payload: { mediaId: s.mediaId },
        error: s.error ?? null,
        createdAt: new Date(s.at),
        createdByRole: "client" as const,
      })),
    );
  }
}
/** `n` vieilles tâches terminées (alternativement réussies et en échec), toutes avant `T0`. */
const history = (clientId: string, mediaId: string, type: Job["type"], n: number, label = "ancienne"): JobSeed[] =>
  Array.from({ length: n }, (_, i) => ({
    clientId,
    type,
    mediaId,
    status: i % 2 === 0 ? ("succeeded" as const) : ("failed" as const),
    error: i % 2 === 0 ? null : `Xibo est en erreur (code 500), ${label} ${i}.`,
    at: T0 - (n - i) * MIN,
  }));

/** Copie de `jobsByMedia` d'avant T14h (tâches triées de la plus récente à la plus ancienne). */
function oldJobsByMedia(list: Job[]) {
  const latest = new Map<string, Job>();
  const active = new Map<string, Job>();
  for (const job of list) {
    if (job.type !== "upload_media" && job.type !== "delete_media") continue;
    const id = job.payload.mediaId;
    if (typeof id !== "string") continue;
    if (!latest.has(id)) latest.set(id, job);
    if (["pending", "running", "waiting"].includes(job.status) && !active.has(id)) active.set(id, job);
  }
  return { latest, active };
}

/** Ancien calcul de `mediaStateById` : toutes les tâches du client créées depuis le média. */
async function oldStateById(ctx: AccessContext, mediaId: string): Promise<MediaState> {
  const media = await data.media.get(ctx, mediaId);
  const list = (await data.jobs.list(ctx, { createdSince: media.createdAt })).filter(
    (job) => job.payload.mediaId === media.id,
  );
  const { latest, active } = oldJobsByMedia(list);
  return mediaState(media, latest.get(media.id), active.get(media.id));
}

/** Ancien calcul de `listBlockedDeletions` : tous les médias, toutes les tâches de suppression. */
async function oldBlocked(ctx: AccessContext): Promise<BlockedDeletion[]> {
  const [rows, deletions] = await Promise.all([data.media.list(ctx), data.jobs.list(ctx, { type: "delete_media" })]);
  const { latest, active } = oldJobsByMedia(deletions);
  return rows
    .filter((m) => m.deletingAt !== null && !active.has(m.id))
    .map((m) => ({
      id: m.id,
      name: m.name,
      clientId: m.clientId,
      deletingAt: m.deletingAt!,
      lastError: latest.get(m.id)?.error ?? null,
    }));
}

/** Données d'accès espionnées : interdit la lecture de tout l'historique des tâches et de tous les médias. */
function boundedData(): { data: DataAccess; mediaListOptions: unknown[] } {
  const mediaListOptions: unknown[] = [];
  const real = data;
  return {
    mediaListOptions,
    data: {
      ...real,
      jobs: {
        ...real.jobs,
        list: async () => {
          throw new Error("lecture de tout l'historique des tâches");
        },
      },
      media: {
        ...real.media,
        list: async (ctx, options = {}) => {
          mediaListOptions.push(options);
          return real.media.list(ctx, options);
        },
      },
    },
  };
}

describe("mediaStateById : lecture bornée (T14h)", () => {
  async function seed() {
    const A = b.ids.A;
    const m = {
      ready: await addMedia(A, "Prêt", { xiboMediaId: 7 }),
      uploading: await addMedia(A, "En envoi"),
      uploadFailed: await addMedia(A, "Échec envoi"),
      deleting: await addMedia(A, "En suppression", { deletingAt: new Date(T0) }),
      deleteFailed: await addMedia(A, "Échec suppression", { xiboMediaId: 8 }),
      blocked: await addMedia(A, "Bloqué", { deletingAt: new Date(T0) }),
      activeNotLatest: await addMedia(A, "Active plus ancienne"),
      none: await addMedia(A, "Sans tâche"),
    };
    await addJobs([
      ...history(A, m.ready.id, "upload_media", 300),
      { clientId: A, type: "upload_media", status: "succeeded", mediaId: m.ready.id, at: T0 + MIN },
      ...history(A, m.uploading.id, "upload_media", 200),
      { clientId: A, type: "upload_media", status: "running", mediaId: m.uploading.id, at: T0 + MIN },
      ...history(A, m.uploadFailed.id, "upload_media", 100),
      { clientId: A, type: "upload_media", status: "failed", mediaId: m.uploadFailed.id, at: T0 + MIN, error: "Le fichier de ce média est introuvable sur le serveur : importez-le de nouveau." },
      ...history(A, m.deleting.id, "upload_media", 50),
      { clientId: A, type: "delete_media", status: "pending", mediaId: m.deleting.id, at: T0 + MIN },
      ...history(A, m.deleteFailed.id, "delete_media", 50),
      { clientId: A, type: "delete_media", status: "failed", mediaId: m.deleteFailed.id, at: T0 + MIN, error: "Xibo n'a pas supprimé le média (code 503)" },
      ...history(A, m.blocked.id, "delete_media", 50),
      { clientId: A, type: "delete_media", status: "failed", mediaId: m.blocked.id, at: T0 + 2 * MIN, error: "Xibo indique que ce média est encore utilisé (layout 4)." },
      { clientId: A, type: "upload_media", status: "waiting", mediaId: m.activeNotLatest.id, at: T0 },
      { clientId: A, type: "delete_media", status: "failed", mediaId: m.activeNotLatest.id, at: T0 + MIN },
      // Autres types de tâches qui citent un média : sans effet.
      { clientId: A, type: "publish", status: "running", mediaId: m.none.id, at: T0 + 5 * MIN },
    ]);
    return m;
  }

  it("même état que l'ancien calcul pour chaque cas, malgré des centaines d'anciennes tâches (client, gérant, admin)", async () => {
    const m = await seed();
    const expectedKinds = {
      ready: "ready",
      uploading: "uploading",
      uploadFailed: "upload_failed",
      deleting: "deleting",
      deleteFailed: "delete_failed",
      blocked: "delete_failed",
      activeNotLatest: "uploading",
      none: "not_sent",
    };
    for (const ctx of [b.ctx.a, gerantOf(b.ids.A), actingAs(b.ids.A), b.ctx.admin]) {
      const kinds: Record<string, string> = {};
      for (const [key, media] of Object.entries(m)) {
        const now = await mediaStateById(ctx, media.id, deps());
        expect(now.media.id).toBe(media.id);
        expect(now.state).toEqual(await oldStateById(ctx, media.id));
        kinds[key] = now.state.kind;
      }
      expect(kinds).toEqual(expectedKinds);
    }
    expect((await mediaStateById(b.ctx.a, m.blocked.id, deps())).state).toMatchObject({ blocked: true });
  });

  it("ne lit plus la liste des tâches du client", async () => {
    const m = await seed();
    const expected = await oldStateById(b.ctx.a, m.uploadFailed.id);
    data = boundedData().data;
    expect((await mediaStateById(b.ctx.a, m.uploadFailed.id, deps())).state).toEqual(expected);
  });

  it("isolation : média de A « introuvable » pour B et pour l'admin dans l'espace de B ; une tâche de B n'influence pas l'état", async () => {
    const m = await seed();
    // Tâche de B (identifiant forgé) plus récente que tout, sur un média de A.
    await addJobs([{ clientId: b.ids.B, type: "upload_media", status: "running", mediaId: m.ready.id, at: T0 + 60 * MIN }]);
    await expect(mediaStateById(b.ctx.b, m.ready.id, deps())).rejects.toThrow(NotFoundError);
    await expect(mediaStateById(actingAs(b.ids.B), m.ready.id, deps())).rejects.toThrow(NotFoundError);
    await expect(mediaStateById(gerantOf(b.ids.B), m.ready.id, deps())).rejects.toThrow(NotFoundError);
    expect((await mediaStateById(b.ctx.a, m.ready.id, deps())).state).toEqual({ kind: "ready" });
  });
});

describe("listBlockedDeletions : lecture bornée (T14h)", () => {
  async function seed() {
    const { A, B } = b.ids;
    const m = {
      normalA: await addMedia(A, "Normal A", { xiboMediaId: 11 }),
      normalB: await addMedia(B, "Normal B", { xiboMediaId: 12 }),
      // Bloqué, plusieurs anciennes tâches de suppression : l'erreur est celle de la dernière.
      blockedA: await addMedia(A, "Bloqué A", { deletingAt: new Date(T0 + 30 * MIN) }),
      // Bloqué, une tâche d'envoi en échec plus récente que la dernière suppression : sans effet.
      blockedUploadAfter: await addMedia(A, "Bloqué envoi après", { deletingAt: new Date(T0 + 30 * MIN) }),
      // Bloqué sans aucune tâche : listé, sans erreur.
      blockedNoJob: await addMedia(B, "Bloqué sans tâche", { deletingAt: new Date(T0 + 40 * MIN) }),
      // En cours de suppression avec tâche active (plus ancienne que la dernière) : pas listé.
      activeDelete: await addMedia(B, "Suppression active", { deletingAt: new Date(T0 + 30 * MIN) }),
      // Normal, avec des tâches de suppression en échec : pas listé.
      deleteFailedNotBlocked: await addMedia(A, "Échec non bloqué", { xiboMediaId: 13 }),
      blockedB: await addMedia(B, "Bloqué B", { deletingAt: new Date(T0 + 50 * MIN) }),
    };
    await addJobs([
      ...history(A, m.normalA.id, "upload_media", 100),
      ...history(B, m.normalB.id, "delete_media", 100, "normal B"),
      ...history(A, m.blockedA.id, "delete_media", 120, "bloqué A"),
      { clientId: A, type: "delete_media", status: "failed", mediaId: m.blockedA.id, at: T0 + 20 * MIN, error: "Dernière erreur de A." },
      ...history(A, m.blockedUploadAfter.id, "delete_media", 10, "envoi après"),
      { clientId: A, type: "delete_media", status: "failed", mediaId: m.blockedUploadAfter.id, at: T0 + 10 * MIN, error: "Erreur de suppression." },
      { clientId: A, type: "upload_media", status: "failed", mediaId: m.blockedUploadAfter.id, at: T0 + 25 * MIN, error: "Erreur d'envoi plus récente." },
      { clientId: B, type: "delete_media", status: "waiting", mediaId: m.activeDelete.id, at: T0 + 5 * MIN },
      { clientId: B, type: "delete_media", status: "failed", mediaId: m.activeDelete.id, at: T0 + 15 * MIN, error: "x" },
      ...history(A, m.deleteFailedNotBlocked.id, "delete_media", 40, "non bloqué"),
      ...history(B, m.blockedB.id, "delete_media", 60, "bloqué B"),
      { clientId: B, type: "delete_media", status: "failed", mediaId: m.blockedB.id, at: T0 + 45 * MIN, error: null },
      // Tâche de suppression avec un identifiant qui n'est pas du texte : ignorée.
      { clientId: A, type: "delete_media", status: "pending", mediaId: 42, at: T0 + 90 * MIN },
    ]);
    return m;
  }

  it("résultat identique à l'ancien calcul (plusieurs clients, anciennes tâches multiples)", async () => {
    const m = await seed();
    const now = await listBlockedDeletions(b.ctx.admin, deps());
    expect(now).toEqual(await oldBlocked(b.ctx.admin));
    const byId = new Map(now.map((x) => [x.id, x]));
    expect(new Set(byId.keys())).toEqual(new Set([m.blockedA.id, m.blockedUploadAfter.id, m.blockedNoJob.id, m.blockedB.id]));
    expect(byId.get(m.blockedA.id)).toEqual({
      id: m.blockedA.id,
      name: "Bloqué A",
      clientId: b.ids.A,
      deletingAt: new Date(T0 + 30 * MIN),
      lastError: "Dernière erreur de A.",
    });
    expect(byId.get(m.blockedUploadAfter.id)?.lastError).toBe("Erreur de suppression.");
    expect(byId.get(m.blockedNoJob.id)?.lastError).toBeNull();
    expect(byId.get(m.blockedB.id)?.lastError).toBeNull();
  });

  it("ne lit que les médias « en cours de suppression » et jamais toute la liste des tâches", async () => {
    await seed();
    const expected = await oldBlocked(b.ctx.admin);
    const spy = boundedData();
    data = spy.data;
    expect(await listBlockedDeletions(b.ctx.admin, deps())).toEqual(expected);
    expect(spy.mediaListOptions).toEqual([{ deletingOnly: true }]);
  });

  it("au plus la dernière tâche de suppression et la tâche de suppression active de chaque média", async () => {
    const m = await seed();
    const ids = [m.blockedA.id, m.activeDelete.id, m.blockedUploadAfter.id];
    const rows = await data.jobs.latestMediaJobs(b.ctx.admin, ids, { type: "delete_media" });
    expect(rows.every((j) => j.type === "delete_media")).toBe(true);
    const perMedia = (id: string) => rows.filter((j) => j.payload.mediaId === id).map((j) => j.status);
    expect(perMedia(m.blockedA.id)).toEqual(["failed"]);
    expect(perMedia(m.activeDelete.id)).toEqual(["failed", "waiting"]);
    expect(perMedia(m.blockedUploadAfter.id)).toEqual(["failed"]);
    const uploads = await data.jobs.latestMediaJobs(b.ctx.admin, ids, { type: "upload_media" });
    expect(uploads.map((j) => j.error)).toEqual(["Erreur d'envoi plus récente."]);
    await expect(
      data.jobs.latestMediaJobs(b.ctx.admin, ids, { type: "publish" as unknown as "upload_media" }),
    ).rejects.toThrow(ValidationError);
  });

  it("toujours refusé à un client, à un gérant et à l'admin dans l'espace d'un client", async () => {
    await seed();
    for (const ctx of [b.ctx.a, b.ctx.b, gerantOf(b.ids.A), actingAs(b.ids.A), actingAs(b.ids.B)]) {
      await expect(listBlockedDeletions(ctx, deps())).rejects.toThrow(AccessDeniedError);
    }
    await expect(listBlockedDeletions(null as unknown as AccessContext, deps())).rejects.toThrow(AccessDeniedError);
  });
});

describe("isolation des nouvelles options de la garde (T14h)", () => {
  it("media.list({ deletingOnly }) : seulement les médias « en cours de suppression » du périmètre", async () => {
    const { A, B } = b.ids;
    const deletingA = await addMedia(A, "Supp A", { deletingAt: new Date(T0) });
    await addMedia(A, "Normal A");
    const deletingB = await addMedia(B, "Supp B", { deletingAt: new Date(T0) });
    await addMedia(B, "Normal B");
    const ids = async (ctx: AccessContext) => (await data.media.list(ctx, { deletingOnly: true })).map((x) => x.id).sort();
    expect(await ids(b.ctx.a)).toEqual([deletingA.id]);
    expect(await ids(gerantOf(A))).toEqual([deletingA.id]);
    expect(await ids(actingAs(A))).toEqual([deletingA.id]);
    expect(await ids(b.ctx.b)).toEqual([deletingB.id]);
    expect(await ids(actingAs(B))).toEqual([deletingB.id]);
    expect(await ids(b.ctx.admin)).toEqual([deletingA.id, deletingB.id].sort());
    // Combiné avec `ids` : un identifiant d'un autre client reste ignoré.
    expect((await data.media.list(b.ctx.b, { deletingOnly: true, ids: [deletingA.id] })).map((x) => x.id)).toEqual([]);
    await expect(data.media.list(null as unknown as AccessContext, { deletingOnly: true })).rejects.toThrow();
  });

  it("jobs.latestMediaJobs({ type }) : jamais une tâche d'un autre client", async () => {
    const { A, B } = b.ids;
    const mediaA = await addMedia(A, "A", { deletingAt: new Date(T0) });
    await addJobs([
      { clientId: A, type: "delete_media", status: "failed", mediaId: mediaA.id, at: T0, error: "A" },
      // Tâche de B qui cite (identifiant forgé) le média de A, plus récente.
      { clientId: B, type: "delete_media", status: "failed", mediaId: mediaA.id, at: T0 + MIN, error: "B" },
    ]);
    const errors = async (ctx: AccessContext) =>
      (await data.jobs.latestMediaJobs(ctx, [mediaA.id], { type: "delete_media" })).map((j) => j.error);
    expect(await errors(b.ctx.a)).toEqual(["A"]);
    expect(await errors(gerantOf(A))).toEqual(["A"]);
    expect(await errors(actingAs(A))).toEqual(["A"]);
    expect(await errors(b.ctx.b)).toEqual(["B"]);
    expect(await errors(actingAs(B))).toEqual(["B"]);
  });
});

describe("« Débloquer » : la carte du commerçant repasse à « Prêt » (reprise T07b)", () => {
  const handlers = (): JobHandlers => ({
    upload_media: createUploadMediaHandler({ tools: async () => NO_MEDIA_TOOLS }),
    delete_media: createDeleteMediaHandler(),
  });
  const runAll = async (max = 20) => {
    for (let i = 0; i < max && (await runNextJob(b.deps, handlers())); i++) {
      // tâches prêtes
    }
  };
  const stateOf = async (ctx: AccessContext, id: string) =>
    (await listLibrary(ctx, {}, deps())).find((i) => i.id === id)?.state;
  async function fault(command: Record<string, unknown>) {
    const response = await fetch(`${b.mock.url}/__control/fault`, { method: "POST", body: JSON.stringify(command) });
    expect(response.ok).toBe(true);
  }
  const clearFaults = () => fetch(`${b.mock.url}/__control/fault`, { method: "DELETE" });

  /** Média envoyé puis bloqué en suppression par le worker (DELETE coupé et relecture impossible). */
  async function blockedByWorker(ctx: AccessContext = b.ctx.a) {
    const { media } = await importMedia(ctx, { fileName: "Bloqué.png", buffer: MAGIC.png() }, deps());
    await runAll();
    expect((await stateOf(ctx, media.id))?.kind).toBe("ready");
    await fault({ type: "http", path: "/api/library/*", method: "DELETE", network: true });
    await fault({ type: "http", path: "/api/library", method: "GET", status: 500, skip: 1 });
    await deleteMedia(ctx, media.id, deps());
    await runAll();
    await clearFaults();
    expect(await stateOf(ctx, media.id)).toMatchObject({ kind: "delete_failed", blocked: true });
    return media;
  }

  it("bloqué par le worker, puis débloqué : « Prêt » dans la médiathèque et pour le dépôt de fichier", async () => {
    const media = await blockedByWorker();
    expect((await listBlockedDeletions(b.ctx.admin, deps())).map((m) => m.id)).toEqual([media.id]);
    await unblockMedia(b.ctx.admin, media.id, deps());
    expect(await listBlockedDeletions(b.ctx.admin, deps())).toEqual([]);
    expect(await stateOf(b.ctx.a, media.id)).toEqual({ kind: "ready" });
    expect(await stateOf(actingAs(b.ids.A), media.id)).toEqual({ kind: "ready" });
    expect((await mediaStateById(b.ctx.a, media.id, deps())).state).toEqual({ kind: "ready" });
    // L'historique est gardé : la tâche reste en échec avec son erreur, marquée débloquée.
    const [job] = await b.handle.db.select().from(jobs).where(eq(jobs.type, "delete_media"));
    expect(job!.status).toBe("failed");
    expect(job!.error).not.toBeNull();
    expect(job!.payload).toMatchObject({ mediaId: media.id, unblockedAt: expect.any(String) });
  });

  it("un nouvel échec de suppression APRÈS le déblocage est de nouveau affiché", async () => {
    const media = await blockedByWorker();
    await unblockMedia(b.ctx.admin, media.id, deps());
    // Xibo répond 500 mais garde le média : échec clair, l'état est levé par le worker.
    await fault({ type: "http", path: "/api/library/*", method: "DELETE", status: 500, times: 50 });
    await deleteMedia(b.ctx.a, media.id, deps());
    await runAll();
    await clearFaults();
    expect(await stateOf(b.ctx.a, media.id)).toMatchObject({ kind: "delete_failed", blocked: false });
    expect((await mediaStateById(b.ctx.a, media.id, deps())).state).toMatchObject({ kind: "delete_failed", blocked: false });
  });

  it("débloqué alors qu'il n'est plus relié aux écrans : « Pas envoyé » (plus « Suppression en échec »)", async () => {
    const media = await addMedia(b.ids.A, "Plus relié", { deletingAt: new Date(T0) });
    await addJobs([
      { clientId: b.ids.A, type: "upload_media", status: "succeeded", mediaId: media.id, at: T0 - MIN },
      { clientId: b.ids.A, type: "delete_media", status: "failed", mediaId: media.id, at: T0, error: "Erreur inattendue." },
    ]);
    expect(await stateOf(b.ctx.a, media.id)).toMatchObject({ kind: "delete_failed", blocked: true });
    await unblockMedia(b.ctx.admin, media.id, deps());
    expect(await stateOf(b.ctx.a, media.id)).toEqual({ kind: "not_sent" });
  });

  it("isolation : débloquer un média de A ne marque jamais une tâche de B ; B ne peut rien débloquer", async () => {
    const media = await addMedia(b.ids.A, "A bloqué", { deletingAt: new Date(T0), xiboMediaId: 21 });
    const mediaB = await addMedia(b.ids.B, "B échec", { xiboMediaId: 22 });
    await addJobs([
      { clientId: b.ids.A, type: "delete_media", status: "failed", mediaId: media.id, at: T0, error: "A" },
      // Tâche de B qui cite le média de A (forgée) et vraie tâche de B.
      { clientId: b.ids.B, type: "delete_media", status: "failed", mediaId: media.id, at: T0, error: "B forgée" },
      { clientId: b.ids.B, type: "delete_media", status: "failed", mediaId: mediaB.id, at: T0, error: "B" },
    ]);
    await expect(unblockMedia(b.ctx.b, media.id, deps())).rejects.toThrow(NotFoundError);
    await expect(unblockMedia(actingAs(b.ids.B), media.id, deps())).rejects.toThrow(NotFoundError);
    await expect(unblockMedia(b.ctx.a, media.id, deps())).rejects.toThrow(AccessDeniedError);
    await expect(unblockMedia(actingAs(b.ids.A), media.id, deps())).rejects.toThrow(AccessDeniedError);
    // Rien n'a été marqué par ces refus.
    const marked = async () =>
      (await b.handle.db.select().from(jobs)).filter((j) => j.payload.unblockedAt !== undefined).map((j) => j.error);
    expect(await marked()).toEqual([]);
    await unblockMedia(b.ctx.admin, media.id, deps());
    expect(await marked()).toEqual(["A"]);
    expect(await stateOf(b.ctx.a, media.id)).toEqual({ kind: "ready" });
    expect(await stateOf(b.ctx.b, mediaB.id)).toMatchObject({ kind: "delete_failed", blocked: false });
  });

  it("média déjà débloqué : « Débloquer » de nouveau ne change rien", async () => {
    const media = await addMedia(b.ids.A, "Échec simple", { xiboMediaId: 31 });
    await addJobs([{ clientId: b.ids.A, type: "delete_media", status: "failed", mediaId: media.id, at: T0, error: "x" }]);
    await unblockMedia(b.ctx.admin, media.id, deps());
    expect(await stateOf(b.ctx.a, media.id)).toMatchObject({ kind: "delete_failed", blocked: false });
  });
});
