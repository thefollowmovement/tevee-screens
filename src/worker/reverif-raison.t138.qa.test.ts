// QA T138 — parcours de bout en bout contre le Xibo simulé et PGlite :
// l'équipe Tevee demande « Revérifier », Xibo simulé répond 500, le VRAI
// worker enregistre l'échec ; puis la raison est réécrite en base comme une
// tâche ancienne réduite au seul début « Vérification impossible : » (les
// trois écritures de l'espace, avec ou sans blancs après) et relue par le
// chargeur de la page « Écarts avec Xibo » en français et en anglais.
// Un client (A ou B), ou l'admin dans l'espace d'un client, n'y accède pas.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadDriftsPage } from "@/server/admin/drifts";
import { RECONCILE_XIBO_FAILED } from "@/server/admin/reconcile-check";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { jobs, screens } from "@/server/db/schema";
import { assignScreen } from "@/server/screens/assignment";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const NB = "\u00a0";
const NNB = "\u202f";
const GENERIC = {
  fr: `Vérification impossible pour le moment${NB}: réessayez dans quelques minutes.`,
  en: "Check failed: try again in a few minutes.",
} as const;

let b: Bench;
let data: DataAccess;

beforeEach(async () => {
  b = await createBench();
  data = createDataAccess(b.handle.db);
}, 60_000);
afterEach(async () => {
  await b?.close();
}, 60_000);
afterAll(closeSharedDatabase);

const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
async function runAll(max = 40) {
  for (let i = 0; i < max; i++) if (!(await runNextJob(b.deps, JOB_HANDLERS))) return;
}

async function failedCheck() {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, b.ids.screen1));
  const { job: prep } = await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", { data, storageDir: b.deps.config.storageDir });
  await runAll();
  expect((await job(prep.id)).status).toBe("succeeded");
  const { job: j } = await data.jobs.requestReconcile(b.ctx.admin, b.ids.screen1);
  b.mock.control({ type: "http", path: "/api/*", method: "GET", status: 500 });
  await runAll();
  const failed = await job(j.id);
  expect(failed.status).toBe("failed");
  expect(failed.error).toBe(RECONCILE_XIBO_FAILED);
  return j.id;
}

describe("QA T138 — revérification en échec, raison réduite au début, page « Écarts avec Xibo »", () => {
  it("début seul (trois écritures, blancs après) : message générique en français et en anglais, jamais le début en double", async () => {
    const id = await failedCheck();
    const now = new Date(b.deps.now().getTime() + 1000);
    const reasons = [" ", NB, NNB].flatMap((space) =>
      ["", " ", "\n", `${NB}`].map((after) => `Vérification impossible${space}:${after}`),
    );
    for (const error of reasons) {
      await b.handle.db.update(jobs).set({ error }).where(eq(jobs.id, id));
      for (const locale of ["fr", "en"] as const) {
        const page = await loadDriftsPage(b.ctx.admin, now, { data, locale });
        const group = page.groups.find((g) => g.screenId === b.ids.screen1);
        expect(group, `${locale} ${JSON.stringify(error)}`).toBeDefined();
        expect(group!.check, `${locale} ${JSON.stringify(error)}`).toMatchObject({ state: "failed", active: false, text: GENERIC[locale] });
        expect(group!.check!.text.split("Vérification impossible").length - 1).toBe(locale === "fr" ? 1 : 0);
        // Jamais « Aucun écart » quand la vérification a échoué (T14m).
        expect(page.incomplete).toBe(true);
      }
    }
  });

  it("raison avec du texte : citée une fois, début retiré ; puis raison effacée : « Xibo n'a pas répondu »", async () => {
    const id = await failedCheck();
    const now = new Date(b.deps.now().getTime() + 1000);
    await b.handle.db.update(jobs).set({ error: `Vérification impossible${NNB}: délai dépassé` }).where(eq(jobs.id, id));
    const fr = (await loadDriftsPage(b.ctx.admin, now, { data, locale: "fr" })).groups.find((g) => g.screenId === b.ids.screen1)!;
    expect(fr.check!.text).toBe(`Vérification impossible${NB}: délai dépassé`);
    const en = (await loadDriftsPage(b.ctx.admin, now, { data, locale: "en" })).groups.find((g) => g.screenId === b.ids.screen1)!;
    expect(en.check!.text).toBe(GENERIC.en);
    await b.handle.db.update(jobs).set({ error: null }).where(eq(jobs.id, id));
    const cleared = (await loadDriftsPage(b.ctx.admin, now, { data, locale: "fr" })).groups.find((g) => g.screenId === b.ids.screen1)!;
    expect(cleared.check!.text).toBe(RECONCILE_XIBO_FAILED);
  });

  it("isolation inchangée : ni un client, ni l'admin dans l'espace d'un client ne lisent la page ni ne relancent", async () => {
    const id = await failedCheck();
    await b.handle.db.update(jobs).set({ error: "Vérification impossible :" }).where(eq(jobs.id, id));
    const now = new Date(b.deps.now().getTime() + 1000);
    for (const ctx of [b.ctx.a, b.ctx.b, { ...b.ctx.admin, actingAsClientId: b.ids.A }, { ...b.ctx.admin, actingAsClientId: b.ids.B }]) {
      await expect(loadDriftsPage(ctx, now, { data, locale: "fr" })).rejects.toThrow();
      await expect(data.jobs.requestReconcile(ctx, b.ids.screen1)).rejects.toThrow();
    }
    // La tâche en échec n'a pas bougé.
    expect(await job(id)).toMatchObject({ status: "failed", error: "Vérification impossible :" });
  });
});
