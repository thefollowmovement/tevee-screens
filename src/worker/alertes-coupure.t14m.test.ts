// T14m : messages d'alerte et d'écart coupés à 1000 unités UTF-16 sans
// jamais casser un emoji, à chaque endroit du worker qui en écrit un ; et
// `syncScreens` qui continue son tour quand la fermeture de l'alerte « Xibo
// injoignable » échoue. Banc : PGlite + Xibo simulé.
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { readAlertEmailConfig } from "@/server/alerts/email-config";
import {
  JOB_FAILED_ALERT,
  SCREEN_MISSING_ALERT,
  SCREEN_OFFLINE_ALERT,
  SCREEN_WRITE_FAILED_ALERT,
  XIBO_UNREACHABLE_ALERT,
} from "@/server/alerts/types";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { alerts, clients, jobs, screens } from "@/server/db/schema";
import { assignScreen } from "@/server/screens/assignment";
import type { XiboClient } from "@/server/xibo";
import { openJobFailedAlert, refreshScreenAlerts } from "./alerts";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob, type JobRun } from "./jobs/runner";
import { raiseAdminAlert } from "./jobs/screen-guard";
import { createAlertNotifier, type AlertMail, type AlertMailer } from "./notify";
import { RECONCILE_DRIFT_ALERT, reconcileScreens } from "./reconcile";
import { syncScreens } from "./sync";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const FLAG = "🇫🇷"; // drapeau : 2 points de code, 4 unités UTF-16

let b: Bench;
let data: DataAccess;
beforeEach(async () => {
  b = await createBench();
  data = createDataAccess(b.handle.db);
});
afterEach(async () => {
  await b.handle.db.execute(sql`DROP TRIGGER IF EXISTS t14m_echec_ecran ON screens`);
  await b.handle.db.execute(sql`DROP TRIGGER IF EXISTS t14m_echec_alerte ON alerts`);
  await b?.close();
});
afterAll(closeSharedDatabase);

const alertsOf = (type: string) => b.handle.db.select().from(alerts).where(eq(alerts.type, type));

/**
 * Texte placé juste après `prefix` pour que le drapeau commence à l'unité
 * 999 (à cheval sur la limite de 1000) ; `expected` : message attendu.
 */
function straddling(prefix: string, max = 1000) {
  const filler = "x".repeat(max - 1 - prefix.length);
  return { inner: `${filler}${FLAG} suite du texte`, expected: `${prefix}${filler}` };
}

/** Message bien formé, à la limite au plus, drapeau retiré entier. */
function expectClean(message: string, expected: string, max = 1000) {
  expect(message.isWellFormed()).toBe(true);
  expect(message.length).toBeLessThanOrEqual(max);
  expect(message).not.toContain("�");
  expect(message).toBe(expected);
}

describe("T14m — alertes d'écran (src/worker/alerts.ts)", () => {
  it("« introuvable dans Xibo » : nom long avec un drapeau à la 1000e unité", async () => {
    const { inner, expected } = straddling("L'écran « ");
    await b.handle.db
      .update(screens)
      .set({ name: inner, xiboMissingAt: new Date(Date.now() - 3_600_000) })
      .where(eq(screens.id, b.ids.screen1));
    await refreshScreenAlerts(b.deps, [b.ids.screen1]);
    const [alert] = await alertsOf(SCREEN_MISSING_ALERT);
    expectClean(alert!.message, expected);
  });

  it("« ne répond plus » : même coupure", async () => {
    const { inner, expected } = straddling("L'écran « ");
    await b.handle.db
      .update(screens)
      .set({ name: inner, online: false, lastSeenAt: new Date(Date.now() - 2 * 3_600_000) })
      .where(eq(screens.id, b.ids.screen1));
    await refreshScreenAlerts(b.deps, [b.ids.screen1]);
    const [alert] = await alertsOf(SCREEN_OFFLINE_ALERT);
    expectClean(alert!.message, expected);
  });

  it("nom court : message entier, inchangé", async () => {
    await b.handle.db
      .update(screens)
      .set({ name: `Vitrine ${FLAG}`, online: false, lastSeenAt: new Date("2026-11-30T08:00:00Z") })
      .where(eq(screens.id, b.ids.screen1));
    await refreshScreenAlerts(b.deps, [b.ids.screen1]);
    const [alert] = await alertsOf(SCREEN_OFFLINE_ALERT);
    expect(alert!.message).toBe(`L'écran « Vitrine ${FLAG} » (Xibo) ne répond plus depuis le 30/11/2026 09:00 (heure de Paris).`);
  });

  it("« tâche en échec » (openJobFailedAlert) : détail technique coupé sans casser l'emoji", async () => {
    const jobId = "00000000-0000-4000-8000-000000000a14";
    const { inner, expected } = straddling(`[tâche ${jobId}] Tâche « Publication d'un écran » en échec\u00a0: `);
    await openJobFailedAlert(b.deps, { id: jobId, type: "publish", clientId: b.ids.A, payload: {} }, inner);
    const [alert] = await alertsOf(JOB_FAILED_ALERT);
    expectClean(alert!.message, expected);
  });
});

describe("T14m — alertes de la synchro (src/worker/sync.ts)", () => {
  it("« Xibo injoignable » : détail de l'erreur coupé sans casser l'emoji", async () => {
    const { inner, expected } = straddling("Xibo est injoignable\u00a0: l'état des écrans n'est plus mis à jour. Détail\u00a0: ");
    const xibo = {
      listDisplays: async () => {
        throw new Error(inner);
      },
    } as unknown as XiboClient;
    expect(await syncScreens({ ...b.deps, xibo })).toMatchObject({ ok: false });
    const [alert] = await alertsOf(XIBO_UNREACHABLE_ALERT);
    expectClean(alert!.message, expected);
  });

  /** Fait échouer toute écriture de l'écran Xibo 3 (déclencheur PostgreSQL). */
  const breakScreen3 = async () => {
    await b.handle.db.execute(
      sql.raw(`
      CREATE OR REPLACE FUNCTION t14m_echec_ecran() RETURNS trigger AS $$
      BEGIN
        IF NEW.xibo_display_id = 3 THEN RAISE EXCEPTION 'panne simulée'; END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql`),
    );
    await b.handle.db.execute(
      sql`CREATE TRIGGER t14m_echec_ecran BEFORE UPDATE ON screens FOR EACH ROW EXECUTE FUNCTION t14m_echec_ecran()`,
    );
  };

  it("« écran non mis à jour » : nom long avec un drapeau à la 1000e unité", async () => {
    const { inner, expected } = straddling("Écran Xibo 3 (« ");
    await b.handle.db.update(screens).set({ name: inner }).where(eq(screens.id, b.ids.screen3));
    await breakScreen3();
    for (let i = 0; i < 3; i++) expect(await syncScreens(b.deps)).toMatchObject({ ok: true });
    const [alert] = await alertsOf(SCREEN_WRITE_FAILED_ALERT);
    expectClean(alert!.message, expected);
  });

  it("fermeture de l'alerte « Xibo injoignable » en échec : journalisée, le compteur d'échecs et le reste du tour continuent", async () => {
    // Alerte « Xibo injoignable » ouverte, dont la fermeture échoue (déclencheur sur la table des alertes).
    await b.handle.db.insert(alerts).values({
      clientId: null,
      type: XIBO_UNREACHABLE_ALERT,
      level: "critical",
      adminOnly: true,
      message: "Xibo est injoignable : test",
    });
    await b.handle.db.execute(
      sql.raw(`
      CREATE OR REPLACE FUNCTION t14m_echec_alerte() RETURNS trigger AS $$
      BEGIN
        IF OLD.type = '${XIBO_UNREACHABLE_ALERT}' THEN RAISE EXCEPTION 'fermeture simulée en panne'; END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql`),
    );
    await b.handle.db.execute(
      sql`CREATE TRIGGER t14m_echec_alerte BEFORE UPDATE ON alerts FOR EACH ROW EXECUTE FUNCTION t14m_echec_alerte()`,
    );
    await breakScreen3();
    // Écran 1 coupé : le reste du tour (alertes des écrans) doit encore tourner.
    const d1 = b.mock.state.displays.get(1)!;
    d1.loggedIn = 0;
    d1.lastAccessed = Math.floor(Date.now() / 1000) - 3600;

    for (let i = 0; i < 3; i++) expect(await syncScreens(b.deps)).toMatchObject({ ok: true });

    // Compteur d'échecs d'écriture mis à jour à chaque tour : alerte au 3e.
    const writeAlerts = await alertsOf(SCREEN_WRITE_FAILED_ALERT);
    expect(writeAlerts.map((a) => [a.targetId, a.resolved])).toEqual([[b.ids.screen3, false]]);
    // Alertes des écrans mises à jour (écran 1 hors ligne).
    const offline = await alertsOf(SCREEN_OFFLINE_ALERT);
    expect(offline.filter((a) => a.targetId === b.ids.screen1 && !a.resolved)).toHaveLength(1);
    // Échec journalisé à chaque tour, sans pile.
    const logged = b.logs.filter((l) => l.level === "error" && l.message.includes("« Xibo injoignable » non fermée"));
    expect(logged).toHaveLength(3);
    expect(logged[0]!.message).toContain("fermeture simulée en panne");
    expect(logged[0]!.message).not.toMatch(/\n\s+at /);
    // Alerte toujours ouverte ; fermée au premier tour où la fermeture réussit.
    expect((await alertsOf(XIBO_UNREACHABLE_ALERT))[0]!.resolved).toBe(false);
    await b.handle.db.execute(sql`DROP TRIGGER IF EXISTS t14m_echec_alerte ON alerts`);
    expect(await syncScreens(b.deps)).toMatchObject({ ok: true });
    expect((await alertsOf(XIBO_UNREACHABLE_ALERT))[0]!.resolved).toBe(true);
  });
});

describe("T14m — message d'écart (src/worker/reconcile.ts)", () => {
  it("nom de client long avec un drapeau à la 1000e unité : message d'écart bien formé", async () => {
    await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, b.ids.screen1));
    const { job } = await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", {
      data,
      storageDir: b.deps.config.storageDir,
    });
    for (let i = 0; i < 40; i++) if (!(await runNextJob(b.deps, JOB_HANDLERS))) break;
    const [prepared] = await b.handle.db.select().from(jobs).where(eq(jobs.id, job.id));
    expect(prepared!.status).toBe("succeeded");
    const [screen] = await b.handle.db.select().from(screens).where(eq(screens.id, b.ids.screen1));

    const { inner, expected } = straddling("Écran « Vitrine » (client « ");
    await b.handle.db.update(clients).set({ name: inner }).where(eq(clients.id, b.ids.A));
    b.mock.state.displayGroups.delete(screen!.xiboDisplayGroupId!);
    await reconcileScreens(b.deps);
    const drifts = await b.handle.db
      .select()
      .from(alerts)
      .where(and(eq(alerts.type, RECONCILE_DRIFT_ALERT), eq(alerts.resolved, false)));
    expect(drifts).toHaveLength(1);
    expectClean(drifts[0]!.message, expected);
  });
});

describe("T14m — alerte de l'équipe Tevee d'une tâche (src/worker/jobs/screen-guard.ts)", () => {
  it("raiseAdminAlert : message coupé sans casser l'emoji", async () => {
    const jobId = "00000000-0000-4000-8000-000000000b14";
    const { inner, expected } = straddling(`[tâche ${jobId}] `);
    const run = { job: { id: jobId }, deps: b.deps } as unknown as Pick<JobRun, "job" | "deps">;
    await raiseAdminAlert(run, "manual_intervention", inner);
    const [alert] = await alertsOf("manual_intervention");
    expectClean(alert!.message, expected);
  });
});

describe("T14m — sujet de l'e-mail d'alerte (src/worker/notify.ts)", () => {
  it("nom de client long avec un drapeau à la 200e unité : sujet bien formé, 200 unités au plus", async () => {
    const env = {
      ALERT_SMTP_URL: "smtps://alertes%40example.com:mot-de-passe-factice@smtp.example.com:465",
      ALERT_EMAIL_TO: "equipe@example.com",
      ALERT_EMAIL_FROM: "tevee-screens@example.com",
    };
    const { inner, expected } = straddling("[Tevee Screens] Écran hors ligne — ", 200);
    await b.handle.db.update(clients).set({ name: inner }).where(eq(clients.id, b.ids.A));
    b.mock.state.displays.get(2)!.loggedIn = 1;
    const d1 = b.mock.state.displays.get(1)!;
    d1.loggedIn = 0;
    d1.lastAccessed = Math.floor(Date.now() / 1000) - 3600;
    await syncScreens(b.deps);
    const sent: AlertMail[] = [];
    const mailer: AlertMailer = {
      async send(mail) {
        sent.push(mail);
      },
    };
    await createAlertNotifier({ config: readAlertEmailConfig(env), mailer }).run(b.deps);
    expect(sent).toHaveLength(1);
    expectClean(sent[0]!.subject, expected, 200);
  });
});
