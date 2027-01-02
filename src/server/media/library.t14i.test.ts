// T14i : reprises de T14h sur « Débloquer » et les dernières tâches des médias.
// - `jobs.latestMediaJobs` regroupe par (client, média) : pour l'équipe Tevee
//   (tous les clients), une tâche d'un client B qui cite le média de A ne
//   remplace jamais la dernière tâche de A, et les appelants n'associent une
//   tâche qu'au média de son client ;
// - « Débloquer » ferme, dans la même transaction, les alertes ouvertes des
//   suppressions en échec de ce média (et seulement celles-là) ; le worker ne
//   les rouvre pas ;
// - la date du déblocage vient d'une horloge injectable.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDataAccess, type AccessContext, type DataAccess, type Job, type Media } from "@/server/auth";
import { alerts, auditLog, jobs, media as mediaTable } from "@/server/db/schema";
import { openJobFailedAlert } from "@/worker/alerts";
import { createDeleteMediaHandler, createUploadMediaHandler } from "@/worker/jobs/media";
import { runNextJob, type JobHandlers } from "@/worker/jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "@/worker/test-utils";
import { deleteMedia } from "./delete";
import { importMedia, type MediaServiceDeps } from "./import";
import { listBlockedDeletions, listLibrary, mediaStateById, retryUpload, unblockMedia } from "./library";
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
  userId: "gerant-t14i",
  role: "client",
  clientId,
  restaurantIds: [b.ids.restaurantA],
});
/** 29 mars 2026, 01:30 heure de Paris : juste avant le passage à l'heure d'été. */
const T0 = new Date("2026-03-29T01:30:00+01:00").getTime();
const MIN = 60_000;
const CREATED = new Date(T0 - 10_000 * MIN);

async function addMedia(clientId: string, name: string, extra: Partial<Media> = {}): Promise<Media> {
  const [row] = await b.handle.db
    .insert(mediaTable)
    .values({ clientId, name, type: "image", sizeBytes: 10, mimeType: "image/png", createdAt: CREATED, ...extra })
    .returning();
  return row!;
}

async function addJob(
  clientId: string,
  type: Job["type"],
  status: Job["status"],
  mediaId: string,
  at: number,
  error: string | null = null,
): Promise<Job> {
  const [row] = await b.handle.db
    .insert(jobs)
    .values({ clientId, type, status, payload: { mediaId }, error, createdAt: new Date(at), createdByRole: "client" })
    .returning();
  return row!;
}

/** Alerte « tâche en échec » ouverte par le vrai code du worker. */
async function alertFor(job: Job): Promise<string> {
  await openJobFailedAlert(b.deps, job, job.error ?? "erreur");
  const [row] = await b.handle.db.select().from(alerts).where(eq(alerts.targetId, job.id));
  expect(row?.resolved).toBe(false);
  return row!.id;
}
const alertRow = async (id: string) => (await b.handle.db.select().from(alerts).where(eq(alerts.id, id)))[0]!;

describe("dernières tâches regroupées par (client, média) (T14i)", () => {
  /** Média bloqué de A ; B cite son identifiant dans des tâches plus récentes (échec puis active). */
  async function seed() {
    const { A, B } = b.ids;
    const mA = await addMedia(A, "Bloqué A", { deletingAt: new Date(T0), xiboMediaId: 41 });
    await addJob(A, "delete_media", "failed", mA.id, T0, "Erreur de A");
    await addJob(B, "delete_media", "failed", mA.id, T0 + MIN, "Erreur forgée de B");
    await addJob(B, "delete_media", "pending", mA.id, T0 + 2 * MIN);
    await addJob(B, "upload_media", "failed", mA.id, T0 + 3 * MIN, "Envoi forgé de B");
    return mA;
  }

  it("latestMediaJobs (admin global) : la dernière tâche de A reste présente malgré une tâche plus récente de B", async () => {
    const mA = await seed();
    const rows = await data.jobs.latestMediaJobs(b.ctx.admin, [mA.id], { type: "delete_media" });
    const ofA = rows.filter((j) => j.clientId === b.ids.A);
    expect(ofA.map((j) => [j.status, j.error])).toEqual([["failed", "Erreur de A"]]);
    // Les tâches de B sont regroupées à part (sa dernière, aussi active).
    const ofB = rows.filter((j) => j.clientId === b.ids.B);
    expect(ofB.map((j) => j.status)).toEqual(["pending"]);
    expect(rows).toHaveLength(2);
    // Sans type : la dernière tâche de A est toujours sa suppression en échec.
    const all = await data.jobs.latestMediaJobs(b.ctx.admin, [mA.id]);
    expect(all.filter((j) => j.clientId === b.ids.A).map((j) => j.error)).toEqual(["Erreur de A"]);
  });

  it("listBlockedDeletions : le média de A reste listé avec l'erreur de A (la tâche active de B ne le cache pas)", async () => {
    const mA = await seed();
    const blocked = await listBlockedDeletions(b.ctx.admin, deps());
    expect(blocked).toEqual([
      { id: mA.id, name: "Bloqué A", clientId: b.ids.A, deletingAt: new Date(T0), lastError: "Erreur de A" },
    ]);
  });

  it("mediaStateById et médiathèque (admin global) : état calculé avec les seules tâches de A", async () => {
    const mA = await seed();
    const expected = { kind: "delete_failed", message: expect.any(String), technical: "Erreur de A", blocked: true };
    expect((await mediaStateById(b.ctx.admin, mA.id, deps())).state).toEqual(expected);
    const item = (await listLibrary(b.ctx.admin, {}, deps())).find((i) => i.id === mA.id);
    expect(item?.state).toEqual(expected);
  });

  it("comportement inchangé pour le client A, son gérant et l'admin dans l'espace de A ; B ne voit pas le média", async () => {
    const mA = await seed();
    for (const ctx of [b.ctx.a, gerantOf(b.ids.A), actingAs(b.ids.A)]) {
      expect((await mediaStateById(ctx, mA.id, deps())).state).toMatchObject({ kind: "delete_failed", technical: "Erreur de A" });
      const rows = await data.jobs.latestMediaJobs(ctx, [mA.id]);
      expect(rows.every((j) => j.clientId === b.ids.A)).toBe(true);
    }
    expect((await listLibrary(b.ctx.b, {}, deps())).map((i) => i.id)).not.toContain(mA.id);
    // B ne lit que ses propres tâches (identifiant forgé) : jamais celle de A.
    const ofB = await data.jobs.latestMediaJobs(b.ctx.b, [mA.id]);
    expect(ofB.every((j) => j.clientId === b.ids.B)).toBe(true);
  });

  it("retryUpload (admin global) : une tâche d'envoi active de B qui cite le média de A n'est pas réutilisée", async () => {
    const mA = await addMedia(b.ids.A, "Pas envoyé A");
    const forged = await addJob(b.ids.B, "upload_media", "running", mA.id, T0);
    const job = await retryUpload(b.ctx.admin, mA.id, deps());
    expect(job).not.toBeNull();
    expect(job!.id).not.toBe(forged.id);
    expect(job!.clientId).toBe(b.ids.A);
    // Nouvel appel : la tâche de A (active) est réutilisée, pas celle de B.
    expect((await retryUpload(b.ctx.admin, mA.id, deps()))!.id).toBe(job!.id);
  });
});

describe("« Débloquer » ferme les alertes des suppressions en échec (T14i)", () => {
  /** Instant figé du déblocage : 25 octobre 2026, 02:30 heure d'hiver (heure répétée à Paris). */
  const UNBLOCK_AT = new Date("2026-10-25T01:30:00Z");

  async function seed() {
    const { A, B } = b.ids;
    const mA = await addMedia(A, "Bloqué A", { deletingAt: new Date(T0), xiboMediaId: 51 });
    const otherA = await addMedia(A, "Autre bloqué A", { deletingAt: new Date(T0), xiboMediaId: 52 });
    const mB = await addMedia(B, "Bloqué B", { deletingAt: new Date(T0), xiboMediaId: 53 });
    const jobs1 = await addJob(A, "delete_media", "failed", mA.id, T0 - MIN, "Ancien échec A");
    const jobs2 = await addJob(A, "delete_media", "failed", mA.id, T0, "Dernier échec A");
    const uploadA = await addJob(A, "upload_media", "failed", mA.id, T0 - 2 * MIN, "Échec d'envoi A");
    const otherJob = await addJob(A, "delete_media", "failed", otherA.id, T0, "Échec autre A");
    const jobB = await addJob(B, "delete_media", "failed", mB.id, T0, "Échec B");
    // Tâche de B qui cite le média de A (identifiant forgé) : son alerte reste ouverte.
    const forged = await addJob(B, "delete_media", "failed", mA.id, T0, "Échec forgé B");
    return {
      mA,
      mB,
      otherA,
      alerts: {
        old: await alertFor(jobs1),
        latest: await alertFor(jobs2),
        upload: await alertFor(uploadA),
        other: await alertFor(otherJob),
        b: await alertFor(jobB),
        forged: await alertFor(forged),
      },
    };
  }

  it("ferme les alertes des suppressions en échec de ce média, datées de l'horloge injectée, par l'admin réel", async () => {
    const s = await seed();
    await unblockMedia(b.ctx.admin, s.mA.id, deps(), { now: UNBLOCK_AT });
    for (const id of [s.alerts.old, s.alerts.latest]) {
      const row = await alertRow(id);
      expect(row.resolved).toBe(true);
      expect(row.resolvedAt).toEqual(UNBLOCK_AT);
      expect(row.handledByUserId).toBe(b.ids.admin);
    }
    // Les autres restent ouvertes : envoi du même média, autre média de A, média de B, tâche forgée de B.
    for (const id of [s.alerts.upload, s.alerts.other, s.alerts.b, s.alerts.forged]) {
      const row = await alertRow(id);
      expect(row.resolved).toBe(false);
      expect(row.resolvedAt).toBeNull();
      expect(row.handledByUserId).toBeNull();
    }
    // La date du marquage des tâches vient de la même horloge.
    const marked = (await b.handle.db.select().from(jobs)).filter((j) => j.payload.unblockedAt !== undefined);
    expect(marked.map((j) => [j.clientId, j.error, j.payload.unblockedAt]).sort()).toEqual(
      [
        [b.ids.A, "Ancien échec A", UNBLOCK_AT.toISOString()],
        [b.ids.A, "Dernier échec A", UNBLOCK_AT.toISOString()],
      ].sort(),
    );
    // Le média de A n'est plus bloqué ; ceux de B et l'autre de A le restent.
    expect((await listBlockedDeletions(b.ctx.admin, deps())).map((m) => m.id).sort()).toEqual([s.otherA.id, s.mB.id].sort());
  });

  it("horloge par défaut : maintenant", async () => {
    const s = await seed();
    const before = Date.now();
    await unblockMedia(b.ctx.admin, s.mA.id, deps());
    const at = (await alertRow(s.alerts.latest)).resolvedAt!.getTime();
    expect(at).toBeGreaterThanOrEqual(before - 1000);
    expect(at).toBeLessThanOrEqual(Date.now() + 1000);
  });

  it("débloquer un média qui n'est pas bloqué ne ferme aucune alerte", async () => {
    const s = await seed();
    const notBlocked = await addMedia(b.ids.A, "Échec simple A", { xiboMediaId: 54 });
    const job = await addJob(b.ids.A, "delete_media", "failed", notBlocked.id, T0, "Échec simple");
    const alertId = await alertFor(job);
    await unblockMedia(b.ctx.admin, notBlocked.id, deps(), { now: UNBLOCK_AT });
    expect((await alertRow(alertId)).resolved).toBe(false);
    for (const id of Object.values(s.alerts)) expect((await alertRow(id)).resolved).toBe(false);
  });

  it("refus (client, gérant, admin dans un espace, autre client) : aucune alerte fermée", async () => {
    const s = await seed();
    for (const ctx of [b.ctx.a, b.ctx.b, gerantOf(b.ids.A), actingAs(b.ids.A), actingAs(b.ids.B)]) {
      await expect(unblockMedia(ctx, s.mA.id, deps(), { now: UNBLOCK_AT })).rejects.toThrow();
    }
    for (const id of Object.values(s.alerts)) expect((await alertRow(id)).resolved).toBe(false);
  });

  it("tâche de suppression active : refus, aucune alerte fermée (même transaction)", async () => {
    const s = await seed();
    await addJob(b.ids.A, "delete_media", "pending", s.mA.id, T0 + MIN);
    await expect(unblockMedia(b.ctx.admin, s.mA.id, deps(), { now: UNBLOCK_AT })).rejects.toThrow();
    for (const id of Object.values(s.alerts)) expect((await alertRow(id)).resolved).toBe(false);
    expect((await b.handle.db.select().from(jobs)).some((j) => j.payload.unblockedAt !== undefined)).toBe(false);
  });

  it("le déblocage reste tracé une seule fois dans l'audit", async () => {
    const s = await seed();
    await unblockMedia(b.ctx.admin, s.mA.id, deps(), { now: UNBLOCK_AT });
    const rows = (await b.handle.db.select().from(auditLog)).filter((r) => r.action === "media.delete_cancelled");
    expect(rows.map((r) => r.targetId)).toEqual([s.mA.id]);
  });

  describe("parcours avec le worker", () => {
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
    const clearFaults = () => fetch(`${b.mock.url}/__control/fault`, { method: "DELETE" });
    const openDeleteAlerts = async () =>
      (await b.handle.db.select().from(alerts)).filter((a) => !a.resolved && a.details.jobType === "delete_media");

    it("alerte ouverte par le worker, fermée par « Débloquer », jamais rouverte par les tours suivants du worker", async () => {
      const { media } = await importMedia(b.ctx.a, { fileName: "Bloqué.png", buffer: MAGIC.png() }, deps());
      await runAll();
      await fault({ type: "http", path: "/api/library/*", method: "DELETE", network: true });
      await fault({ type: "http", path: "/api/library", method: "GET", status: 500, skip: 1 });
      await deleteMedia(b.ctx.a, media.id, deps());
      await runAll();
      await clearFaults();
      expect((await mediaStateById(b.ctx.a, media.id, deps())).state).toMatchObject({ kind: "delete_failed", blocked: true });
      const [open] = await openDeleteAlerts();
      expect(open).toBeDefined();
      expect(open!.clientId).toBe(b.ids.A);

      await unblockMedia(b.ctx.admin, media.id, deps(), { now: UNBLOCK_AT });
      expect(await openDeleteAlerts()).toEqual([]);
      expect(await alertRow(open!.id)).toMatchObject({ resolved: true, resolvedAt: UNBLOCK_AT, handledByUserId: b.ids.admin });

      // Le worker ne reprend pas une tâche en échec : aucune alerte rouverte.
      await runAll();
      expect(await openDeleteAlerts()).toEqual([]);
      expect((await b.handle.db.select().from(alerts)).filter((a) => a.details.jobType === "delete_media")).toHaveLength(1);
      expect((await mediaStateById(b.ctx.a, media.id, deps())).state).toEqual({ kind: "ready" });
      // Le commerçant ne voit plus d'alerte ouverte pour ce média.
      const visible = await data.alerts.list(b.ctx.a, { unresolvedOnly: true });
      expect(visible.filter((a) => a.details.mediaId === media.id)).toEqual([]);
    });
  });
});
