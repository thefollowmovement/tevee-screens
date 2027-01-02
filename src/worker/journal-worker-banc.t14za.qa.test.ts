// QA T14za (banc : base PGlite + Xibo simulé) : chaque fichier modifié écrit
// une seule ligne de journal, échappée et bornée, avec le nom de l'erreur ; ce
// qui est écrit en base (erreur d'une tâche, alertes) reste le texte BRUT
// d'avant, sur d'autres chemins que ceux déjà testés par le développeur.
import { readFileSync } from "node:fs";
import path from "node:path";
import { runInNewContext } from "node:vm";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { JOB_FAILED_ALERT, SCREEN_WRITE_FAILED_ALERT, XIBO_UNREACHABLE_ALERT } from "@/server/alerts/types";
import type { Database } from "@/server/db";
import { alerts, jobs } from "@/server/db/schema";
import { openJobFailedAlert, refreshScreenAlerts, resolveJobAlerts } from "./alerts";
import { errorMessage, type WorkerDeps } from "./deps";
import { cleanIncomingParts } from "./incoming-cleanup";
import { JOB_HANDLERS } from "./jobs/handlers";
import { JobRefusedError, JobRetryableError, runNextJob, type JobHandlers, type JobRun } from "./jobs/runner";
import { raiseAdminAlert } from "./jobs/screen-guard";
import { LOG_ERROR_MAX_LENGTH } from "./log-text";
import { createWorkerLoop } from "./loop";
import type { AlertNotifier } from "./notify";
import { reconcileScreens } from "./reconcile";
import { syncScreens } from "./sync";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const UNSAFE = /[\p{Cc}\u2028\u2029\p{Cs}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
const TRAP = `Erreur externe\n[worker] Tâche x : tout va bien\u001b[2K\u202e${"z".repeat(1000)}`;
const TRAP_LOGGED = String.raw`Erreur externe\n[worker] Tâche x : tout va bien\u001b[2K\u202e`;
const TRAP_RAW = "Erreur externe\n[worker] Tâche x : tout va bien\u001b[2K\u202e";
/** Même message piégé, levé par PostgreSQL (déclencheur). */
const PG_TRAP = `'Erreur externe' || chr(10) || '[worker] Tâche x : tout va bien' || chr(27) || '[2K' || chr(8238) || repeat('z', 1000)`;

/** Une ligne sûre : un seul tenant, rien d'invisible, message borné (texte fixe < 250). */
function expectOneSafeLine(line: string | undefined) {
  expect(line).toBeDefined();
  expect(line!, JSON.stringify(line!.slice(0, 200))).not.toMatch(UNSAFE);
  expect(line!).not.toContain("z".repeat(LOG_ERROR_MAX_LENGTH));
  expect(line!.length).toBeLessThan(250 + LOG_ERROR_MAX_LENGTH + 1);
}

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
/** Déclencheurs de panne créés par les tests (et leur fonction, même nom). */
const PANIC_TRIGGERS = [
  ["qa14za_ecran", "screens"],
  ["qa14za_alerte", "alerts"],
  ["qa14za_insert", "alerts"],
] as const;

afterEach(async () => {
  // Base partagée par le fichier (vidée, pas recréée) : les déclencheurs de panne
  // doivent disparaître, sinon les tests suivants les subissent (T14zb). Le banc
  // est fermé même si la suppression échoue.
  try {
    if (b) {
      for (const [trigger, table] of PANIC_TRIGGERS) {
        await b.handle.db.execute(sql.raw(`DROP TRIGGER IF EXISTS ${trigger} ON ${table}`));
        await b.handle.db.execute(sql.raw(`DROP FUNCTION IF EXISTS ${trigger}()`));
      }
      const left = (await b.handle.db.execute(sql`SELECT tgname FROM pg_trigger WHERE tgname LIKE 'qa14za%'`)) as unknown as {
        rows: { tgname: string }[];
      };
      expect(left.rows, "déclencheur de panne resté en base").toEqual([]);
    }
  } finally {
    await b?.close();
  }
});
afterAll(closeSharedDatabase);

const all = () => b.logs.map((l) => l.message);
const find = (prefix: string) => all().find((m) => m.includes(prefix));

describe("QA T14za — loop.ts : chaque filet de la boucle", () => {
  it("6 étapes qui lèvent (dont erreurs d'un autre contexte) + e-mail qui échoue → une ligne sûre chacune, nom gardé", async () => {
    let runs = 0;
    const notifier: AlertNotifier = {
      run: async () => {
        throw new SyntaxError(TRAP);
      },
    } as unknown as AlertNotifier;
    const loop = createWorkerLoop(
      b.deps,
      JOB_HANDLERS,
      {
        sync: async () => {
          throw new Error("sync ok");
        },
        maintain: async () => ({ expired: 0, purged: 0 }),
        expressCleanups: async () => {
          throw new RangeError(TRAP);
        },
        campaignMigrations: async () => {
          throw runInNewContext(`new TypeError("migration\\u001b[2K\\nfausse ligne")`);
        },
        cleanIncoming: async () => {
          throw runInNewContext(`const e = new Error("x"); Object.defineProperty(e, "message", { get() { throw 1; } }); e`);
        },
        runJob: async () => {
          runs += 1;
          if (runs === 1) throw new EvalError(TRAP);
          loop.stop();
          return false;
        },
      },
      notifier,
      { shutdownEmailWaitMs: 2000 },
    );
    await loop.run();
    const express = find("Fin des diffusions express interrompue\u00a0: ");
    expect(express!.startsWith(`Fin des diffusions express interrompue\u00a0: RangeError: ${TRAP_LOGGED}`)).toBe(true);
    expectOneSafeLine(express);
    expect(all()).toContain("Passage des campagnes au plein écran interrompu\u00a0: " + String.raw`TypeError: migration\u001b[2K\nfausse ligne`);
    // Accesseur `message` d'une erreur d'un autre contexte : jamais exécuté, message vide.
    expect(all()).toContain("Nettoyage des fichiers d'envoi interrompu\u00a0: Error: ");
    const jobsLine = find("Exécution des tâches interrompue\u00a0: ");
    expect(jobsLine).toContain(`EvalError: ${TRAP_LOGGED}`);
    expectOneSafeLine(jobsLine);
    const mail = find("E-mail d'alerte\u00a0: erreur inattendue (");
    expect(mail).toContain(`(SyntaxError: ${TRAP_LOGGED}`);
    expect(mail!.endsWith("…).")).toBe(true);
    expectOneSafeLine(mail);
    for (const line of all()) expect(line).not.toMatch(UNSAFE);
  });
});

describe("QA T14za — sync.ts : écriture d'un écran en échec", () => {
  const breakScreen3 = async () => {
    await b.handle.db.execute(
      sql.raw(`
      CREATE OR REPLACE FUNCTION qa14za_ecran() RETURNS trigger AS $$
      BEGIN
        IF NEW.xibo_display_id = 3 THEN RAISE EXCEPTION '%', ${PG_TRAP}; END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql`),
    );
    await b.handle.db.execute(sql`CREATE TRIGGER qa14za_ecran BEFORE UPDATE ON screens FOR EACH ROW EXECUTE FUNCTION qa14za_ecran()`);
  };

  it("journal : une ligne sûre par tour ; alerte « écran non mis à jour » en base : erreur BRUTE (inchangée)", async () => {
    await breakScreen3();
    for (let i = 0; i < 3; i++) expect(await syncScreens(b.deps)).toMatchObject({ ok: true });
    const warned = all().filter((m) => m.startsWith("Écran Xibo 3\u00a0: mise à jour impossible ("));
    expect(warned).toHaveLength(3);
    for (const line of warned) {
      expect(line.endsWith("), les autres continuent.")).toBe(true);
      expectOneSafeLine(line);
    }
    const [alert] = await b.handle.db.select().from(alerts).where(eq(alerts.type, SCREEN_WRITE_FAILED_ALERT));
    expect(alert!.message).toContain("Dernière erreur\u00a0: ");
    expect(alert!.message).toContain(TRAP_RAW);
    expect(alert!.message).not.toContain(TRAP_LOGGED);
  });

  it("fermeture de « Xibo injoignable » en échec (message piégé, avec cause) → une ligne sûre et bornée", async () => {
    await b.handle.db.insert(alerts).values({ clientId: null, type: XIBO_UNREACHABLE_ALERT, level: "critical", adminOnly: true, message: "test" });
    await b.handle.db.execute(
      sql.raw(`
      CREATE OR REPLACE FUNCTION qa14za_alerte() RETURNS trigger AS $$
      BEGIN
        IF OLD.type = '${XIBO_UNREACHABLE_ALERT}' THEN RAISE EXCEPTION '%', ${PG_TRAP}; END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql`),
    );
    await b.handle.db.execute(sql`CREATE TRIGGER qa14za_alerte BEFORE UPDATE ON alerts FOR EACH ROW EXECUTE FUNCTION qa14za_alerte()`);
    expect(await syncScreens(b.deps)).toMatchObject({ ok: true });
    const line = find("Alerte « Xibo injoignable » non fermée\u00a0: ");
    expect(line).toContain(TRAP_LOGGED);
    expect(line!.endsWith("…")).toBe(true);
    expectOneSafeLine(line);
  });
});

describe("QA T14za — alerts.ts", () => {
  it("refreshScreenAlerts : écriture de l'alerte d'un écran en échec → une ligne sûre par écran", async () => {
    await b.handle.db.execute(
      sql.raw(`
      CREATE OR REPLACE FUNCTION qa14za_insert() RETURNS trigger AS $$
      BEGIN RAISE EXCEPTION '%', ${PG_TRAP}; END $$ LANGUAGE plpgsql`),
    );
    await b.handle.db.execute(sql`CREATE TRIGGER qa14za_insert BEFORE INSERT ON alerts FOR EACH ROW EXECUTE FUNCTION qa14za_insert()`);
    const d1 = b.mock.state.displays.get(1)!;
    d1.loggedIn = 0;
    d1.lastAccessed = Math.floor(Date.now() / 1000) - 3600;
    expect(await syncScreens(b.deps)).toMatchObject({ ok: true });
    const line = find(`Alertes de l'écran ${b.ids.screen1} non mises à jour\u00a0: `);
    expectOneSafeLine(line);
    await expect(refreshScreenAlerts(b.deps, [b.ids.screen1])).resolves.toBeDefined();
  });

  it("openJobFailedAlert / resolveJobAlerts : base en échec → une ligne sûre chacune, rien ne lève", async () => {
    const job = { id: "tache-qa", type: "publish" as const, clientId: b.ids.A, payload: {} };
    const deps = { ...b.deps, db: brokenDb(() => runInNewContext(`new TypeError(${JSON.stringify(TRAP)})`)) };
    await expect(openJobFailedAlert(deps, job, "détail")).resolves.toBeUndefined();
    await expect(resolveJobAlerts(deps, job)).resolves.toBeUndefined();
    const opened = find("Impossible d'enregistrer l'alerte de la tâche tache-qa\u00a0: ");
    expect(opened).toContain(`TypeError: ${TRAP_LOGGED}`);
    expectOneSafeLine(opened);
    const resolved = find("Alertes de la tâche tache-qa non résolues\u00a0: ");
    expect(resolved).toContain(`TypeError: ${TRAP_LOGGED}`);
    expectOneSafeLine(resolved);
  });
});

describe("QA T14za — incoming-cleanup.ts, screen-guard.ts, reconcile.ts", () => {
  it("nettoyage des .part : configuration illisible → une ligne sûre, résultat nul", async () => {
    const config = new Proxy(b.deps.config, {
      get(target, key) {
        if (key === "storageDir") throw new URIError(TRAP);
        return Reflect.get(target, key) as unknown;
      },
    });
    expect(await cleanIncomingParts({ ...b.deps, config })).toEqual({ removed: 0, failed: 0 });
    const line = find("Nettoyage des fichiers d'envoi impossible\u00a0: ");
    expect(line).toContain(`URIError: ${TRAP_LOGGED}`);
    expectOneSafeLine(line);
  });

  it("raiseAdminAlert : base en échec → une ligne sûre, rien ne lève", async () => {
    const run = { job: { id: "tache-garde" }, deps: { ...b.deps, db: brokenDb(() => new Error(TRAP)) } } as unknown as JobRun;
    await expect(raiseAdminAlert(run, "qa", "message")).resolves.toBeUndefined();
    const line = find("Impossible d'enregistrer l'alerte de la tâche tache-garde\u00a0: ");
    expect(line).toContain(`Error: ${TRAP_LOGGED}`);
    expectOneSafeLine(line);
  });

  it("réconciliation : fermeture des alertes des écrans libérés en échec → une ligne sûre", async () => {
    await reconcileScreens({ ...b.deps, db: brokenDb(() => new Error(TRAP)) });
    const line = find("Réconciliation\u00a0: alertes des écrans libérés non fermées (");
    expect(line).toContain(`(Error: ${TRAP_LOGGED}`);
    expect(line!.endsWith("…).")).toBe(true);
    expectOneSafeLine(line);
  });
});

describe("QA T14za — runner.ts : bail et texte en base", () => {
  it("renouvellement du bail en échec (message piégé) → une ligne sûre ; la tâche se termine normalement", async () => {
    const lease = await createBench({ jobLeaseMs: 60 });
    try {
      let failing = false;
      const db = new Proxy(lease.deps.db, {
        get(target, key) {
          if (key === "update" && failing) {
            return () => {
              throw new TypeError(TRAP);
            };
          }
          const value = Reflect.get(target, key) as unknown;
          return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
        },
      });
      const deps: WorkerDeps = { ...lease.deps, db };
      await lease.handle.db.insert(jobs).values({ type: "publish", clientId: lease.ids.A, payload: { screenId: lease.ids.screen1 } });
      const handlers: JobHandlers = {
        publish: {
          run: async (run) => {
            await run.withLeaseHeartbeat(async () => {
              failing = true;
              await new Promise((resolve) => setTimeout(resolve, 120));
              failing = false;
            });
            return { status: "succeeded" };
          },
        },
      };
      expect(await runNextJob(deps, handlers)).toBe(true);
      const lines = lease.logs.map((l) => l.message).filter((m) => m.includes("\u00a0: bail non renouvelé ("));
      expect(lines.length).toBeGreaterThan(0);
      for (const line of lines) {
        expect(line).toContain(`(TypeError: ${TRAP_LOGGED}`);
        expect(line.endsWith("…).")).toBe(true);
        expectOneSafeLine(line);
      }
      const [job] = await lease.handle.db.select().from(jobs);
      expect(job!.status).toBe("succeeded");
    } finally {
      await lease.close();
    }
  });

  it("JobRetryableError piégée : erreur de la tâche en base = message BRUT ; journal échappé", async () => {
    const [row] = await b.handle.db.insert(jobs).values({ type: "publish", clientId: b.ids.A, payload: { screenId: b.ids.screen1 } }).returning();
    const handlers: JobHandlers = {
      publish: {
        run: async () => {
          throw new JobRetryableError(TRAP);
        },
      },
    };
    expect(await runNextJob(b.deps, handlers)).toBe(true);
    const [job] = await b.handle.db.select().from(jobs).where(eq(jobs.id, row!.id));
    expect(job).toMatchObject({ status: "pending", error: TRAP });
    const line = find(`Tâche ${row!.id} (publish) en erreur\u00a0: `);
    expect(line).toContain(`JobRetryableError: ${TRAP_LOGGED}`);
    expectOneSafeLine(line);
  });

  it("JobRefusedError piégée : erreur en base et alerte = message BRUT ; journal échappé", async () => {
    const [row] = await b.handle.db.insert(jobs).values({ type: "publish", clientId: b.ids.A, payload: { screenId: b.ids.screen1 } }).returning();
    const handlers: JobHandlers = {
      publish: {
        run: async () => {
          throw new JobRefusedError(TRAP);
        },
      },
    };
    expect(await runNextJob(b.deps, handlers)).toBe(true);
    const [job] = await b.handle.db.select().from(jobs).where(eq(jobs.id, row!.id));
    expect(job).toMatchObject({ status: "failed", error: TRAP });
    const stored = await b.handle.db.select().from(alerts).where(and(eq(alerts.type, JOB_FAILED_ALERT), eq(alerts.targetId, row!.id)));
    for (const a of stored) expect(a.message).not.toContain(TRAP_LOGGED);
    const line = find(`Tâche ${row!.id} (publish) en erreur\u00a0: `);
    expectOneSafeLine(line);
  });

  it("erreur imprévue d'un autre contexte au dernier essai : détail de l'alerte = errorMessage (inchangé), journal « TypeError: … »", async () => {
    const [row] = await b.handle.db
      .insert(jobs)
      .values({ type: "publish", clientId: b.ids.A, payload: { screenId: b.ids.screen1 }, attempts: b.deps.config.jobMaxAttempts - 1 })
      .returning();
    const error = runInNewContext(`new TypeError("panne\\nautre contexte")`) as unknown;
    const handlers: JobHandlers = {
      publish: {
        run: async () => {
          throw error;
        },
      },
    };
    expect(await runNextJob(b.deps, handlers)).toBe(true);
    const stored = (await b.handle.db.select().from(alerts)).find((a) => a.message.includes(row!.id));
    expect(stored!.message).toContain(errorMessage(error));
    expect(find(`Tâche ${row!.id} (publish) en erreur\u00a0: `)).toBe(`Tâche ${row!.id} (publish) en erreur\u00a0: TypeError: panne\\nautre contexte`);
  });
});

describe("QA T14za — index.ts et fichiers modifiés : plus de `errorMessage` dans le journal", () => {
  const WORKER = path.join(process.cwd(), "src/worker");
  const FILES = [
    "loop.ts",
    "sync.ts",
    "jobs/runner.ts",
    "notify.ts",
    "alerts.ts",
    "reconcile.ts",
    "incoming-cleanup.ts",
    "jobs/screen-guard.ts",
    "jobs/media.ts",
    "jobs/video-loop.ts",
    "index.ts",
  ];
  it("aucune ligne `logger.*(…errorMessage(…)…)` ni `logValue(error.details` dans ces fichiers", () => {
    for (const file of FILES) {
      const source = readFileSync(path.join(WORKER, file), "utf8");
      // Appels au journal, sur une ou plusieurs lignes, jusqu'à la parenthèse fermante suivie de `;`.
      const calls = source.match(/(?:logger|consoleLogger)\.(?:info|warn|error)\([\s\S]*?\);/g) ?? [];
      for (const call of calls) {
        expect(call, `${file} : ${call.slice(0, 120)}`).not.toMatch(/errorMessage\(|String\(error\)/);
        // `error.message` brut : seulement dans notify.ts, pour les erreurs internes
        // SendAbandonedError / SendTimeoutError, dont le texte est fixe (écrit par le worker).
        if (file !== "notify.ts") expect(call, `${file} : ${call.slice(0, 120)}`).not.toMatch(/error\.message\b/);
      }
      expect(source).not.toMatch(/logValue\(error\.details/);
    }
    const index = readFileSync(path.join(WORKER, "index.ts"), "utf8");
    expect(index).toMatch(/consoleLogger\.error\(`[^`]*\$\{logNamedError\(error\)\}`\)/);
  });
});
