// T104 : `npm run worker` lance Node directement (`node --conditions=react-server
// --env-file-if-exists=.env.local --import tsx src/worker/index.ts`), sans le
// relais de l'exécutable `tsx` : un seul processus, qui reçoit lui-même SIGTERM
// et s'arrête proprement (voir docs/decisions.md, T14d et T104).
//
// - la commande du script, lancée telle qu'écrite (programme `node` = ce Node) :
//   aucun processus Node sous le worker (l'ancien exécutable `tsx` en lançait un) ;
// - `npm run worker` pour de vrai : sous npm, un seul processus Node du worker,
//   sans Node enfant ; SIGTERM envoyé au worker → « Arrêt propre », code 0.
// T156 : un processus Node est reconnu par son exécutable ou par sa ligne de
// commande (voir `estNode`), le worker par sa ligne de commande (`estLeWorker`).
// PGlite dans un dossier temporaire, Xibo simulé, aucun e-mail. Linux seulement
// (lecture de /proc pour l'arbre des processus).
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockXibo, type MockXibo } from "../../mock-xibo/server";
import { createDatabase } from "@/server/db/unsafe-system";
import { chargeurTsx, commandeNodeImportTsx, RACINE, scriptNpm } from "@/test-utils/scripts-npm";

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

/** Exécutable du processus (`/proc/<pid>/exe`), chemin réel ; `null` s'il est illisible. */
function executable(pid: number): string | null {
  try {
    return realpathSync(`/proc/${pid}/exe`);
  } catch {
    try {
      // exécutable remplacé sur le disque depuis le lancement : « … (deleted) »
      return readlinkSync(`/proc/${pid}/exe`).replace(/ \(deleted\)$/, "");
    } catch {
      return null; // processus fini entre-temps
    }
  }
}

const NOMS_DE_NODE = new Set(["node", "nodejs"]);

/**
 * Un processus est compté comme Node (T156) si l'un de ces trois indices est
 * vrai : son exécutable est celui de ce Node (`process.execPath`), ou le nom
 * de base de son exécutable est `node` / `nodejs` (quel que soit son dossier :
 * Node de nvm, de /usr/bin, d'un autre PATH), ou le nom de base du programme
 * de sa ligne de commande (argv[0]) est `node` / `nodejs`.
 * Pourquoi « ou » : chaque indice seul peut manquer un Node (le `npm` du PATH
 * peut tourner sur un autre Node que Vitest ; un Node peut changer sa ligne de
 * commande avec `process.title` ; un Node copié sous un autre nom garde
 * argv[0] = `node` s'il est lancé par ce nom). Compter un processus de trop ne
 * peut que faire échouer le test, jamais le faire passer à tort.
 * Limite connue : une copie de Node renommée et lancée sous son propre nom
 * (exécutable et argv[0] ni `node` ni `nodejs`, et pas le Node de Vitest) n'est
 * pas comptée ; elle ne l'était pas non plus avant T156 (pas de recul).
 * Ne comptent pas : les petits outils que le worker lance parfois (ffprobe,
 * pg_dump --version, service esbuild de tsx…), dont ni l'exécutable ni argv[0]
 * ne s'appellent `node` ; `sh` lancé par npm non plus.
 */
function estNode(pid: number): boolean {
  const exe = executable(pid);
  if (exe !== null && (exe === realpathSync(process.execPath) || NOMS_DE_NODE.has(path.basename(exe)))) return true;
  const programme = ligneDeCommande(pid)[0];
  return programme !== undefined && NOMS_DE_NODE.has(path.basename(programme));
}

/**
 * Lignes de commande des processus Node lancés sous `pid` (voir `estNode`) :
 * seul un relais Node (l'ancien exécutable `tsx`, un Node intermédiaire)
 * couperait l'arrêt propre.
 */
function nodesSous(pid: number): string[] {
  return descendants(pid)
    .filter(estNode)
    .map((p) => ligneDeCommande(p).join(" "));
}

/**
 * Le worker, reconnu par sa ligne de commande : un processus Node dont les
 * arguments contiennent `--import` suivi de `tsx`, puis plus loin
 * `src/worker/index.ts` (le chemin donné par le script). L'ancien relais `tsx`
 * (`…/tsx/dist/cli.mjs src/worker/index.ts`) et son enfant
 * (`--import file://…/loader.mjs`) ne sont pas reconnus.
 */
function estLeWorker(pid: number): boolean {
  if (!estNode(pid)) return false;
  const args = ligneDeCommande(pid).slice(1);
  const i = args.findIndex((a, n) => a === "--import" && args[n + 1] === "tsx");
  return i >= 0 && args.indexOf("src/worker/index.ts", i + 2) > i;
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

function lancer(programme: string, args: string[], env: NodeJS.ProcessEnv): Lance {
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

/**
 * SIGKILL au processus lancé et à tous ses descendants, s'il tourne encore.
 * Les descendants sont relevés avant : une fois le parent tué, ils changent de
 * parent et ne seraient plus retrouvés.
 */
function tuerAvecDescendants(l: Lance): void {
  if (l.proc.exitCode !== null || l.proc.signalCode !== null) return;
  for (const p of [...descendants(l.proc.pid!), l.proc.pid!]) {
    try {
      process.kill(p, "SIGKILL");
    } catch {
      // déjà fini
    }
  }
}

async function finDans(l: Lance, ms: number): Promise<number | null> {
  let minuteur: ReturnType<typeof setTimeout> | undefined;
  const delai = new Promise<"délai">((r) => (minuteur = setTimeout(() => r("délai"), ms)));
  const resultat = await Promise.race([l.fin, delai]);
  clearTimeout(minuteur);
  if (resultat === "délai") {
    tuerAvecDescendants(l);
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

const env = (): NodeJS.ProcessEnv => ({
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

describe("T156 — `--import tsx` hors de la racine : le module trouvé par Node", () => {
  it("chargeurTsx() = le fichier `exports[\".\"]` du package.json de tsx (même calcul qu'avant T156), et c'est lui que reçoit `--import`", () => {
    const dossierTsx = path.join(RACINE, "node_modules/tsx");
    const { exports } = JSON.parse(readFileSync(path.join(dossierTsx, "package.json"), "utf8")) as { exports: Record<string, unknown> };
    const entree = exports["."];
    expect(typeof entree, "exports[\".\"] de tsx n'est plus un simple texte : comparer autrement").toBe("string");
    const chargeur = chargeurTsx();
    expect(chargeur.startsWith("file://")).toBe(true);
    expect(realpathSync(fileURLToPath(chargeur))).toBe(realpathSync(path.join(dossierTsx, entree as string)));
    const { args } = commandeNodeImportTsx("worker");
    expect(args[args.indexOf("--import") + 1]).toBe(chargeur);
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
        tuerAvecDescendants(w);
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
        const workers = sousNpm.filter(estLeWorker);
        expect(workers, `processus sous npm : ${sousNpm.map((p) => ligneDeCommande(p).join(" ")).join(" | ")}`).toHaveLength(1);
        const worker = workers[0]!;
        expect(nodesSous(npm.proc.pid!), "sous npm, le worker doit être le seul processus Node").toEqual([ligneDeCommande(worker).join(" ")]);
        expect(ligneDeCommande(worker).slice(1)).toEqual(COMMANDE.split(" ").slice(1));
        expect(nodesSous(worker), "le worker ne doit lancer aucun autre processus Node").toEqual([]);
        process.kill(worker, "SIGTERM");
        expect(await finDans(npm, 60_000), npm.sortie()).toBe(0);
        expect(npm.sortie()).toContain(CLEAN_STOP);
      } finally {
        tuerAvecDescendants(npm);
      }
    },
    DELAI,
  );
});
