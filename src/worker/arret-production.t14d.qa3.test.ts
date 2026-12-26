// T14d — tests QA (tour 3) : le vrai processus worker lancé avec la commande
// « en service » du README et NODE_ENV=production (les tests du tour 2 forcent
// NODE_ENV=development). Vérifie que les règles de démarrage de T14c
// (DATABASE_URL obligatoire, base en mémoire refusée, secret Xibo ≥ 16
// caractères) laissent bien démarrer un worker correctement configuré, et que
// l'arrêt propre de T14d marche en production. Base PGlite dans un dossier
// temporaire, Xibo simulé, aucun e-mail.
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockXibo, type MockXibo } from "../../mock-xibo/server";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function readmeServiceCommand(): string[] {
  const readme = readFileSync(path.join(ROOT, "README.md"), "utf8");
  const match = /En service[^\n]*?`(node [^`]*src\/worker\/index\.ts)`/.exec(readme);
  expect(match, "commande « en service » introuvable dans le README").not.toBeNull();
  const parts = match![1]!.split(/\s+/);
  expect(parts[0]).toBe("node");
  expect(readme).toMatch(/En service[^\n]*NODE_ENV=production/);
  return parts.slice(1);
}

interface Worker {
  output(): string;
  exit: Promise<number | null>;
  kill(signal: NodeJS.Signals): void;
  waitFor(pattern: RegExp, ms?: number): Promise<void>;
}

function startWorker(env: Record<string, string>): Worker {
  let out = "";
  const proc = spawn(process.execPath, readmeServiceCommand(), {
    cwd: ROOT,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      NODE_ENV: "production",
      WORKER_SYNC_INTERVAL_MS: "60000",
      WORKER_JOB_POLL_MS: "200",
      ALERT_SMTP_URL: "",
      ALERT_EMAIL_TO: "",
      ALERT_EMAIL_FROM: "",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  proc.stdout!.on("data", (d: Buffer) => (out += d.toString()));
  proc.stderr!.on("data", (d: Buffer) => (out += d.toString()));
  const exit = new Promise<number | null>((resolve) => proc.on("exit", (code) => resolve(code)));
  return {
    output: () => out,
    exit,
    kill: (signal) => proc.kill(signal),
    async waitFor(pattern, ms = 90_000) {
      const deadline = Date.now() + ms;
      while (!pattern.test(out)) {
        if (proc.exitCode !== null) throw new Error(`worker arrêté (code ${proc.exitCode}) avant ${pattern} :\n${out}`);
        if (Date.now() > deadline) {
          proc.kill("SIGKILL");
          throw new Error(`délai dépassé en attendant ${pattern} :\n${out}`);
        }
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
    w.kill("SIGKILL");
    throw new Error(`le worker ne s'est pas arrêté en ${ms} ms :\n${w.output()}`);
  }
  return result;
}

let mock: MockXibo;
let storage: string;
beforeAll(async () => {
  // Secret explicite : le défaut de startMockXibo (« exemple ») n'est plus un
  // secret valide depuis T14c (moins de 16 caractères).
  mock = await startMockXibo({ port: 0, clientId: "exemple", clientSecret: "secret-factice-01" });
  storage = mkdtempSync(path.join(os.tmpdir(), "tevee-qa3-t14d-"));
});
afterAll(async () => {
  await mock?.stop();
  rmSync(storage, { recursive: true, force: true });
});
const baseEnv = () => ({
  XIBO_URL: mock.url,
  XIBO_CLIENT_ID: "exemple",
  XIBO_CLIENT_SECRET: "secret-factice-01",
  STORAGE_DIR: storage,
});

describe("QA T14d tour 3 — commande « en service » du README avec NODE_ENV=production", () => {
  it(
    "PGlite dans un dossier + secret valide : le worker démarre, synchronise avec Xibo, puis SIGTERM → « Arrêt propre », code 0",
    async () => {
      const dir = mkdtempSync(path.join(os.tmpdir(), "tevee-qa3-t14d-pglite-"));
      try {
        const w = startWorker({ ...baseEnv(), DATABASE_URL: `pglite:${dir}` });
        await w.waitFor(/Démarrage/);
        await w.waitFor(/écran\(s\) détecté\(s\) dans Xibo/);
        w.kill("SIGTERM");
        expect(await exitWithin(w, 30_000), w.output()).toBe(0);
        expect(w.output()).toContain("SIGTERM reçu\u00a0: arrêt après la tâche en cours");
        expect(w.output()).toContain("Arrêt propre du worker.");
        expect(w.output()).not.toContain("n'a pas pu démarrer");
        expect(w.output()).not.toContain("secret-factice-01");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    150_000,
  );

  it.each([
    ["base en mémoire", { DATABASE_URL: "pglite:memory" }, /base en mémoire refusée en production/],
    ["DATABASE_URL absente", {}, /DATABASE_URL manquant/],
    ["secret Xibo trop court", { DATABASE_URL: "pglite:%DIR%", XIBO_CLIENT_SECRET: "exemple" }, /XIBO_CLIENT_SECRET est trop court/],
  ] as const)(
    "%s : refus au démarrage, code 1, message clair, aucun démarrage de boucle",
    async (_label, extra, message) => {
      const dir = mkdtempSync(path.join(os.tmpdir(), "tevee-qa3-t14d-pglite-"));
      try {
        const env: Record<string, string> = { ...baseEnv() };
        for (const [k, v] of Object.entries(extra)) env[k] = v.replace("%DIR%", dir);
        const w = startWorker(env);
        expect(await exitWithin(w, 60_000), w.output()).toBe(1);
        expect(w.output()).toMatch(message);
        expect(w.output()).toContain("n'a pas pu démarrer");
        expect(w.output()).not.toMatch(/Démarrage[ \u00a0]: synchro/);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    90_000,
  );
});
