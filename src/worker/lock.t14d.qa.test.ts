// T14d — tests QA (tour 1) : un seul worker par base PostgreSQL.
// - Toujours : vraie connexion `postgres` vers une base injoignable (aucun
//   serveur requis), adresse invalide, et le worker réel (`tsx
//   src/worker/index.ts`) lancé sur une base injoignable puis sur PGlite.
//   Le worker est lancé par `node --import tsx` (un seul processus) et non par
//   l'exécutable `tsx` : celui-ci est un processus parent qui relaie les
//   signaux et tue l'enfant (SIGKILL, code 143) s'il n'a pas confirmé la
//   réception du signal en 30 ms (machine chargée) — voir le rapport QA T14d.
// - Avec TEST_POSTGRES_URL seulement (jamais forcé) : deux workers réels sur
//   la même base, connexion du verrou coupée pendant la vie du worker, verrou
//   limité à la base.
//   Exemple : TEST_POSTGRES_URL=postgres://… npx vitest run src/worker/lock.t14d.qa.test.ts
//
// Avec TEST_POSTGRES_URL (T14u) : lock.t14d.test.ts, lock.t14d.qa.test.ts et
// arret-processus.t14d.qa2.test.ts prennent tous le MÊME verrou consultatif
// (WORKER_LOCK_KEY) sur la base visée. Lancés en parallèle sur la même base,
// l'un peut trouver le verrou tenu par un autre fichier et échouer sans
// raison. Les lancer en série (`npx vitest run --no-file-parallelism
// src/worker/lock.t14d.test.ts src/worker/lock.t14d.qa.test.ts
// src/worker/arret-processus.t14d.qa2.test.ts`) ou chacun sur sa propre base.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockXibo, type MockXibo } from "../../mock-xibo/server";
import { acquireWorkerLock, LOCK_REFUSED_MESSAGE, openPostgresLockConnection, WORKER_LOCK_KEY } from "./lock";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const DB_USER = "tevee_qa_user";
const DB_PASSWORD = "Pg-Secret-QA-4242";
const LOST_MESSAGE = "Connexion du verrou « un seul worker » perdue";

/** Le texte ne contient ni le mot de passe, ni l'utilisateur, ni l'adresse complète de la base. */
function expectNoCredentials(text: string, url: string) {
  const u = new URL(url);
  expect(text).not.toContain(decodeURIComponent(u.password));
  expect(text).not.toContain(decodeURIComponent(u.username));
  expect(text).not.toContain(url);
  expect(text).not.toContain(`${u.hostname}:${u.port || "5432"}`);
}

interface Worker {
  proc: ChildProcess;
  output: () => string;
  waitFor(pattern: RegExp, ms?: number): Promise<void>;
  exit: Promise<number | null>;
}

function startWorker(env: Record<string, string>): Worker {
  let out = "";
  const proc = spawn(process.execPath, ["--conditions=react-server", "--import", "tsx", "src/worker/index.ts"], {
    cwd: ROOT,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      NODE_ENV: "development",
      ALERT_SMTP_URL: "",
      ALERT_EMAIL_TO: "",
      ALERT_EMAIL_FROM: "",
      WORKER_SYNC_INTERVAL_MS: "60000",
      WORKER_JOB_POLL_MS: "200",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  proc.stdout!.on("data", (d: Buffer) => (out += d.toString()));
  proc.stderr!.on("data", (d: Buffer) => (out += d.toString()));
  const exit = new Promise<number | null>((resolve) => proc.on("exit", (code) => resolve(code)));
  return {
    proc,
    output: () => out,
    exit,
    async waitFor(pattern, ms = 60_000) {
      const deadline = Date.now() + ms;
      while (!pattern.test(out)) {
        if (proc.exitCode !== null) throw new Error(`worker arrêté (code ${proc.exitCode}) avant ${pattern} :\n${out}`);
        if (Date.now() > deadline) throw new Error(`délai dépassé en attendant ${pattern} :\n${out}`);
        await new Promise((r) => setTimeout(r, 50));
      }
    },
  };
}

async function exitWithin(w: Worker, ms: number): Promise<number | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((r) => (timer = setTimeout(() => r("timeout"), ms)));
  const result = await Promise.race([w.exit, timeout]);
  clearTimeout(timer);
  if (result === "timeout") {
    w.proc.kill("SIGKILL");
    throw new Error(`le worker ne s'est pas arrêté en ${ms} ms :\n${w.output()}`);
  }
  return result;
}

const unreachableUrl = `postgres://${DB_USER}:${DB_PASSWORD}@127.0.0.1:1/tevee_prod`;

describe("QA T14d — verrou : erreurs de connexion (sans serveur PostgreSQL)", () => {
  it("base injoignable (vraie connexion postgres) : refus clair, code seul, onLost jamais appelé", async () => {
    let lost = 0;
    const result = await acquireWorkerLock(() => openPostgresLockConnection(unreachableUrl, () => lost++));
    expect(result).toEqual({
      ok: false,
      message:
        "Impossible de vérifier qu'aucun autre worker ne tourne sur cette base (connexion à la base impossible, code ECONNREFUSED)\u00a0: arrêt.",
    });
    if (!result.ok) expectNoCredentials(result.message, unreachableUrl);
    await new Promise((r) => setTimeout(r, 200));
    // Sinon index.ts écrirait en plus « connexion du verrou perdue » au démarrage.
    expect(lost).toBe(0);
  });

  it("adresse de base invalide ou hôte inconnu : refus sans citer l'adresse ni le mot de passe", async () => {
    for (const url of [
      `postgres://${DB_USER}:${DB_PASSWORD}@[::1/tevee`,
      `postgres://${DB_USER}:${DB_PASSWORD}@hote-inexistant.invalid:5432/tevee`,
    ]) {
      let lost = 0;
      const result = await acquireWorkerLock(() => openPostgresLockConnection(url, () => lost++));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.message).toMatch(/^Impossible de vérifier qu'aucun autre worker ne tourne sur cette base/);
        expect(result.message).not.toContain(DB_PASSWORD);
        expect(result.message).not.toContain(DB_USER);
        expect(result.message).not.toContain("hote-inexistant");
      }
      expect(lost).toBe(0);
    }
  });
});

describe("QA T14d — worker réel (tsx src/worker/index.ts)", () => {
  let mock: MockXibo;
  let storage: string;
  beforeAll(async () => {
    mock = await startMockXibo({ port: 0 });
    storage = mkdtempSync(path.join(os.tmpdir(), "tevee-qa-t14d-"));
  });
  afterAll(async () => {
    await mock?.stop();
    rmSync(storage, { recursive: true, force: true });
  });
  const xiboEnv = () => ({
    XIBO_URL: mock.url,
    XIBO_CLIENT_ID: "exemple",
    XIBO_CLIENT_SECRET: "secret-factice-01",
    STORAGE_DIR: storage,
  });

  it(
    "DATABASE_URL injoignable (avec mot de passe) : code 1, message clair, ni mot de passe ni adresse, rien de lancé",
    async () => {
      const w = startWorker({ ...xiboEnv(), DATABASE_URL: unreachableUrl });
      const code = await exitWithin(w, 90_000);
      const out = w.output();
      expect(code).toBe(1);
      expect(out).toContain("Impossible de vérifier qu'aucun autre worker ne tourne sur cette base");
      expect(out).toContain("ECONNREFUSED");
      expectNoCredentials(out, unreachableUrl);
      expect(out).not.toContain("Démarrage");
      expect(out).not.toContain(LOST_MESSAGE);
      expect(out).not.toContain("n'a pas pu démarrer");
    },
    120_000,
  );

  it(
    "PGlite : pas de verrou ; SIGTERM → arrêt propre, code 0",
    async () => {
      const dir = mkdtempSync(path.join(os.tmpdir(), "tevee-qa-t14d-pglite-"));
      try {
        const w = startWorker({ ...xiboEnv(), DATABASE_URL: `pglite:${dir}` });
        await w.waitFor(/Démarrage/, 90_000);
        expect(w.output()).toContain("Base PGlite");
        expect(w.output()).not.toMatch(/Verrou « un seul worker »/);
        w.proc.kill("SIGTERM");
        expect(await exitWithin(w, 30_000), w.output()).toBe(0);
        expect(w.output()).toContain("Arrêt propre du worker.");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    150_000,
  );
});

// --- Vrai PostgreSQL (facultatif) ---
const realUrl = process.env.TEST_POSTGRES_URL;
describe.skipIf(!realUrl)("QA T14d — vrai PostgreSQL (TEST_POSTGRES_URL)", () => {
  let mock: MockXibo;
  let storage: string;
  beforeAll(async () => {
    mock = await startMockXibo({ port: 0 });
    storage = mkdtempSync(path.join(os.tmpdir(), "tevee-qa-t14d-pg-"));
  });
  afterAll(async () => {
    await mock?.stop();
    rmSync(storage, { recursive: true, force: true });
  });
  const env = () => ({
    XIBO_URL: mock.url,
    XIBO_CLIENT_ID: "exemple",
    XIBO_CLIENT_SECRET: "secret-factice-01",
    STORAGE_DIR: storage,
    DATABASE_URL: realUrl!,
  });

  async function heldLocks(): Promise<number> {
    const admin = await openPostgresLockConnection(realUrl!);
    try {
      const rows = await admin.query(
        "select count(*)::int as n from pg_locks where locktype = 'advisory' and objid = $1 and granted",
        [WORKER_LOCK_KEY],
      );
      return rows[0]!.n as number;
    } finally {
      await admin.close();
    }
  }

  it("le verrou est rattaché à la base courante (une autre base du même serveur n'est pas bloquée)", async () => {
    const first = await acquireWorkerLock(() => openPostgresLockConnection(realUrl!));
    expect(first.ok).toBe(true);
    const admin = await openPostgresLockConnection(realUrl!);
    try {
      const rows = await admin.query(
        "select l.database = (select oid from pg_database where datname = current_database()) as same from pg_locks l where l.locktype = 'advisory' and l.objid = $1",
        [WORKER_LOCK_KEY],
      );
      expect(rows).toEqual([{ same: true }]);
    } finally {
      await admin.close();
      if (first.ok) await first.lock.release();
    }
  });

  it(
    "deux workers réels : le 2e s'arrête (code 1, message, rien de lancé) ; connexion du verrou coupée → le 1er s'arrête proprement (code 1) ; un 3e démarre puis relâche le verrou sur SIGTERM",
    async () => {
      const w1 = startWorker(env());
      await w1.waitFor(/Verrou « un seul worker » pris/);
      await w1.waitFor(/Démarrage/);
      expect(await heldLocks()).toBe(1);

      const w2 = startWorker(env());
      expect(await exitWithin(w2, 60_000)).toBe(1);
      expect(w2.output()).toContain(LOCK_REFUSED_MESSAGE);
      expect(w2.output()).not.toContain("Démarrage");
      expect(w2.output()).not.toContain("Verrou « un seul worker » pris");
      expectNoCredentials(w2.output(), realUrl!);

      // Connexion du verrou du 1er coupée par la base (redémarrage, réseau).
      const admin = await openPostgresLockConnection(realUrl!);
      await admin.query(
        "select pg_terminate_backend(pid) from pg_locks where locktype = 'advisory' and objid = $1",
        [WORKER_LOCK_KEY],
      );
      await admin.close();
      expect(await exitWithin(w1, 60_000)).toBe(1);
      expect(w1.output()).toContain(LOST_MESSAGE);
      expect(w1.output()).toContain("Arrêt propre du worker.");
      expectNoCredentials(w1.output(), realUrl!);

      const w3 = startWorker(env());
      await w3.waitFor(/Démarrage/);
      expect(await heldLocks()).toBe(1);
      w3.proc.kill("SIGTERM");
      expect(await exitWithin(w3, 30_000), w3.output()).toBe(0);
      expect(w3.output()).toContain("Arrêt propre du worker.");
      expect(w3.output()).not.toContain(LOST_MESSAGE); // fermeture volontaire : pas « perdue »
      expect(await heldLocks()).toBe(0);
    },
    300_000,
  );

  it(
    "erreur au démarrage APRES la prise du verrou (Xibo non configuré) : code 1, le processus se termine et le verrou est relâché",
    async () => {
      const w = startWorker({ ...env(), XIBO_URL: "", XIBO_CLIENT_ID: "", XIBO_CLIENT_SECRET: "" });
      expect(await exitWithin(w, 60_000), w.output()).toBe(1);
      expect(w.output()).toContain("Verrou « un seul worker » pris");
      expect(w.output()).not.toContain("Démarrage");
      expectNoCredentials(w.output(), realUrl!);
      expect(await heldLocks()).toBe(0);
    },
    120_000,
  );

  it(
    "mauvais mot de passe : code 1, code d'erreur seul (28P01), mot de passe absent",
    async () => {
      const u = new URL(realUrl!);
      u.password = "Mauvais-Mot-De-Passe-QA";
      const bad = u.toString();
      const w = startWorker({ ...env(), DATABASE_URL: bad });
      expect(await exitWithin(w, 60_000)).toBe(1);
      expect(w.output()).toContain("code 28P01");
      expect(w.output()).not.toContain("Mauvais-Mot-De-Passe-QA");
      expectNoCredentials(w.output(), bad);
      expect(w.output()).not.toContain("Démarrage");
    },
    120_000,
  );
});
