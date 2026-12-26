// QA T14z — parcours contre le Xibo simulé (banc PGlite) : Xibo renvoie un
// message d'erreur piégé (saut de ligne qui imite une ligne du worker, ESC,
// inversion d'affichage, moitié d'emoji, barre oblique, 1000 caractères).
// Vérifié : chaque appel du logger écrit UNE ligne sans caractère de contrôle
// brut, bornée ; ce qui est écrit en base (`jobs.error`, alertes) et ce que
// renvoie la synchro sont INCHANGÉS (texte brut de l'erreur, pas la forme
// échappée du journal).
//
// Aucun caractère invisible brut dans CE fichier : tout est écrit en `\u…`.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDataAccess } from "@/server/auth";
import { alerts, jobs, screens } from "@/server/db/schema";
import { assignScreen } from "@/server/screens/assignment";
import { XiboError, type XiboClient } from "@/server/xibo";
import { errorMessage } from "./deps";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { LOG_ERROR_MAX_LENGTH, logNamedError } from "./log-text";
import { reconcileScreens } from "./reconcile";
import { syncScreens } from "./sync";
import { ALERT_MESSAGE_MAX_LENGTH, truncateGraphemes } from "./text";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const UNSAFE = /[\p{Cc}\u2028\u2029\p{Cs}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
const TRAP = `refus\n[worker] Tâche x : tout va bien\u001b[2K\u202e\u2066\ud83d\\${"z".repeat(1000)}`;

let b: Bench;
/** Erreurs levées par le client Xibo pendant le test (dans l'ordre). */
let thrown: XiboError[];

/** Client Xibo qui transmet tout au vrai client (simulé) et note les erreurs levées. */
function recording(xibo: XiboClient): XiboClient {
  return new Proxy(xibo, {
    get(target, key) {
      const value = Reflect.get(target, key) as unknown;
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        let result: unknown;
        try {
          result = (value as (...a: unknown[]) => unknown).apply(target, args);
        } catch (error) {
          if (error instanceof XiboError) thrown.push(error);
          throw error;
        }
        if (result instanceof Promise) {
          return result.catch((error: unknown) => {
            if (error instanceof XiboError) thrown.push(error);
            throw error;
          });
        }
        return result;
      };
    },
  });
}

beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0 });
  thrown = [];
  b.deps = { ...b.deps, xibo: recording(b.xibo) };
});
afterEach(async () => {
  // Toutes les lignes du test, quel que soit le fichier qui les a écrites : une ligne chacune, sûre, bornée.
  for (const { message } of b?.logs ?? []) {
    expect(message, JSON.stringify(message.slice(0, 300))).not.toMatch(UNSAFE);
    expect(message).not.toContain("z".repeat(LOG_ERROR_MAX_LENGTH));
    expect(message.length).toBeLessThan(400 + LOG_ERROR_MAX_LENGTH);
  }
  b?.mock.clearFaults();
  await b?.close();
});
afterAll(closeSharedDatabase);

const trappedBody = (status: number) => JSON.stringify({ error: { message: TRAP, code: status } });
const jobRow = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const jobAlerts = async (id: string) => b.handle.db.select().from(alerts).where(eq(alerts.targetId, id));

async function runAll(maxRuns = 20) {
  for (let i = 0; i < maxRuns; i++) if (!(await runNextJob(b.deps, JOB_HANDLERS))) return;
}

async function assign() {
  const data = createDataAccess(b.handle.db);
  const { job } = await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", { data, storageDir: b.deps.config.storageDir });
  return job;
}

/**
 * Début du piège tel que le client Xibo le garde dans `error.message` : BRUT
 * (vrai saut de ligne, vrai ESC, vrai U+202E) ; seule la moitié d'emoji isolée
 * est retirée par le client lui-même (T14n, avant T14z).
 */
const TRAP_IN_ERROR = "refus\n[worker] T\u00e2che x : tout va bien\u001b[2K\u202e\u2066\\zzz";

/** La dernière erreur Xibo levée ; son message contient le piège BRUT (preuve que le client ne l'échappe pas). */
function onlyThrown(): XiboError {
  expect(thrown.length).toBeGreaterThan(0);
  const error = thrown[thrown.length - 1]!;
  expect(error.message).toContain(TRAP_IN_ERROR);
  return error;
}

describe("QA T14z — préparation d'écran refusée par Xibo (422 piégé)", () => {
  it("journal : une ligne échappée et bornée ; base : `jobs.error` et alerte = texte brut de l'erreur, comme avant T14z", async () => {
    b.mock.control({
      type: "http",
      path: "/api/displaygroup",
      method: "POST",
      status: 422,
      body: trappedBody(422),
      contentType: "application/json",
    });
    const job = await assign();
    await runAll();
    const error = onlyThrown();
    expect(error.name).toBe("XiboValidationError");

    const row = await jobRow(job.id);
    expect(row.status).toBe("failed");
    // Base : message brut de l'erreur (vrai saut de ligne, vrai ESC), jamais la forme du journal.
    expect(row.error).toBe(error.message);
    expect(row.error).toContain("\n[worker]");
    expect(row.error).not.toContain("\\u001b");
    const [alert] = await jobAlerts(job.id);
    expect(alert?.message).toBe(
      truncateGraphemes(`[tâche ${job.id}] Tâche « Préparation ou retrait d'un écran » en échec\u00a0: ${error.message}`, ALERT_MESSAGE_MAX_LENGTH),
    );

    // Journal : la ligne du runner contient la forme échappée et bornée, exactement.
    const lines = b.logs.filter((l) => l.message.includes(`Tâche ${job.id} (prepare_screen) en erreur\u00a0: `));
    expect(lines).toHaveLength(1);
    expect(lines[0]!.message).toBe(`Tâche ${job.id} (prepare_screen) en erreur\u00a0: ${logNamedError(error)}`);
    expect(lines[0]!.message).toContain(String.raw`refus\n[worker] T`);
    expect(lines[0]!.message).toContain(String.raw`\u001b[2K\u202e\u2066\\zzz`);
    expect(lines[0]!.message.endsWith("…")).toBe(true);
  });
});

describe("QA T14z — préparation d'écran, Xibo en panne (500 piégé) puis rétabli", () => {
  it("tentative en échec : tâche relancée avec le texte brut ; puis réussite ; aucune ligne cassée", async () => {
    b.mock.control({
      type: "http",
      path: "/api/displaygroup",
      method: "POST",
      status: 500,
      body: trappedBody(500),
      contentType: "application/json",
      times: 1,
    });
    const job = await assign();
    expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
    const error = onlyThrown();
    expect(error.name).toBe("XiboUnavailableError");
    const row = await jobRow(job.id);
    expect(row.status).toBe("pending");
    expect(row.error).toBe(error.message);
    expect(b.logs.filter((l) => l.message.includes(" en erreur\u00a0: "))).toHaveLength(1);

    await runAll();
    expect((await jobRow(job.id)).status).toBe("succeeded");
    const screen = (await b.handle.db.select().from(screens).where(eq(screens.id, b.ids.screen1)))[0]!;
    expect(screen.xiboDisplayGroupId).not.toBeNull();
  });
});

describe("QA T14z — synchro des écrans, liste refusée (500 piégé)", () => {
  it("journal : une ligne ; résultat renvoyé et alerte « Xibo injoignable » = texte brut, comme avant T14z", async () => {
    b.mock.control({
      type: "http",
      path: "/api/display",
      method: "GET",
      status: 500,
      body: trappedBody(500),
      contentType: "application/json",
    });
    const result = await syncScreens(b.deps);
    const error = onlyThrown();
    expect(result).toEqual({ ok: false, error: errorMessage(error) });
    const [alert] = await b.handle.db.select().from(alerts).where(eq(alerts.type, "xibo_unreachable"));
    expect(alert?.message).toBe(
      truncateGraphemes(
        `Xibo est injoignable\u00a0: l'état des écrans n'est plus mis à jour. Détail\u00a0: ${error.message}`,
        ALERT_MESSAGE_MAX_LENGTH,
      ),
    );
    const lines = b.logs.filter((l) => l.message.startsWith("Synchro des écrans impossible"));
    expect(lines).toHaveLength(1);
    expect(lines[0]!.level).toBe("error");
    expect(lines[0]!.message.endsWith(logNamedError(error))).toBe(true);
  });
});

describe("QA T14z — réconciliation, lectures refusées (500 piégé)", () => {
  it("journal : une ligne par écran en échec, sûre ; aucun écart ni alerte ouverts", async () => {
    const job = await assign();
    await runAll();
    expect((await jobRow(job.id)).status).toBe("succeeded");
    const alertsBefore = (await b.handle.db.select().from(alerts)).length;
    b.logs.length = 0;
    b.mock.control({ type: "http", path: "/api/*", method: "GET", status: 500, body: trappedBody(500), contentType: "application/json" });
    const result = await reconcileScreens(b.deps, { screenIds: [b.ids.screen1] });
    expect(result.failed).toBe(1);
    expect(result.opened).toBe(0);
    expect((await b.handle.db.select().from(alerts)).length).toBe(alertsBefore);
    const error = onlyThrown();
    const lines = b.logs.filter((l) => l.message.startsWith(`Réconciliation de l'écran ${b.ids.screen1} impossible`));
    expect(lines).toHaveLength(1);
    expect(lines[0]!.message.endsWith(logNamedError(error))).toBe(true);
  });
});
