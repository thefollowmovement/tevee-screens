// QA T14j : cas limites des alertes qui se ferment (campagnes, diffusions
// express) et de l'alerte « écran non mis à jour par la synchro ».
// - parcours réels par le runner et les vrais handlers contre le Xibo simulé
//   (panne injectée, puis modification réussie) ;
// - isolation : autre client, client NULL, payload forgé, anciennes alertes
//   dont la tâche a disparu ou appartient à un autre client ;
// - alertes « traitées » à la main, jamais modifiées ;
// - synchro : écran devenu introuvable, écran sans client, Xibo injoignable
//   entre deux échecs, alerte déjà ouverte, message tronqué, pas d'e-mail.
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { readAlertEmailConfig } from "@/server/alerts/email-config";
import { JOB_FAILED_ALERT, SCREEN_MISSING_ALERT, SCREEN_OFFLINE_ALERT, SCREEN_WRITE_FAILED_ALERT } from "@/server/alerts/types";
import { loadAdminAlerts, loadClientAlerts } from "@/server/alerts/view";
import { createDataAccess, EXPRESS_AFTER_FAILURE_KEY, type AccessContext, type DataAccess, type Job } from "@/server/auth";
import { createCampaign, updateCampaign, type CampaignFormInput } from "@/server/campaigns/service";
import { alerts, expressBroadcasts, jobs, media, screens } from "@/server/db/schema";
import { createExpressBroadcast } from "@/server/express/service";
import { assignScreen } from "@/server/screens/assignment";
import { openJobFailedAlert, resolveJobAlerts } from "./alerts";
import { scheduleExpressCleanups } from "./jobs/express";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { createAlertNotifier, type AlertMail, type AlertMailer } from "./notify";
import { syncScreens } from "./sync";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
let data: DataAccess;
beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0 });
  data = createDataAccess(b.handle.db);
});
afterEach(async () => {
  await b.handle.db.execute(sql`DROP TRIGGER IF EXISTS t14j_qa_echec_ecran ON screens`);
  await b?.close();
});
afterAll(closeSharedDatabase);

const HOUR = 3_600_000;
const allAlerts = (type: string) => b.handle.db.select().from(alerts).where(eq(alerts.type, type));
const openAlerts = async (type: string) => (await allAlerts(type)).filter((a) => !a.resolved);
const alertOfJob = async (jobId: string) =>
  (await allAlerts(JOB_FAILED_ALERT)).find((a) => a.targetType === "job" && a.targetId === jobId);
const jobRow = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const errorLogs = () => b.logs.filter((l) => l.level === "error");

async function runAll(maxRuns = 40) {
  for (let i = 0; i < maxRuns; i++) if (!(await runNextJob(b.deps, JOB_HANDLERS))) return;
}

async function prepare(screenId: string, clientId: string, name: string) {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
  const { job: j } = await assignScreen(b.ctx.admin, screenId, clientId, name, { data, storageDir: b.deps.config.storageDir });
  await runAll();
  expect((await jobRow(j.id)).status).toBe("succeeded");
  return (await b.handle.db.select().from(screens).where(eq(screens.id, screenId)))[0]!;
}

async function makeMedia(clientId: string, name: string) {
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

/** Tâche fictive (ni créée ni exécutée) : pour appeler directement open/resolve. */
const fakeJob = (
  type: string,
  clientId: string | null,
  payload: Record<string, unknown>,
  id = `qa-${Math.random().toString(36).slice(2)}`,
): Pick<Job, "id" | "type" | "clientId" | "payload"> => ({ id, type: type as Job["type"], clientId, payload });

/** Insère une tâche en échec et ouvre son alerte comme le runner. */
async function failedJob(type: "sync_campaign" | "sync_express", clientId: string | null, payload: Record<string, unknown>) {
  const [job] = await b.handle.db
    .insert(jobs)
    .values({ type, clientId, createdByRole: clientId ? "client" : "system", status: "failed", payload })
    .returning();
  await openJobFailedAlert(b.deps, job!, "Xibo a répondu 503");
  const alert = await alertOfJob(job!.id);
  expect(alert).toBeDefined();
  return { job: job!, alert: alert! };
}

/** Alerte « d'avant T14j » : pas de campaignId / broadcastId dans details. */
async function legacyAlert(clientId: string | null, jobId: string, jobType: string) {
  const [a] = await b.handle.db
    .insert(alerts)
    .values({
      clientId,
      type: JOB_FAILED_ALERT,
      targetType: "job",
      targetId: jobId,
      details: { jobId, jobType },
      message: "ancienne alerte",
    })
    .returning();
  return a!;
}

describe("QA T14j — parcours réel campagne (runner + handlers + Xibo simulé)", () => {
  const form = (screenId: string, mediaId: string, patch: Partial<CampaignFormInput> = {}): CampaignFormInput => ({
    name: "Happy hour",
    frequency: "daily",
    allDay: false,
    startTime: "17:00",
    endTime: "19:00",
    startDate: "2027-01-04",
    endDate: "2027-01-31",
    mode: "replace",
    mediaIds: [mediaId],
    screenIds: [screenId],
    ...patch,
  });

  it("synchro en échec définitif (Xibo en panne), puis modification réussie : l'alerte se ferme ; celle de l'autre client reste", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    const mA = await makeMedia(b.ids.A, "Promo café");
    const mB = await makeMedia(b.ids.B, "Pain chaud");
    // T38 : avant la campagne (janvier 2027), pour le worker et la base aussi.
    const now = new Date("2026-12-10T10:00:00Z");
    b.shift(now.getTime() - Date.now());

    // Xibo refuse toute création d'événement : les deux créations échouent définitivement.
    b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 503 });
    const { campaign: cA, job: jA } = await createCampaign(b.ctx.a, form(s1.id, mA.id), { data, now });
    const { campaign: cB, job: jB } = await createCampaign(b.ctx.b, form(s2.id, mB.id, { name: "Pain chaud" }), { data, now });
    await runAll();
    expect((await jobRow(jA.id)).status).toBe("failed");
    expect((await jobRow(jB.id)).status).toBe("failed");
    const alertA = await alertOfJob(jA.id);
    const alertB = await alertOfJob(jB.id);
    expect(alertA).toMatchObject({ clientId: b.ids.A, resolved: false });
    expect(alertA!.details).toMatchObject({ jobType: "sync_campaign", campaignId: cA.id });
    expect(alertB!.details).toMatchObject({ jobType: "sync_campaign", campaignId: cB.id });

    // Xibo revient ; le commerçant A modifie sa campagne : nouvelle tâche réussie.
    b.mock.clearFaults();
    const { job: jA2 } = await updateCampaign(b.ctx.a, cA.id, form(s1.id, mA.id, { endTime: "20:00" }), { data, now });
    await runAll();
    expect((await jobRow(jA2.id)).status).toBe("succeeded");
    expect(await alertOfJob(jA.id)).toMatchObject({ resolved: true, handledByUserId: null });
    // Même type de tâche, autre client : jamais fermée par A.
    expect((await alertOfJob(jB.id))!.resolved).toBe(false);

    // Tâche forgée de A qui vise la campagne de B : le handler ne trouve rien
    // (« réussie », rien à faire) ; l'alerte de B reste ouverte.
    const [forged] = await b.handle.db
      .insert(jobs)
      .values({ type: "sync_campaign", clientId: b.ids.A, createdByRole: "client", payload: { campaignId: cB.id } })
      .returning();
    await runAll();
    expect((await jobRow(forged!.id)).status).toBe("succeeded");
    expect((await alertOfJob(jB.id))!.resolved).toBe(false);

    // B modifie à son tour : son alerte se ferme.
    const { job: jB2 } = await updateCampaign(b.ctx.b, cB.id, form(s2.id, mB.id, { name: "Pain chaud", endTime: "20:00" }), { data, now });
    await runAll();
    expect((await jobRow(jB2.id)).status).toBe("succeeded");
    expect((await alertOfJob(jB.id))!.resolved).toBe(true);
  });
});

describe("QA T14j — parcours réel diffusion express (runner + scheduleExpressCleanups)", () => {
  it("lancement en échec, retrait après échec réussi : l'alerte du lancement reste ouverte, la diffusion reste « en échec »", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const m = await makeMedia(b.ids.A, "Promo");
    const now = new Date();
    b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 503 });
    const { broadcast, job: launch } = await createExpressBroadcast(
      b.ctx.a,
      { mediaId: m.id, screenIds: [s1.id], endsAt: new Date(now.getTime() + HOUR) },
      { data, now },
    );
    await runAll();
    expect((await jobRow(launch.id)).status).toBe("failed");
    const launchAlert = await alertOfJob(launch.id);
    expect(launchAlert!.details).toMatchObject({ jobType: "sync_express", broadcastId: broadcast.id });

    b.mock.clearFaults();
    expect(await scheduleExpressCleanups(b.deps)).toBe(1);
    const [cleanup] = (await b.handle.db.select().from(jobs).where(eq(jobs.type, "sync_express"))).filter(
      (j) => j.payload[EXPRESS_AFTER_FAILURE_KEY] === true,
    );
    expect(cleanup).toBeDefined();
    await runAll();
    expect((await jobRow(cleanup!.id)).status).toBe("succeeded");
    expect((await alertOfJob(launch.id))!.resolved).toBe(false);
    const [row] = await b.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.id, broadcast.id));
    expect(row!.status).toBe("failed");
    // Aucune nouvelle tâche de retrait (une seule par diffusion) : l'alerte reste.
    expect(await scheduleExpressCleanups(b.deps)).toBe(0);
    await runAll();
    expect((await alertOfJob(launch.id))!.resolved).toBe(false);

    // Comportement constaté (non bloquant, signalé dans le rapport QA) : si
    // l'équipe Tevee relance À LA MAIN (en base, aucun bouton) la tâche de
    // lancement, la diffusion « en échec » n'est plus « en cours » : le handler
    // ne fait qu'un retrait, la tâche réussit (sans marqueur afterFailure) et
    // ferme l'alerte, alors que la diffusion reste « en échec ».
    await b.handle.db.update(jobs).set({ status: "pending", runAfter: null, attempts: 0 }).where(eq(jobs.id, launch.id));
    await runAll();
    expect((await jobRow(launch.id)).status).toBe("succeeded");
    expect((await alertOfJob(launch.id))!.resolved).toBe(true);
    const [after] = await b.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.id, broadcast.id));
    expect(after!.status).toBe("failed");
  });
});

describe("QA T14j — fermeture des alertes de tâches : isolation et cas limites", () => {
  it("client NULL : une tâche sans client ne ferme que les alertes sans client ; un client ne ferme pas celles sans client", async () => {
    const nul = await failedJob("sync_campaign", null, { campaignId: "camp-1" });
    const ofA = await failedJob("sync_campaign", b.ids.A, { campaignId: "camp-1" });
    expect(nul.alert.adminOnly).toBe(true);

    await resolveJobAlerts(b.deps, fakeJob("sync_campaign", b.ids.A, { campaignId: "camp-1" }));
    expect((await alertOfJob(ofA.job.id))!.resolved).toBe(true);
    expect((await alertOfJob(nul.job.id))!.resolved).toBe(false);

    const ofA2 = await failedJob("sync_campaign", b.ids.A, { campaignId: "camp-1" });
    await resolveJobAlerts(b.deps, fakeJob("sync_campaign", null, { campaignId: "camp-1" }));
    expect((await alertOfJob(nul.job.id))!.resolved).toBe(true);
    expect((await alertOfJob(ofA2.job.id))!.resolved).toBe(false);
    expect(errorLogs()).toEqual([]);
  });

  it("ancienne alerte dont la tâche a été supprimée (jobId orphelin) : pas fermée par la campagne, pas d'erreur", async () => {
    const orphan = await legacyAlert(b.ids.A, "tache-supprimee", "sync_campaign");
    await resolveJobAlerts(b.deps, fakeJob("sync_campaign", b.ids.A, { campaignId: "camp-1" }));
    const [after] = await b.handle.db.select().from(alerts).where(eq(alerts.id, orphan.id));
    expect(after!.resolved).toBe(false);
    expect(errorLogs()).toEqual([]);
  });

  it("ancienne alerte de A dont details.jobId pointe une tâche de B sur la même campagne : jamais fermée", async () => {
    const [jobOfB] = await b.handle.db
      .insert(jobs)
      .values({ type: "sync_campaign", clientId: b.ids.B, createdByRole: "client", status: "failed", payload: { campaignId: "camp-1" } })
      .returning();
    const crossA = await legacyAlert(b.ids.A, jobOfB!.id, "sync_campaign");
    // Et l'inverse : alerte de B qui pointe une tâche de A.
    const [jobOfA] = await b.handle.db
      .insert(jobs)
      .values({ type: "sync_campaign", clientId: b.ids.A, createdByRole: "client", status: "failed", payload: { campaignId: "camp-1" } })
      .returning();
    const crossB = await legacyAlert(b.ids.B, jobOfA!.id, "sync_campaign");

    await resolveJobAlerts(b.deps, fakeJob("sync_campaign", b.ids.A, { campaignId: "camp-1" }));
    for (const a of [crossA, crossB]) {
      const [after] = await b.handle.db.select().from(alerts).where(eq(alerts.id, a.id));
      expect(after!.resolved).toBe(false);
    }
  });

  it("ancienne alerte dont la tâche est d'un autre type (même identifiant) : pas fermée", async () => {
    // details.jobType annonce sync_campaign, mais la tâche est une diffusion express qui porte « campaignId ».
    const [other] = await b.handle.db
      .insert(jobs)
      .values({ type: "sync_express", clientId: b.ids.A, createdByRole: "client", status: "failed", payload: { campaignId: "camp-1", broadcastId: "camp-1" } })
      .returning();
    const lying = await legacyAlert(b.ids.A, other!.id, "sync_campaign");
    await resolveJobAlerts(b.deps, fakeJob("sync_campaign", b.ids.A, { campaignId: "camp-1" }));
    const [after] = await b.handle.db.select().from(alerts).where(eq(alerts.id, lying.id));
    expect(after!.resolved).toBe(false);
  });

  it("details.campaignId présent prime sur le payload de la tâche (autre campagne) : pas fermée", async () => {
    const [j] = await b.handle.db
      .insert(jobs)
      .values({ type: "sync_campaign", clientId: b.ids.A, createdByRole: "client", status: "failed", payload: { campaignId: "camp-1" } })
      .returning();
    const [a] = await b.handle.db
      .insert(alerts)
      .values({
        clientId: b.ids.A,
        type: JOB_FAILED_ALERT,
        targetType: "job",
        targetId: j!.id,
        details: { jobId: j!.id, jobType: "sync_campaign", campaignId: "camp-2" },
        message: "x",
      })
      .returning();
    await resolveJobAlerts(b.deps, fakeJob("sync_campaign", b.ids.A, { campaignId: "camp-1" }));
    expect((await b.handle.db.select().from(alerts).where(eq(alerts.id, a!.id)))[0]!.resolved).toBe(false);
  });

  it("alerte déjà « traitée » à la main : ni rouverte ni réécrite (auteur et date conservés)", async () => {
    const { alert } = await failedJob("sync_campaign", b.ids.A, { campaignId: "camp-1" });
    const handled = await data.alerts.markHandled(b.ctx.admin, alert.id);
    expect(handled.handledByUserId).toBe(b.ids.admin);
    b.shift(5 * 60_000);
    await resolveJobAlerts(b.deps, fakeJob("sync_campaign", b.ids.A, { campaignId: "camp-1" }));
    const [after] = await b.handle.db.select().from(alerts).where(eq(alerts.id, alert.id));
    expect(after).toMatchObject({ resolved: true, handledByUserId: b.ids.admin });
    expect(after!.resolvedAt!.getTime()).toBe(handled.resolvedAt!.getTime());
  });

  it("une campagne réussie ne ferme ni les alertes d'autres types (envoi de média, hors ligne) ni celles d'une diffusion de même identifiant", async () => {
    const [upload] = await b.handle.db
      .insert(jobs)
      .values({ type: "upload_media", clientId: b.ids.A, createdByRole: "client", status: "failed", payload: { mediaId: "camp-1" } })
      .returning();
    await openJobFailedAlert(b.deps, upload!, "échec");
    await b.handle.db.insert(alerts).values({
      clientId: b.ids.A,
      type: SCREEN_OFFLINE_ALERT,
      targetType: "screen",
      targetId: b.ids.screen1,
      details: { screenId: b.ids.screen1, campaignId: "camp-1" },
      message: "hors ligne",
    });
    const express = await failedJob("sync_express", b.ids.A, { broadcastId: "camp-1" });
    await resolveJobAlerts(b.deps, fakeJob("sync_campaign", b.ids.A, { campaignId: "camp-1" }));
    expect((await alertOfJob(upload!.id))!.resolved).toBe(false);
    expect(await openAlerts(SCREEN_OFFLINE_ALERT)).toHaveLength(1);
    expect((await alertOfJob(express.job.id))!.resolved).toBe(false);
  });

  it("identifiant piège (apostrophe, %, très proche) : seule la bonne alerte se ferme", async () => {
    const tricky = "camp' OR '1'='1";
    const t = await failedJob("sync_campaign", b.ids.A, { campaignId: tricky });
    const like = await failedJob("sync_campaign", b.ids.A, { campaignId: "camp%" });
    const prefix = await failedJob("sync_campaign", b.ids.A, { campaignId: "camp-10" });
    const exact = await failedJob("sync_campaign", b.ids.A, { campaignId: "camp-1" });
    await resolveJobAlerts(b.deps, fakeJob("sync_campaign", b.ids.A, { campaignId: "camp-1" }));
    expect((await alertOfJob(exact.job.id))!.resolved).toBe(true);
    for (const j of [t, like, prefix]) expect((await alertOfJob(j.job.id))!.resolved).toBe(false);
    await resolveJobAlerts(b.deps, fakeJob("sync_campaign", b.ids.A, { campaignId: tricky }));
    expect((await alertOfJob(t.job.id))!.resolved).toBe(true);
    expect((await alertOfJob(like.job.id))!.resolved).toBe(false);
    expect(errorLogs()).toEqual([]);
  });

  it("campaignId non textuel (nombre, objet) : rien d'enregistré, rien d'autre fermé", async () => {
    const num = await failedJob("sync_campaign", b.ids.A, { campaignId: 12 });
    expect(num.alert.details).not.toHaveProperty("campaignId");
    const other = await failedJob("sync_campaign", b.ids.A, { campaignId: "12" });
    await resolveJobAlerts(b.deps, fakeJob("sync_campaign", b.ids.A, { campaignId: { $ne: null } }));
    await resolveJobAlerts(b.deps, fakeJob("sync_campaign", b.ids.A, { campaignId: 12 }));
    expect((await alertOfJob(num.job.id))!.resolved).toBe(false);
    expect((await alertOfJob(other.job.id))!.resolved).toBe(false);
    expect(errorLogs()).toEqual([]);
  });

  it("retrait après échec réussi : ne ferme pas non plus l'alerte d'un autre retrait ni d'une autre diffusion", async () => {
    const launch = await failedJob("sync_express", b.ids.A, { broadcastId: "bc-1" });
    const otherBroadcast = await failedJob("sync_express", b.ids.A, { broadcastId: "bc-2" });
    // Ancienne alerte (sans broadcastId) du lancement d'une diffusion : pas fermée non plus.
    const [oldLaunch] = await b.handle.db
      .insert(jobs)
      .values({ type: "sync_express", clientId: b.ids.A, createdByRole: "client", status: "failed", payload: { broadcastId: "bc-1" } })
      .returning();
    const legacy = await legacyAlert(b.ids.A, oldLaunch!.id, "sync_express");
    await resolveJobAlerts(b.deps, fakeJob("sync_express", b.ids.A, { broadcastId: "bc-1", [EXPRESS_AFTER_FAILURE_KEY]: true }));
    expect((await alertOfJob(launch.job.id))!.resolved).toBe(false);
    expect((await alertOfJob(otherBroadcast.job.id))!.resolved).toBe(false);
    expect((await b.handle.db.select().from(alerts).where(eq(alerts.id, legacy.id)))[0]!.resolved).toBe(false);
  });

  it("ancienne alerte de diffusion (sans broadcastId) : fermée par un lancement réussi de la même diffusion du même client", async () => {
    const [oldLaunch] = await b.handle.db
      .insert(jobs)
      .values({ type: "sync_express", clientId: b.ids.A, createdByRole: "client", status: "failed", payload: { broadcastId: "bc-1" } })
      .returning();
    const legacy = await legacyAlert(b.ids.A, oldLaunch!.id, "sync_express");
    await resolveJobAlerts(b.deps, fakeJob("sync_express", b.ids.B, { broadcastId: "bc-1" }));
    expect((await b.handle.db.select().from(alerts).where(eq(alerts.id, legacy.id)))[0]!.resolved).toBe(false);
    await resolveJobAlerts(b.deps, fakeJob("sync_express", b.ids.A, { broadcastId: "bc-1" }));
    expect((await b.handle.db.select().from(alerts).where(eq(alerts.id, legacy.id)))[0]!.resolved).toBe(true);
  });
});

describe("QA T14j — écran dont l'écriture échoue pendant la synchro", () => {
  /** Déclencheur PostgreSQL : toute écriture sur les écrans Xibo donnés échoue avec `message`. */
  const breakScreens = async (displayIds: number[], message = "panne QA sur l''écran %") => {
    const list = displayIds.length > 0 ? displayIds.join(", ") : "-1";
    await b.handle.db.execute(
      sql.raw(`
      CREATE OR REPLACE FUNCTION t14j_qa_echec_ecran() RETURNS trigger AS $$
      BEGIN
        IF NEW.xibo_display_id IN (${list}) THEN RAISE EXCEPTION '${message}', NEW.xibo_display_id; END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql`),
    );
    await b.handle.db.execute(sql`DROP TRIGGER IF EXISTS t14j_qa_echec_ecran ON screens`);
    await b.handle.db.execute(
      sql`CREATE TRIGGER t14j_qa_echec_ecran BEFORE UPDATE ON screens FOR EACH ROW EXECUTE FUNCTION t14j_qa_echec_ecran()`,
    );
  };
  const repair = () => b.handle.db.execute(sql`DROP TRIGGER IF EXISTS t14j_qa_echec_ecran ON screens`);
  const sync = async () => expect(await syncScreens(b.deps)).toMatchObject({ ok: true });
  const writeOpen = () => openAlerts(SCREEN_WRITE_FAILED_ALERT);

  it("3 échecs puis l'écran disparaît de Xibo (toujours en échec) : une seule alerte ; réparé : fermée puis « introuvable » suit son cours", async () => {
    await breakScreens([3]);
    for (let i = 0; i < 3; i++) await sync();
    expect(await writeOpen()).toHaveLength(1);
    b.mock.state.displays.delete(3);
    for (let i = 0; i < 4; i++) await sync();
    expect(await allAlerts(SCREEN_WRITE_FAILED_ALERT)).toHaveLength(1);
    expect(await writeOpen()).toHaveLength(1);
    // Pas d'« introuvable » tant que l'écriture échoue (le compteur de lectures n'avance pas).
    expect(await openAlerts(SCREEN_MISSING_ALERT)).toHaveLength(0);

    await repair();
    await sync();
    expect(await writeOpen()).toHaveLength(0);
    for (let i = 0; i < 3; i++) await sync();
    expect((await openAlerts(SCREEN_MISSING_ALERT)).map((a) => a.targetId)).toEqual([b.ids.screen3]);
    expect(await allAlerts(SCREEN_WRITE_FAILED_ALERT)).toHaveLength(1);
  });

  it("écran sans client : alerte sans client, réservée à l'équipe ; visible par l'admin global, absente pour A, B et l'admin dans l'espace de A", async () => {
    await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, b.ids.screen3));
    await breakScreens([3]);
    for (let i = 0; i < 3; i++) await sync();
    const [alert] = await writeOpen();
    expect(alert).toMatchObject({ clientId: null, adminOnly: true, targetId: b.ids.screen3 });

    const page = await loadAdminAlerts(b.ctx.admin, { data, locale: "fr", type: SCREEN_WRITE_FAILED_ALERT });
    expect(page.alerts.map((a) => a.id)).toEqual([alert!.id]);
    expect((await loadAdminAlerts(b.ctx.admin, { data, locale: "en" })).alerts.map((a) => a.id)).toContain(alert!.id);

    const adminInA: AccessContext = { ...b.ctx.admin, actingAsClientId: b.ids.A };
    for (const ctx of [b.ctx.a, b.ctx.b, adminInA]) {
      expect((await data.alerts.list(ctx)).map((a) => a.id)).not.toContain(alert!.id);
      const p = await loadClientAlerts(ctx, new Date(), { data, emailConfigured: false });
      expect([...p.open, ...p.recent].map((a) => a.id)).not.toContain(alert!.id);
      await expect(data.alerts.get(ctx, alert!.id)).rejects.toThrow();
    }
  });

  it("alerte d'un écran de A : le commerçant et l'admin dans l'espace ne peuvent ni la lire ni la marquer traitée", async () => {
    await breakScreens([1]);
    for (let i = 0; i < 3; i++) await sync();
    const [alert] = await writeOpen();
    expect(alert).toMatchObject({ clientId: b.ids.A, targetId: b.ids.screen1 });
    const adminInA: AccessContext = { ...b.ctx.admin, actingAsClientId: b.ids.A };
    const gerant: AccessContext = { ...b.ctx.a, restaurantIds: [b.ids.restaurantA] };
    for (const ctx of [b.ctx.a, gerant, adminInA]) {
      await expect(data.alerts.get(ctx, alert!.id)).rejects.toThrow();
      await expect(data.alerts.markHandled(ctx, alert!.id)).rejects.toThrow();
    }
    expect((await writeOpen()).map((a) => a.id)).toEqual([alert!.id]);
  });

  it("Xibo injoignable entre deux échecs : le compteur n'est pas remis à zéro (tour sans écriture)", async () => {
    await breakScreens([3]);
    await sync();
    await sync();
    b.mock.control({ type: "http", path: "/api/display", status: 500, times: 1 });
    expect(await syncScreens(b.deps)).toMatchObject({ ok: false });
    expect(await writeOpen()).toHaveLength(0);
    await sync();
    expect((await writeOpen()).map((a) => a.targetId)).toEqual([b.ids.screen3]);
  });

  it("alerte marquée traitée pendant la série : pas rouverte ; après une écriture réussie puis 3 nouveaux échecs : nouvelle alerte", async () => {
    await breakScreens([3]);
    for (let i = 0; i < 3; i++) await sync();
    const [first] = await writeOpen();
    const handled = await data.alerts.markHandled(b.ctx.admin, first!.id);
    for (let i = 0; i < 3; i++) await sync();
    expect(await writeOpen()).toHaveLength(0);

    await repair();
    await sync();
    // La réussite ne réécrit pas l'alerte traitée.
    const [still] = await b.handle.db.select().from(alerts).where(eq(alerts.id, first!.id));
    expect(still).toMatchObject({ resolved: true, handledByUserId: b.ids.admin });
    expect(still!.resolvedAt!.getTime()).toBe(handled.resolvedAt!.getTime());

    await breakScreens([3]);
    for (let i = 0; i < 3; i++) await sync();
    const open = await writeOpen();
    expect(open).toHaveLength(1);
    expect(open[0]!.id).not.toBe(first!.id);
  });

  it("alerte déjà ouverte (autre worker, redémarrage) au 3e échec : pas de doublon, pas d'erreur", async () => {
    await b.handle.db.insert(alerts).values({
      clientId: b.ids.A,
      type: SCREEN_WRITE_FAILED_ALERT,
      adminOnly: true,
      targetType: "screen",
      targetId: b.ids.screen3,
      details: { screenId: b.ids.screen3 },
      message: "ouverte ailleurs",
    });
    await breakScreens([3]);
    for (let i = 0; i < 5; i++) await sync();
    expect(await allAlerts(SCREEN_WRITE_FAILED_ALERT)).toHaveLength(1);
    expect(errorLogs()).toEqual([]);
  });

  it("erreur très longue : message tronqué à 1000 caractères, détails structurés", async () => {
    await breakScreens([3], `${"x".repeat(3000)} écran %`);
    for (let i = 0; i < 3; i++) await sync();
    const [alert] = await writeOpen();
    expect(alert!.message.length).toBeLessThanOrEqual(1000);
    expect(alert!.message).toContain("Écran Xibo 3");
    expect(alert!.details).toMatchObject({ screenId: b.ids.screen3, xiboDisplayId: 3, failures: 3 });
  });

  it("une alerte « écran non mis à jour » ouverte seule ne part pas par e-mail", async () => {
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
    await breakScreens([3]);
    for (let i = 0; i < 3; i++) await sync();
    expect(await writeOpen()).toHaveLength(1);
    await notifier.run(b.deps);
    // D'autres alertes (écran 2 hors ligne du jeu de départ) peuvent partir ; jamais celle-ci.
    const all = sent.map((m) => `${m.subject}\n${m.text}`).join("\n---\n");
    expect(all).not.toContain("Écran Xibo 3");
    expect(all).not.toContain("mise à jour en base impossible");
    const [alert] = await writeOpen();
    expect(alert!.notifiedAt).toBeNull();
    expect(alert!.notifyClaimedAt).toBeNull();
  });

  it("l'écran qui échoue n'empêche pas les autres écrans d'être écrits ni leurs alertes d'être tenues", async () => {
    await breakScreens([3]);
    b.mock.control({ type: "displayOffline", displayId: 1 });
    for (let i = 0; i < 3; i++) await sync();
    const [s1] = await b.handle.db.select().from(screens).where(and(eq(screens.id, b.ids.screen1)));
    expect(s1!.online).toBe(false);
    expect((await writeOpen()).map((a) => a.targetId)).toEqual([b.ids.screen3]);
  });
});
