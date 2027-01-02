// QA T71 sur un vrai PostgreSQL : commandes lancées comme dans le guide
// (`npm run …`), dans un vrai terminal, avec Ctrl+C ; deux workers sur deux
// connexions ; restauration interrompue puis relancée. Se passe si PostgreSQL
// n'est pas installé.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { demarrerPostgres, POSTGRES_BIN, type PostgresReel } from "@/test-utils/postgres-reel";
import { migrateDatabase } from "../migrate-database";
import { drizzle } from "drizzle-orm/postgres-js";
import { checkBackups } from "@/worker/backup-check";
import * as schema from "../schema";
import { listBackups } from "./backup";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const DELAI = 180_000;
const PYTHON = spawnSync("python3", ["--version"]).status === 0;

/**
 * Lance une commande dans un terminal, tape Ctrl+C quand `marque` existe, puis
 * rend le texte affiché. Comme chez une vraie personne, un bash interactif
 * tient le terminal et reste ouvert après la commande (laissé 4 s de plus).
 */
const TERMINAL = `
import os, pty, select, shlex, sys, time
marque = sys.argv[1]
pid, fd = pty.fork()
if pid == 0:
    os.execvp("bash", ["bash", "--norc", "--noprofile", "-i"])
time.sleep(0.3)
os.write(fd, shlex.join(sys.argv[2:]).encode() + bytes([10]))
debut, tape, dernier = time.time(), False, None
while time.time() - debut < 120:
    if not tape and os.path.exists(marque):
        time.sleep(0.3)
        os.write(fd, bytes([3]))
        tape, dernier = True, time.time()
    if dernier and time.time() - dernier > 4:
        os.write(fd, b"exit" + bytes([10]))
        dernier = None
    pret, _, _ = select.select([fd], [], [], 0.05)
    if pret:
        try:
            lu = os.read(fd, 65536)
        except OSError:
            break
        sys.stdout.buffer.write(lu)
        sys.stdout.flush()
os.waitpid(pid, 0)
`;

describe.skipIf(!POSTGRES_BIN)("QA T71 : vrai PostgreSQL", () => {
  let pg: PostgresReel;
  let dossier: string;
  let sauvegarde: string;
  const MEDIA = "00000000-0000-4000-8000-000000000001";

  beforeAll(async () => {
    pg = await demarrerPostgres("Mdp-Factice-QA-71");
    dossier = mkdtempSync(path.join(os.tmpdir(), "tevee-t71-qa-"));
    mkdirSync(path.join(dossier, "sauvegardes"));
    mkdirSync(path.join(dossier, "stockage/media"), { recursive: true });
    writeFileSync(path.join(dossier, `stockage/media/${MEDIA}.jpg`), "x");
    await pg.creerBase("source");
    await migrateDatabase(pg.url("source"));
    await sql("source", "insert into clients (id, name) values ('c1', 'Le Comptoir')");
    await sql("source", `insert into media (id, client_id, name, type, mime_type, size_bytes) values ('${MEDIA}', 'c1', 'm', 'image', 'image/jpeg', 1)`);
    const { code, out } = await lancer("backup", "source", "stockage");
    expect(out).toMatch(/Sauvegarde terminée/);
    expect(out).not.toMatch(/Attention/);
    expect(code).toBe(0);
    sauvegarde = (await listBackups(path.join(dossier, "sauvegardes")))[0]!.folder;
  }, DELAI);
  afterAll(async () => {
    await pg?.arreter();
    if (dossier) rmSync(dossier, { recursive: true, force: true });
  });

  async function sql(base: string, requete: string) {
    const client = postgres(pg.url(base), { max: 1, onnotice: () => {} });
    try {
      return [...(await client.unsafe(requete))];
    } finally {
      await client.end();
    }
  }
  const tables = async (base: string) => (await sql(base, "select count(*)::int as n from pg_tables where schemaname = 'public'"))[0]!.n as number;

  const environnement = (base: string, stockage: string, bin?: string) => ({
    ...process.env,
    NODE_ENV: "production" as const,
    DATABASE_URL: pg.url(base),
    STORAGE_DIR: path.join(dossier, stockage),
    BACKUP_DIR: path.join(dossier, "sauvegardes"),
    ...(bin && { PATH: `${bin}:${process.env.PATH}` }),
  });

  function executer(programme: string, args: string[], env: NodeJS.ProcessEnv) {
    const enfant = spawn(programme, args, { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"], timeout: DELAI });
    let out = "";
    enfant.stdout.on("data", (d) => (out += d));
    enfant.stderr.on("data", (d) => (out += d));
    return new Promise<{ code: number | null; out: string }>((resolve) => enfant.once("close", (code) => resolve({ code, out })));
  }
  const lancer = (nom: "backup" | "restore", base: string, stockage: string, args: string[] = []) =>
    executer("npm", ["run", nom, ...(args.length ? ["--", ...args] : [])], environnement(base, stockage));

  /** Faux pg_restore : le vrai, précédé ou suivi d'une attente. */
  function outil(nom: string, avant: boolean) {
    const bin = path.join(dossier, `bin-${nom}`);
    const marque = path.join(dossier, `marque-${nom}`);
    mkdirSync(bin);
    const vrai = `${POSTGRES_BIN}/pg_restore`;
    const attendre = `touch ${marque}\nexec >&- 2>&-\nexec sleep 60\n`;
    writeFileSync(path.join(bin, "pg_restore"), `#!/bin/sh\n[ "$1" = --version ] && exec ${vrai} --version\n${avant ? "" : `${vrai} "$@" || exit 1\n`}${attendre}`, { mode: 0o755 });
    return { bin, marque };
  }

  async function ctrlC(nom: string, avant: boolean) {
    const { bin, marque } = outil(nom, avant);
    await pg.creerBase(nom);
    mkdirSync(path.join(dossier, nom));
    const script = path.join(dossier, `terminal-${nom}.py`);
    writeFileSync(script, TERMINAL);
    return executer("python3", [script, marque, "npm", "run", "restore", "--", sauvegarde, "--force-postgres"], environnement(nom, nom, bin));
  }

  // Plusieurs essais : l'ordre d'arrivée du signal (terminal, tsx, pg_restore) varie d'une fois à l'autre.
  it.skipIf(!PYTHON)("Ctrl+C dans un terminal, `npm run restore`, base déjà enregistrée : toujours mené au bout, et dit", async () => {
    const bilans: unknown[] = [];
    for (const essai of ["tard1", "tard2", "tard3", "tard4"]) {
      const { out } = await ctrlC(essai, false);
      bilans.push({
        message: /\^C([\s\S]*?)\r?\n/.exec(out)?.[1]?.trim() ?? "",
        tropTard: /Arrêt demandé trop tard\u00a0: la base était déjà restaurée/.test(out),
        fichiers: readdirSync(path.join(dossier, essai)),
        baseRestauree: (await tables(essai)) > 10,
      });
    }
    const attendu = { message: expect.stringContaining("Restauration terminée"), tropTard: true, fichiers: ["media"], baseRestauree: true };
    expect(bilans).toEqual([attendu, attendu, attendu, attendu]);
  }, DELAI);

  it.skipIf(!PYTHON)("Ctrl+C dans un terminal avant la base : dit que tout est vide, et on peut vraiment recommencer", async () => {
    const { out } = await ctrlC("tot", true);
    expect(out).toMatch(/la base est restée vide et les fichiers copiés ont été retirés\. Vous pouvez recommencer/);
    expect(readdirSync(path.join(dossier, "tot"))).toEqual([]);
    expect(await tables("tot")).toBe(0);
    const reprise = await lancer("restore", "tot", "tot", [sauvegarde, "--force-postgres"]);
    expect(reprise.out).toMatch(/Restauration terminée/);
    expect(reprise.code).toBe(0);
    expect(readFileSync(path.join(dossier, `tot/media/${MEDIA}.jpg`), "utf8")).toBe("x");
  }, DELAI);


  it("deux workers, deux connexions, au même instant : une alerte, une fermeture, jamais de blocage", async () => {
    await pg.creerBase("workers");
    await migrateDatabase(pg.url("workers"));
    const clients = [1, 2].map(() => postgres(pg.url("workers"), { max: 3, onnotice: () => {} }));
    try {
      const logs: string[] = [];
      const note = (message: string) => void logs.push(message);
      let now = new Date();
      const workers = clients.map((client) => ({
        db: drizzle(client, { schema }),
        logger: { info: note, warn: note, error: note },
        now: () => now,
        config: { backupDir: "/sauvegardes-qa" },
      })) as unknown as Parameters<typeof checkBackups>[0][];
      const tous = (lastAt: Date | null) =>
        Promise.all([...workers, ...workers, ...workers].map((w) => checkBackups({ ...w }, async () => ({ lastAt, future: 0, unreadable: 0, running: false }))));
      const alertes = () => sql("workers", "select resolved from alerts where type = 'backup_late' order by created_at");
      const derniere = new Date(now.getTime() - 27 * 3_600_000);
      await tous(derniere);
      expect(await alertes()).toEqual([{ resolved: false }]);
      await sql("workers", "update alerts set resolved = true, resolved_at = now()"); // « traitée »
      now = new Date(now.getTime() + 3_600_000);
      await tous(derniere);
      expect(await alertes()).toEqual([{ resolved: true }]);
      await tous(now);
      const apres = now;
      now = new Date(now.getTime() + 27 * 3_600_000);
      await tous(apres);
      expect(await alertes()).toEqual([{ resolved: true }, { resolved: false }]);
      await tous(now);
      expect(await alertes()).toEqual([{ resolved: true }, { resolved: true }]);
      expect(logs.filter((l) => /alerte ouverte/.test(l))).toHaveLength(2);
      expect(logs.filter((l) => /alerte fermée/.test(l))).toHaveLength(1);
    } finally {
      await Promise.all(clients.map((client) => client.end()));
    }
  }, DELAI);

  it("pg_restore tué net (kill -9) : base vide, complète, écrite par un autre programme, ou muette ; le message dit vrai", async () => {
    const vrai = `${POSTGRES_BIN}/pg_restore`;
    const bilans: Record<string, { code: number | null; out: string }> = {};
    for (const cas of ["vide", "complete", "autre", "muette"]) {
      const bin = path.join(dossier, `bin-tue-${cas}`);
      const marque = path.join(dossier, `marque-tue-${cas}`);
      mkdirSync(bin);
      mkdirSync(path.join(dossier, `tue-${cas}`));
      const restaurer = cas === "complete" || cas === "muette" ? `${vrai} "$@" || exit 1\n` : "";
      writeFileSync(path.join(bin, "pg_restore"), `#!/bin/sh\n[ "$1" = --version ] && exec ${vrai} --version\n${restaurer}touch ${marque}\nsleep 2\nkill -9 $$\n`, { mode: 0o755 });
      const base = `tue_${cas}`;
      await pg.creerBase(base);
      const fini = executer("npm", ["run", "restore", "--", sauvegarde, "--force-postgres"], environnement(base, `tue-${cas}`, bin));
      await expect.poll(() => existsSync(marque), { timeout: 60_000 }).toBe(true);
      if (cas === "autre") await sql(base, "create table intruse (id int)");
      if (cas === "muette") await pg.admin(`alter database ${base} with allow_connections false`);
      bilans[cas] = await fini;
    }
    const fichiers = (cas: string) => readdirSync(path.join(dossier, `tue-${cas}`));
    expect(bilans.vide!.out).toMatch(/la base est restée vide et les fichiers copiés ont été retirés/);
    expect(bilans.complete!.out).toMatch(/Restauration terminée\u00a0: la base et 1 fichier/);
    expect(await tables("tue_complete")).toBeGreaterThan(10);
    expect(bilans.autre!.out).toMatch(/ne correspond pas à la sauvegarde\u00a0: un autre programme y a écrit/);
    expect(bilans.muette!.out).toMatch(/on ne sait pas si elle est restaurée\. Les fichiers n'ont pas été mis en place/);
    expect(["vide", "complete", "autre", "muette"].map(fichiers)).toEqual([[], ["media"], [], []]);
    expect(["vide", "complete", "autre", "muette"].map((cas) => bilans[cas]!.code)).toEqual([1, 0, 1, 1]);
    // Après « base vide », on peut vraiment recommencer.
    expect((await lancer("restore", "tue_vide", "tue-vide", [sauvegarde, "--force-postgres"])).out).toMatch(/Restauration terminée/);
  }, DELAI);
});
