// T14j : alertes des tâches de campagne et de diffusion express qui se
// ferment, et alerte « écran non mis à jour » (écriture en base impossible
// plusieurs tours de synchro de suite). Banc : PGlite + Xibo simulé.
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { adminEn } from "@/i18n/admin/en";
import { adminFr } from "@/i18n/admin/fr";
import { readAlertEmailConfig } from "@/server/alerts/email-config";
import { JOB_FAILED_ALERT, SCREEN_WRITE_FAILED_ALERT, alertTypeLabel } from "@/server/alerts/types";
import { ADMIN_ALERT_FILTERS, loadAdminAlerts, loadClientAlerts } from "@/server/alerts/view";
import { createDataAccess, EXPRESS_AFTER_FAILURE_KEY, type AccessContext, type DataAccess } from "@/server/auth";
import { alerts, jobs } from "@/server/db/schema";
import { openJobFailedAlert } from "./alerts";
import { runNextJob, type JobHandlers } from "./jobs/runner";
import { createAlertNotifier, type AlertMail, type AlertMailer } from "./notify";
import { syncScreens, WRITE_FAILURES_ALERT_THRESHOLD } from "./sync";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
let data: DataAccess;
beforeEach(async () => {
  b = await createBench();
  data = createDataAccess(b.handle.db);
});
afterEach(async () => {
  await b.handle.db.execute(sql`DROP TRIGGER IF EXISTS t14j_echec_ecran ON screens`);
  await b?.close();
});
afterAll(closeSharedDatabase);

const allAlerts = (type: string) => b.handle.db.select().from(alerts).where(eq(alerts.type, type));
const openAlerts = async (type: string) => (await allAlerts(type)).filter((a) => !a.resolved);
const alertOfJob = async (jobId: string) =>
  (await allAlerts(JOB_FAILED_ALERT)).find((a) => a.targetType === "job" && a.targetId === jobId);

const outcome = (status: "failed" | "succeeded"): JobHandlers => {
  const run = async () => (status === "failed" ? { status, message: "Xibo a répondu 500" } : { status });
  return { sync_campaign: { run }, sync_express: { run } } as JobHandlers;
};

/**
 * Crée une tâche du client (comme l'application : ces tâches ne sont jamais
 * créées par un commerçant directement) et l'exécute tout de suite avec le résultat voulu.
 */
const runJob = async (
  clientId: string,
  type: "sync_campaign" | "sync_express",
  payload: Record<string, unknown>,
  status: "failed" | "succeeded",
) => {
  const [job] = await b.handle.db.insert(jobs).values({ type, clientId, createdByRole: "client", payload }).returning();
  expect(await runNextJob(b.deps, outcome(status))).toBe(true);
  const [row] = await b.handle.db.select().from(jobs).where(eq(jobs.id, job.id));
  expect(row!.status).toBe(status);
  return job!;
};

describe("T14j — alertes des tâches de campagne", () => {
  it("campagne en échec puis réussie : l'alerte se ferme ; details.campaignId enregistré", async () => {
    const failed = await runJob(b.ids.A, "sync_campaign", { campaignId: "camp-1" }, "failed");
    const alert = await alertOfJob(failed.id);
    expect(alert).toMatchObject({ clientId: b.ids.A, resolved: false });
    expect(alert!.details).toMatchObject({ jobId: failed.id, jobType: "sync_campaign", campaignId: "camp-1" });
    expect(alert!.details).not.toHaveProperty("broadcastId");

    await runJob(b.ids.A, "sync_campaign", { campaignId: "camp-1" }, "succeeded");
    const after = await alertOfJob(failed.id);
    expect(after).toMatchObject({ resolved: true, handledByUserId: null });
    expect(after!.resolvedAt).toBeInstanceOf(Date);
  });

  it("deux campagnes, deux clients : seule l'alerte de la bonne campagne du bon client se ferme", async () => {
    const a1 = await runJob(b.ids.A, "sync_campaign", { campaignId: "camp-1" }, "failed");
    const a2 = await runJob(b.ids.A, "sync_campaign", { campaignId: "camp-2" }, "failed");
    // Même identifiant de campagne chez un autre client (donnée non fiable) : jamais confondu.
    const b1 = await runJob(b.ids.B, "sync_campaign", { campaignId: "camp-1" }, "failed");
    // Même identifiant, mais une diffusion express : autre type de tâche, pas touchée.
    const ex = await runJob(b.ids.A, "sync_express", { broadcastId: "camp-1" }, "failed");
    expect(await openAlerts(JOB_FAILED_ALERT)).toHaveLength(4);

    await runJob(b.ids.A, "sync_campaign", { campaignId: "camp-1" }, "succeeded");
    expect((await alertOfJob(a1.id))!.resolved).toBe(true);
    for (const j of [a2, b1, ex]) expect((await alertOfJob(j.id))!.resolved).toBe(false);
  });

  it("identifiant de campagne invalide : rien d'enregistré, seule la tâche elle-même ferme son alerte", async () => {
    const bad = { campaignId: "x".repeat(129) };
    const failed = await runJob(b.ids.A, "sync_campaign", bad, "failed");
    expect((await alertOfJob(failed.id))!.details).not.toHaveProperty("campaignId");
    await runJob(b.ids.A, "sync_campaign", bad, "succeeded");
    expect((await alertOfJob(failed.id))!.resolved).toBe(false);
    // Relance de la même tâche réussie : règle « même tâche », inchangée.
    await b.handle.db.update(jobs).set({ status: "pending", runAfter: null }).where(eq(jobs.id, failed.id));
    await runNextJob(b.deps, outcome("succeeded"));
    expect((await alertOfJob(failed.id))!.resolved).toBe(true);
  });

  it("alerte d'erreur interne (details.internal) : même règle que les autres", async () => {
    const [job] = await b.handle.db
      .insert(jobs)
      .values({ type: "sync_campaign", clientId: b.ids.A, createdByRole: "client", status: "failed", payload: { campaignId: "camp-9" } })
      .returning();
    await openJobFailedAlert(b.deps, job!, "erreur interne", { internal: true });
    expect((await alertOfJob(job!.id))!.details).toMatchObject({ internal: true, campaignId: "camp-9" });
    await runJob(b.ids.A, "sync_campaign", { campaignId: "camp-9" }, "succeeded");
    expect((await alertOfJob(job!.id))!.resolved).toBe(true);
  });

  it("alertes ouvertes avant T14j (sans campaignId) : rattachées par la tâche (details.jobId), même client seulement", async () => {
    const insertLegacy = async (clientId: string, campaignId: string) => {
      const [job] = await b.handle.db
        .insert(jobs)
        .values({ type: "sync_campaign", clientId, createdByRole: "client", status: "failed", payload: { campaignId } })
        .returning();
      await b.handle.db.insert(alerts).values({
        clientId,
        type: JOB_FAILED_ALERT,
        targetType: "job",
        targetId: job!.id,
        details: { jobId: job!.id, jobType: "sync_campaign" },
        message: "ancienne alerte",
      });
      return job!;
    };
    const same = await insertLegacy(b.ids.A, "camp-1");
    const other = await insertLegacy(b.ids.A, "camp-2");
    const otherClient = await insertLegacy(b.ids.B, "camp-1");
    await runJob(b.ids.A, "sync_campaign", { campaignId: "camp-1" }, "succeeded");
    expect((await alertOfJob(same.id))!.resolved).toBe(true);
    expect((await alertOfJob(other.id))!.resolved).toBe(false);
    expect((await alertOfJob(otherClient.id))!.resolved).toBe(false);
  });
});

describe("T14j — alertes des diffusions express", () => {
  it("diffusion en échec puis réussie : l'alerte se ferme ; deux diffusions / deux clients : seule la bonne", async () => {
    const a1 = await runJob(b.ids.A, "sync_express", { broadcastId: "bc-1" }, "failed");
    const a2 = await runJob(b.ids.A, "sync_express", { broadcastId: "bc-2" }, "failed");
    const b1 = await runJob(b.ids.B, "sync_express", { broadcastId: "bc-1" }, "failed");
    const camp = await runJob(b.ids.A, "sync_campaign", { campaignId: "bc-1" }, "failed");
    expect((await alertOfJob(a1.id))!.details).toMatchObject({ jobType: "sync_express", broadcastId: "bc-1" });
    expect((await alertOfJob(a1.id))!.details).not.toHaveProperty("campaignId");

    await runJob(b.ids.A, "sync_express", { broadcastId: "bc-1" }, "succeeded");
    expect((await alertOfJob(a1.id))!.resolved).toBe(true);
    for (const j of [a2, b1, camp]) expect((await alertOfJob(j.id))!.resolved).toBe(false);
  });

  it("retrait après échec réussi : l'alerte du lancement reste ouverte", async () => {
    const launch = await runJob(b.ids.A, "sync_express", { broadcastId: "bc-1" }, "failed");
    // Tâche de retrait après échec, créée comme par `scheduleExpressCleanups`.
    await b.handle.db.insert(jobs).values({
      type: "sync_express",
      clientId: b.ids.A,
      createdByRole: "system",
      payload: { broadcastId: "bc-1", [EXPRESS_AFTER_FAILURE_KEY]: true },
    });
    expect(await runNextJob(b.deps, outcome("succeeded"))).toBe(true);
    expect((await alertOfJob(launch.id))!.resolved).toBe(false);
  });

  it("retrait après échec en échec puis relancé avec succès : il ferme sa propre alerte, pas celle du lancement", async () => {
    const launch = await runJob(b.ids.A, "sync_express", { broadcastId: "bc-1" }, "failed");
    const [cleanup] = await b.handle.db
      .insert(jobs)
      .values({
        type: "sync_express",
        clientId: b.ids.A,
        createdByRole: "system",
        payload: { broadcastId: "bc-1", [EXPRESS_AFTER_FAILURE_KEY]: true },
      })
      .returning();
    await runNextJob(b.deps, outcome("failed"));
    expect((await alertOfJob(cleanup!.id))!.resolved).toBe(false);
    // L'équipe Tevee relance la même tâche : elle réussit.
    await b.handle.db.update(jobs).set({ status: "pending", runAfter: null }).where(eq(jobs.id, cleanup!.id));
    await runNextJob(b.deps, outcome("succeeded"));
    expect((await alertOfJob(cleanup!.id))!.resolved).toBe(true);
    expect((await alertOfJob(launch.id))!.resolved).toBe(false);
  });
});

describe("T14j — écran dont l'écriture échoue plusieurs tours de suite", () => {
  /** Déclencheur PostgreSQL qui fait échouer toute écriture sur les écrans Xibo donnés. */
  const breakScreens = async (...displayIds: number[]) => {
    const list = displayIds.length > 0 ? displayIds.join(", ") : "-1";
    await b.handle.db.execute(
      sql.raw(`
      CREATE OR REPLACE FUNCTION t14j_echec_ecran() RETURNS trigger AS $$
      BEGIN
        IF NEW.xibo_display_id IN (${list}) THEN RAISE EXCEPTION 'panne simulée sur l''écran %', NEW.xibo_display_id; END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql`),
    );
    await b.handle.db.execute(sql`DROP TRIGGER IF EXISTS t14j_echec_ecran ON screens`);
    await b.handle.db.execute(
      sql`CREATE TRIGGER t14j_echec_ecran BEFORE INSERT OR UPDATE ON screens FOR EACH ROW EXECUTE FUNCTION t14j_echec_ecran()`,
    );
  };
  const repair = () => b.handle.db.execute(sql`DROP TRIGGER IF EXISTS t14j_echec_ecran ON screens`);
  const writeAlerts = () => allAlerts(SCREEN_WRITE_FAILED_ALERT);
  const sync = async () => expect(await syncScreens(b.deps)).toMatchObject({ ok: true });

  it("1, 2 tours : rien ; 3e : une alerte ; 4e : toujours une ; écriture réussie : fermée et compteur à zéro", async () => {
    expect(WRITE_FAILURES_ALERT_THRESHOLD).toBe(3);
    await breakScreens(3);
    await sync();
    await sync();
    expect(await writeAlerts()).toHaveLength(0);
    await sync();
    let list = await writeAlerts();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      clientId: b.ids.A,
      adminOnly: true,
      level: "warning",
      targetType: "screen",
      targetId: b.ids.screen3,
      resolved: false,
    });
    expect(list[0]!.message).toContain("Écran Xibo 3");
    expect(list[0]!.message).toContain("panne simulée sur l'écran 3");
    await sync();
    await sync();
    expect(await writeAlerts()).toHaveLength(1);

    await repair();
    await sync();
    list = await writeAlerts();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ resolved: true, handledByUserId: null });
    expect(list[0]!.resolvedAt).toBeInstanceOf(Date);

    // Compteur remis à zéro : de nouveau 3 échecs de suite nécessaires.
    await breakScreens(3);
    await sync();
    await sync();
    expect(await openAlerts(SCREEN_WRITE_FAILED_ALERT)).toHaveLength(0);
    await sync();
    expect(await openAlerts(SCREEN_WRITE_FAILED_ALERT)).toHaveLength(1);
    expect(await writeAlerts()).toHaveLength(2);
  });

  it("un tour réussi entre deux échecs remet le compteur à zéro", async () => {
    await breakScreens(3);
    await sync();
    await sync();
    await repair();
    await sync();
    await breakScreens(3);
    await sync();
    await sync();
    expect(await writeAlerts()).toHaveLength(0);
  });

  it("un autre écran qui réussit ne remet pas le compteur du premier à zéro ; chaque écran a son alerte", async () => {
    await breakScreens(3);
    await sync();
    await breakScreens(3, 1);
    await sync();
    await sync();
    // Écran 3 : 3 échecs (alerte) ; écran 1 : 2 échecs (pas encore), écran 2 réussi à chaque tour.
    expect((await openAlerts(SCREEN_WRITE_FAILED_ALERT)).map((a) => a.targetId)).toEqual([b.ids.screen3]);
    await sync();
    expect((await openAlerts(SCREEN_WRITE_FAILED_ALERT)).map((a) => a.targetId).sort()).toEqual(
      [b.ids.screen1, b.ids.screen3].sort(),
    );
    // Seul l'écran 1 est réparé : seule son alerte se ferme.
    await breakScreens(3);
    await sync();
    expect((await openAlerts(SCREEN_WRITE_FAILED_ALERT)).map((a) => a.targetId)).toEqual([b.ids.screen3]);
  });

  it("écran absent de Xibo (compteur « introuvable ») dont l'écriture échoue : compté aussi", async () => {
    b.mock.state.displays.delete(3);
    await breakScreens(3);
    for (let i = 0; i < 3; i++) await sync();
    expect((await openAlerts(SCREEN_WRITE_FAILED_ALERT)).map((a) => a.targetId)).toEqual([b.ids.screen3]);
  });

  it("redémarrage du worker (compteur perdu) : l'alerte déjà ouverte se ferme à la prochaine écriture réussie", async () => {
    await b.handle.db.insert(alerts).values({
      clientId: b.ids.A,
      type: SCREEN_WRITE_FAILED_ALERT,
      adminOnly: true,
      targetType: "screen",
      targetId: b.ids.screen3,
      details: { screenId: b.ids.screen3 },
      message: "alerte d'avant le redémarrage",
    });
    await sync();
    expect(await openAlerts(SCREEN_WRITE_FAILED_ALERT)).toHaveLength(0);
  });

  it("invisible pour le commerçant, le gérant et l'admin dans l'espace du client ; visible et libellée (FR/EN) pour l'équipe", async () => {
    await breakScreens(3);
    for (let i = 0; i < 3; i++) await sync();
    const [alert] = await openAlerts(SCREEN_WRITE_FAILED_ALERT);
    expect(alert).toBeDefined();

    const gerant: AccessContext = { ...b.ctx.a, restaurantIds: [b.ids.restaurantA] };
    const adminInA: AccessContext = { ...b.ctx.admin, actingAsClientId: b.ids.A };
    for (const ctx of [b.ctx.a, gerant, adminInA, b.ctx.b]) {
      expect((await data.alerts.list(ctx)).map((a) => a.id)).not.toContain(alert!.id);
      const page = await loadClientAlerts(ctx, new Date(), { data, emailConfigured: false });
      expect([...page.open, ...page.recent].map((a) => a.id)).not.toContain(alert!.id);
    }
    expect((await data.alerts.list(b.ctx.admin)).map((a) => a.id)).toContain(alert!.id);

    // Libellé dans les deux langues, filtre de la page admin.
    expect(adminFr["admin.alertType.screen_write_failed"]).toBe("Écran non mis à jour par la synchro");
    expect(adminEn["admin.alertType.screen_write_failed"]).toBe("Screen not updated by sync");
    expect(ADMIN_ALERT_FILTERS).toContain(SCREEN_WRITE_FAILED_ALERT);
    for (const [locale, label, target] of [
      ["fr", "Écran non mis à jour par la synchro", "Caisse"],
      ["en", "Screen not updated by sync", "Caisse"],
    ] as const) {
      expect(alertTypeLabel(SCREEN_WRITE_FAILED_ALERT, locale)).toBe(label);
      const page = await loadAdminAlerts(b.ctx.admin, { data, locale, type: SCREEN_WRITE_FAILED_ALERT });
      expect(page.type).toBe(SCREEN_WRITE_FAILED_ALERT);
      expect(page.alerts.map((a) => a.id)).toEqual([alert!.id]);
      expect(page.alerts[0]).toMatchObject({ typeLabel: label, adminOnly: true, clientName: "Le Comptoir" });
      expect(page.alerts[0]!.target).toContain(target);
    }
  });

  it("e-mail à l'équipe : une alerte ouverte puis fermée ne casse pas l'envoi des autres alertes", async () => {
    const sent: AlertMail[] = [];
    const mailer: AlertMailer = { send: async (mail) => void sent.push(mail) };
    const notifier = createAlertNotifier({
      config: readAlertEmailConfig({
        ALERT_SMTP_URL: "smtp://smtp.example.com:25",
        ALERT_EMAIL_TO: "equipe@example.com",
        ALERT_EMAIL_FROM: "tevee-screens@example.com",
      }),
      mailer,
    });
    await breakScreens(3);
    for (let i = 0; i < 3; i++) await sync();
    expect(await openAlerts(SCREEN_WRITE_FAILED_ALERT)).toHaveLength(1);
    await notifier.run(b.deps);
    await repair();
    await sync();
    expect(await openAlerts(SCREEN_WRITE_FAILED_ALERT)).toHaveLength(0);
    // Une tâche en échec ouvre une alerte envoyée par e-mail, comme avant.
    await runJob(b.ids.A, "sync_campaign", { campaignId: "camp-1" }, "failed");
    expect(await notifier.run(b.deps)).toEqual({ sent: 1 });
    expect(sent.at(-1)!.text).toContain("Tâche « Mise à jour d'une campagne » en échec");
  });
});
