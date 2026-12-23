// QA T102a : textes des tâches du worker écrits avec l'espace insécable
// (\u00a0) avant « ; : ? ! ». Parcours contre le Xibo simulé et PGlite :
// le VRAI worker écrit le texte, l'application le relit (équipe Tevee en
// français et en anglais, commerçant A, commerçant B) ; puis le texte est
// remis en base avec l'ancienne écriture (espace ordinaire, tâche d'avant
// T102a) et relu de nouveau : même sens, même traduction, rien chez l'autre
// client. Tâches reprises après un redémarrage avec l'ancien texte, alerte
// déjà ouverte avec l'ancien texte : ni second e-mail, ni seconde alerte.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { translate, translateRef } from "@/i18n";
import { translateAdmin } from "@/i18n/admin";
import { loadAdminScreen } from "@/server/admin/overview";
import { prepareJobView } from "@/server/admin/prepare-status";
import { readAlertEmailConfig } from "@/server/alerts/email-config";
import { JOB_FAILED_ALERT, jobTypeLabel } from "@/server/alerts/types";
import { AccessDeniedError, createDataAccess, NotFoundError, type DataAccess, type Job } from "@/server/auth";
import { alerts, jobs, media as mediaTable, screens, type JobStep } from "@/server/db/schema";
import { addScreenItem, getPublicationState, requestPublish } from "@/server/publish";
import { assignScreen } from "@/server/screens/assignment";
import { NBSP, spaceVariants } from "@/test-utils/espaces";
import { JOB_HANDLERS } from "./jobs/handlers";
import { DISPLAY_GONE, PREPARATION_BLOCKED, SUSPEND_BLOCKED } from "./jobs/prepare-screen";
import { PUBLISH_OFFLINE } from "./jobs/publish";
import { INTERNAL_ERROR_FINAL, INTERNAL_ERROR_RETRY, INTERRUPTED_TOO_OFTEN, runNextJob } from "./jobs/runner";
import { createAlertNotifier } from "./notify";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
let data: DataAccess;

beforeEach(async () => {
  b = await createBench({ publishPollMs: 20, publishDownloadTimeoutMs: 5_000, jobRetryBaseMs: 0 });
  data = createDataAccess(b.handle.db);
}, 60_000);
afterEach(async () => {
  await b?.close();
}, 60_000);
afterAll(closeSharedDatabase);

const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const setError = (id: string, error: string) => b.handle.db.update(jobs).set({ error }).where(eq(jobs.id, id));
/** Rend la tâche due tout de suite (reprise sans attendre l'horloge). */
const dueNow = (id: string) => b.handle.db.update(jobs).set({ runAfter: new Date(b.deps.now().getTime() - 1000) }).where(eq(jobs.id, id));
async function runAll(max = 40) {
  for (let i = 0; i < max; i++) if (!(await runNextJob(b.deps, JOB_HANDLERS))) return;
}
/** L'ancienne écriture (espace ordinaire) d'un texte écrit aujourd'hui par le worker. */
const ordinary = (text: string) => spaceVariants(text).ordinary;

async function prepareScreen1() {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, b.ids.screen1));
  const { job: j } = await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", { data, storageDir: b.deps.config.storageDir });
  await runAll();
  expect((await job(j.id)).status).toBe("succeeded");
}

async function makeMedia(name: string) {
  const s = b.mock.state;
  const xiboMediaId = nextId(s, "media");
  s.media.set(xiboMediaId, {
    mediaId: xiboMediaId,
    name: `tevee-media-${xiboMediaId}`,
    mediaType: "image",
    storedAs: `${xiboMediaId}.bin`,
    fileName: "x.png",
    fileSize: 10,
    duration: 10,
    retired: 0,
    folderId: 1,
    tags: null,
    contentType: "image/png",
    bytes: new Uint8Array([1]),
  });
  const [row] = await b.handle.db
    .insert(mediaTable)
    .values({ clientId: b.ids.A, name, type: "image", sizeBytes: 10, mimeType: "image/png", xiboMediaId })
    .returning();
  return row!;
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

describe("publication en attente d'un écran hors ligne (publish.ts)", () => {
  it("texte exact écrit par le worker ; « hors ligne » chez A en français et en anglais, avec l'une ou l'autre écriture ; B : introuvable ; reprise jusqu'au bout", async () => {
    await prepareScreen1();
    const m = await makeMedia("Affiche");
    await addScreenItem(b.ctx.a, b.ids.screen1, { mediaId: m.id }, data);
    b.mock.control({ type: "displayOffline", displayId: 1 });
    const { job: j } = await requestPublish(b.ctx.a, b.ids.screen1, data);
    await runAll();
    const waiting = await job(j.id);
    expect(waiting.status).toBe("waiting");
    expect(waiting.error).toBe(`L'écran est hors ligne${NBSP}: la publication reprendra toute seule dès qu'il se reconnecte.`);
    expect(waiting.error).toBe(PUBLISH_OFFLINE);

    for (const error of spaceVariants(PUBLISH_OFFLINE).all) {
      await setError(j.id, error);
      const state = await getPublicationState(b.ctx.a, b.ids.screen1, data);
      expect(state.status, JSON.stringify(error)).toBe("waiting");
      expect(state.messageRef).toEqual({ key: "publication.waitingOffline" });
      expect(state.message).toBe(translate("fr", "publication.waitingOffline"));
      expect(translateRef("en", state.messageRef)).toBe(translate("en", "publication.waitingOffline"));
      // Le texte de la tâche n'est jamais montré tel quel en anglais.
      expect(translateRef("en", state.messageRef)).not.toMatch(/écran|publication reprendra/);
      await expect(getPublicationState(b.ctx.b, b.ids.screen1, data)).rejects.toThrow(NotFoundError);
    }

    // Tâche reprise (après redémarrage) avec l'ancien texte en base : l'écran revient, la publication aboutit.
    await setError(j.id, ordinary(PUBLISH_OFFLINE));
    b.mock.control({ type: "displayOnline", displayId: 1 });
    for (let i = 0; i < 8 && (await job(j.id)).finishedAt === null; i++) {
      await new Promise((r) => setTimeout(r, 60));
      await dueNow(j.id);
      await runAll();
    }
    const done = await job(j.id);
    expect(done.status).toBe("succeeded");
    expect(done.error).toBeNull();
    expect((await getPublicationState(b.ctx.a, b.ids.screen1, data)).messageRef).toEqual({ key: "publication.succeeded" });
  }, 60_000);
});

describe("tâche reprise après un redémarrage, ancien texte en base (runner.ts)", () => {
  it("publication « à refaire » après une erreur interne (espace ordinaire) : « en cours » pour A, puis réussie", async () => {
    await prepareScreen1();
    const m = await makeMedia("Menu");
    await addScreenItem(b.ctx.a, b.ids.screen1, { mediaId: m.id }, data);
    const { job: j } = await requestPublish(b.ctx.a, b.ids.screen1, data);
    await b.handle.db
      .update(jobs)
      .set({ status: "pending", attempts: 1, error: ordinary(INTERNAL_ERROR_RETRY), startedAt: b.deps.now() })
      .where(eq(jobs.id, j.id));
    for (const error of spaceVariants(INTERNAL_ERROR_RETRY).all) {
      await setError(j.id, error);
      const state = await getPublicationState(b.ctx.a, b.ids.screen1, data);
      expect(state.messageRef, JSON.stringify(error)).toEqual({ key: "publication.inProgress" });
      expect(translateRef("en", state.messageRef)).toBe(translate("en", "publication.inProgress"));
    }
    await setError(j.id, ordinary(INTERNAL_ERROR_RETRY));
    for (let i = 0; i < 8 && (await job(j.id)).finishedAt === null; i++) {
      await runAll();
      await new Promise((r) => setTimeout(r, 60));
      await dueNow(j.id);
    }
    expect(await job(j.id)).toMatchObject({ status: "succeeded", error: null });
    expect(await b.handle.db.select().from(alerts)).toEqual([]);
  }, 60_000);

  it("tâche interrompue trop souvent, alerte déjà ouverte avec l'ancien texte : texte exact, ni seconde alerte, ni e-mail ; même message pour A, rien pour B", async () => {
    await prepareScreen1();
    const m = await makeMedia("Promo");
    await addScreenItem(b.ctx.a, b.ids.screen1, { mediaId: m.id }, data);
    const { job: j } = await requestPublish(b.ctx.a, b.ids.screen1, data);
    // Worker arrêté en pleine tâche, au dernier essai, avec l'ancien texte de l'essai précédent.
    await b.handle.db
      .update(jobs)
      .set({
        status: "running",
        attempts: b.deps.config.jobMaxAttempts,
        error: ordinary(INTERNAL_ERROR_RETRY),
        runAfter: new Date(b.deps.now().getTime() - 1000),
        startedAt: b.deps.now(),
      })
      .where(eq(jobs.id, j.id));
    // Alerte d'avant T102c1 : préfixe et détail à l'espace ordinaire.
    const oldText = `[tâche ${j.id}] Tâche « ${jobTypeLabel("publish")} » en échec : ${ordinary(INTERRUPTED_TOO_OFTEN)}`;
    const notifiedAt = new Date(b.deps.now().getTime() - 60_000);
    await b.handle.db.insert(alerts).values({
      clientId: b.ids.A,
      type: JOB_FAILED_ALERT,
      level: "warning",
      targetType: "job",
      targetId: j.id,
      details: { jobId: j.id, jobType: "publish", screenId: b.ids.screen1 },
      message: oldText,
      notifiedAt,
      createdAt: notifiedAt,
    });
    expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
    const failed = await job(j.id);
    expect(failed.status).toBe("failed");
    expect(failed.error).toBe(`La tâche a été interrompue plusieurs fois${NBSP}; vérifier dans Xibo avant de la relancer.`);
    const open = await b.handle.db.select().from(alerts);
    expect(open.map((a) => [a.message, a.resolved, a.notifiedAt])).toEqual([[oldText, false, notifiedAt]]);
    sent = [];
    expect(await notifier().run(b.deps)).toEqual({ sent: 0 });
    expect(sent).toEqual([]);

    const states = [];
    for (const error of spaceVariants(INTERRUPTED_TOO_OFTEN).all) {
      await setError(j.id, error);
      states.push(await getPublicationState(b.ctx.a, b.ids.screen1, data));
      await expect(getPublicationState(b.ctx.b, b.ids.screen1, data)).rejects.toThrow(NotFoundError);
    }
    for (const s of states) {
      expect(s.status).toBe("failed");
      expect(s.messageRef).toEqual(states[0]!.messageRef);
      expect(s.message).not.toMatch(/interrompue|Xibo/);
    }
    expect(await data.alerts.jobAlertEmailed(b.ctx.a, j.id)).toBe(true);
    expect(await data.alerts.jobAlertEmailed(b.ctx.b, j.id)).toBe(false);
  }, 60_000);

  it("témoin : même panne sans alerte ouverte → une alerte au texte actuel, un seul e-mail (insécable gardée, T102c1), puis plus rien", async () => {
    await prepareScreen1();
    const m = await makeMedia("Promo");
    await addScreenItem(b.ctx.a, b.ids.screen1, { mediaId: m.id }, data);
    const { job: j } = await requestPublish(b.ctx.a, b.ids.screen1, data);
    await b.handle.db
      .update(jobs)
      .set({ status: "running", attempts: b.deps.config.jobMaxAttempts, runAfter: new Date(b.deps.now().getTime() - 1000) })
      .where(eq(jobs.id, j.id));
    await runNextJob(b.deps, JOB_HANDLERS);
    const [alert, ...others] = await b.handle.db.select().from(alerts);
    expect(others).toEqual([]);
    expect(alert!.message).toBe(`[tâche ${j.id}] Tâche « ${jobTypeLabel("publish")} » en échec\u00a0: ${INTERRUPTED_TOO_OFTEN}`);
    expect(alert!.clientId).toBe(b.ids.A);
    sent = [];
    expect(await notifier().run(b.deps)).toEqual({ sent: 1 });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toContain(INTERRUPTED_TOO_OFTEN);
    expect(await notifier().run(b.deps)).toEqual({ sent: 0 });
  }, 60_000);
});

describe("erreur interne du worker jusqu'au dernier essai (runner.ts)", () => {
  it("texte exact à chaque essai, alerte réservée au bon client avec le détail, A voit le même message avec l'ancien texte, B rien", async () => {
    await prepareScreen1();
    const m = await makeMedia("Carte");
    await addScreenItem(b.ctx.a, b.ids.screen1, { mediaId: m.id }, data);
    const { job: j } = await requestPublish(b.ctx.a, b.ids.screen1, data);
    const broken = { ...JOB_HANDLERS, publish: { run: async () => Promise.reject(new Error("panne simulée QA")) } };
    expect(await runNextJob(b.deps, broken)).toBe(true);
    expect(await job(j.id)).toMatchObject({ status: "pending", error: `Erreur interne${NBSP}; nouvel essai prévu.` });
    for (let i = 0; i < 5 && (await job(j.id)).finishedAt === null; i++) {
      await dueNow(j.id);
      await runNextJob(b.deps, broken);
    }
    const failed = await job(j.id);
    expect(failed).toMatchObject({ status: "failed", error: `Erreur interne${NBSP}: l'équipe Tevee a été alertée.` });
    const [alert, ...others] = await b.handle.db.select().from(alerts);
    expect(others).toEqual([]);
    expect(alert!.clientId).toBe(b.ids.A);
    expect(alert!.message).toContain("panne simulée QA");
    const states = [];
    for (const error of spaceVariants(INTERNAL_ERROR_FINAL).all) {
      await setError(j.id, error);
      const state = await getPublicationState(b.ctx.a, b.ids.screen1, data);
      expect(state.status).toBe("failed");
      expect(state.message).not.toMatch(/Erreur interne|panne/);
      states.push(state.messageRef);
      await expect(getPublicationState(b.ctx.b, b.ids.screen1, data)).rejects.toThrow(NotFoundError);
    }
    expect(states[0]).toEqual(states[1]);
    expect(states[0]).toEqual(states[2]);
  }, 60_000);
});

describe("nettoyage d'un écran retiré : étapes « sautées » écrites par le worker (prepare-screen.ts)", () => {
  it("textes exacts, traduits en anglais avec l'une ou l'autre écriture, tels quels en français ; aucun commerçant n'y a accès", async () => {
    // Écran 2 retiré de B, rien dans Xibo à son nom : les trois étapes sont sautées.
    await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, b.ids.screen2));
    const [row] = await b.handle.db
      .insert(jobs)
      .values({ clientId: null, type: "prepare_screen", status: "pending", payload: { screenId: b.ids.screen2 }, createdByRole: "admin" })
      .returning();
    await runAll();
    const done = await job(row!.id);
    expect(done.status).toBe("succeeded");
    type SkippedKey = "admin.prepare.skipped.noPlaylist" | "admin.prepare.skipped.noGroup" | "admin.prepare.skipped.nothingToSync";
    const expected: Record<string, [string, SkippedKey]> = {
      playlist: [`Playlist de l'écran${NBSP}: aucune dans Xibo, rien à vider`, "admin.prepare.skipped.noPlaylist"],
      schedule: [`Événements${NBSP}: aucun groupe d'écrans dans Xibo, rien à retirer`, "admin.prepare.skipped.noGroup"],
      collect: [`Synchronisation de l'écran${NBSP}: rien à synchroniser`, "admin.prepare.skipped.nothingToSync"],
    };
    expect(done.steps.map((s) => [s.key, s.status, s.label])).toEqual(
      Object.entries(expected).map(([key, [label]]) => [key, "skipped", label]),
    );
    for (const [, [label, key]] of Object.entries(expected)) {
      expect(label).toBe(translateAdmin("fr", key));
    }

    const now = new Date(b.deps.now().getTime() + 1000);
    for (const space of ["ordinary", "nbsp", "nnbsp"] as const) {
      const steps: JobStep[] = done.steps.map((s) => ({ ...s, label: spaceVariants(s.label)[space] }));
      await b.handle.db.update(jobs).set({ steps }).where(eq(jobs.id, row!.id));
      const en = (await loadAdminScreen(b.ctx.admin, b.ids.screen2, now, { data, locale: "en" })).screen.latestJob!;
      expect(en.steps.map((s) => s.label), space).toEqual(
        Object.values(expected).map(([, key]) => translateAdmin("en", key)),
      );
      expect(JSON.stringify(en.steps)).not.toMatch(/écran|Événements|aucune/);
      const fr = (await loadAdminScreen(b.ctx.admin, b.ids.screen2, now, { data, locale: "fr" })).screen.latestJob!;
      expect(fr.steps.map((s) => s.label)).toEqual(steps.map((s) => s.label));
    }
    for (const ctx of [b.ctx.a, b.ctx.b, { ...b.ctx.admin, actingAsClientId: b.ids.B }]) {
      await expect(loadAdminScreen(ctx, b.ids.screen2, now, { data, locale: "en" })).rejects.toBeInstanceOf(AccessDeniedError);
    }
  }, 60_000);

  it("écran supprimé de Xibo : texte exact ; page de l'équipe en anglais renvoie au détail technique, français tel qu'écrit", async () => {
    await prepareScreen1();
    b.mock.state.displays.delete(1);
    const [row] = await b.handle.db
      .insert(jobs)
      .values({ clientId: b.ids.A, type: "prepare_screen", status: "pending", payload: { screenId: b.ids.screen1 }, createdByRole: "admin" })
      .returning();
    await runAll();
    const failed = await job(row!.id);
    expect(failed.status).toBe("failed");
    expect(failed.error).toBe(`L'écran n'existe plus dans Xibo${NBSP}: préparation impossible.`);
    expect(failed.error).toBe(DISPLAY_GONE);
    const now = new Date(b.deps.now().getTime() + 1000);
    for (const error of spaceVariants(DISPLAY_GONE).all) {
      await setError(row!.id, error);
      const en = (await loadAdminScreen(b.ctx.admin, b.ids.screen1, now, { data, locale: "en" })).screen.latestJob!;
      expect(en.message, JSON.stringify(error)).toBe(translateAdmin("en", "admin.prepare.seeTechnical"));
      const fr = (await loadAdminScreen(b.ctx.admin, b.ids.screen1, now, { data, locale: "fr" })).screen.latestJob!;
      expect(fr.message).toBe(error);
    }
    for (const ctx of [b.ctx.a, b.ctx.b]) {
      await expect(loadAdminScreen(ctx, b.ids.screen1, now, { data })).rejects.toBeInstanceOf(AccessDeniedError);
    }
  }, 60_000);
});

describe("page de l'équipe Tevee : messages de préparation, ancien et nouveau texte (prepare-status)", () => {
  const base = (error: string, status: Job["status"] = "failed"): Job =>
    ({
      id: "tache-qa-t102a",
      clientId: "client-qa",
      type: "prepare_screen",
      status,
      payload: { screenId: "ecran-qa" },
      steps: [],
      currentStep: null,
      error,
      attempts: 1,
      resultUncertain: false,
      createdAt: new Date("2026-10-25T00:30:00Z"),
      startedAt: new Date("2026-10-25T00:30:00Z"),
      finishedAt: status === "failed" ? new Date("2026-10-25T01:30:00Z") : null,
      runAfter: null,
    }) as unknown as Job;

  it.each([
    ["PREPARATION_BLOCKED", PREPARATION_BLOCKED],
    ["SUSPEND_BLOCKED", SUSPEND_BLOCKED],
    ["DISPLAY_GONE", DISPLAY_GONE],
    ["INTERNAL_ERROR_FINAL", INTERNAL_ERROR_FINAL],
    ["INTERRUPTED_TOO_OFTEN", INTERRUPTED_TOO_OFTEN],
  ])("%s : français = texte enregistré, anglais = renvoi au détail technique, quelle que soit l'écriture", (_name, text) => {
    for (const error of spaceVariants(text).all) {
      const fr = prepareJobView(base(error), "fr");
      expect(fr.message).toBe(error);
      expect(fr.technical.error).toBe(error);
      const en = prepareJobView(base(error), "en");
      expect(en.message).toBe(translateAdmin("en", "admin.prepare.seeTechnical"));
      expect(en.title).toBe(prepareJobView(base(text), "en").title);
    }
  });
});
