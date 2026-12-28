// T14za : fin de l'unification du journal technique du worker (banc : base
// PGlite + Xibo simulé). Les lignes qui citaient `errorMessage(error)` brut
// (filets de la boucle, synchro, alertes, réconciliation, ménage des versions
// longues, e-mail d'alerte) passent par `log-text.ts` : une seule ligne,
// échappée, bornée, avec le nom de l'erreur. Ce qui est écrit en base (alertes,
// erreur d'une tâche) ne change pas.
import { runInNewContext } from "node:vm";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { readAlertEmailConfig } from "@/server/alerts/email-config";
import { XIBO_UNREACHABLE_ALERT } from "@/server/alerts/types";
import type { Database } from "@/server/db";
import { alerts, jobs } from "@/server/db/schema";
import { XiboUnavailableError, type XiboClient, type XiboDisplay } from "@/server/xibo";
import { maintainScreenshotJobs } from "./alerts";
import type { Logger } from "./deps";
import { JOB_HANDLERS } from "./jobs/handlers";
import { INTERNAL_ERROR_FINAL, runNextJob, type JobHandlers, type JobRun } from "./jobs/runner";
import { cleanUnusedVideoLoops } from "./jobs/video-loop";
import { LOG_ERROR_MAX_LENGTH } from "./log-text";
import { createWorkerLoop } from "./loop";
import { createAlertNotifier } from "./notify";
import { reconcileScreens } from "./reconcile";
import { syncScreens } from "./sync";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

/** Ce qui casserait une ligne de journal : contrôles (dont le saut de ligne), séparateurs, moitiés d'emoji, bidi. */
const UNSAFE = /[\p{Cc}\u2028\u2029\p{Cs}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
/** Message piégé : saut de ligne qui imite une ligne du worker, ESC, U+202E, 1000 caractères. */
const TRAP = `Erreur externe\n[worker] Tâche x : tout va bien\u001b[2K\u202e${"z".repeat(1000)}`;
/** Début de TRAP tel qu'il doit apparaître dans le journal (échappé). */
const TRAP_LOGGED = String.raw`Erreur externe\n[worker] Tâche x : tout va bien\u001b[2K\u202e`;
/** Début de TRAP tel qu'il est écrit en base (brut, comme avant). */
const TRAP_RAW = "Erreur externe\n[worker] Tâche x : tout va bien\u001b[2K\u202e";

function expectSafe(line: string) {
  expect(line, JSON.stringify(line.slice(0, 300))).not.toMatch(UNSAFE);
  expect(line).not.toContain("z".repeat(LOG_ERROR_MAX_LENGTH));
  // Texte fixe de la ligne (< 250) + message borné (« … » compris).
  expect(line.length).toBeLessThan(250 + LOG_ERROR_MAX_LENGTH + 1);
  expect(line).toMatch(/…/);
}

/** Base dont tout accès lève `error()` (erreur de base imprévue). */
function brokenDb(error: () => unknown): Database {
  return new Proxy({} as Database, {
    get() {
      throw error();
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

describe("T14za — boucle du worker : filets de sécurité", () => {
  it("synchro et entretien qui lèvent un message piégé → une ligne sûre et bornée chacun, nom gardé", async () => {
    const loop = createWorkerLoop(b.deps, JOB_HANDLERS, {
      sync: async () => {
        throw new TypeError(TRAP);
      },
      maintain: async () => {
        throw runInNewContext(`new RangeError("autre contexte\\nJS")`);
      },
      runJob: async () => {
        loop.stop();
        return false;
      },
    });
    await loop.run();
    const sync = lines("error").find((m) => m.startsWith("Synchro des écrans interrompue\u00a0: "));
    expect(sync!.startsWith(`Synchro des écrans interrompue\u00a0: TypeError: ${TRAP_LOGGED}zzz`)).toBe(true);
    expect(sync!.endsWith("z…")).toBe(true);
    expectSafe(sync!);
    // Erreur d'un autre contexte JavaScript : nom et message, plus « {} ».
    expect(lines("error")).toContain("Entretien des tâches interrompu\u00a0: RangeError: autre contexte\\nJS");
  });
});

describe("T14za — synchro des écrans", () => {
  it("valeurs illisibles d'un écran (piégées) → une ligne sûre et bornée ; état inconnu, synchro réussie", async () => {
    const piege = {
      valueOf() {
        throw new TypeError(TRAP);
      },
    };
    const xibo = new Proxy(b.xibo, {
      get(target, key) {
        if (key === "listDisplays") {
          return async () => (await target.listDisplays()).map((d: XiboDisplay) => ({ ...d, loggedIn: piege }));
        }
        const value = Reflect.get(target, key) as unknown;
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    }) as XiboClient;
    const result = await syncScreens({ ...b.deps, xibo });
    expect(result.ok).toBe(true);
    const warned = lines("warn").filter((m) => m.includes(": valeurs illisibles ("));
    expect(warned.length).toBeGreaterThan(0);
    for (const line of warned) {
      expect(line).toMatch(/^Écran Xibo \d+\u00a0: valeurs illisibles \(TypeError: /);
      expect(line).toContain(TRAP_LOGGED);
      expect(line.endsWith("…), état inconnu.")).toBe(true);
      expectSafe(line);
    }
  });

  it("Xibo injoignable : ligne du journal échappée, MAIS message de l'alerte en base inchangé (brut)", async () => {
    const xibo = new Proxy(b.xibo, {
      get(target, key) {
        if (key === "listDisplays") {
          return async () => {
            throw new XiboUnavailableError(TRAP);
          };
        }
        return Reflect.get(target, key) as unknown;
      },
    }) as XiboClient;
    const result = await syncScreens({ ...b.deps, xibo });
    expect(result).toMatchObject({ ok: false, error: `XiboUnavailableError: ${TRAP}` });
    const [alert] = await b.handle.db.select().from(alerts).where(eq(alerts.type, XIBO_UNREACHABLE_ALERT));
    // Base : texte habituel, message de l'erreur brut (saut de ligne, ESC compris).
    expect(alert!.message.startsWith(`Xibo est injoignable\u00a0: l'état des écrans n'est plus mis à jour. Détail\u00a0: ${TRAP_RAW}zzz`)).toBe(true);
    expect(alert!.message).not.toContain("\\n");
  });
});

describe("T14za — runner : erreur imprévue au dernier essai", () => {
  it("détail de l'alerte en base inchangé (errorMessage brut) ; journal échappé", async () => {
    const [row] = await b.handle.db
      .insert(jobs)
      .values({ type: "publish", clientId: b.ids.A, payload: { screenId: b.ids.screen1 }, attempts: b.deps.config.jobMaxAttempts - 1 })
      .returning();
    const handlers: JobHandlers = {
      publish: {
        run: async () => {
          throw new TypeError(TRAP);
        },
      },
    };
    expect(await runNextJob(b.deps, handlers)).toBe(true);
    const [job] = await b.handle.db.select().from(jobs).where(eq(jobs.id, row!.id));
    expect(job).toMatchObject({ status: "failed", error: INTERNAL_ERROR_FINAL });
    const stored = (await b.handle.db.select().from(alerts)).find((a) => a.message.includes(row!.id));
    expect(stored).toBeDefined();
    expect(stored!.message).toContain(`TypeError: ${TRAP_RAW}zzz`);
    const line = lines("warn").find((m) => m.startsWith(`Tâche ${row!.id} (publish) en erreur\u00a0: `));
    expect(line).toContain(`TypeError: ${TRAP_LOGGED}`);
    expectSafe(line!);
  });
});

describe("T14za — alertes : entretien des tâches de capture", () => {
  it("base en échec (message piégé) → une ligne sûre et bornée, rien ne lève", async () => {
    const result = await maintainScreenshotJobs({ ...b.deps, db: brokenDb(() => new Error(TRAP)) });
    expect(result).toEqual({ expired: 0, purged: 0 });
    const line = lines("error").find((m) => m.startsWith("Entretien des tâches de capture impossible\u00a0: "));
    expect(line).toContain(`impossible\u00a0: Error: ${TRAP_LOGGED}`);
    expectSafe(line!);
  });
});

describe("T14za — réconciliation : lecture des écrans en échec", () => {
  it("base en échec (message piégé) → une ligne sûre et bornée ; lecture notée en échec", async () => {
    const result = await reconcileScreens({ ...b.deps, db: brokenDb(() => new Error(TRAP)) });
    expect(result.readFailed).toBe(true);
    const line = lines("error").find((m) => m.startsWith("Réconciliation impossible\u00a0: lecture des écrans en échec ("));
    expect(line).toContain(`(Error: ${TRAP_LOGGED}`);
    expect(line!.endsWith("…).")).toBe(true);
    expectSafe(line!);
  });
});

describe("T14za — ménage des versions longues", () => {
  it("base en échec (message piégé) → une ligne sûre et bornée ; ne fait pas échouer la publication", async () => {
    const run = {
      deps: { ...b.deps, db: brokenDb(() => new Error(TRAP)) },
      job: { id: "t", clientId: b.ids.A, attempts: 0 },
    } as unknown as JobRun;
    await expect(cleanUnusedVideoLoops(run, b.xibo, b.ids.A, { screenId: b.ids.screen1, list: [] })).resolves.toBeUndefined();
    const line = lines("warn").find((m) => m.startsWith(`Ménage des versions longues du client ${b.ids.A} impossible (`));
    expect(line).toContain(`(Error: ${TRAP_LOGGED}`);
    expect(line!.endsWith("…)\u00a0; nouvel essai à la prochaine mise à jour des écrans du client.")).toBe(true);
    expectSafe(line!);
  });
});

describe("T14za — e-mail d'alerte : erreur d'un autre contexte ou piégée", () => {
  const ENV = {
    ALERT_SMTP_URL: "smtps://alertes%40example.com:mot-de-passe-factice@smtp.example.com:465",
    ALERT_EMAIL_TO: "equipe@example.com",
    ALERT_EMAIL_FROM: "tevee-screens@example.com",
  };

  async function loggedLine(error: unknown): Promise<string> {
    const errors: string[] = [];
    const logger: Logger = { info: () => undefined, warn: () => undefined, error: (m) => errors.push(m) };
    const db = brokenDb(() => error);
    const notifier = createAlertNotifier({ config: readAlertEmailConfig(ENV), mailer: { send: async () => undefined } });
    await notifier.run({ db, logger, now: () => new Date("2026-12-09T09:00:00Z") });
    expect(errors).toHaveLength(1);
    return errors[0]!;
  }

  it("erreur d'un autre contexte JavaScript → « TypeError: … », lu sans exécuter d'accesseur", async () => {
    expect(await loggedLine(runInNewContext(`new TypeError("connexion refusée")`))).toBe(
      "E-mail d'alerte\u00a0: lecture des alertes impossible (TypeError: connexion refusée).",
    );
  });

  it("erreur dont le message est un accesseur qui lève → texte de repli, rien ne lève", async () => {
    const error = new Error("x");
    Object.defineProperty(error, "message", {
      get: () => {
        throw new Error("piège");
      },
    });
    expect(await loggedLine(error)).toBe("E-mail d'alerte\u00a0: lecture des alertes impossible ((erreur illisible)).");
  });
});
