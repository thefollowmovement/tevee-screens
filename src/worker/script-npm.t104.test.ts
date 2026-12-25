// T104 : `npm run worker` lance Node directement (`node --conditions=react-server
// --env-file-if-exists=.env.local --import tsx src/worker/index.ts`), sans le
// relais de l'exécutable `tsx` : un seul processus, qui reçoit lui-même SIGTERM
// et s'arrête proprement (voir docs/decisions.md, T14d et T104).
//
// - la commande du script, lancée telle qu'écrite (programme `node` = ce Node) :
//   aucun processus Node sous le worker (l'ancien exécutable `tsx` en lançait un) ;
// - `npm run worker` pour de vrai : sous npm, un seul processus Node du worker,
//   sans Node enfant ; SIGTERM envoyé au worker → « Arrêt propre », code 0.
// PGlite dans un dossier temporaire, Xibo simulé, aucun e-mail. Linux seulement
// (lecture de /proc pour l'arbre des processus).
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockXibo, type MockXibo } from "../../mock-xibo/server";
import { createDatabase } from "@/server/db/unsafe-system";
import { RACINE, scriptNpm } from "@/test-utils/scripts-npm";

const COMMANDE = "node --conditions=react-server --env-file-if-exists=.env.local --import tsx src/worker/index.ts";
const CLEAN_STOP = "Arrêt propre du worker.";
const DELAI = 180_000;

/** Processus dont le parent est `pid` (lecture de /proc/<n>/stat). */
function enfants(pid: number): number[] {
  const trouves: number[] = [];
  for (const nom of readdirSync("/proc")) {
    if (!/^\d+$/.test(nom)) continue;
    let stat: string;
    try {
      stat = readFileSync(`/proc/${nom}/stat`, "utf8");
    } catch {
      continue; // processus fini entre-temps
    }
    const parent = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
    if (parent === pid) trouves.push(Number(nom));
  }
  return trouves;
}

function descendants(pid: number): number[] {
  return enfants(pid).flatMap((e) => [e, ...descendants(e)]);
}

/**
 * Processus Node lancés sous `pid` (même exécutable que ce Node). Les petits
 * outils que le worker lance parfois (ffprobe, pg_dump --version, service
 * esbuild de tsx…) ne comptent pas : seul un relais Node (l'ancien exécutable
 * `tsx`) couperait l'arrêt propre.
 */
function nodesSous(pid: number): string[] {
  const node = realpathSync(process.execPath);
  return descendants(pid)
    .filter((p) => {
      try {
        return realpathSync(`/proc/${p}/exe`) === node;
      } catch {
        return false;
      }
    })
    .map((p) => ligneDeCommande(p).join(" "));
}

function ligneDeCommande(pid: number): string[] {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean);
  } catch {
    return [];
  }
}

interface Lance {
  proc: ChildProcess;
  sortie: () => string;
  fin: Promise<number | null>;
  attendre(motif: RegExp): Promise<void>;
}

function lancer(programme: string, args: string[], env: Record<string, string>): Lance {
  let out = "";
  const proc = spawn(programme, args, { cwd: RACINE, env, stdio: ["ignore", "pipe", "pipe"] });
  proc.stdout!.on("data", (d: Buffer) => (out += d.toString()));
  proc.stderr!.on("data", (d: Buffer) => (out += d.toString()));
  const fin = new Promise<number | null>((resolve) => proc.on("exit", (code) => resolve(code)));
  return {
    proc,
    sortie: () => out,
    fin,
    async attendre(motif) {
      const limite = Date.now() + 120_000;
      while (!motif.test(out)) {
        if (proc.exitCode !== null) throw new Error(`arrêté (code ${proc.exitCode}) avant ${motif} :\n${out}`);
        if (Date.now() > limite) throw new Error(`délai dépassé en attendant ${motif} :\n${out}`);
        await new Promise((r) => setTimeout(r, 50));
      }
    },
  };
}

async function finDans(l: Lance, ms: number): Promise<number | null> {
  let minuteur: ReturnType<typeof setTimeout> | undefined;
  const delai = new Promise<"délai">((r) => (minuteur = setTimeout(() => r("délai"), ms)));
  const resultat = await Promise.race([l.fin, delai]);
  clearTimeout(minuteur);
  if (resultat === "délai") {
    for (const p of [...descendants(l.proc.pid!), l.proc.pid!]) {
      try {
        process.kill(p, "SIGKILL");
      } catch {
        // déjà fini
      }
    }
    throw new Error(`pas d'arrêt en ${ms} ms :\n${l.sortie()}`);
  }
  return resultat;
}

let mock: MockXibo;
let stockage: string;
let base: string;
beforeAll(async () => {
  mock = await startMockXibo({ port: 0 });
  stockage = mkdtempSync(path.join(os.tmpdir(), "tevee-t104-stockage-"));
  base = mkdtempSync(path.join(os.tmpdir(), "tevee-t104-pglite-"));
  const handle = createDatabase(`pglite:${base}`);
  try {
    await handle.migrate();
  } finally {
    await handle.close();
  }
}, DELAI);
afterAll(async () => {
  await mock?.stop();
  for (const d of [stockage, base]) if (d) rmSync(d, { recursive: true, force: true });
});

const env = (): Record<string, string> => ({
  PATH: process.env.PATH ?? "",
  HOME: process.env.HOME ?? "",
  NODE_ENV: "development",
  DATABASE_URL: `pglite:${base}`,
  XIBO_URL: mock.url,
  XIBO_CLIENT_ID: "exemple",
  XIBO_CLIENT_SECRET: "secret-factice-01",
  STORAGE_DIR: stockage,
  ALERT_SMTP_URL: "",
  ALERT_EMAIL_TO: "",
  ALERT_EMAIL_FROM: "",
  WORKER_SYNC_INTERVAL_MS: "60000",
  WORKER_JOB_POLL_MS: "200",
});

describe("T104 — même commande dans le README et le service systemd", () => {
  it("installation.md : ExecStart du worker = commande du script, sans npm, avec --env-file", () => {
    const guide = readFileSync(path.join(RACINE, "docs/installation.md"), "utf8");
    const attendu = `\nExecStart=/usr/bin/${COMMANDE.replace("--env-file-if-exists=", "--env-file=")}\n`;
    expect(guide).toContain(attendu);
    expect(guide.match(/^ExecStart=.*src\/worker\/index\.ts$/gm)).toHaveLength(1);
  });

  it("README : commande « en service » = commande du script sans le fichier d'environnement ; plus d'avertissement « tsx dépendance de développement »", () => {
    const readme = readFileSync(path.join(RACINE, "README.md"), "utf8");
    const enService = /En service[^\n]*?`(node [^`]*src\/worker\/index\.ts)`/.exec(readme)?.[1];
    expect(enService).toBe(COMMANDE.replace(" --env-file-if-exists=.env.local", ""));
    expect(readme).toContain(`\`${COMMANDE.replace("src/worker/index.ts", "…")}\``);
    expect(readme).not.toMatch(/tsx`, qui est une dépendance de développement/);
  });
});

describe.skipIf(process.platform !== "linux")("T104 — npm run worker : un seul processus Node, arrêt propre", () => {
  it("package.json : le script worker est exactement la commande `node … --import tsx`", () => {
    expect(scriptNpm("worker")).toBe(COMMANDE);
  });

  it(
    "la commande du script, telle qu'écrite : aucun processus Node enfant ; SIGTERM → « Arrêt propre du worker. », code 0",
    async () => {
      const [programme, ...args] = scriptNpm("worker").split(" ");
      expect(programme).toBe("node");
      const w = lancer(process.execPath, args!, env());
      try {
        await w.attendre(/Démarrage/);
        expect(ligneDeCommande(w.proc.pid!).slice(1)).toEqual(args);
        expect(nodesSous(w.proc.pid!), "le worker ne doit lancer aucun autre processus Node").toEqual([]);
        w.proc.kill("SIGTERM");
        expect(await finDans(w, 60_000), w.sortie()).toBe(0);
        expect(w.sortie()).toContain("SIGTERM reçu\u00a0: arrêt après la tâche en cours");
        expect(w.sortie()).toContain(CLEAN_STOP);
        expect(w.sortie()).not.toContain("n'a pas pu démarrer");
      } finally {
        if (w.proc.exitCode === null) w.proc.kill("SIGKILL");
      }
    },
    DELAI,
  );

  it(
    "`npm run worker` pour de vrai : sous npm, un seul processus Node du worker, sans Node enfant ; SIGTERM au worker → arrêt propre, code 0",
    async () => {
      const npm = lancer("npm", ["run", "--silent", "worker"], env());
      try {
        await npm.attendre(/Démarrage/);
        const sousNpm = descendants(npm.proc.pid!);
        const workers = sousNpm.filter((p) => ligneDeCommande(p).includes("src/worker/index.ts"));
        expect(nodesSous(npm.proc.pid!)).toEqual([ligneDeCommande(workers[0] ?? -1).join(" ")]);
        expect(workers, `processus sous npm : ${sousNpm.map((p) => ligneDeCommande(p).join(" ")).join(" | ")}`).toHaveLength(1);
        const worker = workers[0]!;
        expect(ligneDeCommande(worker).slice(1)).toEqual(COMMANDE.split(" ").slice(1));
        expect(nodesSous(worker), "le worker ne doit lancer aucun autre processus Node").toEqual([]);
        process.kill(worker, "SIGTERM");
        expect(await finDans(npm, 60_000), npm.sortie()).toBe(0);
        expect(npm.sortie()).toContain(CLEAN_STOP);
      } finally {
        if (npm.proc.exitCode === null) {
          for (const p of [...descendants(npm.proc.pid!), npm.proc.pid!]) {
            try {
              process.kill(p, "SIGKILL");
            } catch {
              // déjà fini
            }
          }
        }
      }
    },
    DELAI,
  );
});
