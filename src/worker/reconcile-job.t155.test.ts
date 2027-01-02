// T155 — « Revérifier » (page « Écarts avec Xibo ») sur l'écran d'un client
// désactivé (T32) dont une campagne a sa dernière mise à jour (`sync_campaign`)
// en échec.
//
// Comportement constaté (pas changé par T155) : pour un client désactivé, la
// vérification n'applique pas la règle T103 (« vérification partielle » avec le
// nom de la campagne). Rien n'est attendu au planning de ses écrans : elle lit
// directement dans Xibo si le passage enregistré de la campagne y est encore.
// - encore là → écart « client désactivé, diffusion encore présente » (alerte
//   ouverte, nom de la campagne dans ses détails), « 1 écart toujours présent » ;
// - plus là → « aucun écart », même si la dernière tâche a échoué.
// Une pause en échec AVANT la désactivation est réparée par la tâche d'arrêt
// (mise à jour réussie) : plus de message, comme le veut T103.
// T203 : la tâche d'arrêt passe aussi en échec par le vrai chemin (Xibo simulé
// qui refuse le retrait du passage) : alerte « tâche en échec », même résultat.
// Banc : PGlite + Xibo simulé. Aucune date fixe (règle T38).
import { and, desc, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { translateAdmin } from "@/i18n/admin";
import { loadDriftsPage } from "@/server/admin/drifts";
import { setClientActive } from "@/server/admin/management";
import { parseReconcileResult, reconcileCheckView } from "@/server/admin/reconcile-check";
import { JOB_FAILED_ALERT } from "@/server/alerts/types";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { createCampaign, pauseCampaign } from "@/server/campaigns/service";
import { alerts, campaignXiboEvents, clients, jobs, media, screens } from "@/server/db/schema";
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

/** Jour (AAAA-MM-JJ) à `d` jours de l'horloge du banc. */
const day = (d: number) => new Date(b.deps.now().getTime() + d * DAY).toISOString().slice(0, 10);

/** Campagne du client A en cours toute la journée sur l'écran 1, envoyée dans Xibo (sa tâche a réussi). */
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
  return campaign.id;
}

/** Tâches `sync_campaign` de la campagne, la plus récente d'abord. */
const syncJobs = (campaignId: string) =>
  b.handle.db
    .select()
    .from(jobs)
    .where(and(eq(jobs.type, "sync_campaign"), sql`${jobs.payload} ->> 'campaignId' = ${campaignId}`))
    .orderBy(desc(jobs.createdAt), desc(jobs.id));

/** La tâche n'a pas pu passer (Xibo injoignable jusqu'au dernier essai) : rien n'a changé dans Xibo. */
const markFailed = (jobId: string) =>
  b.handle.db
    .update(jobs)
    .set({ status: "failed", error: "Xibo injoignable.", finishedAt: b.deps.now() })
    .where(eq(jobs.id, jobId));

const deactivate = () => setClientActive(b.ctx.admin, b.ids.A, false, { data, now: b.deps.now() });

/** Désactivation de A dont la tâche d'arrêt de la campagne échoue (les autres tâches passent). */
async function deactivateButCampaignStopFails(campaignId: string) {
  await deactivate();
  const [stop] = await syncJobs(campaignId);
  expect(stop!.status).toBe("pending");
  await markFailed(stop!.id);
  await runAll();
  const [last] = await syncJobs(campaignId);
  expect(last!.status).toBe("failed");
}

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

const openDrifts = async () =>
  (await b.handle.db.select().from(alerts).where(and(eq(alerts.type, RECONCILE_DRIFT_ALERT), eq(alerts.resolved, false)))).map(
    (a) => a.details,
  );

const FR_ONE_DRIFT = /^Revérifié à \d{2}:\d{2}\u00a0: 1 écart toujours présent\.$/;
// Avant AM/PM : l'espace insécable U+00A0 que rend `formatTime` (src/i18n/format.ts
// remplace l'espace ordinaire ou fine U+202F d'ICU), comme `format.t16a.qa`.
const EN_ONE_DRIFT = /^Checked again at \d{1,2}:\d{2}\u00a0[AP]M: 1 difference still there\.$/;
const FR_CLEAN = /^Revérifié à \d{2}:\d{2}\u00a0: aucun écart\.$/;
const EN_CLEAN = /^Checked again at \d{1,2}:\d{2}\u00a0[AP]M: no differences\.$/;

describe("T155 — client désactivé, dernière mise à jour d'une campagne en échec : « Revérifier »", () => {
  it("arrêt de la campagne en échec, passage encore dans Xibo : écart « diffusion encore présente », pas « partielle » (FR et EN)", async () => {
    const id = await addCampaign("Happy hour");
    const [recorded] = await b.handle.db.select().from(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, id));
    await deactivateButCampaignStopFails(id);
    const [client] = await b.handle.db.select().from(clients).where(eq(clients.id, b.ids.A));
    expect(client!.active).toBe(false);
    // Le passage est toujours dans Xibo : la campagne passe peut-être encore.
    expect(b.mock.state.events.has(recorded!.xiboEventId)).toBe(true);

    const check = await reverify();
    expect(check.result).toEqual({ outcome: "checked", drifts: 1 });
    expect(check.state).toBe("drifts");
    expect(check.fr).toMatch(FR_ONE_DRIFT);
    expect(check.en).toMatch(EN_ONE_DRIFT);
    // Le nom de la campagne est dans l'alerte (détails), pas dans le résultat de « Revérifier ».
    expect(await openDrifts()).toEqual([
      expect.objectContaining({ kind: "inactive_client_still_showing", campaignId: id, campaignName: "Happy hour" }),
    ]);

    // Page « Écarts avec Xibo » : la carte de l'écran montre l'écart et le même résultat, dans chaque langue.
    for (const locale of ["fr", "en"] as const) {
      const page = await loadDriftsPage(b.ctx.admin, b.deps.now(), { data, locale });
      const card = page.groups.find((g) => g.screenId === b.ids.screen1)!;
      expect(card.check!.text).toBe(locale === "fr" ? check.fr : check.en);
      expect(card.drifts.map((d) => d.text)).toEqual([translateAdmin(locale, "admin.drift.inactive_client_still_showing")]);
      expect(card.drifts[0]!.technical).toContain("Happy hour");
    }

    // Le message reste à la vérification suivante, tant que le passage est dans Xibo.
    expect((await reverify()).result).toEqual({ outcome: "checked", drifts: 1 });
  });

  it("arrêt refusé par Xibo (vrai chemin : worker + Xibo simulé) : alerte « tâche en échec », puis même résultat de « Revérifier »", async () => {
    const id = await addCampaign("Happy hour");
    const [recorded] = await b.handle.db.select().from(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, id));
    const eventPath = `/api/schedule/${recorded!.xiboEventId}`;
    // Xibo refuse le retrait du passage de la campagne, à chaque essai (les autres appels passent).
    b.mock.control({ type: "http", path: eventPath, method: "DELETE", status: 500 });
    await deactivate();
    await runAll();

    const syncs = await syncJobs(id);
    const stop = syncs[0]!;
    expect(stop.status).toBe("failed");
    expect(stop.attempts).toBeGreaterThan(1);
    expect(stop.error).toBeTruthy();
    // Le worker a vraiment demandé le retrait à Xibo, une fois par essai, et Xibo l'a refusé.
    const deletes = b.mock.requests().filter((r) => r.method === "DELETE" && r.path === eventPath);
    expect(deletes).toHaveLength(stop.attempts);
    expect(b.mock.state.events.has(recorded!.xiboEventId)).toBe(true);
    // L'alerte « tâche en échec » de la tâche d'arrêt existe et reste ouverte.
    const failedAlerts = () =>
      b.handle.db.select().from(alerts).where(and(eq(alerts.type, JOB_FAILED_ALERT), eq(alerts.resolved, false)));
    const expectedAlert = expect.objectContaining({
      clientId: b.ids.A,
      targetType: "job",
      targetId: stop.id,
      details: expect.objectContaining({ jobId: stop.id, jobType: "sync_campaign", campaignId: id }),
    });
    expect(await failedAlerts()).toEqual([expectedAlert]);

    // « Revérifier » : même résultat que quand la tâche est passée en échec directement en base.
    const check = await reverify();
    expect(check.result).toEqual({ outcome: "checked", drifts: 1 });
    expect(check.state).toBe("drifts");
    expect(check.fr).toMatch(FR_ONE_DRIFT);
    expect(check.en).toMatch(EN_ONE_DRIFT);
    expect(await openDrifts()).toEqual([
      expect.objectContaining({ kind: "inactive_client_still_showing", campaignId: id, campaignName: "Happy hour" }),
    ]);
    // La revérification n'a rien relancé ni fermé.
    expect((await syncJobs(id)).map((j) => [j.id, j.status])).toEqual(syncs.map((j) => [j.id, j.status]));
    expect(await failedAlerts()).toEqual([expectedAlert]);
  });

  it("arrêt de la campagne en échec mais passage absent de Xibo : aucun écart (Xibo est lu directement)", async () => {
    const id = await addCampaign("Happy hour");
    const [recorded] = await b.handle.db.select().from(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, id));
    await deactivateButCampaignStopFails(id);
    // Retiré dans Xibo par un autre moyen (par exemple à la main) ; la dernière tâche reste en échec.
    b.mock.state.events.delete(recorded!.xiboEventId);

    const check = await reverify();
    expect(check.result).toEqual({ outcome: "checked", drifts: 0 });
    expect(check.state).toBe("clean");
    expect(check.fr).toMatch(FR_CLEAN);
    expect(check.en).toMatch(EN_CLEAN);
    expect(await openDrifts()).toEqual([]);
  });

  it("pause en échec avant la désactivation : partielle nommée, puis l'arrêt réussi efface le message", async () => {
    const id = await addCampaign("Happy hour");
    const { job } = await pauseCampaign(b.ctx.a, id, { data });
    await markFailed(job.id);
    const before = await reverify();
    expect(before.result).toEqual({ outcome: "checked", drifts: 0, partial: true, campaigns: ["Happy hour"] });
    expect(before.fr).toContain("«\u00a0Happy hour\u00a0»");

    await deactivate();
    await runAll();
    const [last] = await syncJobs(id);
    expect(last!.status).toBe("succeeded");
    const after = await reverify();
    expect(after.result).toEqual({ outcome: "checked", drifts: 0 });
    expect(after.fr).toMatch(FR_CLEAN);
    expect(after.en).toMatch(EN_CLEAN);
    for (const text of [after.fr, after.en]) expect(text).not.toContain("Happy hour");
    expect(await openDrifts()).toEqual([]);
  });
});
