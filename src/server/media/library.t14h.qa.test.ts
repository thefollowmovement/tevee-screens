// T14h — tests QA (cas limites), indépendants des tests du développeur :
// - nouvelles options de la garde (`media.list({ deletingOnly })`,
//   `jobs.latestMediaJobs(ctx, ids, { type })`) : clients A/B, gérant, admin
//   dans un espace, identifiants forgés, liste vide, doublons, 1 500 identifiants ;
// - marqueur `payload.unblockedAt` : jamais posé par un client (garde, création
//   de tâche), jamais posé sur un autre client, sur un envoi ou sur un autre média ;
//   seule une chaîne compte ;
// - déblocage puis « Réessayer la suppression » (réussie, puis de nouveau bloquée) ;
// - tâche active pendant le déblocage → refus, rien n'est marqué ;
// - parcours contre le Xibo simulé : bloqué par le worker → Débloquer → « Prêt »
//   pour la médiathèque ET pour le dépôt de fichier, y compris autour du
//   changement d'heure d'octobre.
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
import { listBlockedDeletions, listLibrary, mediaState, mediaStateById, unblockMedia } from "./library";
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
const gerantOf = (clientId: string, restaurantId: string): AccessContext => ({
  userId: "gerant-t14h-qa",
  role: "client",
  clientId,
  restaurantIds: [restaurantId],
});
/** Dimanche 25 octobre 2026, 02:30 (heure d'hiver, deuxième passage) à Paris. */
const T0 = new Date("2026-10-25T01:30:00Z").getTime();
const MIN = 60_000;

async function addMedia(clientId: string, name: string, extra: Partial<Media> = {}): Promise<Media> {
  const [row] = await b.handle.db
    .insert(mediaTable)
    .values({ clientId, name, type: "image", sizeBytes: 10, mimeType: "image/png", createdAt: new Date(T0 - 1000 * MIN), ...extra })
    .returning();
  return row!;
}
async function addJob(values: {
  clientId: string;
  type: Job["type"];
  status: Job["status"];
  payload: Record<string, unknown>;
  at: number;
  error?: string | null;
}): Promise<Job> {
  const [row] = await b.handle.db
    .insert(jobs)
    .values({
      clientId: values.clientId,
      type: values.type,
      status: values.status,
      payload: values.payload,
      error: values.error ?? null,
      createdAt: new Date(values.at),
      createdByRole: "client",
    })
    .returning();
  return row!;
}
const jobRow = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const markedIds = async () =>
  (await b.handle.db.select().from(jobs))
    .filter((j) => (j.payload as Record<string, unknown>).unblockedAt !== undefined)
    .map((j) => j.id)
    .sort();

describe("QA T14h — media.list({ deletingOnly }) : isolation et cas limites", () => {
  it("client, gérant, admin dans l'espace : seulement leurs médias en suppression ; recherche et ids combinés", async () => {
    const { A, B, restaurantA, restaurantB } = b.ids;
    const a1 = await addMedia(A, "Menu été", { deletingAt: new Date(T0) });
    const a2 = await addMedia(A, "Menu hiver", { deletingAt: new Date(T0 + MIN) });
    const aNormal = await addMedia(A, "Menu normal");
    const b1 = await addMedia(B, "Menu B", { deletingAt: new Date(T0) });
    const ids = async (ctx: AccessContext, options: Parameters<DataAccess["media"]["list"]>[1] = {}) =>
      (await data.media.list(ctx, { deletingOnly: true, ...options })).map((m) => m.id).sort();

    expect(await ids(b.ctx.a)).toEqual([a1.id, a2.id].sort());
    expect(await ids(gerantOf(A, restaurantA))).toEqual([a1.id, a2.id].sort());
    expect(await ids(gerantOf(B, restaurantB))).toEqual([b1.id]);
    expect(await ids(actingAs(B))).toEqual([b1.id]);
    // Recherche combinée : filtre ET.
    expect(await ids(b.ctx.a, { search: "été" })).toEqual([a1.id]);
    expect(await ids(b.ctx.admin, { search: "Menu" })).toEqual([a1.id, a2.id, b1.id].sort());
    // Identifiants forgés de l'autre client, doublons : ignorés / dédoublonnés.
    expect(await ids(b.ctx.b, { ids: [a1.id, a2.id, a1.id] })).toEqual([]);
    expect(await ids(b.ctx.a, { ids: [a1.id, a1.id, b1.id, aNormal.id] })).toEqual([a1.id]);
    expect(await ids(b.ctx.a, { ids: [] })).toEqual([]);
    // deletingOnly: false ou absent : comportement inchangé (tous les médias du périmètre).
    expect((await data.media.list(b.ctx.a, { deletingOnly: false })).length).toBe(3);
    expect((await data.media.list(b.ctx.a)).length).toBe(3);
    // Contexte invalide : refusé.
    await expect(data.media.list(undefined as unknown as AccessContext, { deletingOnly: true })).rejects.toThrow();
    await expect(
      data.media.list({ role: "client", userId: "x" } as unknown as AccessContext, { deletingOnly: true }),
    ).rejects.toThrow();
  });

  it("le filtre est fait par la base : un admin global ne reçoit que les médias en suppression parmi 300", async () => {
    const { A, B } = b.ids;
    await b.handle.db.insert(mediaTable).values(
      Array.from({ length: 300 }, (_, i) => ({
        clientId: i % 2 === 0 ? A : B,
        name: `M${i}`,
        type: "image" as const,
        sizeBytes: 10,
        mimeType: "image/png",
        deletingAt: i % 100 === 0 ? new Date(T0) : null,
      })),
    );
    const rows = await data.media.list(b.ctx.admin, { deletingOnly: true });
    expect(rows.map((r) => r.name).sort()).toEqual(["M0", "M100", "M200"]);
    expect(rows.every((r) => r.deletingAt !== null)).toBe(true);
  });
});

describe("QA T14h — jobs.latestMediaJobs({ type }) : isolation et cas limites", () => {
  it("liste vide → [] sans requête ; identifiant mal formé → refus ; doublons sans doublon de ligne", async () => {
    const { A } = b.ids;
    const m = await addMedia(A, "M");
    await addJob({ clientId: A, type: "delete_media", status: "failed", payload: { mediaId: m.id }, at: T0, error: "e" });
    expect(await data.jobs.latestMediaJobs(b.ctx.a, [], { type: "delete_media" })).toEqual([]);
    for (const bad of ["", "x".repeat(500), 42 as unknown as string, "a\u0000b"]) {
      await expect(data.jobs.latestMediaJobs(b.ctx.a, [bad], { type: "delete_media" })).rejects.toThrow(NotFoundError);
    }
    // Texte quelconque : paramètre de requête, jamais interprété.
    expect(await data.jobs.latestMediaJobs(b.ctx.a, ["' OR 1=1 --", m.id + "' --"], { type: "delete_media" })).toEqual([]);
    const rows = await data.jobs.latestMediaJobs(b.ctx.a, [m.id, m.id, m.id], { type: "delete_media" });
    expect(rows.map((r) => r.error)).toEqual(["e"]);
  });

  it("gérant, client, admin dans l'espace : jamais une tâche d'un autre client, même avec 1 500 identifiants", async () => {
    const { A, B, restaurantA, restaurantB } = b.ids;
    const mA = await addMedia(A, "A");
    const mB = await addMedia(B, "B");
    await addJob({ clientId: A, type: "delete_media", status: "failed", payload: { mediaId: mA.id }, at: T0, error: "A suppr" });
    await addJob({ clientId: A, type: "upload_media", status: "failed", payload: { mediaId: mA.id }, at: T0 + MIN, error: "A envoi" });
    await addJob({ clientId: B, type: "delete_media", status: "failed", payload: { mediaId: mB.id }, at: T0, error: "B suppr" });
    // B forge une tâche qui cite le média de A, plus récente et active.
    await addJob({ clientId: B, type: "delete_media", status: "pending", payload: { mediaId: mA.id }, at: T0 + 5 * MIN, error: "B forgée" });
    const many = [...Array.from({ length: 1500 }, () => crypto.randomUUID()), mA.id, mB.id];
    const errors = async (ctx: AccessContext, type?: "upload_media" | "delete_media") =>
      (await data.jobs.latestMediaJobs(ctx, many, type ? { type } : {})).map((j) => j.error).sort();
    expect(await errors(b.ctx.a, "delete_media")).toEqual(["A suppr"]);
    expect(await errors(gerantOf(A, restaurantA), "delete_media")).toEqual(["A suppr"]);
    expect(await errors(actingAs(A), "delete_media")).toEqual(["A suppr"]);
    expect(await errors(b.ctx.a, "upload_media")).toEqual(["A envoi"]);
    // Sans type : la dernière tâche (l'envoi, plus récent) seulement, aucune active.
    expect(await errors(b.ctx.a)).toEqual(["A envoi"]);
    expect(await errors(b.ctx.b, "delete_media")).toEqual(["B forgée", "B suppr"]);
    expect(await errors(gerantOf(B, restaurantB), "delete_media")).toEqual(["B forgée", "B suppr"]);
    // Admin global : regroupement par identifiant de média SEUL (comme T14g et
    // comme l'ancien calcul) : la tâche forgée de B, plus récente, masque celle
    // de A. Sans conséquence tant qu'aucune action n'expose un `mediaId` libre
    // à un client (signalé, non bloquant).
    expect(await errors(b.ctx.admin, "delete_media")).toEqual(["B forgée", "B suppr"]);
    // Type inconnu : refusé, même pour l'admin.
    await expect(
      data.jobs.latestMediaJobs(b.ctx.admin, [mA.id], { type: "reconcile" as never }),
    ).rejects.toThrow(ValidationError);
    await expect(data.jobs.latestMediaJobs(null as unknown as AccessContext, [mA.id], { type: "delete_media" })).rejects.toThrow();
  });
});

describe("QA T14h — mediaStateById (dépôt de fichier) : envois et suppressions", () => {
  it("envoi actif, envoi en échec, envoi après une suppression débloquée, minuit et changement d'heure", async () => {
    const { A, restaurantA } = b.ids;
    const sending = await addMedia(A, "Envoi");
    const failed = await addMedia(A, "Échec envoi");
    const after = await addMedia(A, "Envoi après déblocage", { deletingAt: new Date(T0) });
    await addJob({ clientId: A, type: "upload_media", status: "running", payload: { mediaId: sending.id }, at: T0 });
    // Échec d'envoi à minuit pile (heure de Paris), plusieurs tentatives.
    const midnight = new Date("2026-10-24T22:00:00Z").getTime();
    await addJob({ clientId: A, type: "upload_media", status: "failed", payload: { mediaId: failed.id }, at: midnight - 1, error: "x" });
    await addJob({ clientId: A, type: "upload_media", status: "failed", payload: { mediaId: failed.id }, at: midnight, error: "Le fichier de ce média est introuvable sur le serveur : importez-le de nouveau." });
    await addJob({ clientId: A, type: "delete_media", status: "failed", payload: { mediaId: after.id }, at: T0 - 60 * MIN, error: "d" });
    await unblockMedia(b.ctx.admin, after.id, deps());
    expect((await mediaStateById(b.ctx.a, after.id, deps())).state).toEqual({ kind: "not_sent" });
    // Nouvel envoi pendant l'heure répétée (02:30 heure d'hiver) : « envoi en cours ».
    await addJob({ clientId: A, type: "upload_media", status: "pending", payload: { mediaId: after.id }, at: T0 + MIN });
    for (const ctx of [b.ctx.a, gerantOf(A, restaurantA), actingAs(A)]) {
      expect((await mediaStateById(ctx, sending.id, deps())).state).toEqual({ kind: "uploading" });
      expect((await mediaStateById(ctx, failed.id, deps())).state).toEqual({
        kind: "upload_failed",
        message: "Le fichier de ce média est introuvable sur le serveur : importez-le de nouveau.",
        technical: "Le fichier de ce média est introuvable sur le serveur : importez-le de nouveau.",
      });
      expect((await mediaStateById(ctx, after.id, deps())).state).toEqual({ kind: "uploading" });
    }
  });
});

describe("QA T14h — marqueur unblockedAt : seul l'admin global le pose, seulement où il faut", () => {
  it("un client ne peut ni l'écrire par jobs.update, ni le faire compter chez un autre client par jobs.create", async () => {
    const { A, B } = b.ids;
    const mA = await addMedia(A, "A", { xiboMediaId: 41 });
    const failedA = await addJob({ clientId: A, type: "delete_media", status: "failed", payload: { mediaId: mA.id }, at: T0, error: "x" });
    expect((await mediaStateById(b.ctx.a, mA.id, deps())).state).toMatchObject({ kind: "delete_failed", blocked: false });

    // jobs.update : réservé à l'admin, et le payload n'est pas modifiable.
    await expect(
      data.jobs.update(b.ctx.a, failedA.id, { payload: { mediaId: mA.id, unblockedAt: "2026-01-01" } } as never),
    ).rejects.toThrow();
    await expect(
      data.jobs.update(b.ctx.b, failedA.id, { status: "succeeded" }),
    ).rejects.toThrow(NotFoundError);
    await expect(
      data.jobs.update(b.ctx.admin, failedA.id, { payload: { mediaId: mA.id, unblockedAt: "2026-01-01" } } as never),
    ).rejects.toThrow();

    // B crée une tâche « débloquée » qui cite le média de A : forcée sur le client B, sans effet sur A.
    const forged: Job | Error = await data.jobs
      .create(b.ctx.b, {
        type: "delete_media",
        clientId: A,
        payload: { mediaId: mA.id, unblockedAt: "2026-01-01T00:00:00.000Z" },
      })
      .catch((e: unknown) => (e instanceof Error ? e : new Error(String(e))));
    // Refusée, ou créée pour B (jamais pour A).
    if (!(forged instanceof Error)) expect(forged.clientId).toBe(B);
    expect((await mediaStateById(b.ctx.a, mA.id, deps())).state).toMatchObject({ kind: "delete_failed", blocked: false });
    expect((await jobRow(failedA.id)).payload).toEqual({ mediaId: mA.id });
    expect(await markedIds()).not.toContain(failedA.id);
  });

  it("seule une CHAÎNE unblockedAt compte (booléen, nombre, objet, null : toujours « échec »)", () => {
    const m = { id: "m", deletingAt: null, xiboMediaId: 3 } as unknown as Media;
    const failed = (unblockedAt: unknown) =>
      ({ type: "delete_media", status: "failed", payload: { mediaId: "m", unblockedAt }, error: "e" }) as unknown as Job;
    for (const v of [true, 1, {}, null, undefined, ["x"]]) {
      expect(mediaState(m, failed(v), undefined).kind).toBe("delete_failed");
    }
    expect(mediaState(m, failed("2026-10-25T01:30:00.000Z"), undefined)).toEqual({ kind: "ready" });
    // Un média encore « en cours de suppression » reste bloqué même si la tâche est marquée.
    expect(mediaState({ ...m, deletingAt: new Date(T0) }, failed("2026-10-25"), undefined)).toMatchObject({
      kind: "delete_failed",
      blocked: true,
    });
    // Marqueur sur un envoi en échec : sans effet (l'échec d'envoi s'affiche toujours).
    const upload = { type: "upload_media", status: "failed", payload: { mediaId: "m", unblockedAt: "x" }, error: "e" } as unknown as Job;
    expect(mediaState({ ...m, xiboMediaId: null }, upload, undefined).kind).toBe("upload_failed");
  });

  it("Débloquer ne marque que les suppressions EN ÉCHEC de CE média et de CE client (pas les envois, pas les autres médias, pas les tâches réussies)", async () => {
    const { A, B } = b.ids;
    const target = await addMedia(A, "Cible", { deletingAt: new Date(T0), xiboMediaId: 50 });
    const other = await addMedia(A, "Autre", { xiboMediaId: 51 });
    const failed1 = await addJob({ clientId: A, type: "delete_media", status: "failed", payload: { mediaId: target.id }, at: T0 - 10 * MIN, error: "1" });
    const failed2 = await addJob({ clientId: A, type: "delete_media", status: "failed", payload: { mediaId: target.id, autre: "gardé" }, at: T0, error: "2" });
    const succeeded = await addJob({ clientId: A, type: "delete_media", status: "succeeded", payload: { mediaId: target.id }, at: T0 - 20 * MIN });
    const uploadFailed = await addJob({ clientId: A, type: "upload_media", status: "failed", payload: { mediaId: target.id }, at: T0 - 30 * MIN, error: "u" });
    const otherFailed = await addJob({ clientId: A, type: "delete_media", status: "failed", payload: { mediaId: other.id }, at: T0, error: "o" });
    const forgedB = await addJob({ clientId: B, type: "delete_media", status: "failed", payload: { mediaId: target.id }, at: T0, error: "b" });

    await unblockMedia(b.ctx.admin, target.id, deps());

    expect(await markedIds()).toEqual([failed1.id, failed2.id].sort());
    // Le reste du payload est conservé ; statut et erreur inchangés (historique).
    const row2 = await jobRow(failed2.id);
    expect(row2.payload).toMatchObject({ mediaId: target.id, autre: "gardé", unblockedAt: expect.any(String) });
    expect(new Date((row2.payload as { unblockedAt: string }).unblockedAt).toISOString()).toBe(
      (row2.payload as { unblockedAt: string }).unblockedAt,
    );
    expect(row2.status).toBe("failed");
    expect(row2.error).toBe("2");
    for (const id of [succeeded.id, uploadFailed.id, otherFailed.id, forgedB.id]) {
      expect((await jobRow(id)).payload).not.toHaveProperty("unblockedAt");
    }
    expect((await mediaStateById(b.ctx.a, target.id, deps())).state).toEqual({ kind: "ready" });
    expect((await mediaStateById(b.ctx.a, other.id, deps())).state).toMatchObject({ kind: "delete_failed" });
  });

  it("tâche de suppression active pendant le déblocage : refus, rien n'est marqué, le média reste en suppression", async () => {
    const { A } = b.ids;
    const m = await addMedia(A, "Actif", { deletingAt: new Date(T0), xiboMediaId: 60 });
    const old = await addJob({ clientId: A, type: "delete_media", status: "failed", payload: { mediaId: m.id }, at: T0 - MIN, error: "ancien" });
    for (const status of ["pending", "running", "waiting"] as const) {
      const active = await addJob({ clientId: A, type: "delete_media", status, payload: { mediaId: m.id }, at: T0 });
      await expect(unblockMedia(b.ctx.admin, m.id, deps())).rejects.toThrow(ValidationError);
      expect(await markedIds()).toEqual([]);
      expect((await data.media.get(b.ctx.admin, m.id)).deletingAt).not.toBeNull();
      expect((await mediaStateById(b.ctx.a, m.id, deps())).state).toEqual({ kind: "deleting" });
      expect(await listBlockedDeletions(b.ctx.admin, deps())).toEqual([]);
      await b.handle.db.delete(jobs).where(eq(jobs.id, active.id));
    }
    expect((await jobRow(old.id)).payload).toEqual({ mediaId: m.id });
  });

  it("identifiants invalides ou inconnus pour Débloquer : refus sans rien marquer", async () => {
    const m = await addMedia(b.ids.A, "M", { deletingAt: new Date(T0) });
    await addJob({ clientId: b.ids.A, type: "delete_media", status: "failed", payload: { mediaId: m.id }, at: T0, error: "x" });
    for (const bad of ["", "   ", "' OR 1=1 --", crypto.randomUUID()]) {
      await expect(unblockMedia(b.ctx.admin, bad, deps())).rejects.toThrow();
    }
    await expect(unblockMedia(gerantOf(b.ids.A, b.ids.restaurantA), m.id, deps())).rejects.toThrow(AccessDeniedError);
    expect(await markedIds()).toEqual([]);
    expect(await listBlockedDeletions(b.ctx.admin, deps())).toHaveLength(1);
  });
});

describe("QA T14h — parcours contre le Xibo simulé", () => {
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
  async function blockDeletion(ctx: AccessContext, mediaId: string) {
    await fault({ type: "http", path: "/api/library/*", method: "DELETE", network: true });
    await fault({ type: "http", path: "/api/library", method: "GET", status: 500, skip: 1 });
    await deleteMedia(ctx, mediaId, deps());
    await runAll();
    await clearFaults();
  }

  it("bloqué → Débloquer → « Réessayer la suppression » de nouveau bloquée → réapparaît chez l'admin → Débloquer → « Prêt » → suppression réussie", async () => {
    const { media } = await importMedia(b.ctx.a, { fileName: "Carte.png", buffer: MAGIC.png() }, deps());
    await runAll();
    expect(await stateOf(b.ctx.a, media.id)).toEqual({ kind: "ready" });

    await blockDeletion(b.ctx.a, media.id);
    const firstBlocked = await listBlockedDeletions(b.ctx.admin, deps());
    expect(firstBlocked.map((m) => m.id)).toEqual([media.id]);
    await unblockMedia(b.ctx.admin, media.id, deps());
    expect(await stateOf(b.ctx.a, media.id)).toEqual({ kind: "ready" });

    // Le commerçant relance la suppression : de nouveau bloquée.
    await blockDeletion(b.ctx.a, media.id);
    expect(await stateOf(b.ctx.a, media.id)).toMatchObject({ kind: "delete_failed", blocked: true });
    expect((await mediaStateById(b.ctx.a, media.id, deps())).state).toMatchObject({ kind: "delete_failed", blocked: true });
    const again = await listBlockedDeletions(b.ctx.admin, deps());
    expect(again.map((m) => m.id)).toEqual([media.id]);
    // L'erreur affichée à l'admin est celle de la DERNIÈRE tentative (non marquée).
    const deleteJobs = (await b.handle.db.select().from(jobs).where(eq(jobs.type, "delete_media"))).sort(
      (x, y) => y.createdAt.getTime() - x.createdAt.getTime(),
    );
    expect(deleteJobs).toHaveLength(2);
    expect(deleteJobs[0]!.payload).not.toHaveProperty("unblockedAt");
    expect(deleteJobs[1]!.payload).toHaveProperty("unblockedAt");
    expect(again[0]!.lastError).toBe(deleteJobs[0]!.error);

    await unblockMedia(b.ctx.admin, media.id, deps());
    expect(await markedIds()).toEqual(deleteJobs.map((j) => j.id).sort());
    expect(await stateOf(b.ctx.a, media.id)).toEqual({ kind: "ready" });
    expect((await mediaStateById(b.ctx.a, media.id, deps())).state).toEqual({ kind: "ready" });

    // Xibo répond normalement : la suppression aboutit, le média disparaît.
    await deleteMedia(b.ctx.a, media.id, deps());
    expect(await stateOf(b.ctx.a, media.id)).toEqual({ kind: "deleting" });
    await runAll();
    expect(await stateOf(b.ctx.a, media.id)).toBeUndefined();
    await expect(mediaStateById(b.ctx.a, media.id, deps())).rejects.toThrow(NotFoundError);
    expect(await listBlockedDeletions(b.ctx.admin, deps())).toEqual([]);
  });

  it("deux clients bloqués : débloquer celui de A ne débloque pas celui de B ; B ne voit jamais le média de A", async () => {
    const a = (await importMedia(b.ctx.a, { fileName: "A.png", buffer: MAGIC.png() }, deps())).media;
    const bm = (await importMedia(b.ctx.b, { fileName: "B.png", buffer: MAGIC.png() }, deps())).media;
    await runAll();
    await blockDeletion(b.ctx.a, a.id);
    await blockDeletion(b.ctx.b, bm.id);
    const blocked = await listBlockedDeletions(b.ctx.admin, deps());
    expect(blocked.map((m) => [m.clientId, m.id]).sort()).toEqual(
      [
        [b.ids.A, a.id],
        [b.ids.B, bm.id],
      ].sort(),
    );
    await expect(unblockMedia(b.ctx.b, a.id, deps())).rejects.toThrow(NotFoundError);
    await expect(unblockMedia(actingAs(b.ids.B), a.id, deps())).rejects.toThrow(NotFoundError);
    await unblockMedia(b.ctx.admin, a.id, deps());
    expect((await listBlockedDeletions(b.ctx.admin, deps())).map((m) => m.id)).toEqual([bm.id]);
    expect(await stateOf(b.ctx.a, a.id)).toEqual({ kind: "ready" });
    expect(await stateOf(b.ctx.b, bm.id)).toMatchObject({ kind: "delete_failed", blocked: true });
    expect(await stateOf(b.ctx.b, a.id)).toBeUndefined();
    await expect(mediaStateById(b.ctx.b, a.id, deps())).rejects.toThrow(NotFoundError);
    // Le gérant de A voit le média de A « Prêt » (médiathèque partagée), pas celui de B.
    const gerant = gerantOf(b.ids.A, b.ids.restaurantA);
    expect((await mediaStateById(gerant, a.id, deps())).state).toEqual({ kind: "ready" });
    await expect(mediaStateById(gerant, bm.id, deps())).rejects.toThrow(NotFoundError);
  });

  it("Xibo en panne (500) pendant toute la suppression : échec clair, rien à débloquer, « Débloquer » ne change rien", async () => {
    const { media } = await importMedia(b.ctx.a, { fileName: "P.png", buffer: MAGIC.png() }, deps());
    await runAll();
    await fault({ type: "http", path: "/api/library/*", method: "DELETE", status: 500, times: 50 });
    await deleteMedia(b.ctx.a, media.id, deps());
    await runAll();
    await clearFaults();
    expect(await listBlockedDeletions(b.ctx.admin, deps())).toEqual([]);
    expect(await stateOf(b.ctx.a, media.id)).toMatchObject({ kind: "delete_failed", blocked: false });
    await unblockMedia(b.ctx.admin, media.id, deps());
    expect(await markedIds()).toEqual([]);
    expect(await stateOf(b.ctx.a, media.id)).toMatchObject({ kind: "delete_failed", blocked: false });
  });
});
