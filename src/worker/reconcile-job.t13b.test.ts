// T13b : « Revérifier » un écran — tâche `reconcile` créée par la garde
// (équipe Tevee hors espace seulement, sans doublon) et exécutée par le worker
// contre le Xibo simulé : mêmes règles que la vérification périodique, cet
// écran seulement, lecture seule ; résultat écrit dans la tâche.
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { RECONCILE_XIBO_FAILED, parseReconcileResult, reconcileCheckView } from "@/server/admin/reconcile-check";
import { JOB_FAILED_ALERT } from "@/server/alerts/types";
import { AccessDeniedError, createDataAccess, NotFoundError, type AccessContext, type DataAccess } from "@/server/auth";
import { alerts, auditLog, jobs, media, screens } from "@/server/db/schema";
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

/** Demande une revérification et l'exécute ; renvoie la tâche terminée. */
async function reverify(screenId: string) {
  const { job: j, created } = await data.jobs.requestReconcile(b.ctx.admin, screenId);
  expect(created).toBe(true);
  await runAll();
  return job(j.id);
}

describe("Revérifier : résultat de la tâche", () => {
  it("écart corrigé dans Xibo → alerte fermée, « aucun écart »", async () => {
    const { screen, widget } = await screenWithMissingWidget();
    b.mock.state.widgets.set(widget.widgetId, widget);
    const done = await reverify(screen.id);
    expect(done.status).toBe("succeeded");
    expect(parseReconcileResult(done.payload)).toEqual({ outcome: "checked", drifts: 0 });
    expect(await openDrifts()).toEqual([]);
    const view = reconcileCheckView(done, done.finishedAt!, "fr", { showCampaigns: true });
    expect(view).toMatchObject({ active: false, state: "clean" });
    expect(view.text).toMatch(/^Revérifié à \d{2}:\d{2}\u00a0: aucun écart\.$/);
  });

  it("écart persistant → alerte toujours ouverte (la même), « 1 écart toujours présent »", async () => {
    const { screen } = await screenWithMissingWidget();
    const [before] = await openDrifts();
    const done = await reverify(screen.id);
    expect(parseReconcileResult(done.payload)).toEqual({ outcome: "checked", drifts: 1 });
    const open = await openDrifts();
    expect(open.map((a) => a.id)).toEqual([before!.id]);
    expect(reconcileCheckView(done, done.finishedAt!, "fr", { showCampaigns: true }).text).toMatch(/: 1 écart toujours présent\.$/);
    // Le nom du média est enregistré pour la phrase lisible de la page.
    expect(open[0]!.details).toMatchObject({ kind: "widget_missing", mediaName: "Promo.jpg" });
  });

  it("deux écarts → « 2 écarts toujours présents »", async () => {
    const { screen } = await screenWithMissingWidget();
    b.mock.state.layouts.delete(screen.xiboLayoutId!);
    const done = await reverify(screen.id);
    expect(parseReconcileResult(done.payload)).toEqual({ outcome: "checked", drifts: 2 });
    expect(reconcileCheckView(done, done.finishedAt!, "fr", { showCampaigns: true }).text).toMatch(/: 2 écarts toujours présents\.$/);
    expect(await openDrifts()).toHaveLength(2);
  });

  it("seul l'écran demandé est vérifié : l'écart d'un autre écran n'est ni ouvert ni fermé", async () => {
    const { screen } = await screenWithMissingWidget();
    const s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    b.mock.state.layouts.delete(s2.xiboLayoutId!);
    const from = b.mock.requests().length;
    await reverify(screen.id);
    expect((await openDrifts()).map((a) => a.clientId)).toEqual([b.ids.A]);
    // Un seul écran lu : une seule lecture de layout (T23 : par le rapport
    // d'utilisation de la playlist, GET /layout cachant les layouts plein écran).
    expect(
      apiRequests(from).filter((r) => r.path.startsWith("/api/layout") || r.path.startsWith("/api/playlist/usage/layouts")),
    ).toHaveLength(1);
  });

  it("publication en cours sur l'écran → « reportée », rien lu dans Xibo, alertes inchangées", async () => {
    const { screen, widget } = await screenWithMissingWidget();
    b.mock.state.widgets.set(widget.widgetId, widget);
    // Publication en attente (écran hors ligne, par exemple) : pas reprise par le worker pendant le test.
    await b.handle.db.insert(jobs).values({
      type: "publish",
      clientId: b.ids.A,
      createdByRole: "client",
      payload: { screenId: screen.id },
      status: "waiting",
      runAfter: new Date(Date.now() + 3_600_000),
    });
    const from = b.mock.requests().length;
    const done = await reverify(screen.id);
    expect(done.status).toBe("succeeded");
    expect(parseReconcileResult(done.payload)).toEqual({ outcome: "busy" });
    expect(reconcileCheckView(done, done.finishedAt!, "fr", { showCampaigns: true })).toMatchObject({
      state: "postponed",
      text: "Vérification reportée\u00a0: une publication ou une mise à jour est en cours sur cet écran.",
    });
    expect(apiRequests(from)).toEqual([]);
    expect(await openDrifts()).toHaveLength(1);
  });

  it("Xibo en erreur → « impossible », aucune alerte ouverte ni fermée, pas d'alerte « tâche en échec »", async () => {
    const { screen, widget } = await screenWithMissingWidget();
    // Écart corrigé ET nouvel écart : sans lecture réussie, ni fermeture ni ouverture.
    b.mock.state.widgets.set(widget.widgetId, widget);
    b.mock.state.layouts.delete(screen.xiboLayoutId!);
    const before = await driftAlerts();
    b.mock.control({ type: "http", path: "/api/*", method: "GET", status: 500 });
    const done = await reverify(screen.id);
    expect(done.status).toBe("failed");
    expect(done.error).toBe(RECONCILE_XIBO_FAILED);
    expect(reconcileCheckView(done, done.finishedAt!, "fr", { showCampaigns: true })).toMatchObject({
      state: "failed",
      text: "Vérification impossible\u00a0: Xibo n'a pas répondu, réessayez dans quelques minutes.",
    });
    expect(await driftAlerts()).toEqual(before);
    const failedAlerts = await b.handle.db.select().from(alerts).where(eq(alerts.type, JOB_FAILED_ALERT));
    expect(failedAlerts).toEqual([]);
    // Pas de nouvel essai automatique : l'équipe relance elle-même.
    expect(done.attempts).toBe(0);
  });

  it("la tâche n'écrit jamais dans Xibo (uniquement des GET)", async () => {
    const { screen } = await screenWithMissingWidget();
    const from = b.mock.requests().length;
    await reverify(screen.id);
    const sent = apiRequests(from);
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.filter((r) => r.method !== "GET")).toEqual([]);
  });

  it("écran réattribué entre la demande et l'exécution : rien ouvert pour l'ancien ni le nouveau client", async () => {
    const { screen } = await screenWithMissingWidget();
    const { job: j } = await data.jobs.requestReconcile(b.ctx.admin, screen.id);
    expect(j.clientId).toBe(b.ids.A);
    await b.handle.db.update(screens).set({ clientId: b.ids.B }).where(eq(screens.id, screen.id));
    const from = b.mock.requests().length;
    await runAll();
    const done = await job(j.id);
    expect(parseReconcileResult(done.payload)).toEqual({ outcome: "not_ready" });
    expect(apiRequests(from)).toEqual([]);
    // L'alerte de l'ancien client est fermée ; aucune n'est ouverte pour personne.
    expect(await openDrifts()).toEqual([]);
    expect((await driftAlerts()).every((a) => a.clientId === b.ids.A)).toBe(true);
  });

  it("écran libéré entre-temps : rien vérifié, alertes de l'ancien client fermées", async () => {
    const { screen } = await screenWithMissingWidget();
    const { job: j } = await data.jobs.requestReconcile(b.ctx.admin, screen.id);
    await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screen.id));
    await runAll();
    expect(parseReconcileResult((await job(j.id)).payload)).toEqual({ outcome: "not_ready" });
    expect(await openDrifts()).toEqual([]);
  });
});

describe("Revérifier : vérification partielle (tour 2)", () => {
  it("dernière publication en échec après le dernier envoi : jamais « aucun écart », nombre = écarts ouverts", async () => {
    const { screen, widget } = await screenWithMissingWidget();
    // L'écart est même réparé dans Xibo : sans comparaison des widgets, on ne peut pas le savoir.
    b.mock.state.widgets.set(widget.widgetId, widget);
    await b.handle.db.insert(jobs).values({
      type: "publish",
      clientId: b.ids.A,
      createdByRole: "client",
      payload: { screenId: screen.id },
      status: "failed",
      error: "échec",
      finishedAt: new Date(Date.now() + 1000),
    });
    const done = await reverify(screen.id);
    expect(done.status).toBe("succeeded");
    expect(parseReconcileResult(done.payload)).toEqual({ outcome: "checked", drifts: 1, partial: true });
    const open = await openDrifts();
    expect(open).toHaveLength(1);
    const view = reconcileCheckView(done, done.finishedAt!, "fr", { showCampaigns: true });
    expect(view.state).toBe("partial");
    expect(view.text).not.toContain("aucun écart");
    expect(view.text).toMatch(
      /^Revérifié à \d{2}:\d{2}\u00a0: vérification partielle, une partie de l'écran n'a pas pu être comparée \(dernière publication ou mise à jour d'une campagne en échec, ou élément manquant\)\. 1 écart toujours présent\.$/,
    );
  });

  it("groupe d'écrans absent : le planning n'est pas comparé, le nombre annoncé = tous les écarts ouverts", async () => {
    const { screen } = await screenWithMissingWidget();
    // Événement « toujours » supprimé : alerte ouverte (portée « events »).
    const always = [...b.mock.state.events.values()].find((e) => e.displayGroupIds.includes(screen.xiboDisplayGroupId!))!;
    b.mock.state.events.delete(always.eventId);
    await reconcileScreens(b.deps);
    expect(await openDrifts()).toHaveLength(2);
    // Puis le groupe disparaît : le planning n'est plus lisible, l'alerte « toujours » reste ouverte.
    b.mock.state.displayGroups.delete(screen.xiboDisplayGroupId!);
    const done = await reverify(screen.id);
    const open = await openDrifts();
    expect(open.map((a) => a.details.kind).sort()).toEqual(["always_event_missing", "display_group_missing", "widget_missing"]);
    expect(parseReconcileResult(done.payload)).toEqual({ outcome: "checked", drifts: 3, partial: true });
    expect(reconcileCheckView(done, done.finishedAt!, "fr", { showCampaigns: true }).text).toMatch(/3 écarts toujours présents\.$/);
  });
});

describe("Revérifier : demande (garde d'accès)", () => {
  it("après réattribution, la tâche active de l'ancien client n'est pas réutilisée", async () => {
    const { screen } = await screenWithMissingWidget();
    const first = await data.jobs.requestReconcile(b.ctx.admin, screen.id);
    expect(first.job.clientId).toBe(b.ids.A);
    await b.handle.db
      .update(screens)
      .set({ clientId: b.ids.B, restaurantId: b.ids.restaurantB })
      .where(eq(screens.id, screen.id));
    const second = await data.jobs.requestReconcile(b.ctx.admin, screen.id);
    expect(second.created).toBe(true);
    expect(second.job.id).not.toBe(first.job.id);
    expect(second.job.clientId).toBe(b.ids.B);
  });

  it("double clic → une seule tâche active, réutilisée ; audit « job.create » une fois", async () => {
    const { screen } = await screenWithMissingWidget();
    const [first, second] = await Promise.all([
      data.jobs.requestReconcile(b.ctx.admin, screen.id),
      data.jobs.requestReconcile(b.ctx.admin, screen.id),
    ]);
    expect(first.job.id).toBe(second.job.id);
    expect([first.created, second.created].sort()).toEqual([false, true]);
    const third = await data.jobs.requestReconcile(b.ctx.admin, screen.id);
    expect(third).toMatchObject({ created: false, job: { id: first.job.id } });
    expect(await reconcileJobs()).toHaveLength(1);
    expect(await job(first.job.id)).toMatchObject({
      clientId: b.ids.A,
      createdByRole: "admin",
      payload: { screenId: screen.id },
    });
    const audit = await b.handle.db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, "job.create"), eq(auditLog.targetId, first.job.id)));
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actorUserId: b.ids.admin, clientId: b.ids.A });
    // Une fois terminée, une nouvelle demande crée une nouvelle tâche.
    await runAll();
    expect((await data.jobs.requestReconcile(b.ctx.admin, screen.id)).created).toBe(true);
    expect(await reconcileJobs()).toHaveLength(2);
  });

  it("commerçant (même pour son écran), admin dans l'espace d'un client : refusés, aucune tâche", async () => {
    const acting: AccessContext = { userId: b.ids.admin, role: "admin", clientId: null, actingAsClientId: b.ids.A };
    await expect(data.jobs.requestReconcile(b.ctx.a, b.ids.screen1)).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(data.jobs.requestReconcile(b.ctx.b, b.ids.screen1)).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(data.jobs.requestReconcile(acting, b.ids.screen1)).rejects.toBeInstanceOf(AccessDeniedError);
    // Un client ne crée pas non plus de tâche « reconcile » par la voie générique.
    await expect(
      data.jobs.create(b.ctx.a, { type: "reconcile", clientId: b.ids.A, payload: { screenId: b.ids.screen1 } }),
    ).rejects.toBeInstanceOf(AccessDeniedError);
    expect(await reconcileJobs()).toEqual([]);
  });

  it("identifiant forgé, mal formé ou inconnu : « introuvable », aucune tâche", async () => {
    for (const bad of ["", "x".repeat(500), "écran\u0000", "inconnu-123", "' OR 1=1 --"]) {
      await expect(data.jobs.requestReconcile(b.ctx.admin, bad)).rejects.toBeInstanceOf(NotFoundError);
    }
    expect(await reconcileJobs()).toEqual([]);
  });

  it("une tâche « reconcile » au payload forgé (écran d'un autre client) n'ouvre rien pour ce client", async () => {
    const { screen } = await screenWithMissingWidget();
    // Tâche insérée en contournant la garde : client B, écran du client A.
    const [forged] = await b.handle.db
      .insert(jobs)
      .values({ type: "reconcile", clientId: b.ids.B, createdByRole: "admin", payload: { screenId: screen.id } })
      .returning();
    await runAll();
    const done = await job(forged!.id);
    expect(parseReconcileResult(done.payload)).toEqual({ outcome: "not_ready" });
    expect((await openDrifts()).map((a) => a.clientId)).toEqual([b.ids.A]);
    const ofB = await b.handle.db
      .select()
      .from(alerts)
      .where(and(eq(alerts.clientId, b.ids.B), sql`${alerts.type} IN ('reconcile_drift', 'job_failed')`));
    expect(ofB).toEqual([]);
  });
});
