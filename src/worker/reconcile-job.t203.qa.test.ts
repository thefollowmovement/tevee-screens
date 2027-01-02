// QA T203 — « vrai chemin » de la tâche d'arrêt d'une campagne (client désactivé,
// T32) quand Xibo refuse le retrait du passage AUTREMENT qu'avec une erreur 500 :
// refus définitifs (401 persistant, 403, 400, 422), pannes passagères (502, 503,
// réseau coupé), panne qui guérit au 2e essai, jeton expiré, réponse perdue
// après le retrait, « introuvable » (404) alors que le passage est toujours là,
// délai dépassé. Pour chaque cas : état de la tâche, nombre de DELETE reçus par
// le Xibo simulé, alerte « tâche en échec » ouverte ou non, puis résultat de
// « Revérifier » (FR et EN) cohérent avec ce qu'il y a VRAIMENT dans Xibo.
// Plus : ni le client A ni le client B ne peuvent lancer « Revérifier » ni lire
// la page des écarts.
// Banc : PGlite + Xibo simulé. Aucune date fixe (règle T38).
import { and, desc, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import type { MockFault } from "../../mock-xibo/server";
import { loadDriftsPage } from "@/server/admin/drifts";
import { setClientActive } from "@/server/admin/management";
import { parseReconcileResult, reconcileCheckView } from "@/server/admin/reconcile-check";
import { JOB_FAILED_ALERT } from "@/server/alerts/types";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { createCampaign } from "@/server/campaigns/service";
import { alerts, campaignXiboEvents, jobs, media, screens } from "@/server/db/schema";
import { assignScreen } from "@/server/screens/assignment";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { RECONCILE_DRIFT_ALERT } from "./reconcile";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const DAY = 86_400_000;

let b: Bench;
let data: DataAccess;

beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0 });
  data = createDataAccess(b.handle.db);
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, b.ids.screen1));
  await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", { data, storageDir: b.deps.config.storageDir });
  await runAll();
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

async function runAll(maxRuns = 80) {
  for (let i = 0; i < maxRuns; i++) if (!(await runNextJob(b.deps, JOB_HANDLERS))) return;
}

const day = (d: number) => new Date(b.deps.now().getTime() + d * DAY).toISOString().slice(0, 10);

async function addCampaign(name: string) {
  const xiboMediaId = nextId(b.mock.state, "media");
  b.mock.state.media.set(xiboMediaId, {
    mediaId: xiboMediaId,
    name: `tevee-media-${xiboMediaId}`,
    mediaType: "image",
    storedAs: `${xiboMediaId}.bin`,
    fileName: "visuel",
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
    .values({ clientId: b.ids.A, name: "Visuel", type: "image", sizeBytes: 10, mimeType: "image/png", xiboMediaId })
    .returning();
  const { campaign } = await createCampaign(
    b.ctx.a,
    {
      name,
      frequency: "daily",
      allDay: true,
      startTime: null,
      endTime: null,
      startDate: day(0),
      endDate: day(30),
      mode: "replace",
      mediaIds: [row!.id],
      screenIds: [b.ids.screen1],
    },
    { data, now: b.deps.now() },
  );
  await runAll();
  const [recorded] = await b.handle.db.select().from(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, campaign.id));
  expect(recorded, "passage enregistré").toBeTruthy();
  expect(b.mock.state.events.has(recorded!.xiboEventId)).toBe(true);
  return { id: campaign.id, eventId: recorded!.xiboEventId };
}

const syncJobs = (campaignId: string) =>
  b.handle.db
    .select()
    .from(jobs)
    .where(and(eq(jobs.type, "sync_campaign"), sql`${jobs.payload} ->> 'campaignId' = ${campaignId}`))
    .orderBy(desc(jobs.createdAt), desc(jobs.id));

const openFailedAlerts = () =>
  b.handle.db.select().from(alerts).where(and(eq(alerts.type, JOB_FAILED_ALERT), eq(alerts.resolved, false)));

const openDrifts = async () =>
  (await b.handle.db.select().from(alerts).where(and(eq(alerts.type, RECONCILE_DRIFT_ALERT), eq(alerts.resolved, false)))).map(
    (a) => a.details,
  );

async function reverify() {
  const { job } = await data.jobs.requestReconcile(b.ctx.admin, b.ids.screen1);
  await runAll();
  const [done] = await b.handle.db.select().from(jobs).where(eq(jobs.id, job.id));
  const now = b.deps.now();
  return {
    result: parseReconcileResult(done!.payload),
    state: reconcileCheckView(done!, now, "fr", { showCampaigns: true }).state,
    fr: reconcileCheckView(done!, now, "fr", { showCampaigns: true }).text,
    en: reconcileCheckView(done!, now, "en", { showCampaigns: true }).text,
  };
}

const FR_ONE_DRIFT = /^Revérifié à \d{2}:\d{2}\u00a0: 1 écart toujours présent\.$/;
const EN_ONE_DRIFT = /^Checked again at \d{1,2}:\d{2}\u00a0[AP]M: 1 difference still there\.$/;
const FR_CLEAN = /^Revérifié à \d{2}:\d{2}\u00a0: aucun écart\.$/;
const EN_CLEAN = /^Checked again at \d{1,2}:\d{2}\u00a0[AP]M: no differences\.$/;

const deleteCount = (eventId: number) =>
  b.mock.requests().filter((r) => r.method === "DELETE" && r.path === `/api/schedule/${eventId}`).length;

const deactivate = () => setClientActive(b.ctx.admin, b.ids.A, false, { data, now: b.deps.now() });

/** Revérification avec le passage encore dans Xibo : 1 écart « client désactivé, diffusion encore présente ». */
async function expectStillShowing(id: string) {
  const check = await reverify();
  expect(check.result).toEqual({ outcome: "checked", drifts: 1 });
  expect(check.state).toBe("drifts");
  expect(check.fr).toMatch(FR_ONE_DRIFT);
  expect(check.en).toMatch(EN_ONE_DRIFT);
  expect(await openDrifts()).toEqual([
    expect.objectContaining({ kind: "inactive_client_still_showing", campaignId: id, campaignName: "Happy hour" }),
  ]);
}

/** Revérification avec le passage retiré de Xibo : aucun écart. */
async function expectClean() {
  const check = await reverify();
  expect(check.result).toEqual({ outcome: "checked", drifts: 0 });
  expect(check.state).toBe("clean");
  expect(check.fr).toMatch(FR_CLEAN);
  expect(check.en).toMatch(EN_CLEAN);
  expect(await openDrifts()).toEqual([]);
}

type Fault = Omit<MockFault, "type" | "path" | "method">;

describe("QA T203 — arrêt refusé par Xibo, refus définitif (un seul essai)", () => {
  const PERMANENT: [string, Fault][] = [
    ["401 persistant (même après un nouveau jeton)", { status: 401 }],
    ["403 (droits du compte API)", { status: 403 }],
    ["400 (données refusées)", { status: 400 }],
    ["422 (données refusées)", { status: 422 }],
  ];
  for (const [label, fault] of PERMANENT) {
    it(`${label} : tâche en échec sans nouvel essai, alerte « tâche en échec », 1 écart à la revérification`, async () => {
      const { id, eventId } = await addCampaign("Happy hour");
      b.mock.control({ type: "http", path: `/api/schedule/${eventId}`, method: "DELETE", ...fault });
      await deactivate();
      await runAll();

      const [stop] = await syncJobs(id);
      expect(stop!.status).toBe("failed");
      expect(stop!.attempts).toBe(1);
      expect(stop!.error).toBeTruthy();
      // Un 401 est redemandé une fois avec un jeton neuf (client Xibo), pas davantage.
      expect(deleteCount(eventId)).toBe(fault.status === 401 ? 2 : 1);
      expect(b.mock.state.events.has(eventId)).toBe(true);
      expect(await openFailedAlerts()).toEqual([
        expect.objectContaining({
          clientId: b.ids.A,
          targetType: "job",
          targetId: stop!.id,
          details: expect.objectContaining({ jobId: stop!.id, jobType: "sync_campaign", campaignId: id }),
        }),
      ]);

      await expectStillShowing(id);
      // La revérification ne ferme pas l'alerte de la tâche et ne relance rien.
      expect(await openFailedAlerts()).toHaveLength(1);
      expect((await syncJobs(id))[0]!.status).toBe("failed");
    });
  }
});

describe("QA T203 — arrêt refusé par Xibo, panne passagère qui dure (tous les essais)", () => {
  const TRANSIENT: [string, Fault][] = [
    ["502", { status: 502 }],
    ["503", { status: 503 }],
    ["réseau coupé", { network: true }],
  ];
  for (const [label, fault] of TRANSIENT) {
    it(`${label} : un DELETE par essai jusqu'au dernier, alerte « tâche en échec », 1 écart`, async () => {
      const { id, eventId } = await addCampaign("Happy hour");
      b.mock.control({ type: "http", path: `/api/schedule/${eventId}`, method: "DELETE", ...fault });
      await deactivate();
      await runAll();

      const [stop] = await syncJobs(id);
      expect(stop!.status).toBe("failed");
      expect(stop!.attempts).toBe(b.deps.config.jobMaxAttempts);
      expect(deleteCount(eventId)).toBe(b.deps.config.jobMaxAttempts);
      expect(b.mock.state.events.has(eventId)).toBe(true);
      const open = await openFailedAlerts();
      expect(open).toHaveLength(1);
      expect(open[0]).toMatchObject({ clientId: b.ids.A, targetType: "job", targetId: stop!.id });

      await expectStillShowing(id);
    });
  }
});

describe("QA T203 — arrêt d'abord refusé puis accepté, ou réponse perdue", () => {
  it("500 une seule fois : réussi au 2e essai, passage retiré, aucune alerte ouverte, aucun écart", async () => {
    const { id, eventId } = await addCampaign("Happy hour");
    b.mock.control({ type: "http", path: `/api/schedule/${eventId}`, method: "DELETE", status: 500, times: 1 });
    await deactivate();
    await runAll();
    const [stop] = await syncJobs(id);
    expect(stop!.status).toBe("succeeded");
    expect(stop!.attempts).toBe(1);
    expect(deleteCount(eventId)).toBe(2);
    expect(b.mock.state.events.has(eventId)).toBe(false);
    expect(await openFailedAlerts()).toEqual([]);
    await expectClean();
  });

  it("jeton expiré au moment de l'arrêt : nouveau jeton, arrêt réussi, aucun écart", async () => {
    const { id, eventId } = await addCampaign("Happy hour");
    b.mock.control({ type: "expireTokens" });
    await deactivate();
    await runAll();
    const [stop] = await syncJobs(id);
    expect(stop!.status).toBe("succeeded");
    expect(b.mock.state.events.has(eventId)).toBe(false);
    expect(await openFailedAlerts()).toEqual([]);
    await expectClean();
  });

  it("Xibo retire le passage mais sa réponse (500) se perd : le 404 de l'essai suivant compte comme retiré, aucun écart", async () => {
    const { id, eventId } = await addCampaign("Happy hour");
    b.mock.control({ type: "http", path: `/api/schedule/${eventId}`, method: "DELETE", status: 500, times: 1, afterHandler: true });
    await deactivate();
    await runAll();
    const [stop] = await syncJobs(id);
    expect(stop!.status).toBe("succeeded");
    // Constaté : l'essai suivant relit le planning, voit le passage parti et ne redemande pas le retrait.
    expect(deleteCount(eventId)).toBeGreaterThanOrEqual(1);
    expect(deleteCount(eventId)).toBeLessThanOrEqual(2);
    expect(b.mock.state.events.has(eventId)).toBe(false);
    expect(await openFailedAlerts()).toEqual([]);
    await expectClean();
  });

  it("connexion coupée après le retrait (réponse perdue) : reprise sans double effet, aucun écart", async () => {
    const { id, eventId } = await addCampaign("Happy hour");
    b.mock.control({ type: "http", path: `/api/schedule/${eventId}`, method: "DELETE", network: true, times: 1, afterHandler: true });
    await deactivate();
    await runAll();
    const [stop] = await syncJobs(id);
    expect(stop!.status).toBe("succeeded");
    expect(b.mock.state.events.has(eventId)).toBe(false);
    expect(await openFailedAlerts()).toEqual([]);
    await expectClean();
  });

  it("délai dépassé une fois après le retrait (Xibo lent) : reprise, passage retiré, aucun écart", async () => {
    const { id, eventId } = await addCampaign("Happy hour");
    b.mock.control({ type: "http", path: `/api/schedule/${eventId}`, method: "DELETE", delayMs: 1_500, times: 1, afterHandler: true });
    await deactivate();
    await runAll();
    // Laisse la réponse retardée du Xibo simulé se terminer (le client a déjà abandonné).
    await new Promise((resolve) => setTimeout(resolve, 700));
    await runAll();
    const [stop] = await syncJobs(id);
    expect(stop!.status).toBe("succeeded");
    expect(b.mock.state.events.has(eventId)).toBe(false);
    expect(await openFailedAlerts()).toEqual([]);
    await expectClean();
  });
});

describe("QA T203 — « introuvable » (404) alors que le passage est toujours dans Xibo", () => {
  it("la tâche croit le passage retiré (404 ignoré), mais « Revérifier » lit Xibo et signale l'écart", async () => {
    const { id, eventId } = await addCampaign("Happy hour");
    b.mock.control({ type: "http", path: `/api/schedule/${eventId}`, method: "DELETE", status: 404 });
    await deactivate();
    await runAll();
    const [stop] = await syncJobs(id);
    expect(stop!.status).toBe("succeeded");
    expect(b.mock.state.events.has(eventId)).toBe(true);
    expect(await openFailedAlerts()).toEqual([]);
    // Filet de sécurité : l'écart est vu, même si la tâche est « réussie ». La tâche a oublié
    // le passage (Xibo l'a dit introuvable) : il revient comme « événement inconnu » du groupe.
    const check = await reverify();
    expect(check.result).toEqual({ outcome: "checked", drifts: 1 });
    expect(check.state).toBe("drifts");
    expect(check.fr).toMatch(FR_ONE_DRIFT);
    expect(check.en).toMatch(EN_ONE_DRIFT);
    expect(await openDrifts()).toEqual([expect.objectContaining({ kind: "orphan_event", eventId })]);
  });
});

describe("QA T203 — isolation : un client ne lance pas « Revérifier » et ne lit pas les écarts", () => {
  it("clients A (propriétaire désactivé) et B refusés, après un arrêt refusé par Xibo", async () => {
    const { eventId } = await addCampaign("Happy hour");
    b.mock.control({ type: "http", path: `/api/schedule/${eventId}`, method: "DELETE", status: 500 });
    await deactivate();
    await runAll();
    const reconcilesBefore = (await b.handle.db.select().from(jobs).where(eq(jobs.type, "reconcile"))).length;
    for (const ctx of [b.ctx.a, b.ctx.b]) {
      await expect(data.jobs.requestReconcile(ctx, b.ids.screen1)).rejects.toThrow();
      await expect(loadDriftsPage(ctx, b.deps.now(), { data, locale: "fr" })).rejects.toThrow();
    }
    expect((await b.handle.db.select().from(jobs).where(eq(jobs.type, "reconcile"))).length).toBe(reconcilesBefore);
  });
});
