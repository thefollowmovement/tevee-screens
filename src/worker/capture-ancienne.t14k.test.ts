// T14k (reprise T05b) : une demande de capture encore active depuis plus de
// 7 jours (worker arrêté longtemps, donc pas d'entretien) ne bloque plus
// « Rafraîchir la capture » : elle est abandonnée proprement par la garde,
// puis une nouvelle demande est créée. Horloge injectée, aucune attente.
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDataAccess, NotFoundError, type DataAccess } from "@/server/auth";
import { auditLog, jobs, screens } from "@/server/db/schema";
import {
  CAPTURE_ACTIVE_MAX_AGE_MS,
  CAPTURE_TOO_OLD,
  CAPTURE_TOO_OLD_REPLACED,
  clientCaptureFailure,
} from "@/server/screens/capture-errors";
import { loadScreenCard, loadScreensOverview } from "@/server/screens/overview";
import { requestScreenshotOnce } from "@/server/screens/screenshot";
import { SCREENSHOT_JOBS_MAX_AGE_MS } from "./alerts";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const DAY = 24 * 3_600_000;

let b: Bench;
let data: DataAccess;
let now: Date;
beforeEach(async () => {
  b = await createBench();
  data = createDataAccess(b.handle.db);
  now = new Date();
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

const insertCapture = (values: Partial<typeof jobs.$inferInsert>) =>
  b.handle.db
    .insert(jobs)
    .values({ type: "screenshot", clientId: b.ids.A, createdByRole: "client", payload: { screenId: b.ids.screen1 }, ...values })
    .returning()
    .then((r) => r[0]!);
const jobById = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0];
const activeCaptures = async () =>
  (await b.handle.db.select().from(jobs).where(eq(jobs.type, "screenshot"))).filter((j) =>
    ["pending", "running", "waiting"].includes(j.status),
  );

describe("« Rafraîchir la capture » avec une vieille demande active", () => {
  it("même limite que l'entretien du worker (7 jours)", () => {
    expect(CAPTURE_ACTIVE_MAX_AGE_MS).toBe(7 * DAY);
    expect(SCREENSHOT_JOBS_MAX_AGE_MS).toBe(CAPTURE_ACTIVE_MAX_AGE_MS);
  });

  it.each(["pending", "waiting"] as const)(
    "demande « %s » de plus de 7 jours : abandonnée, nouvelle demande créée ; le clic suivant réutilise la nouvelle",
    async (status) => {
      const stale = await insertCapture({ status, createdAt: new Date(now.getTime() - 8 * DAY) });
      const first = await requestScreenshotOnce(b.ctx.a, b.ids.screen1, data, now);
      expect(first.created).toBe(true);
      expect(first.job.id).not.toBe(stale.id);
      expect(first.job).toMatchObject({ type: "screenshot", status: "pending", clientId: b.ids.A });
      expect(await jobById(stale.id)).toMatchObject({ status: "failed", error: CAPTURE_TOO_OLD_REPLACED, finishedAt: now });
      // L'index unique partiel garde une seule demande active par écran.
      expect((await activeCaptures()).map((j) => j.id)).toEqual([first.job.id]);

      const again = await requestScreenshotOnce(b.ctx.a, b.ids.screen1, data, now);
      expect(again).toMatchObject({ created: false });
      expect(again.job.id).toBe(first.job.id);
    },
  );

  it("juste avant 7 jours : la demande bloque toujours (anti-rebond inchangé), rien n'est modifié", async () => {
    const recent = await insertCapture({ status: "pending", createdAt: new Date(now.getTime() - 7 * DAY + 60_000) });
    const result = await requestScreenshotOnce(b.ctx.a, b.ids.screen1, data, now);
    expect(result.created).toBe(false);
    expect(result.job.id).toBe(recent.id);
    expect((await jobById(recent.id))?.status).toBe("pending");
  });

  it("la même demande devient remplaçable quand l'horloge passe les 7 jours", async () => {
    const createdAt = new Date(now.getTime() - 6 * DAY);
    const job = await insertCapture({ status: "pending", createdAt });
    expect((await requestScreenshotOnce(b.ctx.a, b.ids.screen1, data, now)).created).toBe(false);
    const later = new Date(createdAt.getTime() + 7 * DAY + 1);
    const result = await requestScreenshotOnce(b.ctx.a, b.ids.screen1, data, later);
    expect(result.created).toBe(true);
    expect((await jobById(job.id))?.status).toBe("failed");
  });

  it("vieille demande en cours dont le bail court encore : pas touchée (un worker y travaille)", async () => {
    const leased = await insertCapture({
      status: "running",
      createdAt: new Date(now.getTime() - 8 * DAY),
      runAfter: new Date(now.getTime() + 60_000),
    });
    const result = await requestScreenshotOnce(b.ctx.a, b.ids.screen1, data, now);
    expect(result.created).toBe(false);
    expect(result.job.id).toBe(leased.id);
    expect((await jobById(leased.id))?.status).toBe("running");
  });

  it("vieille demande en cours dont le bail est expiré (worker arrêté) : abandonnée, nouvelle demande", async () => {
    const dead = await insertCapture({
      status: "running",
      createdAt: new Date(now.getTime() - 8 * DAY),
      runAfter: new Date(now.getTime() - 60_000),
    });
    const result = await requestScreenshotOnce(b.ctx.a, b.ids.screen1, data, now);
    expect(result.created).toBe(true);
    expect(await jobById(dead.id)).toMatchObject({ status: "failed", error: CAPTURE_TOO_OLD_REPLACED, runAfter: null });
  });

  it("la carte affiche la nouvelle demande (en cours), pas l'échec de l'ancienne ; texte commerçant connu", async () => {
    await insertCapture({ status: "pending", createdAt: new Date(now.getTime() - 8 * DAY) });
    await requestScreenshotOnce(b.ctx.a, b.ids.screen1, data, now);
    const overview = await loadScreensOverview(b.ctx.a, now, { data, offlineAfterMinutes: 10 });
    const card = overview.screens.find((s) => s.id === b.ids.screen1)!;
    expect(card.capture?.kind).not.toBe("failed");
    expect(card.capture).not.toBeNull();
    // Si jamais l'échec était affiché, le commerçant verrait le même texte que pour l'entretien du worker.
    expect(clientCaptureFailure(CAPTURE_TOO_OLD_REPLACED)).toBe(clientCaptureFailure(CAPTURE_TOO_OLD));
    expect(clientCaptureFailure(CAPTURE_TOO_OLD_REPLACED, "en")).toBe(clientCaptureFailure(CAPTURE_TOO_OLD, "en"));
  });

  it("abandon tracé dans le journal d'audit (acteur : le commerçant)", async () => {
    const stale = await insertCapture({ status: "pending", createdAt: new Date(now.getTime() - 8 * DAY) });
    await requestScreenshotOnce(b.ctx.a, b.ids.screen1, data, now);
    const rows = await b.handle.db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, "job.update"), eq(auditLog.targetId, stale.id)));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actorUserId: b.ids.userA, clientId: b.ids.A });
  });
});

describe("isolation des clients", () => {
  it("un autre client ne peut ni abandonner la vieille demande, ni en créer une sur l'écran", async () => {
    const stale = await insertCapture({ status: "pending", createdAt: new Date(now.getTime() - 8 * DAY) });
    await expect(data.jobs.abandonStaleScreenshot(b.ctx.b, b.ids.screen1, now)).rejects.toBeInstanceOf(NotFoundError);
    await expect(requestScreenshotOnce(b.ctx.b, b.ids.screen1, data, now)).rejects.toBeInstanceOf(NotFoundError);
    expect((await jobById(stale.id))?.status).toBe("pending");
    expect(await activeCaptures()).toHaveLength(1);
  });

  it("identifiant d'écran invalide : refus de la garde, rien n'est modifié", async () => {
    const stale = await insertCapture({ status: "pending", createdAt: new Date(now.getTime() - 8 * DAY) });
    for (const id of ["", "x\u0000", "a".repeat(200)]) {
      await expect(data.jobs.abandonStaleScreenshot(b.ctx.a, id, now)).rejects.toBeInstanceOf(NotFoundError);
    }
    expect((await jobById(stale.id))?.status).toBe("pending");
  });

  it("vieille demande d'un ANCIEN client de l'écran : jamais touchée par le client actuel", async () => {
    const foreign = await insertCapture({ status: "pending", clientId: b.ids.B, createdAt: new Date(now.getTime() - 8 * DAY) });
    const result = await requestScreenshotOnce(b.ctx.a, b.ids.screen1, data, now);
    expect(result.created).toBe(true);
    expect(await data.jobs.abandonStaleScreenshot(b.ctx.a, b.ids.screen1, now)).toBe(0);
    expect((await jobById(foreign.id))?.status).toBe("pending");
  });

  it("vieilles demandes des autres écrans du même client : pas touchées", async () => {
    const other = await insertCapture({
      status: "pending",
      createdAt: new Date(now.getTime() - 8 * DAY),
      payload: { screenId: b.ids.screen3 },
    });
    await insertCapture({ status: "pending", createdAt: new Date(now.getTime() - 8 * DAY) });
    await requestScreenshotOnce(b.ctx.a, b.ids.screen1, data, now);
    expect((await jobById(other.id))?.status).toBe("pending");
  });

  it("admin dans l'espace du client : même comportement ; admin hors de l'espace d'un autre client : rien", async () => {
    const stale = await insertCapture({ status: "pending", createdAt: new Date(now.getTime() - 8 * DAY) });
    const inSpaceB = { ...b.ctx.admin, actingAsClientId: b.ids.B };
    await expect(data.jobs.abandonStaleScreenshot(inSpaceB, b.ids.screen1, now)).rejects.toBeInstanceOf(NotFoundError);
    expect((await jobById(stale.id))?.status).toBe("pending");
    const inSpaceA = { ...b.ctx.admin, actingAsClientId: b.ids.A };
    expect(await data.jobs.abandonStaleScreenshot(inSpaceA, b.ids.screen1, now)).toBe(1);
  });
});

describe("carte : identifiant de l'échec affiché (pour effacer le message du bouton)", () => {
  const card = async () => (await loadScreensOverview(b.ctx.a, now, { data, offlineAfterMinutes: 10 })).screens.find((s) => s.id === b.ids.screen1)!;

  it("échec récent affiché : identifiant de la tâche ; même valeur sur la page « Modifier un écran »", async () => {
    const failed = await insertCapture({ status: "failed", finishedAt: now, error: "boum" });
    expect(await card()).toMatchObject({ capture: { kind: "failed" }, captureFailureId: failed.id });
    const single = await loadScreenCard(b.ctx.a, b.ids.screen1, now, { data, offlineAfterMinutes: 10 });
    expect(single.captureFailureId).toBe(failed.id);
  });

  it("nouvelle demande en cours après l'échec : plus d'identifiant (l'échec n'est plus affiché)", async () => {
    await insertCapture({ status: "failed", createdAt: new Date(now.getTime() - 60_000), finishedAt: now });
    await requestScreenshotOnce(b.ctx.a, b.ids.screen1, data, now);
    const c = await card();
    expect(c.capture?.kind).not.toBe("failed");
    expect(c.captureFailureId).toBeNull();
  });

  it("capture plus récente que l'échec, ou aucune demande : null", async () => {
    expect((await card()).captureFailureId).toBeNull();
    await insertCapture({ status: "failed", finishedAt: new Date(now.getTime() - 60_000) });
    await b.handle.db.update(screens).set({ lastScreenshotAt: now }).where(eq(screens.id, b.ids.screen1));
    expect((await card()).captureFailureId).toBeNull();
  });

  it("échec d'un autre client sur l'écran (ancien propriétaire) : jamais exposé", async () => {
    await insertCapture({ status: "failed", clientId: b.ids.B, finishedAt: now });
    expect((await card()).captureFailureId).toBeNull();
  });
});
