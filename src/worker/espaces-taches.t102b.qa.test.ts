// QA T102b : textes des tâches du worker (campagne, diffusion express, média,
// version longue des vidéos, contenu plein écran) écrits avec l'espace
// insécable (\u00a0) avant « ; : ? ! ». Parcours contre le Xibo simulé et
// PGlite : le VRAI worker échoue ou se refuse, le texte en base (ou la ligne
// du journal du worker) est vérifié au caractère près ; le commerçant A voit
// le même message qu'avant, en français et en anglais, avec l'ancienne
// écriture (espace ordinaire) comme avec la nouvelle ; le commerçant B ne voit
// jamais rien de A ; une alerte déjà ouverte avec l'ancien texte ne renvoie
// pas d'e-mail. Dates toujours relatives à « maintenant » (TEST_AVANCE_JOURS).
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { translate } from "@/i18n";
import { readAlertEmailConfig } from "@/server/alerts/email-config";
import { JOB_FAILED_ALERT, jobTypeLabel } from "@/server/alerts/types";
import { createDataAccess, NotFoundError, type DataAccess } from "@/server/auth";
import { createCampaign, type CampaignFormInput } from "@/server/campaigns/service";
import { CAMPAIGN_MESSAGES, campaignSyncFailureMessage } from "@/server/campaigns/sync-messages";
import { alerts, clients, jobs, media as mediaTable, screenItems, screens } from "@/server/db/schema";
import { EXPRESS_MESSAGES, expressSyncFailureMessage } from "@/server/express/rules";
import { createExpressBroadcast } from "@/server/express/service";
import { importMedia, type MediaServiceDeps } from "@/server/media";
import { deleteMedia } from "@/server/media/delete";
import {
  clientMessageForJob,
  DELETE_FAILED_GENERIC,
  listLibrary,
  localizeMediaMessage,
  mediaStateById,
  UPLOAD_FAILED_GENERIC,
} from "@/server/media/library";
import { mediaFilePath, xiboMediaName } from "@/server/media/paths";
import { MAGIC } from "@/server/media/test-samples";
import { NO_MEDIA_TOOLS, type MediaTools } from "@/server/media/tools";
import { addScreenItem, getPublicationState, requestPublish } from "@/server/publish";
import { assignScreen } from "@/server/screens/assignment";
import { XiboUnavailableError, type XiboClient, type XiboLayoutUsage } from "@/server/xibo";
import { NBSP, NNBSP, spaceVariants } from "@/test-utils/espaces";
import { expressLayoutName } from "./jobs/express";
import { exactly, layoutFromUsage, layoutsOfPlaylist, named, type Ownership } from "./jobs/fullscreen-content";
import { JOB_HANDLERS } from "./jobs/handlers";
import { createDeleteMediaHandler, createUploadMediaHandler } from "./jobs/media";
import { createPublishHandler } from "./jobs/publish";
import { runNextJob, type JobHandlers } from "./jobs/runner";
import type { VideoLoopLimits } from "./jobs/video-loop";
import { createAlertNotifier } from "./notify";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
let data: DataAccess;

beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0, publishPollMs: 20, publishDownloadTimeoutMs: 2000 });
  data = createDataAccess(b.handle.db);
}, 60_000);
afterEach(async () => {
  b?.mock.clearFaults();
  await b?.close();
}, 60_000);
afterAll(closeSharedDatabase);

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Espace ordinaire ou fine insécable devant « ; : ? ! » (ce que T102b retire). */
const NOT_NBSP_BEFORE_SIGN = /[ \u202f](?=[;:?!])/;
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const setError = (id: string, error: string) => b.handle.db.update(jobs).set({ error }).where(eq(jobs.id, id));
const warnings = () => b.logs.filter((l) => l.level === "warn").map((l) => l.message);
const linesOf = (jobId: string, type: string) => b.logs.map((l) => l.message).filter((m) => m.startsWith(`Tâche ${jobId} (${type})`));

async function runAll(h: JobHandlers = JOB_HANDLERS, max = 40) {
  for (let i = 0; i < max; i++) if (!(await runNextJob(b.deps, h))) return;
}

/**
 * Les lignes d'une tâche écrites par son handler : préfixe « Tâche … (type) »
 * + insécable, jamais l'ancien « ) : ». Celles du runner (« … en erreur : »,
 * T102a) sont mises à part.
 */
function expectPrefixed(jobId: string, type: string) {
  const lines = linesOf(jobId, type).filter((l) => !l.startsWith(`Tâche ${jobId} (${type}) en erreur${NBSP}: `));
  for (const line of lines) expect(line.startsWith(`Tâche ${jobId} (${type})${NBSP}: `), JSON.stringify(line)).toBe(true);
  expect(linesOf(jobId, type).filter((l) => l.startsWith(`Tâche ${jobId} (${type}) :`))).toEqual([]);
  return lines;
}

let sent: { text: string }[] = [];
const notifier = () =>
  createAlertNotifier({
    config: readAlertEmailConfig({
      ALERT_SMTP_URL: "smtp://127.0.0.1:2525",
      ALERT_EMAIL_TO: "equipe@example.com",
      ALERT_EMAIL_FROM: "tevee@example.com",
    }),
    mailer: { send: async (mail) => void sent.push(mail) },
  });

/** Alerte « tâche en échec » déjà ouverte (et déjà envoyée) avec un texte d'avant T102b. */
async function openOldAlert(jobId: string, type: string, oldError: string, extra: Record<string, unknown> = {}) {
  const message = `[tâche ${jobId}] Tâche « ${jobTypeLabel(type)} » en échec : ${oldError}`;
  const notifiedAt = new Date(b.deps.now().getTime() - 60_000);
  await b.handle.db.insert(alerts).values({
    clientId: b.ids.A,
    type: JOB_FAILED_ALERT,
    level: "warning",
    targetType: "job",
    targetId: jobId,
    details: { jobId, jobType: type, ...extra },
    message,
    notifiedAt,
    createdAt: notifiedAt,
  });
  return { message, notifiedAt };
}

/** B ne voit ni l'alerte, ni l'envoi de l'e-mail de l'alerte d'une tâche de A ; A ne voit jamais le texte technique. */
async function expectAlertIsolation(jobId: string) {
  expect(await data.alerts.jobAlertEmailed(b.ctx.b, jobId)).toBe(false);
  expect((await data.alerts.list(b.ctx.b)).filter((a) => a.targetId === jobId)).toEqual([]);
  const seenByA = (await data.alerts.list(b.ctx.a)).filter((a) => a.targetId === jobId);
  expect(seenByA.length).toBeGreaterThan(0);
  for (const a of seenByA) expect(a).not.toHaveProperty("message");
}

async function prepareScreen(screenId: string, name: string) {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
  const { job: j } = await assignScreen(b.ctx.admin, screenId, b.ids.A, name, { data, storageDir: b.deps.config.storageDir });
  await runAll();
  expect((await job(j.id)).status).toBe("succeeded");
  return (await b.handle.db.select().from(screens).where(eq(screens.id, screenId)))[0]!;
}

async function xiboImage(name: string) {
  const s = b.mock.state;
  const xiboMediaId = nextId(s, "media");
  s.media.set(xiboMediaId, {
    mediaId: xiboMediaId,
    name: `tevee-media-${name}`,
    mediaType: "image",
    storedAs: `${xiboMediaId}.bin`,
    fileName: `${name}.png`,
    fileSize: 10,
    duration: 10,
    retired: 0,
    folderId: 1,
    tags: null,
    contentType: "image/png",
    bytes: new Uint8Array([1]),
  });
  const [m] = await b.handle.db
    .insert(mediaTable)
    .values({ clientId: b.ids.A, name, type: "image", sizeBytes: 10, mimeType: "image/png", xiboMediaId })
    .returning();
  return m!;
}

const parisDay = (d: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Paris" }).format(d);

// ─── Campagne (campaign.ts) ─────────────────────────────────────────────

describe("campagne (campaign.ts) contre le Xibo simulé", () => {
  async function newCampaign() {
    const s1 = await prepareScreen(b.ids.screen1, "Vitrine");
    const m = await xiboImage("promo-campagne");
    const now = new Date();
    const form: CampaignFormInput = {
      name: "Happy hour",
      frequency: "daily",
      allDay: false,
      startTime: "17:00",
      endTime: "19:00",
      startDate: parisDay(new Date(now.getTime() + DAY)),
      endDate: parisDay(new Date(now.getTime() + 20 * DAY)),
      mode: "replace",
      mediaIds: [m.id],
      screenIds: [s1.id],
    };
    return createCampaign(b.ctx.a, form, { data, now });
  }

  it("Xibo en 500 à chaque essai : message du commerçant inchangé (fr, en, ancienne écriture), journal au préfixe insécable, alerte pour A seulement", async () => {
    const { job: j } = await newCampaign();
    b.mock.control({ type: "http", path: "/api/campaign", method: "POST", status: 500 });
    await runAll();
    const failed = await job(j.id);
    expect(failed.status).toBe("failed");
    expect(failed.error).toBe(CAMPAIGN_MESSAGES.failed);
    expect(campaignSyncFailureMessage(failed.error)).toBe(translate("fr", "campaignSync.failed"));
    expect(campaignSyncFailureMessage(failed.error, "en")).toBe(translate("en", "campaignSync.failed"));
    const lines = expectPrefixed(j.id, "sync_campaign");
    expect(lines.length).toBeGreaterThan(0);
    // Texte fixe du worker (avant le détail de Xibo) : insécable.
    for (const line of lines) expect(line.slice(0, `Tâche ${j.id} (sync_campaign)${NBSP}: `.length)).not.toMatch(NOT_NBSP_BEFORE_SIGN);
    await expectAlertIsolation(j.id);
    sent = [];
    expect(await notifier().run(b.deps)).toEqual({ sent: 1 });
  }, 60_000);

  it("collectNow en panne : ligne du journal au texte exact (« groupe … (…) ; l'écran prendra la campagne »), campagne en place", async () => {
    const { job: j } = await newCampaign();
    b.mock.control({ type: "http", path: "/api/displaygroup/*", method: "POST", status: 500 });
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    const lines = expectPrefixed(j.id, "sync_campaign").filter((l) => l.includes("collectNow impossible"));
    expect(lines.length).toBeGreaterThan(0);
    const exact = new RegExp(
      `^Tâche ${esc(j.id)} \\(sync_campaign\\)${NBSP}: collectNow impossible sur le groupe \\d+ \\(.+\\)${NBSP}; l'écran prendra la campagne à sa prochaine vérification\\.$`,
      "s",
    );
    for (const line of lines) expect(line).toMatch(exact);
  }, 60_000);

  it("client désactivé : ligne exacte « client désactivé : campagne … retirée des écrans », aucune alerte, rien chez B", async () => {
    const { campaign, job: j } = await newCampaign();
    await b.handle.db.update(clients).set({ active: false }).where(eq(clients.id, b.ids.A));
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    expect(warnings()).toContain(
      `Tâche ${j.id} (sync_campaign)${NBSP}: client désactivé${NBSP}: campagne ${campaign.id} retirée des écrans, rien n'est reprogrammé.`,
    );
    expectPrefixed(j.id, "sync_campaign");
    expect(await b.handle.db.select().from(alerts)).toEqual([]);
  }, 60_000);
});

// ─── Diffusion express (express.ts + fullscreen-content.ts) ─────────────

describe("diffusion express (express.ts) contre le Xibo simulé", () => {
  async function launch(beforeCreate?: () => void) {
    const s1 = await prepareScreen(b.ids.screen1, "Vitrine");
    const m = await xiboImage("promo-express");
    beforeCreate?.();
    const now = new Date();
    return createExpressBroadcast(b.ctx.a, { mediaId: m.id, screenIds: [s1.id], endsAt: new Date(now.getTime() + HOUR) }, { data, now });
  }

  it("Xibo en 500 à chaque essai : message du commerçant inchangé (fr, en), journal au préfixe insécable, alerte pour A seulement", async () => {
    const { job: j } = await launch();
    b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 500 });
    await runAll();
    const failed = await job(j.id);
    expect(failed.status).toBe("failed");
    expect(failed.error).toBe(EXPRESS_MESSAGES.failed);
    expect(expressSyncFailureMessage(failed.error)).toBe(translate("fr", "expressSync.failed"));
    expect(expressSyncFailureMessage(failed.error, undefined, "en")).toBe(translate("en", "expressSync.failed"));
    expect(expectPrefixed(j.id, "sync_express").length).toBeGreaterThan(0);
    await expectAlertIsolation(j.id);
  }, 60_000);

  it("collectNow en panne : ligne exacte « collectNow impossible sur le groupe … ; l'écran prendra la diffusion à sa prochaine connexion »", async () => {
    const { job: j } = await launch();
    b.mock.control({ type: "http", path: "/api/displaygroup/*", method: "POST", status: 500 });
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    const lines = expectPrefixed(j.id, "sync_express").filter((l) => l.includes("collectNow impossible"));
    expect(lines.length).toBeGreaterThan(0);
    const exact = new RegExp(
      `^Tâche ${esc(j.id)} \\(sync_express\\)${NBSP}: collectNow impossible sur le groupe \\d+ \\(.+\\)${NBSP}; l'écran prendra la diffusion à sa prochaine connexion\\.$`,
      "s",
    );
    for (const line of lines) expect(line).toMatch(exact);
  }, 60_000);

  it("client désactivé sans entrée d'audit : deux lignes exactes, diffusion retirée", async () => {
    const { broadcast, job: j } = await launch();
    await b.handle.db.update(clients).set({ active: false }).where(eq(clients.id, b.ids.A));
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    const w = warnings();
    expect(w).toContain(
      `Tâche ${j.id} (sync_express)${NBSP}: diffusion ${broadcast.id} arrêtée (client désactivé)${NBSP}: pas d'auteur de la désactivation, pas d'entrée d'audit.`,
    );
    expect(w).toContain(`Tâche ${j.id} (sync_express)${NBSP}: client désactivé${NBSP}: diffusion ${broadcast.id} arrêtée et retirée des écrans.`);
    expectPrefixed(j.id, "sync_express");
  }, 60_000);

  it("plein écran : nom du layout refusé par Xibo (422) → ligne exacte « layout n° … : nom … refusé (…) ; nom de repli … »", async () => {
    const { broadcast, job: j } = await launch(() =>
      b.mock.control({ type: "http", path: "/api/layout/*", method: "PUT", status: 422, times: 1 }),
    );
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    const name = expressLayoutName(broadcast.id);
    const line = linesOf(j.id, "sync_express").find((l) => l.includes("refusé par Xibo"));
    expect(line).toMatch(
      new RegExp(
        `^Tâche ${esc(j.id)} \\(sync_express\\)${NBSP}: layout n° (\\d+)${NBSP}: nom « ${esc(name)} » refusé par Xibo \\(.+\\)${NBSP}; nom de repli « ${esc(name)}-\\1 »\\.$`,
        "s",
      ),
    );
  }, 60_000);
});

// ─── Refus des trois sortes de tâche : alerte déjà ouverte en fine insécable ─

describe("refus (contenu de tâche invalide) : alerte déjà ouverte écrite avec la fine insécable", () => {
  const CASES = [
    ["upload_media", `Tâche invalide${NBSP}: média non précisé.`],
    ["delete_media", `Tâche invalide${NBSP}: média non précisé.`],
    ["sync_campaign", `Mise à jour invalide${NBSP}: campagne non précisée.`],
    ["sync_express", `Diffusion express invalide${NBSP}: diffusion non précisée.`],
  ] as const;

  it.each(CASES)("%s : texte exact en base, aucune seconde alerte, aucun e-mail ; B ne voit rien", async (type, expected) => {
    const [row] = await b.handle.db.insert(jobs).values({ clientId: b.ids.A, type, status: "pending", payload: { mediaId: "pas-un-uuid" } }).returning();
    const old = await openOldAlert(row!.id, type, spaceVariants(expected).nnbsp);
    expect(old.message).toContain(NNBSP);
    await runAll();
    const done = await job(row!.id);
    expect(done.status).toBe("failed");
    expect(done.error).toBe(expected);
    const open = await b.handle.db.select().from(alerts);
    expect(open.map((a) => [a.targetId, a.message, a.resolved, a.notifiedAt])).toEqual([[row!.id, old.message, false, old.notifiedAt]]);
    sent = [];
    expect(await notifier().run(b.deps)).toEqual({ sent: 0 });
    expect(sent).toEqual([]);
    await expectAlertIsolation(row!.id);
  }, 60_000);
});

// ─── Médiathèque (media.ts) ─────────────────────────────────────────────

describe("médiathèque (media.ts) contre le Xibo simulé", () => {
  let tools: MediaTools;
  beforeEach(() => {
    tools = NO_MEDIA_TOOLS;
  });
  const mediaHandlers = (): JobHandlers => ({
    ...JOB_HANDLERS,
    upload_media: createUploadMediaHandler({ tools: async () => tools }),
    delete_media: createDeleteMediaHandler(),
  });
  const serviceDeps = (): MediaServiceDeps => ({ data, storageDir: b.deps.config.storageDir, tools: async () => tools });
  const mediaRow = async (id: string) => (await b.handle.db.select().from(mediaTable).where(eq(mediaTable.id, id)))[0];

  async function uploaded() {
    const imported = await importMedia(b.ctx.a, { fileName: "Promo.png", buffer: MAGIC.png() }, serviceDeps());
    await runAll(mediaHandlers());
    const row = (await mediaRow(imported.media.id))!;
    expect(row.xiboMediaId).not.toBeNull();
    return row;
  }

  /** Avec chaque écriture du texte en base : même état pour A (fr et en) ; B : introuvable. */
  async function expectSameForMerchant(jobId: string, mediaId: string, text: string, kind: "upload_failed" | "delete_failed") {
    const generic = kind === "upload_failed" ? UPLOAD_FAILED_GENERIC : DELETE_FAILED_GENERIC;
    const fallback = kind === "upload_failed" ? "mediaError.uploadFailedGeneric" : "mediaError.deleteFailedGeneric";
    for (const error of spaceVariants(text).all) {
      await setError(jobId, error);
      const { state } = await mediaStateById(b.ctx.a, mediaId, { data });
      expect(state.kind, JSON.stringify(error)).toBe(kind);
      const s = state as { message: string; technical: string | null };
      expect(s.message).toBe(generic);
      expect(s.technical).toBe(error);
      expect(localizeMediaMessage("en", s.message, fallback)).toBe(translate("en", fallback));
      expect(localizeMediaMessage("en", error, fallback)).toBe(translate("en", fallback));
      await expect(mediaStateById(b.ctx.b, mediaId, { data })).rejects.toBeInstanceOf(NotFoundError);
      expect((await listLibrary(b.ctx.b, {}, { data, storageDir: b.deps.config.storageDir })).map((m) => m.id)).not.toContain(mediaId);
    }
    await setError(jobId, text);
  }

  it("format inconnu : refus au texte exact ; message générique pour A (fr, en, ancienne écriture) ; alerte pour A seulement, un seul e-mail", async () => {
    const [m] = await b.handle.db
      .insert(mediaTable)
      .values({ clientId: b.ids.A, name: "Bizarre", type: "image", sizeBytes: 10, mimeType: "application/x-qa-t102b" })
      .returning();
    const [row] = await b.handle.db
      .insert(jobs)
      .values({ clientId: b.ids.A, type: "upload_media", status: "pending", payload: { mediaId: m!.id } })
      .returning();
    await runAll(mediaHandlers());
    const failed = await job(row!.id);
    expect(failed.status).toBe("failed");
    expect(failed.error).toBe(`Média invalide${NBSP}: format inconnu.`);
    const [alert, ...others] = await b.handle.db.select().from(alerts);
    expect(others).toEqual([]);
    expect(alert!.clientId).toBe(b.ids.A);
    expect(alert!.message).toBe(`[tâche ${row!.id}] Tâche « ${jobTypeLabel("upload_media")} » en échec${NBSP}: Média invalide${NBSP}: format inconnu.`);
    sent = [];
    expect(await notifier().run(b.deps)).toEqual({ sent: 1 });
    await expectAlertIsolation(row!.id);
    await expectSameForMerchant(row!.id, m!.id, failed.error!, "upload_failed");
  }, 60_000);

  it.each(["ordinary", "nnbsp"] as const)("format inconnu, alerte déjà ouverte (%s) : ni seconde alerte, ni e-mail", async (space) => {
    const [m] = await b.handle.db
      .insert(mediaTable)
      .values({ clientId: b.ids.A, name: "Bizarre", type: "image", sizeBytes: 10, mimeType: "application/x-qa-t102b" })
      .returning();
    const [row] = await b.handle.db
      .insert(jobs)
      .values({ clientId: b.ids.A, type: "upload_media", status: "pending", payload: { mediaId: m!.id } })
      .returning();
    const old = await openOldAlert(row!.id, "upload_media", spaceVariants(`Média invalide${NBSP}: format inconnu.`)[space], { mediaId: m!.id });
    await runAll(mediaHandlers());
    expect((await job(row!.id)).error).toBe(`Média invalide${NBSP}: format inconnu.`);
    const open = await b.handle.db.select().from(alerts);
    expect(open.map((a) => [a.message, a.resolved, a.notifiedAt])).toEqual([[old.message, false, old.notifiedAt]]);
    sent = [];
    expect(await notifier().run(b.deps)).toEqual({ sent: 0 });
    expect(sent).toEqual([]);
  }, 60_000);

  it("suppression : DELETE en 500, média toujours dans Xibo → texte exact à chaque essai ; « en cours » puis échec générique pour A ; rien pour B", async () => {
    const m = await uploaded();
    const del = await deleteMedia(b.ctx.a, m.id, serviceDeps());
    b.mock.control({ type: "http", path: `/api/library/${m.xiboMediaId}`, method: "DELETE", status: 500 });
    const expected = `Xibo n'a pas supprimé le média${NBSP}: il est toujours dans la médiathèque des écrans (Xibo en erreur, code 500).`;
    expect(await runNextJob(b.deps, mediaHandlers())).toBe(true);
    const pending = await job(del.id);
    expect(pending.status).toBe("pending");
    expect(pending.error).toBe(expected);
    for (const error of spaceVariants(expected).all) {
      await setError(del.id, error);
      expect((await mediaStateById(b.ctx.a, m.id, { data })).state).toEqual({ kind: "deleting" });
    }
    await setError(del.id, expected);
    await runAll(mediaHandlers());
    const failed = await job(del.id);
    expect(failed.status).toBe("failed");
    expect(failed.error).toBe(expected);
    expect((await mediaRow(m.id))!.xiboMediaId).toBe(m.xiboMediaId);
    await expectSameForMerchant(del.id, m.id, expected, "delete_failed");
    await expectAlertIsolation(del.id);
  }, 60_000);

  it("suppression : média ajouté à un écran pendant la suppression → refus au texte exact ; alerte déjà ouverte (ancien texte) : aucun e-mail", async () => {
    const m = await uploaded();
    const del = await deleteMedia(b.ctx.a, m.id, serviceDeps());
    const expected = `Ce média vient d'être ajouté à un écran, une campagne ou une diffusion${NBSP}: il n'a pas été supprimé de la base, mais il n'est plus dans la médiathèque des écrans. L'équipe Tevee doit vérifier.`;
    const old = await openOldAlert(del.id, "delete_media", spaceVariants(expected).ordinary, { mediaId: m.id });
    const real = b.xibo;
    // Un employé ajoute le média à un écran pendant que Xibo le supprime.
    const racing = new Proxy(real, {
      get(target, key) {
        if (key === "deleteMedia") {
          return async (...args: Parameters<XiboClient["deleteMedia"]>) => {
            await real.deleteMedia(...args);
            await b.handle.db.insert(screenItems).values({ screenId: b.ids.screen1, mediaId: m.id, position: 0 });
          };
        }
        const value = Reflect.get(target, key) as unknown;
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
    b.deps = { ...b.deps, xibo: racing };
    await runAll(mediaHandlers());
    const failed = await job(del.id);
    expect(failed.status).toBe("failed");
    expect(failed.error).toBe(expected);
    const open = await b.handle.db.select().from(alerts);
    expect(open.map((a) => [a.message, a.resolved, a.notifiedAt])).toEqual([[old.message, false, old.notifiedAt]]);
    sent = [];
    expect(await notifier().run(b.deps)).toEqual({ sent: 0 });
    expect(clientMessageForJob({ type: "delete_media", error: failed.error })).toBe(DELETE_FAILED_GENERIC);
    for (const error of spaceVariants(expected).all) {
      expect(clientMessageForJob({ type: "delete_media", error })).toBe(DELETE_FAILED_GENERIC);
      expect(localizeMediaMessage("en", clientMessageForJob({ type: "delete_media", error }), "mediaError.deleteFailedGeneric")).toBe(
        translate("en", "mediaError.deleteFailedGeneric"),
      );
    }
    await expectAlertIsolation(del.id);
  }, 60_000);

  it("suppression : Xibo illisible après une réponse incertaine → texte exact « On ne sait pas encore … : il reste « en cours de suppression » » ; A : bloqué, générique", async () => {
    const m = await uploaded();
    const del = await deleteMedia(b.ctx.a, m.id, serviceDeps());
    await b.handle.db.update(jobs).set({ resultUncertain: true }).where(eq(jobs.id, del.id));
    const real = b.xibo;
    const broken = new Proxy(real, {
      get(target, key) {
        if (key === "listMedia") {
          return async () => {
            throw new Error("panne QA de lecture.");
          };
        }
        const value = Reflect.get(target, key) as unknown;
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
    b.deps = { ...b.deps, xibo: broken };
    const expected = `panne QA de lecture. On ne sait pas encore si Xibo a déjà supprimé le média${NBSP}: il reste « en cours de suppression ».`;
    expect(await runNextJob(b.deps, mediaHandlers())).toBe(true);
    expect(await job(del.id)).toMatchObject({ status: "pending", error: expected });
    await runAll(mediaHandlers());
    const failed = await job(del.id);
    expect(failed.status).toBe("failed");
    expect(failed.error).toBe(expected);
    expect((await mediaRow(m.id))!.deletingAt).not.toBeNull();
    for (const error of spaceVariants(expected).all) {
      await setError(del.id, error);
      const { state } = await mediaStateById(b.ctx.a, m.id, { data });
      expect(state).toEqual({ kind: "delete_failed", message: DELETE_FAILED_GENERIC, technical: error, blocked: true });
      await expect(mediaStateById(b.ctx.b, m.id, { data })).rejects.toBeInstanceOf(NotFoundError);
    }
    await expectAlertIsolation(del.id);
  }, 60_000);

  it("envoi : copie en double enregistrée par un autre worker, retrait impossible → ligne et texte exacts ; A voit son média prêt", async () => {
    const imported = await importMedia(b.ctx.a, { fileName: "Promo.png", buffer: MAGIC.png() }, serviceDeps());
    const real = b.xibo;
    let ours = 0;
    const racing = new Proxy(real, {
      get(target, key) {
        if (key === "uploadMedia") {
          return async (...args: Parameters<XiboClient["uploadMedia"]>) => {
            const result = await real.uploadMedia(...args);
            ours = result.mediaId;
            // Un autre worker (bail expiré) a relié sa copie juste avant.
            await b.handle.db.update(mediaTable).set({ xiboMediaId: 4242 }).where(eq(mediaTable.id, imported.media.id));
            return result;
          };
        }
        if (key === "deleteMedia") {
          return async () => {
            throw new XiboUnavailableError("Xibo ne répond pas (QA).");
          };
        }
        const value = Reflect.get(target, key) as unknown;
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
    b.deps = { ...b.deps, xibo: racing };
    expect(await runNextJob(b.deps, mediaHandlers())).toBe(true);
    expect(ours).toBeGreaterThan(0);
    const pending = await job(imported.job.id);
    expect(pending.status).toBe("pending");
    expect(pending.error).toBe(
      `Copie en double du média dans Xibo (${ours}) non supprimée${NBSP}: nouvel essai prévu (XiboUnavailableError: Xibo ne répond pas (QA).).`,
    );
    expect(warnings()).toContain(`Média ${imported.media.id}${NBSP}: déjà relié au média Xibo 4242, copie ${ours} supprimée.`);
    expect((await mediaStateById(b.ctx.a, imported.media.id, { data })).state).toEqual({ kind: "ready" });
    await expect(mediaStateById(b.ctx.b, imported.media.id, { data })).rejects.toBeInstanceOf(NotFoundError);
  }, 60_000);
});

// ─── Version longue d'une vidéo (video-loop.ts) ─────────────────────────

describe("version longue d'une vidéo seule (video-loop.ts) : publication réussie, ligne exacte", () => {
  const LIMITS: VideoLoopLimits = { targetSeconds: 10, maxBytes: 50_000_000, maxSourceSeconds: 300 };

  async function video(withFile: boolean) {
    const [row] = await b.handle.db
      .insert(mediaTable)
      .values({ clientId: b.ids.A, name: "Clip", type: "video", sizeBytes: 12_000, mimeType: "video/mp4", durationMs: 2000 })
      .returning();
    if (withFile) {
      const file = path.join(b.deps.config.storageDir, mediaFilePath(row!)!);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, new Uint8Array([0, 0, 0, 0]));
    }
    const s = b.mock.state;
    const xiboMediaId = nextId(s, "media");
    s.media.set(xiboMediaId, {
      mediaId: xiboMediaId,
      name: xiboMediaName(row!.id),
      mediaType: "video",
      storedAs: `${xiboMediaId}.mp4`,
      fileName: "Clip.mp4",
      fileSize: 12_000,
      duration: 2,
      retired: 0,
      folderId: 1,
      tags: null,
      contentType: "video/mp4",
      bytes: new Uint8Array([1]),
      released: 1,
    });
    await b.handle.db.update(mediaTable).set({ xiboMediaId }).where(eq(mediaTable.id, row!.id));
    return row!;
  }

  it.each([
    ["ffmpeg absent", true, { ffmpeg: null, ffprobe: null, canEncodeH264: false }, "ffmpeg ou ffprobe absent, version longue impossible"],
    [
      "fichier d'origine introuvable",
      false,
      { ffmpeg: "/bin/false", ffprobe: "/bin/false", canEncodeH264: false },
      "fichier d'origine introuvable sur le serveur, version longue impossible",
    ],
  ] as const)("%s : ligne exacte « Média … ; fichier d'origine publié. », publication réussie, rien chez B", async (_label, withFile, tools, middle) => {
    const s1 = await prepareScreen(b.ids.screen1, "Vitrine");
    const v = await video(withFile);
    await addScreenItem(b.ctx.a, s1.id, { mediaId: v.id }, data);
    const { job: j } = await requestPublish(b.ctx.a, s1.id, data);
    const h: JobHandlers = { ...JOB_HANDLERS, publish: createPublishHandler({ limits: LIMITS, tools: async () => tools }) };
    for (let i = 0; i < 15; i++) {
      const status = (await job(j.id)).status;
      if (status === "succeeded" || status === "failed") break;
      await runNextJob(b.deps, h);
    }
    expect(await job(j.id)).toMatchObject({ status: "succeeded", error: null });
    expect(warnings()).toContain(`Média ${v.id}${NBSP}: ${middle}${NBSP}; fichier d'origine publié.`);
    for (const line of warnings().filter((l) => l.startsWith(`Média ${v.id}`))) expect(line).not.toMatch(NOT_NBSP_BEFORE_SIGN);
    expect((await getPublicationState(b.ctx.a, s1.id, data)).messageRef).toEqual({ key: "publication.succeeded" });
    await expect(getPublicationState(b.ctx.b, s1.id, data)).rejects.toThrow(NotFoundError);
  }, 60_000);
});

// ─── Contenu plein écran (fullscreen-content.ts) ────────────────────────

describe("contenu plein écran (fullscreen-content.ts)", () => {
  it("rapport d'utilisation incomplet : erreur au texte exact", () => {
    expect(() => layoutFromUsage({ layoutId: 12, layout: "x" })).toThrow(
      `Réponse inattendue de Xibo pour GET /playlist/usage/layouts/{playlistId}${NBSP}: campagne ou état de publication du layout n° 12 absent.`,
    );
    try {
      layoutFromUsage({ layoutId: 12 });
    } catch (error) {
      expect((error as Error).message).not.toMatch(NOT_NBSP_BEFORE_SIGN);
    }
  });

  it("layout d'un autre listé par le rapport d'utilisation : ligne exacte « … playlist n° … : pas à nous, ignoré. »", async () => {
    const warned: string[] = [];
    const rows = [{ layoutId: 7, layout: "autre-chose", folderId: 9, campaignId: 70, publishedStatusId: 1 }] as XiboLayoutUsage[];
    const xibo = { listLayoutsUsingPlaylist: async () => rows } as unknown as XiboClient;
    const o: Ownership = { folderId: 1, matches: named("tevee-express-qa"), exact: exactly("tevee-express-qa"), warn: (m) => warned.push(m) };
    expect(await layoutsOfPlaylist(xibo, 3, o)).toEqual([]);
    expect(warned).toEqual([`layout n° 7 (« autre-chose », dossier 9) listé par le rapport d'utilisation de la playlist n° 3${NBSP}: pas à nous, ignoré.`]);
  });
});
