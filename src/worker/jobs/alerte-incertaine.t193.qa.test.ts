// QA T193 : suffixe « (résultat incertain : vérifier dans Xibo) » de l'alerte
// de l'équipe Tevee sur un échec définitif au résultat incertain, erreur Xibo
// comme erreur interne.
// - Parcours réels (vrais handlers, Xibo simulé et ses pannes) : publication
//   (500 sur un POST, délai dépassé, 500 sur une lecture), préparation d'écran,
//   diffusion express, envoi de média (détail de Xibo au plafond de 500
//   caractères) ; texte exact de la tâche, de l'alerte, de la page /admin et de
//   l'e-mail ; ce que voient le commerçant A (jamais le suffixe ni le détail)
//   et le commerçant B (rien).
// - Runner seul (handlers écrits pour le test) : incertitude ouverte par un
//   essai précédent puis erreur Xibo non incertaine au dernier essai,
//   vérification qui conclut « retry », erreur prévue par le handler, refus de
//   données, suffixe déjà présent (fin, milieu, sans incertitude), texte proche
//   de la limite de 1000 caractères des alertes.
// Adresses locales ou example.com seulement ; jamais de vrai Xibo.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../../mock-xibo/state";
import { readAlertEmailConfig } from "@/server/alerts/email-config";
import { JOB_FAILED_ALERT, jobTypeLabel } from "@/server/alerts/types";
import { loadAdminAlerts, loadClientAlerts } from "@/server/alerts/view";
import { createDataAccess, type AccessContext, type DataAccess } from "@/server/auth";
import { alerts, jobs, media, screens } from "@/server/db/schema";
import { createExpressBroadcast } from "@/server/express/service";
import { EXPRESS_MESSAGES } from "@/server/express/rules";
import { importMedia, type MediaServiceDeps } from "@/server/media";
import { MAGIC } from "@/server/media/test-samples";
import { NO_MEDIA_TOOLS } from "@/server/media/tools";
import { addScreenItem, getPublicationState, requestPublish } from "@/server/publish";
import { assignScreen } from "@/server/screens/assignment";
import { XiboUnavailableError, XiboValidationError } from "@/server/xibo";
import { ALERT_MESSAGE_MAX_LENGTH } from "../text";
import { createAlertNotifier, type AlertMail } from "../notify";
import { closeSharedDatabase, createBench, type Bench } from "../test-utils";
import { JOB_HANDLERS } from "./handlers";
import { createUploadMediaHandler } from "./media";
import { JobRefusedError, JobRetryableError, runNextJob, type JobHandlers } from "./runner";

const SUFFIX = " (résultat incertain\u00a0: vérifier dans Xibo)";
const MAYBE_DONE = "l'opération a peut-être été faite, vérifier avant de recommencer.";

let b: Bench;
let data: DataAccess;
let mails: AlertMail[];
beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0, publishDownloadTimeoutMs: 400, publishPollMs: 20, screenshotWaitMs: 300 });
  data = createDataAccess(b.handle.db);
  mails = [];
}, 60_000);
afterEach(async () => {
  b?.mock.clearFaults();
  await b?.close();
}, 60_000);
afterAll(closeSharedDatabase);

const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const jobAlerts = (id: string) => b.handle.db.select().from(alerts).where(eq(alerts.targetId, id));
const prefix = (id: string, type: string) => `[tâche ${id}] Tâche « ${jobTypeLabel(type)} » en échec\u00a0: `;
const count = (text: string, part: string) => text.split(part).length - 1;
const adminAs = (clientId: string): AccessContext => ({ ...b.ctx.admin, actingAsClientId: clientId });
const notifier = () =>
  createAlertNotifier({
    config: readAlertEmailConfig({ ALERT_SMTP_URL: "smtp://127.0.0.1:2525", ALERT_EMAIL_TO: "equipe@example.com", ALERT_EMAIL_FROM: "tevee@example.com" }),
    mailer: { send: async (mail) => void mails.push(mail) },
  });

async function runAll(handlers: JobHandlers = JOB_HANDLERS, max = 40) {
  for (let i = 0; i < max; i++) if (!(await runNextJob(b.deps, handlers))) return;
}

async function prepare(screenId: string, clientId: string, name: string) {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
  const { job: j } = await assignScreen(b.ctx.admin, screenId, clientId, name, { data, storageDir: b.deps.config.storageDir });
  await runAll();
  expect((await job(j.id)).status).toBe("succeeded");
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

/** Écran 1 préparé pour A avec un élément à publier. */
async function screenWithPendingItem() {
  const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
  const img = await makeMedia(b.ids.A, "promo.png");
  await addScreenItem(b.ctx.a, s1.id, { mediaId: img.id }, data);
  return s1;
}

/**
 * L'unique alerte de la tâche ; même texte sur la page /admin et dans
 * l'e-mail ; le commerçant A ne voit ni le détail ni le suffixe ; B (et
 * l'admin dans l'espace de B) ne voient rien.
 */
async function checkTeamAndClients(jobId: string, expectedMessage: string, options: { adminOnly?: boolean } = {}) {
  const opened = await jobAlerts(jobId);
  expect(opened).toHaveLength(1);
  const alert = opened[0]!;
  expect(alert).toMatchObject({ type: JOB_FAILED_ALERT, clientId: b.ids.A, resolved: false, adminOnly: options.adminOnly ?? false });
  expect(alert.message).toBe(expectedMessage);
  expect(alert.message.length).toBeLessThanOrEqual(ALERT_MESSAGE_MAX_LENGTH);

  // Page /admin de l'équipe Tevee.
  const page = await loadAdminAlerts(b.ctx.admin, { data, locale: "fr" });
  expect(page.alerts.filter((a) => a.id === alert.id).map((a) => a.message)).toEqual([expectedMessage]);
  // E-mail d'alerte : le texte complet, sur une ligne.
  expect(await notifier().run(b.deps)).toEqual({ sent: 1 });
  expect(mails).toHaveLength(1);
  expect(mails[0]!.text).toContain(expectedMessage);

  // Commerçant A : jamais `message` ; le texte affiché vient d'une liste fermée.
  const seenByA = (await data.alerts.list(b.ctx.a)).filter((a) => a.targetId === jobId);
  expect(seenByA.map((a) => a.id)).toEqual(options.adminOnly ? [] : [alert.id]);
  for (const a of seenByA) expect(a).not.toHaveProperty("message");
  const viewA = await loadClientAlerts(b.ctx.a, new Date(), { data, emailConfigured: false });
  for (const v of [...viewA.open, ...viewA.recent]) {
    expect(v.text).not.toContain("incertain");
    expect(v.text).not.toMatch(/xibo/i);
  }
  // Commerçant B, et l'admin entré dans l'espace de B : rien.
  for (const ctx of [b.ctx.b, adminAs(b.ids.B)]) {
    expect((await data.alerts.list(ctx)).filter((a) => a.targetId === jobId)).toEqual([]);
    expect(await data.alerts.jobAlertEmailed(ctx, jobId)).toBe(false);
  }
  const viewB = await loadClientAlerts(b.ctx.b, new Date(), { data, emailConfigured: false });
  expect([...viewB.open, ...viewB.recent].map((v) => v.id)).not.toContain(alert.id);
  return alert;
}

// ─── Parcours réels contre le Xibo simulé ──────────────────────────────────

describe("QA T193 — parcours réels contre le Xibo simulé", () => {
  it("publication, 500 sur l'ajout (POST) à chaque essai : tâche au texte de Xibo, alerte + suffixe (une fois), commerçant au message générique", async () => {
    const s1 = await screenWithPendingItem();
    b.mock.control({ type: "http", path: "/api/playlist/library/assign/*", method: "POST", status: 500 });
    const { job: j } = await requestPublish(b.ctx.a, s1.id, data);
    await runAll();

    const failed = await job(j.id);
    expect(failed).toMatchObject({ status: "failed", resultUncertain: true, attempts: b.deps.config.jobMaxAttempts });
    expect(failed.error).toMatch(/^Xibo est en erreur \(code 500\) pour POST \/playlist\/library\/assign\/[^ ]+\u00a0; /);
    expect(failed.error).toContain(MAYBE_DONE);
    expect(failed.error).not.toContain("résultat incertain");
    const alert = await checkTeamAndClients(j.id, `${prefix(j.id, "publish")}${failed.error}${SUFFIX}`);
    expect(alert.level).toBe("warning");
    expect(count(alert.message, SUFFIX)).toBe(1);

    const state = await getPublicationState(b.ctx.a, s1.id, data);
    expect(state.status).toBe("failed");
    expect(state.message).not.toContain("incertain");
    expect(state.message).not.toMatch(/xibo/i);
  }, 60_000);

  it("publication, délai dépassé sur l'ajout (POST) : « n'a pas répondu à temps » incertain → suffixe", async () => {
    const s1 = await screenWithPendingItem();
    // Le client Xibo du banc coupe à 1 s. Avec `status`, Xibo simulé ne fait pas l'ajout
    // (sans lui, l'ajout est fait après le délai et l'essai suivant réussit : constaté).
    b.mock.control({ type: "http", path: "/api/playlist/library/assign/*", method: "POST", delayMs: 1600, status: 500 });
    const { job: j } = await requestPublish(b.ctx.a, s1.id, data);
    await runAll();

    const failed = await job(j.id);
    expect(failed).toMatchObject({ status: "failed", resultUncertain: true });
    expect(failed.error).toMatch(/^Xibo n'a pas répondu à temps pour POST \/playlist\/library\/assign\/[^ ]+\u00a0; /);
    expect(failed.error!.endsWith(MAYBE_DONE)).toBe(true);
    await checkTeamAndClients(j.id, `${prefix(j.id, "publish")}${failed.error}${SUFFIX}`);
  }, 60_000);

  it("publication, 500 sur la lecture de l'écran (GET, non incertain) : alerte sans suffixe, comme avant", async () => {
    const s1 = await screenWithPendingItem();
    b.mock.control({ type: "http", path: "/api/display", method: "GET", status: 500 });
    const { job: j } = await requestPublish(b.ctx.a, s1.id, data);
    await runAll();

    const failed = await job(j.id);
    expect(failed).toMatchObject({ status: "failed", resultUncertain: false });
    expect(failed.error).toContain("GET /display");
    expect(failed.error).not.toContain(MAYBE_DONE);
    const alert = await checkTeamAndClients(j.id, `${prefix(j.id, "publish")}${failed.error}`);
    expect(alert.message).not.toContain("incertain");
  }, 60_000);

  it("publication : POST incertain au 1er essai (fait par Xibo, réponse perdue), puis GET en 500 jusqu'au dernier : la vérification a conclu « retry » → pas de suffixe", async () => {
    const s1 = await screenWithPendingItem();
    b.mock.control({ type: "http", path: "/api/playlist/library/assign/*", method: "POST", status: 500, afterHandler: true, times: 1 });
    const { job: j } = await requestPublish(b.ctx.a, s1.id, data);
    await runNextJob(b.deps, JOB_HANDLERS);
    const first = await job(j.id);
    expect(first).toMatchObject({ status: "pending", resultUncertain: true, attempts: 1 });
    expect(first.error).toContain(MAYBE_DONE);

    b.mock.control({ type: "http", path: "/api/playlist", method: "GET", status: 500 });
    b.mock.control({ type: "http", path: "/api/display", method: "GET", status: 500 });
    await runAll();
    const failed = await job(j.id);
    expect(failed).toMatchObject({ status: "failed", resultUncertain: false });
    expect(failed.error).not.toContain(MAYBE_DONE);
    expect((await checkTeamAndClients(j.id, `${prefix(j.id, "publish")}${failed.error}`)).message).not.toContain("incertain");
  }, 60_000);

  it("préparation d'écran, 500 sur la création du groupe (POST) : alerte réservée à l'équipe avec le suffixe, invisible pour A et B", async () => {
    await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, b.ids.screen1));
    b.mock.control({ type: "http", path: "/api/displaygroup", method: "POST", status: 500 });
    const { job: j } = await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", { data, storageDir: b.deps.config.storageDir });
    await runAll();

    const failed = await job(j.id);
    expect(failed).toMatchObject({ status: "failed", resultUncertain: true });
    expect(failed.error).toMatch(/^Xibo est en erreur \(code 500\) pour POST \/displaygroup\u00a0; /);
    expect(failed.error).not.toContain("résultat incertain");
    await checkTeamAndClients(j.id, `${prefix(j.id, "prepare_screen")}${failed.error}${SUFFIX}`, { adminOnly: true });
  }, 60_000);

  it("diffusion express, 500 sur l'événement (POST /schedule) : tâche au message clair, alerte = message clair + suffixe", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const m = await makeMedia(b.ids.A, "express.png");
    b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 500 });
    const now = new Date();
    const { job: launch } = await createExpressBroadcast(
      b.ctx.a,
      { mediaId: m.id, screenIds: [s1.id], endsAt: new Date(now.getTime() + 3_600_000) },
      { data, now },
    );
    await runAll();

    const failed = await job(launch.id);
    expect(failed).toMatchObject({ status: "failed", resultUncertain: true, error: EXPRESS_MESSAGES.failed });
    expect(EXPRESS_MESSAGES.failed).not.toContain("incertain");
    await checkTeamAndClients(launch.id, `${prefix(launch.id, "sync_express")}${EXPRESS_MESSAGES.failed}${SUFFIX}`);
  }, 60_000);

  it("envoi de média, 500 sur POST /library avec un détail de Xibo au plafond (500 caractères) : alerte < 1000 caractères, finit par le suffixe", async () => {
    const serviceDeps: MediaServiceDeps = { data, storageDir: b.deps.config.storageDir, tools: async () => NO_MEDIA_TOOLS };
    const { job: j } = await importMedia(b.ctx.a, { fileName: "Promo.png", buffer: MAGIC.png() }, serviceDeps);
    const xibo = "é".repeat(2000);
    b.mock.control({
      type: "http",
      path: "/api/library",
      method: "POST",
      status: 500,
      body: JSON.stringify({ error: { message: xibo } }),
      contentType: "application/json",
    });
    await runAll({ ...JOB_HANDLERS, upload_media: createUploadMediaHandler({ tools: async () => NO_MEDIA_TOOLS }) });

    const failed = await job(j.id);
    expect(failed).toMatchObject({ status: "failed", resultUncertain: true });
    expect(failed.error).toContain(`Xibo indique\u00a0: « ${"é".repeat(500)} »`);
    const expected = `${prefix(j.id, "upload_media")}${failed.error}${SUFFIX}`;
    expect(expected.length).toBeLessThan(ALERT_MESSAGE_MAX_LENGTH);
    const alert = await checkTeamAndClients(j.id, expected);
    expect(alert.message.endsWith(SUFFIX)).toBe(true);
  }, 60_000);
});

// ─── Runner seul : cas limites ─────────────────────────────────────────────

/** Tâche « publish » de A reprise avec `result_uncertain` (essai précédent incertain). */
async function uncertainJob(attempts = 0): Promise<string> {
  const [row] = await b.handle.db
    .insert(jobs)
    .values({ type: "publish", clientId: b.ids.A, status: "pending", resultUncertain: true, attempts, runAfter: new Date(Date.now() - 1000) })
    .returning();
  return row!.id;
}
const onlyAlertMessage = async (id: string) => {
  const opened = await jobAlerts(id);
  expect(opened).toHaveLength(1);
  return opened[0]!.message;
};

describe("QA T193 — runner : incertitude d'un essai précédent", () => {
  it("dernier essai, vérification en panne par une erreur Xibo NON incertaine (lecture) : l'incertitude reste → suffixe ; tâche au message de Xibo", async () => {
    const down = "Xibo est en erreur (code 500) pour GET /playlist, après 1 essai(s).";
    let runs = 0;
    const id = await uncertainJob(b.deps.config.jobMaxAttempts - 1);
    await runNextJob(b.deps, {
      publish: {
        verifyUncertain: async () => {
          throw new XiboUnavailableError(down);
        },
        run: async () => {
          runs++;
          return { status: "succeeded" };
        },
      },
    });
    expect(runs).toBe(0);
    expect(await job(id)).toMatchObject({ status: "failed", resultUncertain: true, error: down });
    expect(await onlyAlertMessage(id)).toBe(`${prefix(id, "publish")}${down}${SUFFIX}`);
  });

  it("dernier essai, vérification « retry » puis erreur Xibo non incertaine : incertitude levée → aucun suffixe", async () => {
    const id = await uncertainJob(b.deps.config.jobMaxAttempts - 1);
    await runNextJob(b.deps, {
      publish: {
        verifyUncertain: async () => "retry",
        run: async () => {
          throw new XiboUnavailableError("Xibo est injoignable.");
        },
      },
    });
    expect(await job(id)).toMatchObject({ status: "failed", resultUncertain: false, error: "Xibo est injoignable." });
    expect(await onlyAlertMessage(id)).toBe(`${prefix(id, "publish")}Xibo est injoignable.`);
  });

  it("1er essai incertain (erreur Xibo), puis deux essais non incertains : échec final sans suffixe, incertitude fausse", async () => {
    const created = await data.jobs.create(b.ctx.a, { type: "publish" });
    let runs = 0;
    const handlers: JobHandlers = {
      publish: {
        verifyUncertain: async () => "retry",
        run: async () => {
          runs++;
          throw new XiboUnavailableError(runs === 1 ? `Coupé\u00a0; ${MAYBE_DONE}` : "Xibo est injoignable.", { resultatIncertain: runs === 1 });
        },
      },
    };
    await runNextJob(b.deps, handlers);
    expect(await job(created.id)).toMatchObject({ status: "pending", resultUncertain: true });
    await runAll(handlers);
    expect(runs).toBe(b.deps.config.jobMaxAttempts);
    expect(await job(created.id)).toMatchObject({ status: "failed", resultUncertain: false, error: "Xibo est injoignable." });
    expect(await onlyAlertMessage(created.id)).toBe(`${prefix(created.id, "publish")}Xibo est injoignable.`);
  });

  it("erreur prévue par le handler (JobRetryableError) au dernier essai, incertitude gardée : suffixe, alerte « warning » (pas interne)", async () => {
    const text = "Écran occupé, nouvel essai plus tard.";
    const id = await uncertainJob(b.deps.config.jobMaxAttempts - 1);
    await runNextJob(b.deps, {
      publish: {
        verifyUncertain: async () => {
          throw new JobRetryableError(text);
        },
        run: async () => ({ status: "succeeded" }),
      },
    });
    expect(await job(id)).toMatchObject({ status: "failed", resultUncertain: true, error: text });
    const [alert] = await jobAlerts(id);
    expect(alert).toMatchObject({ level: "warning", message: `${prefix(id, "publish")}${text}${SUFFIX}` });
    expect(alert!.details.internal).toBeUndefined();
  });

  it("refus de données pendant la vérification (JobRefusedError) : exception gardée, ni incertitude ni suffixe", async () => {
    const id = await uncertainJob();
    await runNextJob(b.deps, {
      publish: {
        verifyUncertain: async () => {
          throw new JobRefusedError("Écran retiré.");
        },
        run: async () => ({ status: "succeeded" }),
      },
    });
    expect(await job(id)).toMatchObject({ status: "failed", resultUncertain: false, error: "Écran retiré." });
    expect(await onlyAlertMessage(id)).toBe(`${prefix(id, "publish")}Écran retiré.`);
  });

  it("handler sans vérification : le texte du runner (« vérifier dans Xibo ») n'a pas de suffixe", async () => {
    const id = await uncertainJob();
    await runNextJob(b.deps, { publish: { run: async () => ({ status: "succeeded" }) } });
    const row = await job(id);
    expect(row).toMatchObject({ status: "failed", resultUncertain: true });
    expect(row.error).toContain("vérifier dans Xibo");
    const message = await onlyAlertMessage(id);
    expect(message).toBe(`${prefix(id, "publish")}${row.error}`);
    expect(message).not.toContain(SUFFIX);
  });

  it("échec rendu par le handler (`status: failed`) après « retry » : aucun suffixe", async () => {
    const id = await uncertainJob();
    await runNextJob(b.deps, {
      publish: { verifyUncertain: async () => "retry", run: async () => ({ status: "failed", message: "Rien à publier." }) },
    });
    expect(await job(id)).toMatchObject({ status: "failed", resultUncertain: false, error: "Rien à publier." });
    expect(await onlyAlertMessage(id)).toBe(`${prefix(id, "publish")}Rien à publier.`);
  });

  it("erreur interne sans incertitude : aucun suffixe (régression)", async () => {
    const created = await data.jobs.create(b.ctx.a, { type: "publish" });
    const handlers: JobHandlers = {
      publish: {
        run: async () => {
          throw new Error("bug");
        },
      },
    };
    await runAll(handlers);
    expect(await job(created.id)).toMatchObject({ status: "failed", resultUncertain: false });
    const message = await onlyAlertMessage(created.id);
    expect(message.endsWith("Error: bug")).toBe(true);
    expect(message).not.toContain("incertain");
  });
});

describe("QA T193 — runner : suffixe déjà présent, longueur", () => {
  const throwingVerify = (error: Error): JobHandlers => ({
    publish: {
      verifyUncertain: async () => {
        throw error;
      },
      run: async () => ({ status: "succeeded" }),
    },
  });

  it("message (sans `teamDetail`) qui finit déjà par le suffixe : un seul suffixe ; la tâche garde le message tel quel", async () => {
    const text = `Refus de Xibo.${SUFFIX}`;
    const id = await uncertainJob();
    await runNextJob(b.deps, throwingVerify(new XiboValidationError(text)));
    expect(await job(id)).toMatchObject({ status: "failed", resultUncertain: true, error: text });
    const message = await onlyAlertMessage(id);
    expect(message).toBe(`${prefix(id, "publish")}${text}`);
    expect(count(message, SUFFIX)).toBe(1);
  });

  it("`teamDetail` qui finit par le suffixe, incertitude venue de l'erreur elle-même : un seul suffixe", async () => {
    const created = await data.jobs.create(b.ctx.a, { type: "publish" });
    await runNextJob(b.deps, {
      publish: {
        run: async () => {
          throw new XiboValidationError("Refus.", { resultatIncertain: true, teamDetail: `Détail équipe.${SUFFIX}` });
        },
      },
    });
    expect(await job(created.id)).toMatchObject({ status: "failed", resultUncertain: true, error: "Refus." });
    expect(await onlyAlertMessage(created.id)).toBe(`${prefix(created.id, "publish")}Détail équipe.${SUFFIX}`);
  });

  it("suffixe au milieu du `teamDetail` : l'alerte finit quand même par le suffixe, jamais deux fois de suite", async () => {
    const detail = `Premier essai${SUFFIX}, puis Xibo a refusé.`;
    const id = await uncertainJob();
    await runNextJob(b.deps, throwingVerify(new XiboValidationError("Refus.", { teamDetail: detail })));
    const message = await onlyAlertMessage(id);
    expect(message.startsWith(`${prefix(id, "publish")}${detail}`)).toBe(true);
    expect(message.endsWith(SUFFIX)).toBe(true);
    expect(message).not.toContain(`${SUFFIX}${SUFFIX}`);
    expect((await job(id)).error).toBe("Refus.");
  });

  it("suffixe présent mais incertitude fausse : `teamDetail` recopié tel quel, rien d'ajouté ni d'enlevé", async () => {
    const created = await data.jobs.create(b.ctx.a, { type: "publish" });
    const detail = `Détail équipe${SUFFIX} au milieu.`;
    await runNextJob(b.deps, {
      publish: {
        run: async () => {
          throw new XiboValidationError("Refus.", { teamDetail: detail });
        },
      },
    });
    expect(await job(created.id)).toMatchObject({ status: "failed", resultUncertain: false, error: "Refus." });
    expect(await onlyAlertMessage(created.id)).toBe(`${prefix(created.id, "publish")}${detail}`);
  });

  it("suffixe à l'espace ordinaire (pas l'insécable) : texte différent, le vrai suffixe est ajouté", async () => {
    const ordinary = SUFFIX.replace("\u00a0", " ");
    const id = await uncertainJob();
    await runNextJob(b.deps, throwingVerify(new XiboValidationError(`Refus.${ordinary}`)));
    const message = await onlyAlertMessage(id);
    expect(message).toBe(`${prefix(id, "publish")}Refus.${ordinary}${SUFFIX}`);
  });

  it("texte juste sous la limite (le suffixe tient tout juste) : alerte de 1000 caractères exactement, finit par le suffixe", async () => {
    const id = await uncertainJob();
    const room = ALERT_MESSAGE_MAX_LENGTH - prefix(id, "publish").length - SUFFIX.length;
    const detail = "x".repeat(room);
    await runNextJob(b.deps, throwingVerify(new XiboValidationError("Refus.", { teamDetail: detail })));
    const message = await onlyAlertMessage(id);
    expect(message).toHaveLength(ALERT_MESSAGE_MAX_LENGTH);
    expect(message).toBe(`${prefix(id, "publish")}${detail}${SUFFIX}`);
  });

  it("texte au-delà de la limite : alerte coupée à 1000 caractères sans casser un emoji ; la tâche garde le message court", async () => {
    const id = await uncertainJob();
    const detail = "😀".repeat(600);
    await runNextJob(b.deps, throwingVerify(new XiboValidationError("Refus.", { teamDetail: detail })));
    const message = await onlyAlertMessage(id);
    expect(message.length).toBeLessThanOrEqual(ALERT_MESSAGE_MAX_LENGTH);
    expect(message.startsWith(prefix(id, "publish"))).toBe(true);
    expect(message).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/);
    expect((await job(id)).error).toBe("Refus.");
  });
});
