// T13b — QA tour 2 : « vérification partielle », nombre annoncé = écarts
// encore ouverts pour l'écran (cohérent avec la carte de la page), erreur de
// base pendant la tâche, réattribution puis double clic, ordre de
// `alerts.listForTeam` pour les autres appelants (page Alertes admin).
// Banc : PGlite + Xibo simulé (http://localhost), comme reconcile-job.t13b.test.ts.
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { loadDriftsPage } from "@/server/admin/drifts";
import { parseReconcileResult, reconcileCheckView } from "@/server/admin/reconcile-check";
import { loadAdminAlerts } from "@/server/alerts/view";
import { JOB_FAILED_ALERT } from "@/server/alerts/types";
import { createDataAccess, type AccessContext, type DataAccess } from "@/server/auth";
import { alerts, jobs, media, screens } from "@/server/db/schema";
import { addScreenItem, requestPublish } from "@/server/publish";
import { assignScreen } from "@/server/screens/assignment";
import { JOB_HANDLERS } from "./jobs/handlers";
import { INTERNAL_ERROR_RETRY, runNextJob } from "./jobs/runner";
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
const openDrifts = async () =>
  (await b.handle.db.select().from(alerts).where(eq(alerts.type, RECONCILE_DRIFT_ALERT))).filter((a) => !a.resolved);
const reconcileJobs = () => b.handle.db.select().from(jobs).where(eq(jobs.type, "reconcile"));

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

/** Écran 1 préparé pour A avec « Promo.jpg » publié (aucun écart). */
async function cleanScreen() {
  const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
  const promo = await makeMedia("Promo.jpg");
  await publishItem(b.ctx.a, s1.id, promo.id);
  return { screen: await screenRow(s1.id), promo };
}

/** Écran 1 dont le widget publié a été supprimé dans Xibo : un écart ouvert. */
async function screenWithMissingWidget() {
  const { screen, promo } = await cleanScreen();
  const [widget] = widgetsOf(screen.xiboPlaylistId!);
  b.mock.state.widgets.delete(widget!.widgetId);
  await reconcileScreens(b.deps);
  expect(await openDrifts()).toHaveLength(1);
  return { screen, widget: widget!, promo };
}

/** Dernière publication du client en échec APRÈS le dernier envoi réussi (portée « widgets » non comparée). */
async function failedPublishAfter(screenId: string) {
  await b.handle.db.insert(jobs).values({
    type: "publish",
    clientId: b.ids.A,
    createdByRole: "client",
    payload: { screenId },
    status: "failed",
    error: "échec",
    finishedAt: new Date(Date.now() + 1000),
  });
}

async function reverify(screenId: string) {
  const { job: j, created } = await data.jobs.requestReconcile(b.ctx.admin, screenId);
  expect(created).toBe(true);
  await runAll();
  return job(j.id);
}

/** Carte de l'écran sur la page « Écarts avec Xibo » (même donnée que la page). */
async function cardOf(screenId: string, now = new Date()) {
  const page = await loadDriftsPage(b.ctx.admin, now, { data });
  return page.groups.find((g) => g.screenId === screenId);
}

function manualDrift(screenId: string, clientId: string, key: string, createdAt = new Date()) {
  return {
    clientId,
    type: RECONCILE_DRIFT_ALERT,
    level: "warning" as const,
    adminOnly: true,
    targetType: "reconcile",
    targetId: `${screenId}:${key}`,
    details: { screenId, kind: "orphan_event", key, scope: "events:orphans" },
    message: `QA ${key}`,
    createdAt,
  };
}

const PARTIAL =
  /^Revérifié à \d{2}:\d{2}\u00a0: vérification partielle, une partie de l'écran n'a pas pu être comparée \(dernière publication ou mise à jour d'une campagne en échec, ou élément manquant\)\. /;

describe("QA T13b tour 2 — vérification partielle", () => {
  it("publication en échec, aucun écart ouvert : « Aucun écart sur la partie comparée », jamais « aucun écart » seul", async () => {
    const { screen } = await cleanScreen();
    await failedPublishAfter(screen.id);
    const done = await reverify(screen.id);
    expect(done.status).toBe("succeeded");
    expect(parseReconcileResult(done.payload)).toEqual({ outcome: "checked", drifts: 0, partial: true });
    const view = reconcileCheckView(done, done.finishedAt!, "fr", { showCampaigns: true });
    expect(view.state).toBe("partial");
    expect(view.text).toMatch(PARTIAL);
    expect(view.text.endsWith("Aucun écart sur la partie comparée.")).toBe(true);
    expect(view.text).not.toMatch(/: aucun écart\.$/);
    // La carte reste affichée (revérification récente) avec ce résultat, sans écart listé.
    const card = await cardOf(screen.id);
    expect(card).toBeDefined();
    expect(card!.drifts).toEqual([]);
    expect(card!.check).toMatchObject({ state: "partial", active: false });
  });

  it("les deux portées sautées (publication en échec + groupe d'écrans absent) : partielle, tous les écarts ouverts comptés", async () => {
    const { screen } = await screenWithMissingWidget();
    await failedPublishAfter(screen.id);
    b.mock.state.displayGroups.delete(screen.xiboDisplayGroupId!);
    const done = await reverify(screen.id);
    const open = await openDrifts();
    expect(open.map((a) => a.details.kind).sort()).toEqual(["display_group_missing", "widget_missing"]);
    expect(parseReconcileResult(done.payload)).toEqual({ outcome: "checked", drifts: 2, partial: true });
    const text = reconcileCheckView(done, done.finishedAt!, "fr", { showCampaigns: true }).text;
    expect(text).toMatch(PARTIAL);
    expect(text.endsWith("2 écarts toujours présents.")).toBe(true);
    // Nombre annoncé = écarts visibles sur la carte.
    expect((await cardOf(screen.id))!.drifts).toHaveLength(2);
  });

  it("média publié sans identifiant Xibo : contenu non comparé → partielle ; l'écart déjà ouvert reste ouvert et compté", async () => {
    const { screen, promo, widget } = await screenWithMissingWidget();
    // Même réparé dans Xibo, on ne peut pas le savoir : le contenu attendu est inconnu.
    b.mock.state.widgets.set(widget.widgetId, widget);
    await b.handle.db.update(media).set({ xiboMediaId: null }).where(eq(media.id, promo.id));
    const done = await reverify(screen.id);
    expect(parseReconcileResult(done.payload)).toEqual({ outcome: "checked", drifts: 1, partial: true });
    expect(await openDrifts()).toHaveLength(1);
    expect(reconcileCheckView(done, done.finishedAt!, "fr", { showCampaigns: true }).text.endsWith("1 écart toujours présent.")).toBe(true);
    expect((await cardOf(screen.id))!.drifts).toHaveLength(1);
  });

  it("média publié sans identifiant Xibo, aucun écart ouvert : partielle avec 0, pas « aucun écart »", async () => {
    const { screen, promo } = await cleanScreen();
    await b.handle.db.update(media).set({ xiboMediaId: null }).where(eq(media.id, promo.id));
    const done = await reverify(screen.id);
    expect(parseReconcileResult(done.payload)).toEqual({ outcome: "checked", drifts: 0, partial: true });
    expect(reconcileCheckView(done, done.finishedAt!, "fr", { showCampaigns: true }).state).toBe("partial");
  });

  it("vérification complète sans écart : PAS de mention « partielle » (pas de faux positif)", async () => {
    const { screen } = await cleanScreen();
    const done = await reverify(screen.id);
    expect(parseReconcileResult(done.payload)).toEqual({ outcome: "checked", drifts: 0 });
    expect(reconcileCheckView(done, done.finishedAt!, "fr", { showCampaigns: true })).toMatchObject({ state: "clean" });
  });

  it("publication réussie APRÈS une publication en échec : comparaison complète, plus « partielle »", async () => {
    const { screen, promo } = await cleanScreen();
    // Échec ancien (avant le dernier envoi réussi) : ne rend pas la vérification partielle.
    await b.handle.db.insert(jobs).values({
      type: "publish",
      clientId: b.ids.A,
      createdByRole: "client",
      payload: { screenId: screen.id },
      status: "failed",
      error: "échec",
      createdAt: new Date(Date.now() - 3_600_000),
      finishedAt: new Date(Date.now() - 3_600_000),
    });
    await publishItem(b.ctx.a, screen.id, promo.id);
    const done = await reverify(screen.id);
    expect(parseReconcileResult(done.payload)).toEqual({ outcome: "checked", drifts: 0 });
  });
});

describe("QA T13b tour 2 — nombre annoncé = écarts visibles sur la carte", () => {
  it("écarts ouverts d'un autre écran (même client) et d'un autre client : jamais comptés", async () => {
    const { screen } = await screenWithMissingWidget();
    await b.handle.db
      .insert(alerts)
      .values([manualDrift(b.ids.screen3, b.ids.A, "autre-ecran"), manualDrift(b.ids.screen2, b.ids.B, "autre-client")]);
    const done = await reverify(screen.id);
    expect(parseReconcileResult(done.payload)).toEqual({ outcome: "checked", drifts: 1 });
    // Les écarts des autres écrans ne sont ni fermés ni comptés.
    expect((await openDrifts()).map((a) => a.message).filter((m) => m.startsWith("QA")).sort()).toEqual([
      "QA autre-client",
      "QA autre-ecran",
    ]);
    expect((await cardOf(screen.id))!.drifts).toHaveLength(1);
  });

  it("écart d'un ancien client resté ouvert sur l'écran : fermé avant le compte, absent de la carte ensuite", async () => {
    const { screen } = await screenWithMissingWidget();
    await b.handle.db.insert(alerts).values(manualDrift(screen.id, b.ids.B, "ancien-client", new Date(Date.now() - 60_000)));
    // Avant : la carte affiche les deux écarts (une seule carte par écran).
    expect((await cardOf(screen.id))!.drifts).toHaveLength(2);
    const done = await reverify(screen.id);
    expect(parseReconcileResult(done.payload)).toEqual({ outcome: "checked", drifts: 1 });
    expect((await cardOf(screen.id))!.drifts).toHaveLength(1);
  });

  it("écart « marqué traité » sur une portée non comparée : ni compté ni affiché (cohérent)", async () => {
    const { screen } = await screenWithMissingWidget();
    const [open] = await openDrifts();
    await data.alerts.markHandled(b.ctx.admin, open!.id);
    await failedPublishAfter(screen.id);
    const done = await reverify(screen.id);
    expect(parseReconcileResult(done.payload)).toEqual({ outcome: "checked", drifts: 0, partial: true });
    expect(reconcileCheckView(done, done.finishedAt!, "fr", { showCampaigns: true }).text.endsWith("Aucun écart sur la partie comparée.")).toBe(true);
    const card = await cardOf(screen.id);
    expect(card!.drifts).toEqual([]);
  });

  it("écart « marqué traité » mais toujours réel (portée comparée) : rouvert, compté 1, visible sur la carte", async () => {
    const { screen } = await screenWithMissingWidget();
    const [open] = await openDrifts();
    await data.alerts.markHandled(b.ctx.admin, open!.id);
    const done = await reverify(screen.id);
    expect(parseReconcileResult(done.payload)).toEqual({ outcome: "checked", drifts: 1 });
    const reopened = await openDrifts();
    expect(reopened).toHaveLength(1);
    expect(reopened[0]!.id).not.toBe(open!.id);
    expect((await cardOf(screen.id))!.drifts.map((d) => d.id)).toEqual([reopened[0]!.id]);
  });
});

describe("QA T13b tour 2 — erreur de base pendant la tâche", () => {
  it("relecture de l'écran impossible (erreur SQL) : erreur interne avec nouvel essai, jamais « pas prêt »", async () => {
    const { screen } = await cleanScreen();
    const { job: j } = await data.jobs.requestReconcile(b.ctx.admin, screen.id);
    // Colonne renommée le temps d'un essai : toute lecture de l'écran échoue.
    await b.handle.db.execute(sql`ALTER TABLE screens RENAME COLUMN xibo_missing_at TO xibo_missing_at_qa`);
    try {
      expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
    } finally {
      await b.handle.db.execute(sql`ALTER TABLE screens RENAME COLUMN xibo_missing_at_qa TO xibo_missing_at`);
    }
    const row = await job(j.id);
    expect(row).toMatchObject({ status: "pending", error: INTERNAL_ERROR_RETRY });
    expect(parseReconcileResult(row.payload)).toBeNull();
    expect(reconcileCheckView(row, new Date(), "fr", { showCampaigns: true }).active).toBe(true);
    // Base revenue : le nouvel essai aboutit vraiment.
    await runAll();
    const done = await job(j.id);
    expect(done.status).toBe("succeeded");
    expect(parseReconcileResult(done.payload)).toEqual({ outcome: "checked", drifts: 0 });
    expect(await b.handle.db.select().from(alerts).where(eq(alerts.type, JOB_FAILED_ALERT))).toEqual([]);
  });
});

describe("QA T13b tour 2 — réattribution puis double clic", () => {
  it("tâche active de l'ancien client ; réattribution ; double clic → une seule nouvelle tâche pour le nouveau client", async () => {
    const { screen } = await screenWithMissingWidget();
    const old = await data.jobs.requestReconcile(b.ctx.admin, screen.id);
    expect(old.job.clientId).toBe(b.ids.A);
    await b.handle.db
      .update(screens)
      .set({ clientId: b.ids.B, restaurantId: b.ids.restaurantB })
      .where(eq(screens.id, screen.id));
    const [first, second] = await Promise.all([
      data.jobs.requestReconcile(b.ctx.admin, screen.id),
      data.jobs.requestReconcile(b.ctx.admin, screen.id),
    ]);
    expect(first.job.id).toBe(second.job.id);
    expect([first.created, second.created].sort()).toEqual([false, true]);
    expect(first.job.clientId).toBe(b.ids.B);
    expect(first.job.id).not.toBe(old.job.id);
    expect(await reconcileJobs()).toHaveLength(2);
    // La carte montre la tâche la plus récente (celle du client actuel).
    expect((await cardOf(screen.id))!.check?.jobId).toBe(first.job.id);
    await runAll();
    // Ancienne tâche : rien vérifié pour A ; nouvelle : B pas préparé → pas prêt. Aucun écart ouvert pour B.
    expect(parseReconcileResult((await job(old.job.id)).payload)).toEqual({ outcome: "not_ready" });
    expect(parseReconcileResult((await job(first.job.id)).payload)).toEqual({ outcome: "not_ready" });
    expect((await openDrifts()).filter((a) => a.clientId === b.ids.B)).toEqual([]);
  });

  it("écran libéré : la demande crée une tâche sans client, réutilisée au double clic, « pas prêt »", async () => {
    const { screen } = await screenWithMissingWidget();
    await b.handle.db.update(screens).set({ clientId: null, restaurantId: null }).where(eq(screens.id, screen.id));
    const [first, second] = await Promise.all([
      data.jobs.requestReconcile(b.ctx.admin, screen.id),
      data.jobs.requestReconcile(b.ctx.admin, screen.id),
    ]);
    expect(first.job.id).toBe(second.job.id);
    expect(first.job.clientId).toBeNull();
    await runAll();
    expect(parseReconcileResult((await job(first.job.id)).payload)).toEqual({ outcome: "not_ready" });
    expect(await openDrifts()).toEqual([]);
  });
});

describe("QA T13b tour 2 — ordre de alerts.listForTeam", () => {
  async function seedAlerts() {
    const t0 = new Date("2026-11-27T10:00:00Z").getTime();
    const rows = await b.handle.db
      .insert(alerts)
      .values([
        { ...manualDrift(b.ids.screen1, b.ids.A, "milieu", new Date(t0 + 60_000)) },
        { ...manualDrift(b.ids.screen1, b.ids.A, "ancien", new Date(t0)) },
        { ...manualDrift(b.ids.screen2, b.ids.B, "recent", new Date(t0 + 120_000)) },
        { clientId: b.ids.A, type: "screen_offline", level: "warning" as const, adminOnly: false, message: "QA hors ligne", createdAt: new Date(t0 + 30_000) },
      ])
      .returning();
    return rows;
  }

  it("par défaut (page Alertes admin) : toujours les plus récentes d'abord", async () => {
    await seedAlerts();
    const all = await data.alerts.listForTeam(b.ctx.admin, { unresolvedOnly: true });
    expect(all.map((a) => a.message)).toEqual(["QA recent", "QA milieu", "QA hors ligne", "QA ancien"]);
    const page = await loadAdminAlerts(b.ctx.admin, { data });
    expect(page.alerts.map((a) => a.message)).toEqual(["QA recent", "QA milieu", "QA hors ligne", "QA ancien"]);
  });

  it("oldestFirst : les plus anciennes d'abord, limite appliquée après le tri (les plus récentes manquent)", async () => {
    await seedAlerts();
    const asc = await data.alerts.listForTeam(b.ctx.admin, { unresolvedOnly: true, type: RECONCILE_DRIFT_ALERT, oldestFirst: true });
    expect(asc.map((a) => a.message)).toEqual(["QA ancien", "QA milieu", "QA recent"]);
    const two = await data.alerts.listForTeam(b.ctx.admin, {
      unresolvedOnly: true,
      type: RECONCILE_DRIFT_ALERT,
      oldestFirst: true,
      limit: 2,
    });
    expect(two.map((a) => a.message)).toEqual(["QA ancien", "QA milieu"]);
    const twoDesc = await data.alerts.listForTeam(b.ctx.admin, { unresolvedOnly: true, type: RECONCILE_DRIFT_ALERT, limit: 2 });
    expect(twoDesc.map((a) => a.message)).toEqual(["QA recent", "QA milieu"]);
  });

  it("même instant d'ouverture : ordre déterministe, exactement inverse entre les deux sens", async () => {
    const at = new Date("2026-11-27T10:00:00Z");
    await b.handle.db
      .insert(alerts)
      .values(Array.from({ length: 6 }, (_, i) => manualDrift(b.ids.screen1, b.ids.A, `meme-${i}`, at)));
    const opts = { unresolvedOnly: true, type: RECONCILE_DRIFT_ALERT } as const;
    const desc = (await data.alerts.listForTeam(b.ctx.admin, opts)).map((a) => a.id);
    const asc = (await data.alerts.listForTeam(b.ctx.admin, { ...opts, oldestFirst: true })).map((a) => a.id);
    expect(asc).toEqual([...desc].reverse());
  });
});
