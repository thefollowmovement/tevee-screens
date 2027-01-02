// T13b — QA : cas limites de « Revérifier » (tâche `reconcile`) contre le Xibo
// simulé : payload forgé ou absent, deux admins en même temps, vérification
// périodique qui passe pendant qu'une revérification attend, alerte
// « marquée traitée », réattribution réelle de l'écran, Xibo lent ou jeton
// expiré, et aucune alerte d'écart visible côté commerçant.
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { loadDriftsPage } from "@/server/admin/drifts";
import { parseReconcileResult, reconcileCheckView, RECONCILE_XIBO_FAILED } from "@/server/admin/reconcile-check";
import { JOB_FAILED_ALERT } from "@/server/alerts/types";
import { createDataAccess, type AccessContext, type DataAccess } from "@/server/auth";
import { alerts, auditLog, jobs, media, screens, users } from "@/server/db/schema";
import { addScreenItem, requestPublish } from "@/server/publish";
import { assignScreen } from "@/server/screens/assignment";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { RECONCILE_DRIFT_ALERT, reconcileScreens } from "./reconcile";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
let data: DataAccess;
beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0, publishDownloadTimeoutMs: 400, publishPollMs: 20 });
  data = createDataAccess(b.handle.db);
});
afterEach(async () => {
  b?.mock.clearFaults();
  await b?.close();
});
afterAll(closeSharedDatabase);

const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const screenRow = async (id: string) => (await b.handle.db.select().from(screens).where(eq(screens.id, id)))[0]!;
const driftAlerts = () => b.handle.db.select().from(alerts).where(eq(alerts.type, RECONCILE_DRIFT_ALERT));
const openDrifts = async () => (await driftAlerts()).filter((a) => !a.resolved);
const reconcileJobs = () => b.handle.db.select().from(jobs).where(eq(jobs.type, "reconcile"));
const apiRequests = (from: number) =>
  b.mock
    .requests()
    .slice(from)
    .filter((r) => !r.path.startsWith("/api/authorize"));

async function runAll(maxRuns = 40) {
  for (let i = 0; i < maxRuns; i++) if (!(await runNextJob(b.deps, JOB_HANDLERS))) return;
}

async function prepare(screenId: string, clientId: string, name: string) {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
  const { job: j } = await assignScreen(b.ctx.admin, screenId, clientId, name, { data, storageDir: b.deps.config.storageDir });
  await runAll();
  expect((await job(j.id)).status).toBe("succeeded");
  return screenRow(screenId);
}

async function makeMedia(name: string, clientId = b.ids.A) {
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
  const [m] = await b.handle.db
    .insert(media)
    .values({ clientId, name, type: "image", sizeBytes: 10, mimeType: "image/png", xiboMediaId })
    .returning();
  return m!;
}

async function publishItem(ctx: AccessContext, screenId: string, mediaId: string) {
  await addScreenItem(ctx, screenId, { mediaId }, data);
  const { job: j } = await requestPublish(ctx, screenId, data);
  await runAll();
  expect((await job(j.id)).status).toBe("succeeded");
}

const widgetsOf = (playlistId: number) => [...b.mock.state.widgets.values()].filter((w) => w.playlistId === playlistId);

/** Écran préparé pour A avec « Promo.jpg » publié, dont le widget a été supprimé dans Xibo (écart ouvert). */
async function screenWithMissingWidget() {
  const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
  const promo = await makeMedia("Promo.jpg");
  await publishItem(b.ctx.a, s1.id, promo.id);
  const [widget] = widgetsOf(s1.xiboPlaylistId!);
  b.mock.state.widgets.delete(widget!.widgetId);
  await reconcileScreens(b.deps);
  expect(await openDrifts()).toHaveLength(1);
  return { screen: s1, widget: widget!, promo };
}

async function forgedReconcile(payload: Record<string, unknown>, clientId: string | null = b.ids.A) {
  const [row] = await b.handle.db
    .insert(jobs)
    .values({ type: "reconcile", clientId, createdByRole: "admin", payload })
    .returning();
  return row!;
}

// --- Payload forgé ou absent ------------------------------------------------------

describe("QA T13b — tâche « reconcile » au payload forgé ou absent", () => {
  it.each([
    ["payload vide", {}],
    ["screenId nombre", { screenId: 42 }],
    ["screenId objet", { screenId: { $ne: null } }],
    ["screenId tableau", { screenId: ["a", "b"] }],
    ["screenId avec caractère de contrôle", { screenId: "abc\u0007" }],
    ["screenId trop long", { screenId: "x".repeat(300) }],
  ])("%s → tâche en échec définitif, rien lu dans Xibo, aucune alerte", async (_label, payload) => {
    const { screen } = await screenWithMissingWidget();
    const before = await driftAlerts();
    const from = b.mock.requests().length;
    const forged = await forgedReconcile(payload);
    await runAll();
    const done = await job(forged.id);
    expect(done.status).toBe("failed");
    expect(parseReconcileResult(done.payload)).toBeNull();
    expect(apiRequests(from)).toEqual([]);
    expect(await driftAlerts()).toEqual(before);
    const failedAlerts = await b.handle.db.select().from(alerts).where(eq(alerts.type, JOB_FAILED_ALERT));
    expect(failedAlerts).toEqual([]);
    // La page n'affiche pas cette tâche sur une carte (aucun écran lisible).
    const page = await loadDriftsPage(b.ctx.admin, new Date(), { data });
    expect(page.groups.map((g) => g.screenId)).toEqual([screen.id]);
    expect(page.groups[0]!.check).toBeNull();
  });

  it("screenId d'un écran inexistant → « pas prêt », aucune requête Xibo, rien ouvert", async () => {
    await screenWithMissingWidget();
    const from = b.mock.requests().length;
    const forged = await forgedReconcile({ screenId: "00000000-0000-0000-0000-000000000000" });
    await runAll();
    expect(parseReconcileResult((await job(forged.id)).payload)).toEqual({ outcome: "not_ready" });
    expect(apiRequests(from)).toEqual([]);
    expect(await openDrifts()).toHaveLength(1);
    // Tâche forgée sur un écran inconnu : pas de carte « Écran introuvable » inventée.
    const page = await loadDriftsPage(b.ctx.admin, new Date(), { data });
    expect(page.groups).toHaveLength(1);
  });

  it("champ `result` injecté dans le payload à la création : jamais affiché avant la fin réelle", async () => {
    const { screen } = await screenWithMissingWidget();
    const forged = await forgedReconcile({ screenId: screen.id, result: { outcome: "checked", drifts: 0 } });
    const page = await loadDriftsPage(b.ctx.admin, new Date(), { data });
    expect(page.groups[0]!.check).toMatchObject({ jobId: forged.id, state: "requested", active: true });
    expect(page.checking).toBe(true);
    // À la fin, c'est le vrai résultat (l'écart est toujours là) qui est écrit.
    await runAll();
    expect(parseReconcileResult((await job(forged.id)).payload)).toEqual({ outcome: "checked", drifts: 1 });
  });
});

// --- Concurrence ----------------------------------------------------------------------

describe("QA T13b — concurrence", () => {
  it("deux admins différents cliquent en même temps sur le même écran → une seule tâche, un seul audit", async () => {
    const { screen } = await screenWithMissingWidget();
    const [admin2] = await b.handle.db
      .insert(users)
      .values({ email: "admin2@example.com", name: "Admin 2", role: "admin" })
      .returning();
    const ctx2: AccessContext = { userId: admin2!.id, role: "admin", clientId: null };
    const results = await Promise.all([
      data.jobs.requestReconcile(b.ctx.admin, screen.id),
      data.jobs.requestReconcile(ctx2, screen.id),
      data.jobs.requestReconcile(b.ctx.admin, screen.id),
      data.jobs.requestReconcile(ctx2, screen.id),
    ]);
    expect(new Set(results.map((r) => r.job.id)).size).toBe(1);
    expect(results.filter((r) => r.created)).toHaveLength(1);
    expect(await reconcileJobs()).toHaveLength(1);
    const audit = await b.handle.db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, "job.create"), eq(auditLog.targetId, results[0]!.job.id)));
    expect(audit).toHaveLength(1);
  });

  it("deux écrans de deux clients demandés en même temps → deux tâches, chacune pour le client de son écran", async () => {
    await screenWithMissingWidget();
    const s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    const [r1, r2] = await Promise.all([
      data.jobs.requestReconcile(b.ctx.admin, b.ids.screen1),
      data.jobs.requestReconcile(b.ctx.admin, s2.id),
    ]);
    expect(r1.created && r2.created).toBe(true);
    expect(r1.job.clientId).toBe(b.ids.A);
    expect(r2.job.clientId).toBe(b.ids.B);
    await runAll();
    expect(parseReconcileResult((await job(r1.job.id)).payload)).toEqual({ outcome: "checked", drifts: 1 });
    expect(parseReconcileResult((await job(r2.job.id)).payload)).toEqual({ outcome: "checked", drifts: 0 });
    expect((await openDrifts()).map((a) => a.clientId)).toEqual([b.ids.A]);
  });

  it("vérification périodique et revérification en même temps sur un nouvel écart → une seule alerte ouverte", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    b.mock.state.layouts.delete(s1.xiboLayoutId!);
    await data.jobs.requestReconcile(b.ctx.admin, s1.id);
    await Promise.all([reconcileScreens(b.deps), runAll(), reconcileScreens(b.deps)]);
    const open = await openDrifts();
    expect(open).toHaveLength(1);
    expect(open[0]!.details).toMatchObject({ kind: "layout_missing", screenId: s1.id });
  });

  it("écart fermé par la vérification périodique pendant que la revérification attend → page : « demandée » puis « aucun écart »", async () => {
    const { screen, widget } = await screenWithMissingWidget();
    const { job: j } = await data.jobs.requestReconcile(b.ctx.admin, screen.id);
    b.mock.state.widgets.set(widget.widgetId, widget);
    await reconcileScreens(b.deps); // la vérification périodique passe avant le worker
    expect(await openDrifts()).toEqual([]);

    let page = await loadDriftsPage(b.ctx.admin, new Date(), { data });
    expect(page.openCount).toBe(0);
    // La carte reste visible avec « Vérification demandée… » (jamais un résultat anticipé).
    expect(page.groups).toHaveLength(1);
    expect(page.groups[0]!.drifts).toEqual([]);
    expect(page.groups[0]!.check).toMatchObject({ state: "requested", text: "Vérification demandée…" });
    expect(page.checking).toBe(true);

    await runAll();
    const done = await job(j.id);
    expect(parseReconcileResult(done.payload)).toEqual({ outcome: "checked", drifts: 0 });
    page = await loadDriftsPage(b.ctx.admin, done.finishedAt!, { data });
    expect(page.checking).toBe(false);
    expect(page.groups[0]!.check).toMatchObject({ state: "clean" });
    expect(await openDrifts()).toEqual([]);
  });
});

// --- Alerte « marquée traitée » ------------------------------------------------------

describe("QA T13b — alerte d'écart « marquée traitée »", () => {
  it("disparaît de la page ; la revérification suit les mêmes règles que la vérification périodique", async () => {
    const { screen } = await screenWithMissingWidget();
    const [open] = await openDrifts();
    await data.alerts.markHandled(b.ctx.admin, open!.id);
    let page = await loadDriftsPage(b.ctx.admin, new Date(), { data });
    expect(page.openCount).toBe(0);
    expect(page.groups).toEqual([]);

    // Ce que ferait la vérification périodique (référence) …
    await reconcileScreens(b.deps);
    const afterPeriodic = (await openDrifts()).length;
    // … est exactement ce que fait la revérification.
    const { job: j } = await data.jobs.requestReconcile(b.ctx.admin, screen.id);
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    expect((await openDrifts()).length).toBe(afterPeriodic);
    // L'alerte traitée reste traitée.
    const handled = (await driftAlerts()).find((a) => a.id === open!.id)!;
    expect(handled.resolved).toBe(true);
    page = await loadDriftsPage(b.ctx.admin, new Date(), { data });
    expect(page.openCount).toBe(afterPeriodic);
  });
});

// --- Écran réattribué / libéré / supprimé ------------------------------------------------

describe("QA T13b — écran qui change de mains pendant la revérification", () => {
  it("réattribution par l'admin (vrai parcours) pendant qu'une revérification attend : tâche annulée, rien ouvert pour personne", async () => {
    const { screen } = await screenWithMissingWidget();
    const { job: j } = await data.jobs.requestReconcile(b.ctx.admin, screen.id);
    await assignScreen(b.ctx.admin, screen.id, b.ids.B, "Comptoir B", { data, storageDir: b.deps.config.storageDir });
    await runAll();
    const done = await job(j.id);
    expect(done.status).toBe("failed");
    const view = reconcileCheckView(done, new Date(), "fr", { showCampaigns: true });
    expect(view.state).toBe("failed");
    expect(view.active).toBe(false);
    // Aucune alerte d'écart ni d'échec ouverte pour le nouveau client.
    const ofB = await b.handle.db
      .select()
      .from(alerts)
      .where(and(eq(alerts.clientId, b.ids.B), eq(alerts.resolved, false), sql`${alerts.type} IN ('reconcile_drift', 'job_failed')`));
    expect(ofB).toEqual([]);
    // Après la vérification suivante, l'alerte de l'ancien client est fermée.
    await reconcileScreens(b.deps);
    expect((await openDrifts()).filter((a) => a.clientId === b.ids.A)).toEqual([]);
  });

  it("écran libéré : la demande est refusée ou reste sans effet, rien n'est ouvert", async () => {
    const { screen } = await screenWithMissingWidget();
    await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screen.id));
    let created: string | null = null;
    try {
      created = (await data.jobs.requestReconcile(b.ctx.admin, screen.id)).job.id;
    } catch {
      created = null;
    }
    const from = b.mock.requests().length;
    await runAll();
    if (created) {
      const done = await job(created);
      expect(done.status).toBe("succeeded");
      expect(parseReconcileResult(done.payload)).toEqual({ outcome: "not_ready" });
    }
    expect(apiRequests(from)).toEqual([]);
    expect(await openDrifts()).toEqual([]);
  });
});

// --- Pannes Xibo ------------------------------------------------------------------------

describe("QA T13b — Xibo lent, jeton expiré", () => {
  it("Xibo trop lent (délai dépassé) → « impossible », alertes inchangées, aucune écriture", async () => {
    const { screen, widget } = await screenWithMissingWidget();
    b.mock.state.widgets.set(widget.widgetId, widget); // corrigé, mais la lecture n'aboutit pas
    const before = await driftAlerts();
    b.mock.control({ type: "http", path: "/api/*", method: "GET", delayMs: 1_500 });
    const from = b.mock.requests().length;
    const { job: j } = await data.jobs.requestReconcile(b.ctx.admin, screen.id);
    await runAll();
    b.mock.clearFaults();
    const done = await job(j.id);
    expect(done.status).toBe("failed");
    expect(done.error).toBe(RECONCILE_XIBO_FAILED);
    expect(await driftAlerts()).toEqual(before);
    expect(apiRequests(from).filter((r) => r.method !== "GET")).toEqual([]);
  });

  it("jeton expiré : la revérification se réauthentifie et aboutit, uniquement des GET", async () => {
    const { screen, widget } = await screenWithMissingWidget();
    b.mock.state.widgets.set(widget.widgetId, widget);
    b.mock.control({ type: "expireTokens" });
    const from = b.mock.requests().length;
    const { job: j } = await data.jobs.requestReconcile(b.ctx.admin, screen.id);
    await runAll();
    const done = await job(j.id);
    expect(done.status).toBe("succeeded");
    expect(parseReconcileResult(done.payload)).toEqual({ outcome: "checked", drifts: 0 });
    expect(await openDrifts()).toEqual([]);
    expect(apiRequests(from).filter((r) => r.method !== "GET")).toEqual([]);
  });
});

// --- Côté commerçant -----------------------------------------------------------------------

describe("QA T13b — rien de visible côté commerçant", () => {
  it("écarts ouverts, revérification en échec : aucune alerte d'écart ni d'échec pour le commerçant ou le gérant", async () => {
    const { screen } = await screenWithMissingWidget();
    b.mock.control({ type: "http", path: "/api/*", method: "GET", status: 500 });
    await data.jobs.requestReconcile(b.ctx.admin, screen.id);
    await runAll();
    b.mock.clearFaults();
    for (const ctx of [b.ctx.a, b.ctx.b]) {
      const visible = await data.alerts.list(ctx);
      expect(visible.filter((a) => a.type === RECONCILE_DRIFT_ALERT || a.type === JOB_FAILED_ALERT)).toEqual([]);
    }
    const acting: AccessContext = { userId: b.ids.admin, role: "admin", clientId: null, actingAsClientId: b.ids.A };
    expect((await data.alerts.list(acting)).filter((a) => a.type === RECONCILE_DRIFT_ALERT)).toEqual([]);
    // La page elle-même est refusée au commerçant et à l'admin dans l'espace d'un client.
    await expect(loadDriftsPage(b.ctx.a, new Date(), { data })).rejects.toThrow();
    await expect(loadDriftsPage(acting, new Date(), { data })).rejects.toThrow();
  });
});
