// T14z : messages d'erreur venus de Xibo écrits dans le journal technique du
// worker par `runner.ts`, `sync.ts`, `reconcile.ts` et `prepare-screen.ts` (banc :
// base PGlite + Xibo simulé) : une seule ligne, échappée et bornée. Ce qui est
// écrit en base (tâche, alertes) ne change pas.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDataAccess } from "@/server/auth";
import { jobs, screens } from "@/server/db/schema";
import { assignScreen } from "@/server/screens/assignment";
import { XiboUnavailableError, XiboValidationError, type XiboClient } from "@/server/xibo";
import { JOB_HANDLERS } from "./jobs/handlers";
import { INTERNAL_ERROR_RETRY, runNextJob, type JobHandlers } from "./jobs/runner";
import { LOG_ERROR_MAX_LENGTH } from "./log-text";
import { reconcileScreens } from "./reconcile";
import { syncScreens } from "./sync";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

/** Ce qui casserait une ligne de journal : contrôles (dont le saut de ligne), séparateurs, moitiés d'emoji, bidi. */
const UNSAFE = /[\p{Cc}\u2028\u2029\p{Cs}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
/** Message piégé : saut de ligne qui imite une ligne du worker, ESC, U+202E, 1000 caractères. */
const TRAP = `Erreur externe\n[worker] Tâche x : tout va bien\u001b[2K\u202e${"z".repeat(1000)}`;
/** Début de TRAP tel qu'il doit apparaître dans le journal (échappé). */
const TRAP_LOGGED = String.raw`Erreur externe\n[worker] Tâche x : tout va bien\u001b[2K\u202e`;

function expectSafe(line: string) {
  expect(line, JSON.stringify(line.slice(0, 300))).not.toMatch(UNSAFE);
  expect(line).not.toContain("z".repeat(LOG_ERROR_MAX_LENGTH));
  // Texte fixe de la ligne (< 250) + message borné (« … » compris).
  expect(line.length).toBeLessThan(250 + LOG_ERROR_MAX_LENGTH + 1);
  expect(line).toMatch(/…/);
}

/** Client Xibo dont les méthodes choisies échouent ; les autres passent au vrai client (simulé). */
function failing(xibo: XiboClient, methods: string[] | "all", error: () => Error): XiboClient {
  return new Proxy(xibo, {
    get(target, key) {
      if (methods === "all" || methods.includes(String(key))) {
        return async () => {
          throw error();
        };
      }
      const value = Reflect.get(target, key) as unknown;
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}

let b: Bench;
beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0 });
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

const lines = (level: string) => b.logs.filter((l) => l.level === level).map((l) => l.message);
const jobRow = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;

async function runAll(maxRuns = 20) {
  for (let i = 0; i < maxRuns; i++) if (!(await runNextJob(b.deps, JOB_HANDLERS))) return;
}

async function prepare(screenId: string, clientId: string) {
  const data = createDataAccess(b.handle.db);
  const { job } = await assignScreen(b.ctx.admin, screenId, clientId, "Vitrine", { data, storageDir: b.deps.config.storageDir });
  await runAll();
  expect((await jobRow(job.id)).status).toBe("succeeded");
  return (await b.handle.db.select().from(screens).where(eq(screens.id, screenId)))[0]!;
}

describe("T14z — runner : erreur d'une tâche dans le journal", () => {
  it("message piégé → une ligne sûre et bornée, avec le nom de l'erreur ; texte écrit en base inchangé", async () => {
    const [row] = await b.handle.db
      .insert(jobs)
      .values({ type: "publish", clientId: b.ids.A, payload: { screenId: b.ids.screen1 } })
      .returning();
    const handlers: JobHandlers = {
      publish: {
        run: async () => {
          throw new TypeError(TRAP);
        },
      },
    };
    expect(await runNextJob(b.deps, handlers)).toBe(true);
    const line = lines("warn").find((m) => m.includes(" en erreur\u00a0: "));
    expect(line).toBeDefined();
    expect(line).toContain(`Tâche ${row!.id} (publish) en erreur\u00a0: TypeError: ${TRAP_LOGGED}`);
    expectSafe(line!);
    // Base : message habituel de la tâche, rien de la ligne du journal.
    expect((await jobRow(row!.id)).error).toBe(INTERNAL_ERROR_RETRY);
  });
});

describe("T14z — sync : liste des écrans illisible", () => {
  it("Xibo injoignable avec un message piégé → une ligne sûre et bornée ; résultat inchangé", async () => {
    const xibo = failing(b.xibo, ["listDisplays"], () => new XiboUnavailableError(TRAP));
    const result = await syncScreens({ ...b.deps, xibo });
    expect(result).toMatchObject({ ok: false, error: `XiboUnavailableError: ${TRAP}` });
    const line = lines("error").find((m) => m.startsWith("Synchro des écrans impossible"));
    expect(line).toContain(`nouvel essai au prochain tour. XiboUnavailableError: ${TRAP_LOGGED}`);
    expectSafe(line!);
  });
});

describe("T14z — reconcile : lecture de Xibo en échec pour un écran", () => {
  it("message piégé → une ligne sûre et bornée ; écran compté en échec", async () => {
    await prepare(b.ids.screen1, b.ids.A);
    const xibo = failing(b.xibo, "all", () => new XiboUnavailableError(TRAP));
    const result = await reconcileScreens({ ...b.deps, xibo }, { screenIds: [b.ids.screen1] });
    expect(result.failed).toBe(1);
    const line = lines("warn").find((m) => m.startsWith(`Réconciliation de l'écran ${b.ids.screen1} impossible`));
    expect(line).toContain(`nouvel essai à la prochaine vérification. XiboUnavailableError: ${TRAP_LOGGED}`);
    expectSafe(line!);
  });
});

describe("T14z — prepare-screen : renommage refusé par Xibo", () => {
  it("message piégé → une ligne sûre et bornée ; préparation réussie", async () => {
    const s = await prepare(b.ids.screen1, b.ids.A);
    // Groupe renommé à la main dans Xibo : la préparation suivante veut lui rendre son nom.
    b.mock.state.displayGroups.get(s.xiboDisplayGroupId!)!.displayGroup = "Renommé";
    b.deps = { ...b.deps, xibo: failing(b.xibo, ["editDisplayGroup"], () => new XiboValidationError(TRAP)) };
    await prepare(b.ids.screen1, b.ids.A);
    const line = lines("warn").find((m) => m.includes("non renommé"));
    expect(line).toContain(`groupe d'écrans n° ${s.xiboDisplayGroupId} non renommé (XiboValidationError: ${TRAP_LOGGED}`);
    expect(line).toMatch(/…\), on continue\.$/);
    expectSafe(line!);
  });
});
