// T14d — tests QA (tour 2) : le vrai processus worker, lancé avec la commande
// « en service » du README (`node --conditions=react-server --import tsx
// src/worker/index.ts`), avec un e-mail d'alerte en cours d'envoi vers un faux
// serveur SMTP local (127.0.0.1, adresses example.com, aucun envoi réel).
//
// Le faux SMTP répond normalement jusqu'à la fin du message (DATA), puis :
// - « muet » : n'envoie jamais la réponse finale, mais garde la connexion
//   active (lignes de suite « 250-… » toutes les 2 s, sans fin de réponse) :
//   le délai d'inactivité SMTP (20 s) ne se déclenche pas, seul l'arrêt du
//   worker peut abandonner l'envoi ;
// - « lent » : répond « 250 » quand le test le décide.
//
// - Toujours (PGlite, base préparée dans un dossier temporaire) : SIGTERM et
//   SIGINT sans e-mail en cours ; e-mail muet → attente de 20 s, abandon,
//   réservation levée, code 0 ; e-mail qui part pendant l'attente → noté
//   envoyé, pas de message d'abandon ; second SIGTERM pendant l'attente →
//   arrêt immédiat, code 1.
// - Avec TEST_POSTGRES_URL seulement : pendant l'attente des 20 s, un 2e worker
//   est refusé (verrou encore tenu) ; verrou relâché après la sortie ; second
//   signal → verrou relâché par PostgreSQL.
//   Exemple : TEST_POSTGRES_URL=postgres://… npx vitest run src/worker/arret-processus.t14d.qa2.test.ts
//
// Avec TEST_POSTGRES_URL (T14u) : lock.t14d.test.ts, lock.t14d.qa.test.ts et
// arret-processus.t14d.qa2.test.ts prennent tous le MÊME verrou consultatif
// (WORKER_LOCK_KEY) sur la base visée. Lancés en parallèle sur la même base,
// l'un peut trouver le verrou tenu par un autre fichier et échouer sans
// raison. Les lancer en série (`npx vitest run --no-file-parallelism
// src/worker/lock.t14d.test.ts src/worker/lock.t14d.qa.test.ts
// src/worker/arret-processus.t14d.qa2.test.ts`) ou chacun sur sa propre base.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockXibo, type MockXibo } from "../../mock-xibo/server";
import { alerts } from "@/server/db/schema";
import { createDatabase, type DatabaseHandle } from "@/server/db/unsafe-system";
import { LOCK_REFUSED_MESSAGE, openPostgresLockConnection, WORKER_LOCK_KEY } from "./lock";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/** La commande « en service » telle qu'écrite dans le README (vérifie aussi qu'elle y est). */
function readmeServiceCommand(): string[] {
  const readme = readFileSync(path.join(ROOT, "README.md"), "utf8");
  const match = /En service[^\n]*?`(node [^`]*src\/worker\/index\.ts)`/.exec(readme);
  expect(match, "commande « en service » introuvable dans le README").not.toBeNull();
  return match![1]!.split(/\s+/);
}

// --- Faux serveur SMTP ---

interface FakeSmtp {
  port: number;
  /** Nombre de messages reçus en entier (fin de DATA). */
  messages: number;
  /** Connexions fermées par le worker (abandon : `transport.close()`). */
  closedByClient: number;
  waitForMessage(ms?: number): Promise<void>;
  /** Mode « lent » : envoie la réponse finale « 250 » au message en attente. */
  accept(): void;
  stop(): Promise<void>;
}

async function startFakeSmtp(): Promise<FakeSmtp> {
  const sockets = new Set<net.Socket>();
  const pendingAccept: (() => void)[] = [];
  const state = {
    port: 0,
    messages: 0,
    closedByClient: 0,
  };
  const server = net.createServer((socket) => {
    sockets.add(socket);
    let buffer = "";
    let inData = false;
    let keepAlive: ReturnType<typeof setInterval> | undefined;
    let ended = false;
    const write = (s: string) => {
      if (!ended && !socket.destroyed) socket.write(s);
    };
    socket.on("close", () => {
      sockets.delete(socket);
      if (keepAlive) clearInterval(keepAlive);
      if (!ended) state.closedByClient++;
    });
    socket.on("error", () => {});
    write("220 smtp-qa.example.com ESMTP\r\n");
    socket.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      for (;;) {
        if (inData) {
          const end = buffer.indexOf("\r\n.\r\n");
          if (end < 0) return;
          buffer = buffer.slice(end + 5);
          inData = false;
          state.messages++;
          // Connexion gardée active (lignes de suite), sans réponse finale.
          keepAlive = setInterval(() => write("250-patience\r\n"), 2000);
          pendingAccept.push(() => {
            if (keepAlive) clearInterval(keepAlive);
            write("250 2.0.0 OK queued\r\n");
          });
          continue;
        }
        const nl = buffer.indexOf("\r\n");
        if (nl < 0) return;
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 2);
        const cmd = line.slice(0, 4).toUpperCase();
        if (cmd === "EHLO") write("250-smtp-qa.example.com\r\n250 8BITMIME\r\n");
        else if (cmd === "HELO") write("250 smtp-qa.example.com\r\n");
        else if (cmd === "MAIL" || cmd === "RCPT" || cmd === "RSET" || cmd === "NOOP") write("250 OK\r\n");
        else if (cmd === "DATA") {
          inData = true;
          write("354 go\r\n");
        } else if (cmd === "QUIT") {
          write("221 bye\r\n");
          ended = true;
          socket.end();
        } else write("502 non\r\n");
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  state.port = (server.address() as net.AddressInfo).port;
  return {
    get port() {
      return state.port;
    },
    get messages() {
      return state.messages;
    },
    get closedByClient() {
      return state.closedByClient;
    },
    async waitForMessage(ms = 120_000) {
      const deadline = Date.now() + ms;
      while (state.messages === 0) {
        if (Date.now() > deadline) throw new Error("le faux SMTP n'a reçu aucun message");
        await new Promise((r) => setTimeout(r, 50));
      }
    },
    accept() {
      pendingAccept.shift()?.();
    },
    async stop() {
      for (const s of sockets) s.destroy();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

// --- Worker réel ---

interface Worker {
  proc: ChildProcess;
  output: () => string;
  waitFor(pattern: RegExp, ms?: number): Promise<void>;
  exit: Promise<number | null>;
}

function startWorker(env: Record<string, string>): Worker {
  const [cmd, ...args] = readmeServiceCommand();
  expect(cmd).toBe("node");
  let out = "";
  const proc = spawn(process.execPath, args, {
    cwd: ROOT,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      NODE_ENV: "development",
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
    async waitFor(pattern, ms = 90_000) {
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

const SMTP_ENV = (port: number) => ({
  ALERT_SMTP_URL: `smtp://127.0.0.1:${port}`,
  ALERT_EMAIL_TO: "equipe@example.com",
  ALERT_EMAIL_FROM: "tevee-screens@example.com",
});
const NO_SMTP = { ALERT_SMTP_URL: "", ALERT_EMAIL_TO: "", ALERT_EMAIL_FROM: "" };

const WAIT_MESSAGE = "Arrêt\u00a0: un e-mail d'alerte est en cours d'envoi, attente de 20 s au plus";
const ABANDON_MESSAGE = "envoi abandonné, il repartira au prochain démarrage du worker";
const CLEAN_STOP = "Arrêt propre du worker.";
const SECOND_SIGNAL = "reçu une deuxième fois\u00a0: arrêt immédiat.";

async function insertAlert(handle: DatabaseHandle, label: string): Promise<string> {
  const [row] = await handle.db
    .insert(alerts)
    .values({ type: "job_failed", message: `échec QA tour 2 ${label}`, targetType: "job", targetId: `qa2-${label}` })
    .returning({ id: alerts.id });
  return row!.id;
}

async function readAlert(handle: DatabaseHandle, id: string) {
  const [row] = await handle.db
    .select({ notifiedAt: alerts.notifiedAt, notifyClaimedAt: alerts.notifyClaimedAt })
    .from(alerts)
    .where(eq(alerts.id, id));
  return row!;
}

let mock: MockXibo;
let storage: string;
beforeAll(async () => {
  mock = await startMockXibo({ port: 0 });
  storage = mkdtempSync(path.join(os.tmpdir(), "tevee-qa2-t14d-"));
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

/** Base PGlite dans un dossier : migrée, une alerte « tâche en échec » à envoyer. */
async function preparePglite(label: string | null): Promise<{ dir: string; alertId: string | null }> {
  const dir = mkdtempSync(path.join(os.tmpdir(), "tevee-qa2-t14d-pglite-"));
  const handle = createDatabase(`pglite:${dir}`);
  try {
    await handle.migrate();
    return { dir, alertId: label ? await insertAlert(handle, label) : null };
  } finally {
    await handle.close();
  }
}

async function readPgliteAlert(dir: string, id: string) {
  const handle = createDatabase(`pglite:${dir}`);
  try {
    return await readAlert(handle, id);
  } finally {
    await handle.close();
  }
}

describe("QA T14d tour 2 — processus réel (commande du README), PGlite", () => {
  it(
    "la commande « en service » du README : SIGTERM sans e-mail en cours → « Arrêt propre », code 0, pas de message d'abandon",
    async () => {
      const { dir } = await preparePglite(null);
      try {
        const w = startWorker({ ...xiboEnv(), ...NO_SMTP, DATABASE_URL: `pglite:${dir}` });
        await w.waitFor(/Démarrage/);
        w.proc.kill("SIGTERM");
        expect(await exitWithin(w, 30_000), w.output()).toBe(0);
        expect(w.output()).toContain("SIGTERM reçu\u00a0: arrêt après la tâche en cours");
        expect(w.output()).toContain(CLEAN_STOP);
        expect(w.output()).not.toContain("abandonné");
        expect(w.output()).not.toContain("n'a pas pu démarrer");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    150_000,
  );

  it(
    "SIGINT (Ctrl+C) → « Arrêt propre », code 0",
    async () => {
      const { dir } = await preparePglite(null);
      try {
        const w = startWorker({ ...xiboEnv(), ...NO_SMTP, DATABASE_URL: `pglite:${dir}` });
        await w.waitFor(/Démarrage/);
        w.proc.kill("SIGINT");
        expect(await exitWithin(w, 30_000), w.output()).toBe(0);
        expect(w.output()).toContain("SIGINT reçu");
        expect(w.output()).toContain(CLEAN_STOP);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    150_000,
  );

  it(
    "e-mail en cours vers un SMTP muet : SIGTERM → attente annoncée, abandon à 20 s, réservation levée, connexion SMTP fermée, code 0",
    async () => {
      const smtp = await startFakeSmtp();
      const { dir, alertId } = await preparePglite("muet");
      try {
        const w = startWorker({ ...xiboEnv(), ...SMTP_ENV(smtp.port), DATABASE_URL: `pglite:${dir}` });
        await smtp.waitForMessage();
        const t0 = Date.now();
        w.proc.kill("SIGTERM");
        await w.waitFor(new RegExp(WAIT_MESSAGE), 30_000);
        expect(await exitWithin(w, 45_000), w.output()).toBe(0);
        const elapsed = Date.now() - t0;
        expect(elapsed).toBeGreaterThanOrEqual(19_000);
        const out = w.output();
        expect(out).toContain(ABANDON_MESSAGE);
        expect(out).toContain(CLEAN_STOP);
        expect(out.indexOf(ABANDON_MESSAGE)).toBeLessThan(out.indexOf(CLEAN_STOP));
        expect(out).not.toContain("E-mail d'alerte envoyé");
        expect(smtp.closedByClient).toBe(1);
        expect(smtp.messages).toBe(1);
        // Rien n'est noté envoyé ; la réservation est levée : l'alerte repartira au prochain démarrage.
        expect(await readPgliteAlert(dir, alertId!)).toEqual({ notifiedAt: null, notifyClaimedAt: null });
      } finally {
        await smtp.stop();
        rmSync(dir, { recursive: true, force: true });
      }
    },
    240_000,
  );

  it(
    "e-mail qui part pendant l'attente : notified_at écrit, pas de message d'abandon, sortie sans attendre les 20 s, code 0",
    async () => {
      const smtp = await startFakeSmtp();
      const { dir, alertId } = await preparePglite("lent");
      try {
        const w = startWorker({ ...xiboEnv(), ...SMTP_ENV(smtp.port), DATABASE_URL: `pglite:${dir}` });
        await smtp.waitForMessage();
        const t0 = Date.now();
        w.proc.kill("SIGTERM");
        await w.waitFor(new RegExp(WAIT_MESSAGE), 30_000);
        smtp.accept();
        expect(await exitWithin(w, 45_000), w.output()).toBe(0);
        expect(Date.now() - t0).toBeLessThan(19_000);
        const out = w.output();
        expect(out).toContain("E-mail d'alerte envoyé (1 alerte(s)).");
        expect(out).not.toContain("abandonné");
        expect(out).toContain(CLEAN_STOP);
        const row = await readPgliteAlert(dir, alertId!);
        expect(row.notifiedAt).not.toBeNull();
      } finally {
        await smtp.stop();
        rmSync(dir, { recursive: true, force: true });
      }
    },
    240_000,
  );

  it(
    "second SIGTERM pendant l'attente de l'e-mail : arrêt immédiat, code 1, sans « Arrêt propre »",
    async () => {
      const smtp = await startFakeSmtp();
      const { dir } = await preparePglite("double");
      try {
        const w = startWorker({ ...xiboEnv(), ...SMTP_ENV(smtp.port), DATABASE_URL: `pglite:${dir}` });
        await smtp.waitForMessage();
        w.proc.kill("SIGTERM");
        await w.waitFor(new RegExp(WAIT_MESSAGE), 30_000);
        const t0 = Date.now();
        w.proc.kill("SIGTERM");
        expect(await exitWithin(w, 15_000), w.output()).toBe(1);
        expect(Date.now() - t0).toBeLessThan(10_000);
        expect(w.output()).toContain(`SIGTERM ${SECOND_SIGNAL}`);
        expect(w.output()).not.toContain(CLEAN_STOP);
      } finally {
        await smtp.stop();
        rmSync(dir, { recursive: true, force: true });
      }
    },
    240_000,
  );
});

// --- Vrai PostgreSQL (facultatif) ---
const realUrl = process.env.TEST_POSTGRES_URL;
describe.skipIf(!realUrl)("QA T14d tour 2 — processus réel, vrai PostgreSQL (TEST_POSTGRES_URL)", () => {
  let handle: DatabaseHandle;
  beforeAll(async () => {
    handle = createDatabase(realUrl!);
    await handle.migrate();
  });
  afterAll(async () => {
    await handle?.close();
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

  async function waitForLocks(n: number, ms = 10_000): Promise<void> {
    const deadline = Date.now() + ms;
    while ((await heldLocks()) !== n) {
      if (Date.now() > deadline) throw new Error(`verrous tenus : ${await heldLocks()}, attendu ${n}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  it(
    "pendant l'attente des 20 s, le verrou est encore tenu (un 2e worker est refusé) ; après l'abandon : code 0, réservation levée, verrou relâché",
    async () => {
      const smtp = await startFakeSmtp();
      const alertId = await insertAlert(handle, "pg-muet");
      try {
        const env = { ...xiboEnv(), ...SMTP_ENV(smtp.port), DATABASE_URL: realUrl! };
        const w1 = startWorker(env);
        await smtp.waitForMessage();
        w1.proc.kill("SIGTERM");
        await w1.waitFor(new RegExp(WAIT_MESSAGE), 30_000);
        expect(await heldLocks()).toBe(1);

        const w2 = startWorker({ ...env, ...NO_SMTP });
        expect(await exitWithin(w2, 60_000)).toBe(1);
        expect(w2.output()).toContain(LOCK_REFUSED_MESSAGE);
        expect(w2.output()).not.toContain("Démarrage");

        expect(await exitWithin(w1, 60_000), w1.output()).toBe(0);
        expect(w1.output()).toContain(ABANDON_MESSAGE);
        expect(w1.output()).toContain(CLEAN_STOP);
        expect(w1.output()).not.toContain("Connexion du verrou « un seul worker » perdue");
        expect(await heldLocks()).toBe(0);
        expect(await readAlert(handle, alertId)).toEqual({ notifiedAt: null, notifyClaimedAt: null });
        expect(smtp.closedByClient).toBe(1);
      } finally {
        await smtp.stop();
        await handle.db.delete(alerts).where(eq(alerts.id, alertId));
      }
    },
    300_000,
  );

  it(
    "connexion du verrou coupée PENDANT l'attente des 20 s : message « perdue », l'abandon et la levée de réservation se font quand même, code 1",
    async () => {
      const smtp = await startFakeSmtp();
      const alertId = await insertAlert(handle, "pg-perdu");
      try {
        const w = startWorker({ ...xiboEnv(), ...SMTP_ENV(smtp.port), DATABASE_URL: realUrl! });
        await smtp.waitForMessage();
        w.proc.kill("SIGTERM");
        await w.waitFor(new RegExp(WAIT_MESSAGE), 30_000);
        const admin = await openPostgresLockConnection(realUrl!);
        await admin.query(
          "select pg_terminate_backend(pid) from pg_locks where locktype = 'advisory' and objid = $1",
          [WORKER_LOCK_KEY],
        );
        await admin.close();
        await w.waitFor(/Connexion du verrou « un seul worker » perdue/, 10_000);
        expect(await exitWithin(w, 60_000), w.output()).toBe(1);
        expect(w.output()).toContain(ABANDON_MESSAGE);
        expect(w.output()).toContain(CLEAN_STOP);
        expect(w.output()).not.toContain("n'a pas pu démarrer");
        expect(await readAlert(handle, alertId)).toEqual({ notifiedAt: null, notifyClaimedAt: null });
        expect(await heldLocks()).toBe(0);
      } finally {
        await smtp.stop();
        await handle.db.delete(alerts).where(eq(alerts.id, alertId));
      }
    },
    300_000,
  );

  it(
    "SIGTERM dès le lancement (avant la fin du démarrage) : le processus se termine vite et ne garde pas le verrou",
    async () => {
      const w = startWorker({ ...xiboEnv(), ...NO_SMTP, DATABASE_URL: realUrl! });
      await new Promise((r) => setTimeout(r, 300));
      w.proc.kill("SIGTERM");
      const code = await Promise.race([
        w.exit,
        new Promise<"timeout">((r) => setTimeout(() => r("timeout"), 30_000)),
      ]);
      if (code === "timeout") w.proc.kill("SIGKILL");
      expect(code, w.output()).not.toBe("timeout");
      expect(w.output()).not.toContain("Démarrage");
      await waitForLocks(0);
    },
    120_000,
  );

  it(
    "second SIGTERM pendant l'attente : code 1 tout de suite, le verrou est relâché par PostgreSQL, la réservation reste (reprise après 5 min)",
    async () => {
      const smtp = await startFakeSmtp();
      const alertId = await insertAlert(handle, "pg-double");
      try {
        const w = startWorker({ ...xiboEnv(), ...SMTP_ENV(smtp.port), DATABASE_URL: realUrl! });
        await smtp.waitForMessage();
        w.proc.kill("SIGTERM");
        await w.waitFor(new RegExp(WAIT_MESSAGE), 30_000);
        w.proc.kill("SIGTERM");
        expect(await exitWithin(w, 15_000), w.output()).toBe(1);
        expect(w.output()).toContain(SECOND_SIGNAL);
        await waitForLocks(0);
        const row = await readAlert(handle, alertId);
        expect(row.notifiedAt).toBeNull();
        expect(row.notifyClaimedAt).not.toBeNull();
      } finally {
        await smtp.stop();
        await handle.db.delete(alerts).where(eq(alerts.id, alertId));
      }
    },
    300_000,
  );
});
