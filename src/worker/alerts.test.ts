// T12 : alertes créées par le worker, contre le Xibo simulé.
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDataAccess, type DataAccess } from "@/server/auth";
import {
  clientAlertText,
  JOB_FAILED_ALERT,
  SCREEN_MISSING_ALERT,
  SCREEN_OFFLINE_ALERT,
} from "@/server/alerts/types";
import { alerts, jobs, screens } from "@/server/db/schema";
import { CAPTURE_TOO_OLD } from "@/server/screens/capture-errors";
import { maintainScreenshotJobs, openJobFailedAlert, refreshScreenAlerts } from "./alerts";
import { runNextJob, type JobHandlers } from "./jobs/runner";
import { syncScreens } from "./sync";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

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

const nowSeconds = () => Math.floor(Date.now() / 1000);
const alertsOf = async (type: string, screenId?: string) =>
  (await b.handle.db.select().from(alerts).where(eq(alerts.type, type))).filter(
    (a) => screenId === undefined || a.targetId === screenId,
  );
const open = async (type: string, screenId?: string) => (await alertsOf(type, screenId)).filter((a) => !a.resolved);
/** Coupe l'écran Xibo `displayId` : déconnecté, dernier contact il y a `minutesAgo` minutes. */
const cut = (displayId: number, minutesAgo: number) => {
  const d = b.mock.state.displays.get(displayId)!;
  d.loggedIn = 0;
  d.lastAccessed = nowSeconds() - minutesAgo * 60;
};
const reconnect = (displayId: number) => {
  b.mock.state.displays.get(displayId)!.loggedIn = 1;
};

describe("alerte « écran hors ligne »", () => {
  it("écran qui passe hors ligne : une seule alerte après plusieurs synchros, pour le bon client", async () => {
    await syncScreens(b.deps);
    expect(await open(SCREEN_OFFLINE_ALERT, b.ids.screen1)).toHaveLength(0);
    cut(1, 60);
    for (let i = 0; i < 4; i++) await syncScreens(b.deps);
    const list = await alertsOf(SCREEN_OFFLINE_ALERT, b.ids.screen1);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      clientId: b.ids.A,
      resolved: false,
      adminOnly: false,
      targetType: "screen",
      targetId: b.ids.screen1,
      level: "warning",
    });
    expect(list[0]!.details).toMatchObject({ screenId: b.ids.screen1 });
    expect(list[0]!.createdAt).toBeInstanceOf(Date);
    // L'écran 2 du mock (client B) est hors ligne depuis 3 h : sa propre alerte, chez B.
    expect((await open(SCREEN_OFFLINE_ALERT, b.ids.screen2))[0]).toMatchObject({ clientId: b.ids.B });
  });

  it("écran qui revient : alerte résolue (resolved_at) ; nouvelle coupure : nouvelle alerte", async () => {
    cut(1, 60);
    await syncScreens(b.deps);
    reconnect(1);
    await syncScreens(b.deps);
    let list = await alertsOf(SCREEN_OFFLINE_ALERT, b.ids.screen1);
    expect(list).toHaveLength(1);
    expect(list[0]!.resolved).toBe(true);
    expect(list[0]!.resolvedAt).toBeInstanceOf(Date);
    expect(list[0]!.handledByUserId).toBeNull();

    // Revenu en ligne : plusieurs synchros, toujours rien d'ouvert.
    await syncScreens(b.deps);
    expect(await open(SCREEN_OFFLINE_ALERT, b.ids.screen1)).toHaveLength(0);

    cut(1, 30);
    await syncScreens(b.deps);
    await syncScreens(b.deps);
    list = await alertsOf(SCREEN_OFFLINE_ALERT, b.ids.screen1);
    expect(list).toHaveLength(2);
    expect(list.filter((a) => !a.resolved)).toHaveLength(1);
  });

  it("hors ligne depuis moins de 10 min (déconnecté, contact récent) : pas encore d'alerte", async () => {
    cut(1, 5);
    await syncScreens(b.deps);
    expect(await alertsOf(SCREEN_OFFLINE_ALERT, b.ids.screen1)).toHaveLength(0);
    // Le seuil est réglable.
    await syncScreens({ ...b.deps, config: { ...b.deps.config, offlineAfterMinutes: 3 } });
    expect(await open(SCREEN_OFFLINE_ALERT, b.ids.screen1)).toHaveLength(1);
  });

  it("dernier contact inconnu (jamais vu, ou illisible) : pas d'alerte ; une vraie coupure plus tard en ouvre une", async () => {
    for (const value of [null, "pas une date", 0]) {
      const d = b.mock.state.displays.get(1)!;
      d.loggedIn = 0;
      (d as { lastAccessed: unknown }).lastAccessed = value;
      await syncScreens(b.deps);
      await syncScreens(b.deps);
      expect(await alertsOf(SCREEN_OFFLINE_ALERT, b.ids.screen1)).toHaveLength(0);
    }
    // Aucun épisode « jamais » n'est enregistré : il ne peut donc rien bloquer.
    expect((await b.handle.db.select().from(alerts)).some((a) => a.episode?.endsWith(":jamais"))).toBe(false);
    reconnect(1);
    await syncScreens(b.deps);
    cut(1, 30);
    await syncScreens(b.deps);
    expect(await open(SCREEN_OFFLINE_ALERT, b.ids.screen1)).toHaveLength(1);
  });

  it("une lecture Xibo en panne (500) n'ouvre aucune alerte et ne résout rien", async () => {
    cut(1, 60);
    b.mock.control({ type: "http", path: "/api/display", status: 500, times: 1 });
    const result = await syncScreens(b.deps);
    expect(result.ok).toBe(false);
    expect(await alertsOf(SCREEN_OFFLINE_ALERT)).toHaveLength(0);

    // Xibo répond de nouveau : pas d'alerte « hors ligne » pendant le seuil qui suit son retour
    // (les lecteurs n'ont pas pu le contacter pendant la panne)…
    await syncScreens(b.deps);
    expect(await open(SCREEN_OFFLINE_ALERT, b.ids.screen1)).toHaveLength(0);
    // … puis, le seuil passé, l'écran toujours muet a son alerte.
    b.shift(11 * 60_000);
    await syncScreens(b.deps);
    expect(await open(SCREEN_OFFLINE_ALERT, b.ids.screen1)).toHaveLength(1);
    // Nouvelle panne de lecture alors que l'écran est revenu : l'alerte reste ouverte (rien n'est conclu).
    reconnect(1);
    b.mock.control({ type: "http", path: "/api/display", status: 500, times: 1 });
    await syncScreens(b.deps);
    expect(await open(SCREEN_OFFLINE_ALERT, b.ids.screen1)).toHaveLength(1);
  });

  it("délai de grâce après une panne de Xibo : seulement après une résolution automatique, pas après « Marquer comme traitée »", async () => {
    const [unreachable] = await b.handle.db
      .insert(alerts)
      .values({ clientId: null, type: "xibo_unreachable", adminOnly: true, message: "Xibo injoignable" })
      .returning();
    await data.alerts.markHandled(b.ctx.admin, unreachable!.id);
    cut(1, 60);
    await syncScreens(b.deps);
    expect(await open(SCREEN_OFFLINE_ALERT, b.ids.screen1)).toHaveLength(1);
  });

  it("marquée comme traitée par l'équipe Tevee : pas de nouvelle alerte pour la même coupure", async () => {
    cut(1, 60);
    await syncScreens(b.deps);
    const [alert] = await open(SCREEN_OFFLINE_ALERT, b.ids.screen1);
    await data.alerts.markHandled(b.ctx.admin, alert!.id);
    for (let i = 0; i < 3; i++) await syncScreens(b.deps);
    const list = await alertsOf(SCREEN_OFFLINE_ALERT, b.ids.screen1);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ resolved: true, handledByUserId: b.ids.admin });
  });

  it("écran absent d'une lecture : rien ; introuvable (3 lectures) : alerte réservée à l'équipe Tevee, « hors ligne » résolue", async () => {
    cut(1, 60);
    await syncScreens(b.deps);
    expect(await open(SCREEN_OFFLINE_ALERT, b.ids.screen1)).toHaveLength(1);
    const saved = b.mock.state.displays.get(1)!;
    b.mock.state.displays.delete(1);
    await syncScreens(b.deps);
    expect(await open(SCREEN_OFFLINE_ALERT, b.ids.screen1)).toHaveLength(1);
    expect(await alertsOf(SCREEN_MISSING_ALERT)).toHaveLength(0);
    await syncScreens(b.deps);
    await syncScreens(b.deps);
    await syncScreens(b.deps);
    expect(await open(SCREEN_OFFLINE_ALERT, b.ids.screen1)).toHaveLength(0);
    const missing = await alertsOf(SCREEN_MISSING_ALERT, b.ids.screen1);
    expect(missing).toHaveLength(1);
    expect(missing[0]).toMatchObject({ adminOnly: true, clientId: b.ids.A, resolved: false });
    // Ni le client A, ni l'admin dans l'espace de A ne la voient ; l'admin global oui.
    const adminInA = { ...b.ctx.admin, actingAsClientId: b.ids.A };
    for (const ctx of [b.ctx.a, adminInA]) {
      expect((await data.alerts.list(ctx)).map((a) => a.id)).not.toContain(missing[0]!.id);
    }
    expect((await data.alerts.list(b.ctx.admin)).map((a) => a.id)).toContain(missing[0]!.id);

    // L'écran réapparaît : l'alerte « introuvable » est résolue.
    b.mock.state.displays.set(1, { ...saved, loggedIn: 1 });
    await syncScreens(b.deps);
    expect(await open(SCREEN_MISSING_ALERT, b.ids.screen1)).toHaveLength(0);
  });

  it("écran attribué à un autre client pendant la coupure : l'alerte de l'ancien client est close, une nouvelle s'ouvre chez le nouveau", async () => {
    cut(1, 60);
    await syncScreens(b.deps);
    await b.handle.db.update(screens).set({ clientId: b.ids.B }).where(eq(screens.id, b.ids.screen1));
    await syncScreens(b.deps);
    const list = await alertsOf(SCREEN_OFFLINE_ALERT, b.ids.screen1);
    expect(list.filter((a) => a.clientId === b.ids.A).every((a) => a.resolved)).toBe(true);
    expect(list.filter((a) => !a.resolved).map((a) => a.clientId)).toEqual([b.ids.B]);
    // Écran retiré à tout client : plus d'alerte ouverte.
    await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, b.ids.screen1));
    await syncScreens(b.deps);
    expect(await open(SCREEN_OFFLINE_ALERT, b.ids.screen1)).toHaveLength(0);
  });

  it("concurrence : deux synchros simultanées (et cinq mises à jour d'alertes en parallèle) ne créent qu'une alerte", async () => {
    cut(1, 60);
    await Promise.all([syncScreens(b.deps), syncScreens(b.deps)]);
    expect(await alertsOf(SCREEN_OFFLINE_ALERT, b.ids.screen1)).toHaveLength(1);
    cut(3, 45);
    await syncScreens(b.deps);
    await b.handle.db.delete(alerts).where(eq(alerts.targetId, b.ids.screen3));
    const results = await Promise.all(
      Array.from({ length: 5 }, () => refreshScreenAlerts(b.deps, [b.ids.screen3])),
    );
    expect(results.reduce((n, r) => n + r.opened, 0)).toBe(1);
    expect(await alertsOf(SCREEN_OFFLINE_ALERT, b.ids.screen3)).toHaveLength(1);
  });

  it("concurrence (base) : l'index unique refuse une 2e alerte ouverte pour la même cible", async () => {
    const values = {
      clientId: b.ids.A,
      type: SCREEN_OFFLINE_ALERT,
      message: "m",
      targetType: "screen",
      targetId: b.ids.screen1,
    };
    await b.handle.db.insert(alerts).values({ ...values, episode: "x" });
    await expect(b.handle.db.insert(alerts).values({ ...values, episode: "y" })).rejects.toThrow();
  });
});

describe("alerte « tâche en échec »", () => {
  const failing = (message: string): JobHandlers => ({
    upload_media: { run: async () => ({ status: "failed", message }) },
    publish: { run: async () => ({ status: "failed", message }) },
    prepare_screen: { run: async () => ({ status: "failed", message }) },
    screenshot: { run: async () => ({ status: "failed", message }) },
  });

  it("une seule alerte par tâche, même si le runner repasse ; détail technique pour l'admin seulement", async () => {
    const trap =
      "Xibo a répondu 500 sur POST /api/library (layout, display group, widget, daypart) <script>alert(1)</script>";
    const j = await data.jobs.create(b.ctx.a, { type: "upload_media", payload: { mediaId: "m-1" } });
    await runNextJob(b.deps, failing(trap));
    // Le runner repasse (rien à prendre), puis la tâche est relancée et échoue de nouveau.
    await runNextJob(b.deps, failing(trap));
    await b.handle.db.update(jobs).set({ status: "pending", runAfter: null }).where(eq(jobs.id, j.id));
    await runNextJob(b.deps, failing(trap));
    const list = await alertsOf(JOB_FAILED_ALERT);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      clientId: b.ids.A,
      targetType: "job",
      targetId: j.id,
      adminOnly: false,
      resolved: false,
    });
    expect(list[0]!.details).toMatchObject({ jobId: j.id, jobType: "upload_media", mediaId: "m-1" });
    expect(list[0]!.message).toContain(trap);

    // Côté commerçant : texte de la liste fermée, sans aucun jargon.
    const seen = (await data.alerts.list(b.ctx.a)).find((a) => a.id === list[0]!.id)!;
    const text = clientAlertText(seen, { mediaName: "Promo" });
    expect(text).toBe(
      "L'envoi du média « Promo » vers vos écrans n'a pas abouti. Vous pouvez réessayer depuis la médiathèque.",
    );
    expect(text).not.toMatch(/xibo|layout|display group|widget|daypart|500|api|script/i);
    // B ne la voit pas.
    expect((await data.alerts.list(b.ctx.b)).map((a) => a.id)).not.toContain(list[0]!.id);
  });

  it("deux tâches en échec simultanées sur deux workers : une alerte chacune, jamais de doublon", async () => {
    const j = await data.jobs.create(b.ctx.a, { type: "publish", payload: { screenId: b.ids.screen1 } });
    await Promise.all(
      Array.from({ length: 4 }, () => openJobFailedAlert(b.deps, { ...j, payload: j.payload }, "boom")),
    );
    expect(await alertsOf(JOB_FAILED_ALERT)).toHaveLength(1);
  });

  it("tâche de capture en échec : pas d'alerte ; tâche de l'équipe Tevee : alerte réservée à l'équipe", async () => {
    await data.jobs.create(b.ctx.a, { type: "screenshot", payload: { screenId: b.ids.screen1 } });
    await runNextJob(b.deps, failing("capture ratée"));
    expect(await alertsOf(JOB_FAILED_ALERT)).toHaveLength(0);

    await data.jobs.create({ ...b.ctx.admin, actingAsClientId: b.ids.A }, { type: "prepare_screen", payload: {} });
    await runNextJob(b.deps, failing("display group introuvable"));
    const list = await alertsOf(JOB_FAILED_ALERT);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ adminOnly: true, clientId: b.ids.A });
    expect((await data.alerts.list(b.ctx.a)).map((a) => a.id)).not.toContain(list[0]!.id);
  });

  it("une nouvelle tentative réussie pour le même média résout l'alerte", async () => {
    await data.jobs.create(b.ctx.a, { type: "upload_media", payload: { mediaId: "m-2" } });
    await runNextJob(b.deps, failing("Xibo 500"));
    expect(await open(JOB_FAILED_ALERT)).toHaveLength(1);
    await data.jobs.create(b.ctx.a, { type: "upload_media", payload: { mediaId: "m-2" } });
    await runNextJob(b.deps, { upload_media: { run: async () => ({ status: "succeeded" }) } });
    expect(await open(JOB_FAILED_ALERT)).toHaveLength(0);
  });

  it("une réussite chez un autre client ne résout pas l'alerte", async () => {
    await data.jobs.create(b.ctx.a, { type: "upload_media", payload: { mediaId: "m-3" } });
    await runNextJob(b.deps, failing("Xibo 500"));
    await data.jobs.create(b.ctx.b, { type: "upload_media", payload: { mediaId: "m-3" } });
    await runNextJob(b.deps, { upload_media: { run: async () => ({ status: "succeeded" }) } });
    expect(await open(JOB_FAILED_ALERT)).toHaveLength(1);
  });
});

describe("entretien des tâches de capture (reprise T05b/T14)", () => {
  const DAY = 24 * 3_600_000;
  it("demande active de plus de 7 jours : échec ; tâches terminées de plus de 7 jours : effacées ; le reste intact", async () => {
    const old = new Date(Date.now() - 8 * DAY);
    const recent = new Date(Date.now() - 2 * DAY);
    const insert = (values: Partial<typeof jobs.$inferInsert>) =>
      b.handle.db
        .insert(jobs)
        .values({ type: "screenshot", clientId: b.ids.A, createdByRole: "client", ...values })
        .returning()
        .then((r) => r[0]!);
    const stale = await insert({ status: "waiting", createdAt: old, payload: { screenId: b.ids.screen1 } });
    const oldDone = await insert({ status: "succeeded", createdAt: old, finishedAt: old, payload: { screenId: "x1" } });
    const oldFailed = await insert({ status: "failed", createdAt: old, finishedAt: old, payload: { screenId: "x2" } });
    const recentDone = await insert({ status: "succeeded", createdAt: recent, finishedAt: recent, payload: { screenId: "x3" } });
    const leased = await insert({
      status: "running",
      createdAt: old,
      runAfter: new Date(Date.now() + 60_000),
      payload: { screenId: b.ids.screen3 },
    });
    const otherOld = await b.handle.db
      .insert(jobs)
      .values({ type: "upload_media", clientId: b.ids.A, status: "failed", createdAt: old, finishedAt: old })
      .returning();

    const result = await maintainScreenshotJobs(b.deps);
    expect(result).toEqual({ expired: 1, purged: 2 });
    const remaining = new Map((await b.handle.db.select().from(jobs)).map((j) => [j.id, j]));
    expect(remaining.get(stale.id)).toMatchObject({ status: "failed", error: CAPTURE_TOO_OLD });
    expect(remaining.has(oldDone.id)).toBe(false);
    expect(remaining.has(oldFailed.id)).toBe(false);
    expect(remaining.get(recentDone.id)?.status).toBe("succeeded");
    expect(remaining.get(leased.id)?.status).toBe("running");
    expect(remaining.get(otherOld[0]!.id)?.status).toBe("failed");

    // La demande abandonnée ne bloque plus une nouvelle demande de capture.
    const { requestScreenshotOnce } = await import("@/server/screens/screenshot");
    const again = await requestScreenshotOnce(b.ctx.a, b.ids.screen1, data);
    expect(again.created).toBe(true);
    // Deuxième passage : rien de plus (l'échec récent n'est pas effacé tout de suite).
    expect(await maintainScreenshotJobs(b.deps)).toEqual({ expired: 0, purged: 0 });
    expect(
      (await b.handle.db.select().from(jobs).where(and(eq(jobs.id, stale.id), eq(jobs.status, "failed")))).length,
    ).toBe(1);
  });
});
