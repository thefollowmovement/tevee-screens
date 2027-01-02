// T14i — tests QA (cas limites), indépendants des tests du développeur :
// - « Débloquer » et les alertes : plusieurs suppressions en échec (dont une
//   erreur interne « critique »), alerte déjà traitée par un autre admin ou
//   résolue par le worker (jamais réécrite), alerte d'envoi du même média,
//   alertes d'autres types, deuxième déblocage (ne réécrit pas la date),
//   refus (commerçant, gérant, admin dans l'espace d'un client, identifiant
//   inconnu ou invalide) : rien fermé, rien marqué, média toujours bloqué ;
// - tâche de suppression active du même client → refus ; tâche active forgée
//   par un autre client (ou sans client) → n'empêche pas le déblocage et son
//   alerte reste ouverte ;
// - égalité des dates de création (tâche active et tâche en échec au même
//   instant, tâche forgée au même instant) ;
// - parcours complet avec le worker et le Xibo simulé : échec de suppression →
//   alerte → Débloquer → « Prêt » → alerte fermée → nouvelle suppression qui
//   échoue → nouvelle alerte ouverte (l'ancienne reste fermée, à sa date) →
//   Débloquer → la nouvelle se ferme → suppression réussie.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDataAccess, type AccessContext, type DataAccess, type Job, type Media } from "@/server/auth";
import { alerts, auditLog, jobs, media as mediaTable, users } from "@/server/db/schema";
import { openJobFailedAlert } from "@/worker/alerts";
import { createDeleteMediaHandler, createUploadMediaHandler } from "@/worker/jobs/media";
import { runNextJob, type JobHandlers } from "@/worker/jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "@/worker/test-utils";
import { deleteMedia } from "./delete";
import { importMedia, type MediaServiceDeps } from "./import";
import { listBlockedDeletions, listLibrary, mediaStateById, unblockMedia } from "./library";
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
  userId: "gerant-t14i-qa",
  role: "client",
  clientId,
  restaurantIds: [restaurantId],
});
/** Dernier dimanche de mars 2026, 01:59 à Paris : une minute avant le passage à l'heure d'été. */
const T0 = new Date("2026-03-29T00:59:00Z").getTime();
const MIN = 60_000;
/** Déblocages : minuit pile à Paris (heure d'été), puis l'heure répétée d'octobre. */
const AT1 = new Date("2026-03-30T22:00:00Z");
const AT2 = new Date("2026-10-25T01:15:00Z");

async function addMedia(clientId: string, name: string, extra: Partial<Media> = {}): Promise<Media> {
  const [row] = await b.handle.db
    .insert(mediaTable)
    .values({ clientId, name, type: "image", sizeBytes: 10, mimeType: "image/png", createdAt: new Date(T0 - 1000 * MIN), ...extra })
    .returning();
  return row!;
}

async function addJob(
  clientId: string | null,
  type: Job["type"],
  status: Job["status"],
  mediaId: string,
  at: number,
  error: string | null = null,
  extra: Record<string, unknown> = {},
): Promise<Job> {
  const [row] = await b.handle.db
    .insert(jobs)
    .values({ clientId, type, status, payload: { mediaId, ...extra }, error, createdAt: new Date(at), createdByRole: "client" })
    .returning();
  return row!;
}

/** Alerte « tâche en échec » ouverte par le vrai code du worker. */
async function alertFor(job: Job, internal = false): Promise<string> {
  await openJobFailedAlert(b.deps, job, job.error ?? "erreur", { internal });
  const [row] = await b.handle.db.select().from(alerts).where(eq(alerts.targetId, job.id));
  expect(row?.resolved).toBe(false);
  return row!.id;
}
const alertRow = async (id: string) => (await b.handle.db.select().from(alerts).where(eq(alerts.id, id)))[0]!;
const allAlerts = () => b.handle.db.select().from(alerts);
const markedJobs = async () => (await b.handle.db.select().from(jobs)).filter((j) => j.payload.unblockedAt !== undefined);
const mediaRow = async (id: string) => (await b.handle.db.select().from(mediaTable).where(eq(mediaTable.id, id)))[0]!;

describe("« Débloquer » : quelles alertes sont fermées (QA T14i)", () => {
  it("plusieurs suppressions en échec du même média (dont une erreur interne critique) : toutes fermées, rien d'autre", async () => {
    const { A } = b.ids;
    const m = await addMedia(A, "Bloqué", { deletingAt: new Date(T0), xiboMediaId: 71 });
    const failed = [
      await addJob(A, "delete_media", "failed", m.id, T0 - 3 * MIN, "Échec 1"),
      await addJob(A, "delete_media", "failed", m.id, T0 - 2 * MIN, "Échec 2"),
      await addJob(A, "delete_media", "failed", m.id, T0 - MIN, "Échec 3"),
    ];
    const ids = [await alertFor(failed[0]!), await alertFor(failed[1]!, true), await alertFor(failed[2]!)];
    expect((await alertRow(ids[1]!)).level).toBe("critical");
    // Tâche de suppression réussie plus ancienne (pas en échec) et envoi en échec du même média.
    const upload = await addJob(A, "upload_media", "failed", m.id, T0 - 10 * MIN, "Envoi raté");
    const uploadAlert = await alertFor(upload);

    await unblockMedia(b.ctx.admin, m.id, deps(), { now: AT1 });

    for (const id of ids) {
      expect(await alertRow(id)).toMatchObject({ resolved: true, resolvedAt: AT1, handledByUserId: b.ids.admin });
    }
    expect(await alertRow(uploadAlert)).toMatchObject({ resolved: false, resolvedAt: null, handledByUserId: null });
    expect((await mediaRow(m.id)).deletingAt).toBeNull();
  });

  it("alerte déjà traitée par un autre admin, ou résolue par le worker : ni la date ni l'auteur ne sont réécrits", async () => {
    const { A } = b.ids;
    const [admin2] = await b.handle.db
      .insert(users)
      .values({ email: "admin2@example.com", name: "Admin 2", role: "admin" })
      .returning();
    const ctx2: AccessContext = { userId: admin2!.id, role: "admin", clientId: null };
    const m = await addMedia(A, "Bloqué", { deletingAt: new Date(T0), xiboMediaId: 72 });
    const handledJob = await addJob(A, "delete_media", "failed", m.id, T0 - 3 * MIN, "Traité");
    const autoJob = await addJob(A, "delete_media", "failed", m.id, T0 - 2 * MIN, "Résolu par le worker");
    const openJob = await addJob(A, "delete_media", "failed", m.id, T0 - MIN, "Ouvert");
    const handled = await alertFor(handledJob);
    const auto = await alertFor(autoJob);
    const open = await alertFor(openJob);
    // « Marquer comme traitée » par l'admin 1.
    const before = await data.alerts.markHandled(b.ctx.admin, handled);
    expect(before.handledByUserId).toBe(b.ids.admin);
    // Résolution automatique (sans auteur), à une date fixe.
    const autoAt = new Date(T0 - 30_000);
    await b.handle.db.update(alerts).set({ resolved: true, resolvedAt: autoAt }).where(eq(alerts.id, auto));

    await unblockMedia(ctx2, m.id, deps(), { now: AT2 });

    expect(await alertRow(handled)).toMatchObject({ resolved: true, resolvedAt: before.resolvedAt, handledByUserId: b.ids.admin });
    expect(await alertRow(auto)).toMatchObject({ resolved: true, resolvedAt: autoAt, handledByUserId: null });
    // L'alerte encore ouverte est fermée au nom de l'admin qui a débloqué (le 2e).
    expect(await alertRow(open)).toMatchObject({ resolved: true, resolvedAt: AT2, handledByUserId: admin2!.id });
  });

  it("alertes d'autres types et alertes de tâches d'autres types sur le même média : intactes", async () => {
    const { A } = b.ids;
    const m = await addMedia(A, "Bloqué", { deletingAt: new Date(T0), xiboMediaId: 73 });
    const del = await addJob(A, "delete_media", "failed", m.id, T0, "Échec");
    const delAlert = await alertFor(del);
    // Alerte « écran hors ligne » du même client ; tâche d'écran en échec qui cite ce média.
    const [offline] = await b.handle.db
      .insert(alerts)
      .values({
        clientId: A,
        type: "screen_offline",
        level: "warning",
        targetType: "screen",
        targetId: b.ids.screen1,
        episode: `${A}:x`,
        details: { screenId: b.ids.screen1 },
        message: "Écran hors ligne",
      })
      .returning();
    const pub = await addJob(A, "publish", "failed", m.id, T0, "Publication ratée", { screenId: b.ids.screen1 });
    const pubAlert = await alertFor(pub);

    await unblockMedia(b.ctx.admin, m.id, deps(), { now: AT1 });

    expect((await alertRow(delAlert)).resolved).toBe(true);
    expect((await alertRow(offline!.id)).resolved).toBe(false);
    expect((await alertRow(pubAlert)).resolved).toBe(false);
  });

  it("alerte encore ouverte d'une suppression qui n'est PAS en échec (réussie) : ni fermée ni marquée", async () => {
    const { A } = b.ids;
    const m = await addMedia(A, "Bloqué", { deletingAt: new Date(T0), xiboMediaId: 82 });
    const failed = await alertFor(await addJob(A, "delete_media", "failed", m.id, T0, "Échec"));
    // Donnée atypique : suppression ancienne réussie dont l'alerte est restée ouverte.
    const done = await addJob(A, "delete_media", "succeeded", m.id, T0 - 5 * MIN, "Ancien message");
    const doneAlert = await alertFor(done);
    await unblockMedia(b.ctx.admin, m.id, deps(), { now: AT1 });
    expect((await alertRow(failed)).resolved).toBe(true);
    expect(await alertRow(doneAlert)).toMatchObject({ resolved: false, resolvedAt: null, handledByUserId: null });
    expect((await markedJobs()).map((j) => j.status)).toEqual(["failed"]);
  });

  it("deuxième « Débloquer » (média plus bloqué) : ne referme rien et ne réécrit pas la première date", async () => {
    const { A } = b.ids;
    const m = await addMedia(A, "Bloqué", { deletingAt: new Date(T0), xiboMediaId: 74 });
    const job = await addJob(A, "delete_media", "failed", m.id, T0, "Échec");
    const id = await alertFor(job);
    await unblockMedia(b.ctx.admin, m.id, deps(), { now: AT1 });
    // Nouvelle suppression en échec SANS blocage (échec avant tout effet dans Xibo) : alerte ouverte.
    const later = await alertFor(await addJob(A, "delete_media", "failed", m.id, T0 + MIN, "Échec non bloquant"));
    await unblockMedia(b.ctx.admin, m.id, deps(), { now: AT2 });
    expect(await alertRow(id)).toMatchObject({ resolved: true, resolvedAt: AT1 });
    expect(await alertRow(later)).toMatchObject({ resolved: false, resolvedAt: null, handledByUserId: null });
    expect((await markedJobs()).map((j) => j.payload.unblockedAt)).toEqual([AT1.toISOString()]);
    const audits = (await b.handle.db.select().from(auditLog)).filter((r) => r.action === "media.delete_cancelled");
    expect(audits).toHaveLength(1);
  });

  it("refus (commerçant, gérant, admin dans l'espace de A ou de B, autre client) : rien fermé, rien marqué, toujours bloqué, rien tracé", async () => {
    const { A, B } = b.ids;
    const m = await addMedia(A, "Bloqué", { deletingAt: new Date(T0), xiboMediaId: 75 });
    const id = await alertFor(await addJob(A, "delete_media", "failed", m.id, T0, "Échec"));
    const contexts = [b.ctx.a, b.ctx.b, gerantOf(A, b.ids.restaurantA), gerantOf(B, b.ids.restaurantB), actingAs(A), actingAs(B)];
    for (const ctx of contexts) {
      await expect(unblockMedia(ctx, m.id, deps(), { now: AT1 })).rejects.toThrow();
    }
    expect(await alertRow(id)).toMatchObject({ resolved: false, resolvedAt: null, handledByUserId: null });
    expect(await markedJobs()).toEqual([]);
    expect((await mediaRow(m.id)).deletingAt).toEqual(new Date(T0));
    expect((await b.handle.db.select().from(auditLog)).filter((r) => r.action === "media.delete_cancelled")).toEqual([]);
  });

  it("identifiant inconnu ou invalide : refus, rien fermé", async () => {
    const { A } = b.ids;
    const m = await addMedia(A, "Bloqué", { deletingAt: new Date(T0), xiboMediaId: 76 });
    const id = await alertFor(await addJob(A, "delete_media", "failed", m.id, T0, "Échec"));
    for (const bad of ["", "   ", "pas-un-id", `${m.id}' OR '1'='1`, "00000000-0000-4000-8000-000000000000"]) {
      await expect(unblockMedia(b.ctx.admin, bad, deps(), { now: AT1 })).rejects.toThrow();
    }
    expect((await alertRow(id)).resolved).toBe(false);
    expect(await markedJobs()).toEqual([]);
  });

  it("tâche de suppression active du même client : refus, rien fermé ni marqué (même transaction)", async () => {
    const { A } = b.ids;
    const m = await addMedia(A, "Bloqué", { deletingAt: new Date(T0), xiboMediaId: 77 });
    const id = await alertFor(await addJob(A, "delete_media", "failed", m.id, T0 - MIN, "Échec"));
    for (const status of ["pending", "running", "waiting"] as const) {
      const active = await addJob(A, "delete_media", status, m.id, T0);
      await expect(unblockMedia(b.ctx.admin, m.id, deps(), { now: AT1 })).rejects.toThrow();
      expect((await alertRow(id)).resolved).toBe(false);
      expect(await markedJobs()).toEqual([]);
      expect((await mediaRow(m.id)).deletingAt).toEqual(new Date(T0));
      await b.handle.db.delete(jobs).where(eq(jobs.id, active.id));
    }
  });

  it("tâche de suppression active forgée par B (ou sans client) : n'empêche pas le déblocage de A ; son alerte reste ouverte", async () => {
    const { A, B } = b.ids;
    const m = await addMedia(A, "Bloqué", { deletingAt: new Date(T0), xiboMediaId: 78 });
    const mine = await alertFor(await addJob(A, "delete_media", "failed", m.id, T0 - MIN, "Échec A"));
    await addJob(B, "delete_media", "running", m.id, T0 + MIN);
    await addJob(null, "delete_media", "pending", m.id, T0 + 2 * MIN);
    const forgedFailed = await alertFor(await addJob(B, "delete_media", "failed", m.id, T0, "Échec forgé"));
    // L'admin global voit toujours le média de A bloqué, avec l'erreur de A.
    expect(await listBlockedDeletions(b.ctx.admin, deps())).toEqual([
      expect.objectContaining({ id: m.id, clientId: A, lastError: "Échec A" }),
    ]);
    await unblockMedia(b.ctx.admin, m.id, deps(), { now: AT1 });
    expect((await alertRow(mine)).resolved).toBe(true);
    expect((await alertRow(forgedFailed)).resolved).toBe(false);
    // Les tâches de B ne sont jamais marquées.
    expect((await markedJobs()).every((j) => j.clientId === A)).toBe(true);
  });
});

describe("dernières tâches par (client, média) : égalités de dates (QA T14i)", () => {
  it("tâche active et tâche en échec de A créées au même instant : le média n'est pas listé comme bloqué, le déblocage est refusé", async () => {
    const { A } = b.ids;
    const m = await addMedia(A, "Bloqué", { deletingAt: new Date(T0), xiboMediaId: 79 });
    await addJob(A, "delete_media", "failed", m.id, T0, "Échec");
    await addJob(A, "delete_media", "pending", m.id, T0);
    expect(await listBlockedDeletions(b.ctx.admin, deps())).toEqual([]);
    expect((await mediaStateById(b.ctx.admin, m.id, deps())).state.kind).toBe("deleting");
    await expect(unblockMedia(b.ctx.admin, m.id, deps(), { now: AT1 })).rejects.toThrow();
  });

  it("tâche de B au même instant que la dernière tâche de A : A garde sa dernière tâche, quel que soit l'ordre des identifiants", async () => {
    const { A, B } = b.ids;
    const m = await addMedia(A, "Bloqué", { deletingAt: new Date(T0), xiboMediaId: 80 });
    // Plusieurs tâches de B au même instant : l'une aura forcément un identifiant plus grand que celle de A.
    await addJob(A, "delete_media", "failed", m.id, T0, "Erreur de A");
    for (let i = 0; i < 6; i++) await addJob(B, i % 2 ? "delete_media" : "upload_media", i === 0 ? "pending" : "failed", m.id, T0, `B${i}`);
    expect(await listBlockedDeletions(b.ctx.admin, deps())).toEqual([
      expect.objectContaining({ id: m.id, lastError: "Erreur de A" }),
    ]);
    const expected = expect.objectContaining({ kind: "delete_failed", technical: "Erreur de A" });
    expect((await mediaStateById(b.ctx.admin, m.id, deps())).state).toEqual(expected);
    expect((await listLibrary(b.ctx.admin, {}, deps())).find((i) => i.id === m.id)?.state).toEqual(expected);
    // Même résultat pour A lui-même et l'admin dans son espace.
    for (const ctx of [b.ctx.a, actingAs(A)]) {
      expect((await mediaStateById(ctx, m.id, deps())).state).toEqual(expected);
    }
  });

  it("tâche sans client (identifiant cité) : n'est jamais associée au média de A", async () => {
    const { A } = b.ids;
    const m = await addMedia(A, "Prêt", { xiboMediaId: 81 });
    await addJob(null, "delete_media", "failed", m.id, T0, "Échec système");
    await addJob(null, "upload_media", "running", m.id, T0 + MIN);
    expect((await mediaStateById(b.ctx.admin, m.id, deps())).state).toEqual({ kind: "ready" });
    expect((await listLibrary(b.ctx.admin, {}, deps())).find((i) => i.id === m.id)?.state).toEqual({ kind: "ready" });
  });
});

describe("parcours complet avec le worker et le Xibo simulé (QA T14i)", () => {
  const handlers = (): JobHandlers => ({
    upload_media: createUploadMediaHandler({ tools: async () => NO_MEDIA_TOOLS }),
    delete_media: createDeleteMediaHandler(),
  });
  const runAll = async (max = 20) => {
    for (let i = 0; i < max && (await runNextJob(b.deps, handlers())); i++) {
      // tâches prêtes
    }
  };
  async function fault(command: Record<string, unknown>) {
    const response = await fetch(`${b.mock.url}/__control/fault`, { method: "POST", body: JSON.stringify(command) });
    expect(response.ok).toBe(true);
  }
  const clearFaults = async () => {
    await fetch(`${b.mock.url}/__control/fault`, { method: "DELETE" });
  };
  async function failNextDeletion(mediaId: string) {
    await fault({ type: "http", path: "/api/library/*", method: "DELETE", network: true });
    await fault({ type: "http", path: "/api/library", method: "GET", status: 500, skip: 1 });
    await deleteMedia(b.ctx.a, mediaId, deps());
    await runAll();
    await clearFaults();
  }
  const deleteAlerts = async (mediaId: string) =>
    (await allAlerts()).filter((a) => a.details.jobType === "delete_media" && a.details.mediaId === mediaId);

  it("échec → alerte → Débloquer → « Prêt » et alerte fermée → nouvel échec → nouvelle alerte → Débloquer → suppression réussie", async () => {
    const { media } = await importMedia(b.ctx.a, { fileName: "Menu été.png", buffer: MAGIC.png() }, deps());
    await runAll();
    expect((await mediaStateById(b.ctx.a, media.id, deps())).state).toEqual({ kind: "ready" });

    // 1er échec : alerte ouverte, carte « Suppression en échec », média listé pour l'équipe.
    await failNextDeletion(media.id);
    expect((await mediaStateById(b.ctx.a, media.id, deps())).state).toMatchObject({ kind: "delete_failed", blocked: true });
    const [first] = await deleteAlerts(media.id);
    expect(first).toMatchObject({ resolved: false, clientId: b.ids.A });
    expect((await data.alerts.list(b.ctx.a, { unresolvedOnly: true })).some((a) => a.id === first!.id)).toBe(true);
    expect((await listBlockedDeletions(b.ctx.admin, deps())).map((x) => x.id)).toEqual([media.id]);

    // L'admin dans l'espace de A ne peut pas débloquer : rien ne change.
    await expect(unblockMedia(actingAs(b.ids.A), media.id, deps(), { now: AT1 })).rejects.toThrow();
    expect((await alertRow(first!.id)).resolved).toBe(false);

    // Débloquer (admin global) : « Prêt », alerte fermée, plus listé.
    await unblockMedia(b.ctx.admin, media.id, deps(), { now: AT1 });
    expect((await mediaStateById(b.ctx.a, media.id, deps())).state).toEqual({ kind: "ready" });
    expect((await listLibrary(b.ctx.a, {}, deps())).find((i) => i.id === media.id)?.state).toEqual({ kind: "ready" });
    expect(await alertRow(first!.id)).toMatchObject({ resolved: true, resolvedAt: AT1, handledByUserId: b.ids.admin });
    expect(await listBlockedDeletions(b.ctx.admin, deps())).toEqual([]);
    expect((await data.alerts.list(b.ctx.a, { unresolvedOnly: true })).filter((a) => a.details.mediaId === media.id)).toEqual([]);
    expect(
      (await data.alerts.listForTeam(b.ctx.admin, { unresolvedOnly: true })).filter((a) => a.details.mediaId === media.id),
    ).toEqual([]);
    // Tours du worker suivants : rien rouvert.
    await runAll();
    expect((await deleteAlerts(media.id)).filter((a) => !a.resolved)).toEqual([]);

    // 2e échec : nouvelle alerte ouverte, l'ancienne reste fermée à sa date ; la carte réaffiche l'échec.
    await failNextDeletion(media.id);
    const all = await deleteAlerts(media.id);
    expect(all).toHaveLength(2);
    const second = all.find((a) => a.id !== first!.id)!;
    expect(second).toMatchObject({ resolved: false, handledByUserId: null });
    expect(await alertRow(first!.id)).toMatchObject({ resolved: true, resolvedAt: AT1 });
    expect((await mediaStateById(b.ctx.a, media.id, deps())).state).toMatchObject({ kind: "delete_failed", blocked: true });
    expect((await listBlockedDeletions(b.ctx.admin, deps())).map((x) => x.id)).toEqual([media.id]);

    // 2e déblocage : la nouvelle alerte se ferme à la nouvelle date, l'ancienne garde la sienne.
    await unblockMedia(b.ctx.admin, media.id, deps(), { now: AT2 });
    expect(await alertRow(second.id)).toMatchObject({ resolved: true, resolvedAt: AT2, handledByUserId: b.ids.admin });
    expect(await alertRow(first!.id)).toMatchObject({ resolved: true, resolvedAt: AT1 });
    expect((await mediaStateById(b.ctx.a, media.id, deps())).state).toEqual({ kind: "ready" });

    // Enfin, Xibo répond : la suppression réussit, le média disparaît, aucune alerte ouverte.
    await deleteMedia(b.ctx.a, media.id, deps());
    await runAll();
    expect(await b.handle.db.select().from(mediaTable).where(eq(mediaTable.id, media.id))).toEqual([]);
    expect((await allAlerts()).filter((a) => !a.resolved && a.details.mediaId === media.id)).toEqual([]);
  });

  it("un échec de suppression chez B pendant le déblocage de A : l'alerte de B reste ouverte", async () => {
    const { media: mA } = await importMedia(b.ctx.a, { fileName: "A.png", buffer: MAGIC.png() }, deps());
    const { media: mB } = await importMedia(b.ctx.b, { fileName: "B.png", buffer: MAGIC.png() }, deps());
    await runAll();
    await failNextDeletion(mA.id);
    await fault({ type: "http", path: "/api/library/*", method: "DELETE", network: true });
    await fault({ type: "http", path: "/api/library", method: "GET", status: 500, skip: 1 });
    await deleteMedia(b.ctx.b, mB.id, deps());
    await runAll();
    await clearFaults();
    const [alertB] = await deleteAlerts(mB.id);
    expect(alertB).toMatchObject({ resolved: false, clientId: b.ids.B });
    await unblockMedia(b.ctx.admin, mA.id, deps(), { now: AT1 });
    expect((await deleteAlerts(mA.id)).every((a) => a.resolved)).toBe(true);
    expect((await alertRow(alertB!.id)).resolved).toBe(false);
    expect((await mediaStateById(b.ctx.b, mB.id, deps())).state).toMatchObject({ kind: "delete_failed" });
  });
});
