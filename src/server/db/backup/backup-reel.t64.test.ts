// T64 : aller-retour réel sur PostgreSQL, avec les vraies commandes de
// package.json. Se passe si PostgreSQL n'est pas installé.
import { spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createAuth } from "@/server/auth/better-auth";
import { createAdmin } from "@/server/auth/bootstrap";
import { LoginRateLimiter } from "@/server/auth/login-rate-limit";
import { createAuthService } from "@/server/auth/session";
import { mediaFilePath } from "@/server/media/paths";
import { demarrerPostgres, POSTGRES_BIN, type PostgresReel } from "@/test-utils/postgres-reel";
import { createDatabase } from "../client";
import { migrateDatabase } from "../migrate-database";
import { EXPECTED_MIGRATIONS } from "../migration-state";
import { seed } from "../seed";
import { listBackups } from "./backup";
import { postgresToolEnv, runTool } from "./common";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const scripts = (JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as { scripts: Record<string, string> }).scripts;
const MOT_DE_PASSE = "Mdp-Factice-64";
const SECRETS = /Mdp-Factice|gerant_base|127\.0\.0\.1/;
const ADMIN = { email: "a@tevee.example.com", password: "mot-de-passe-solide-2026" };
const DELAI = 180_000;

describe.skipIf(!POSTGRES_BIN)("sauvegarde et restauration sur un vrai PostgreSQL", () => {
  let pg: PostgresReel;
  let dossier: string;
  let numero = 0;

  beforeAll(async () => {
    pg = await demarrerPostgres(MOT_DE_PASSE);
  }, DELAI);
  afterAll(() => pg?.arreter());
  afterEach(() => rmSync(dossier, { recursive: true, force: true }));

  async function nouvelleBase(): Promise<string> {
    const nom = `base_${++numero}`;
    await pg.creerBase(nom);
    return pg.url(nom);
  }

  async function lignes(url: string): Promise<Record<string, unknown[]>> {
    const client = postgres(url, { max: 1, onnotice: () => {} });
    try {
      const tables = await client.unsafe(
        "select format('%I.%I', schemaname, tablename) as nom from pg_tables where schemaname in ('public', 'drizzle') order by 1",
      );
      const tout: Record<string, unknown[]> = {};
      for (const { nom } of tables) {
        tout[nom as string] = (await client.unsafe(`select to_jsonb(t)::text as ligne from ${nom} t order by 1`)).map((l) => l.ligne);
      }
      return tout;
    } finally {
      await client.end();
    }
  }

  async function executer(url: string, requete: string) {
    const client = postgres(url, { max: 1, onnotice: () => {} });
    try {
      return [...(await client.unsafe(requete))];
    } finally {
      await client.end();
    }
  }

  function fichiers(racine: string): Record<string, string> {
    return Object.fromEntries(
      readdirSync(racine, { recursive: true, withFileTypes: true })
        .filter((e) => e.isFile())
        .map((e) => path.join(e.parentPath, e.name))
        .sort()
        .map((f) => [path.relative(racine, f), `${readFileSync(f, "utf8")} ${Math.round(lstatSync(f).mtimeMs / 1000)}`]),
    );
  }

  /** Lance la vraie commande npm, réglée seulement par le `.env.local` d'un dossier de test. */
  function lancer(nom: "backup" | "restore", reglages: Record<string, string>, args: string[] = []): Promise<{ code: number | null; out: string }> {
    const cwd = mkdtempSync(path.join(dossier, "cwd-"));
    writeFileSync(path.join(cwd, ".env.local"), Object.entries(reglages).map(([cle, valeur]) => `${cle}=${valeur}\n`).join(""));
    const [programme, ...options] = scripts[nom]!.split(" ");
    // T71 : `node --import tsx`, et non plus `tsx`, qui tuait la commande sur Ctrl+C. Chemins absolus, car `cwd` est ailleurs.
    expect(programme).toBe("node");
    const absolu = (o: string) => (o === "tsx" ? import.meta.resolve("tsx") : o.startsWith("scripts/") ? path.join(ROOT, o) : o);
    const env: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: "production", TSX_TSCONFIG_PATH: path.join(ROOT, "tsconfig.json") };
    for (const cle of ["DATABASE_URL", "STORAGE_DIR", "BACKUP_DIR", "BACKUP_KEEP_DAYS"]) delete env[cle];
    return new Promise((resolve, reject) => {
      const enfant = spawn(
        process.execPath,
        [...options.map(absolu), ...args],
        { cwd, env, stdio: ["ignore", "pipe", "pipe"], timeout: DELAI },
      );
      let out = "";
      enfant.stdout.on("data", (d) => (out += d));
      enfant.stderr.on("data", (d) => (out += d));
      enfant.on("error", reject);
      enfant.on("close", (code) => resolve({ code, out }));
    });
  }

  /** Depuis T71, root ne crée jamais STORAGE_DIR : tests lancés en root, on le crée d'avance, vide. */
  function cibleVide(nom: string): string {
    const cible = path.join(dossier, nom);
    if (process.getuid?.() === 0) mkdirSync(cible);
    return cible;
  }

  async function installation() {
    dossier = mkdtempSync(path.join(os.tmpdir(), "tevee-t64-reel-"));
    const url = await nouvelleBase();
    await migrateDatabase(url);
    await seed(url, { forcePostgres: true });
    await createAdmin(url, ADMIN, { forcePostgres: true });
    const stockage = path.join(dossier, "stockage");
    const sauvegardes = path.join(dossier, "sauvegardes");
    for (const d of ["media/incoming", "thumbnails", "screenshots"]) mkdirSync(path.join(stockage, d), { recursive: true });
    mkdirSync(sauvegardes);
    const medias = (await executer(url, "select id, mime_type from media order by id")).map((m) =>
      mediaFilePath({ id: m.id as string, mimeType: m.mime_type as string })!,
    );
    expect(medias.length).toBeGreaterThan(1);
    medias.forEach((m, i) => {
      writeFileSync(path.join(stockage, m), `contenu ${i} ${"x".repeat(i * 1000)}`);
      utimesSync(path.join(stockage, m), 1_700_000_000.123 + i, 1_700_000_000.123 + i);
    });
    return { url, stockage, sauvegardes, medias };
  }

  it("sauvegarde pendant l'activité, puis restauration : mêmes lignes, mêmes fichiers, comptes utilisables", async () => {
    const { url, stockage, sauvegardes } = await installation();
    const attendus = fichiers(stockage);
    // Envoi en cours, écriture atomique en cours, lien symbolique : jamais copiés.
    writeFileSync(path.join(stockage, "media/incoming/00000000-0000-4000-8000-0000000000aa.part"), "en cours");
    writeFileSync(path.join(stockage, "thumbnails/00000000-0000-4000-8000-0000000000ab.jpg.123.tmp"), "en cours");
    symlinkSync("/etc/hostname", path.join(stockage, "screenshots/lien"));

    const reglages = { DATABASE_URL: url, STORAGE_DIR: stockage, BACKUP_DIR: sauvegardes };
    let actif = true;
    const ecritures = (async () => {
      for (let i = 0; actif; i++) {
        await executer(url, `insert into clients (id, name) values ('activite-${i}', 'Client ${i}')`);
        await new Promise((r) => setTimeout(r, 20));
      }
    })();
    const sauvegarde = await lancer("backup", reglages).finally(() => (actif = false));
    await ecritures;
    expect(sauvegarde.out).toMatch(/Sauvegarde terminée : /);
    expect(sauvegarde.out).toMatch(/1 lien ou fichier spécial de STORAGE_DIR non sauvegardé/);
    expect(sauvegarde.out).not.toMatch(SECRETS);
    expect(sauvegarde.code).toBe(0);

    const [faite] = await listBackups(sauvegardes);
    expect(readdirSync(sauvegardes)).toEqual([path.basename(faite!.folder)]);
    expect(fichiers(path.join(faite!.folder, "fichiers"))).toEqual(attendus);
    expect(faite!.manifest.derniereMigration).toBe(EXPECTED_MIGRATIONS.at(-1));
    for (const e of readdirSync(faite!.folder, { recursive: true, withFileTypes: true })) {
      expect(lstatSync(path.join(e.parentPath, e.name)).mode & 0o777).toBe(e.isDirectory() ? 0o700 : 0o600);
    }
    expect(lstatSync(faite!.folder).mode & 0o777).toBe(0o700);

    const cible = await nouvelleBase();
    const nouveauStockage = cibleVide("nouveau-stockage");
    const restauration = await lancer("restore", { DATABASE_URL: cible, STORAGE_DIR: nouveauStockage }, [faite!.folder, "--force-postgres"]);
    expect(restauration.out).toMatch(/Restauration terminée/);
    expect(restauration.out).toMatch(/pas besoin de « npm run db:migrate »/);
    expect(restauration.out).not.toMatch(/Attention/);
    expect(restauration.out).not.toMatch(SECRETS);
    expect(restauration.code).toBe(0);

    expect(fichiers(nouveauStockage)).toEqual(attendus);
    expect(readdirSync(nouveauStockage)).not.toContain(".restauration-en-cours");
    const { "public.clients": clientsAvant, ...avant } = await lignes(url);
    const { "public.clients": clientsApres, ...apres } = await lignes(cible);
    expect(apres).toEqual(avant);
    expect(clientsApres!.length).toBeGreaterThan(0);
    expect(clientsAvant).toEqual(expect.arrayContaining(clientsApres!));
    expect(await migrateDatabase(cible)).toEqual({ status: "current" });

    const base = createDatabase(cible);
    try {
      const session = createAuthService({ db: base.db, auth: createAuth(base.db), limiter: new LoginRateLimiter() });
      expect((await session.signIn({ ...ADMIN, ip: "203.0.113.5" })).ok).toBe(true);
      expect((await session.signIn({ ...ADMIN, password: "mauvais-mot-de-passe", ip: "203.0.113.5" })).ok).toBe(false);
    } finally {
      await base.close();
    }

    // Une deuxième restauration au même endroit est refusée, et ne change rien.
    const encore = await lancer("restore", { DATABASE_URL: cible, STORAGE_DIR: nouveauStockage }, [faite!.folder, "--force-postgres"]);
    expect(encore.code).toBe(1);
    expect(encore.out).toMatch(/n'est pas vide/);
    const vide = cibleVide("vide");
    const baseOccupee = await lancer("restore", { DATABASE_URL: cible, STORAGE_DIR: vide }, [faite!.folder, "--force-postgres"]);
    expect(baseOccupee.code).toBe(1);
    expect(baseOccupee.out).toMatch(/DATABASE_URL n'est pas vide/);
    expect(existsSync(vide) ? readdirSync(vide) : []).toEqual([]);
    expect(fichiers(nouveauStockage)).toEqual(attendus);
    expect((await lignes(cible))["public.clients"]).toEqual(clientsApres);
  }, DELAI);

  it("base en retard et média sans fichier : signalés, sans échec", async () => {
    const { url, stockage, sauvegardes, medias } = await installation();
    rmSync(path.join(stockage, medias[0]!));
    await executer(url, `delete from drizzle.__drizzle_migrations where created_at = ${EXPECTED_MIGRATIONS.at(-1)}`);
    expect((await lancer("backup", { DATABASE_URL: url, STORAGE_DIR: stockage, BACKUP_DIR: sauvegardes })).code).toBe(0);
    const [faite] = await listBackups(sauvegardes);
    const { code, out } = await lancer("restore", { DATABASE_URL: await nouvelleBase(), STORAGE_DIR: cibleVide("s2") }, [faite!.folder, "--force-postgres"]);
    expect(out).toMatch(/Attention : 1 média de la base n'a pas de fichier/);
    expect(out).toMatch(/avant de démarrer : npm run db:migrate/);
    expect(code).toBe(0);
  }, DELAI);

  it("la restauration échoue en route : base restée vide, dossier des fichiers comme avant", async () => {
    const { url, stockage, sauvegardes } = await installation();
    expect((await lancer("backup", { DATABASE_URL: url, STORAGE_DIR: stockage, BACKUP_DIR: sauvegardes })).code).toBe(0);
    const [faite] = await listBackups(sauvegardes);
    // Utilisateur sans droit de créer dans la base.
    const cible = await nouvelleBase();
    await pg.admin("create role sans_droits login password 'Mdp-Factice-64'");
    const adresse = cible.replace(pg.utilisateur, "sans_droits");
    const vide = path.join(dossier, "vide");
    mkdirSync(vide);
    const { code, out } = await lancer("restore", { DATABASE_URL: adresse, STORAGE_DIR: vide }, [faite!.folder, "--force-postgres"]);
    expect(code).toBe(1);
    expect(out).toMatch(/droits insuffisants sur la base/);
    expect(out).toMatch(/La base est restée vide/);
    expect(out).not.toMatch(/Mdp-Factice|sans_droits|127\.0\.0\.1/);
    expect(readdirSync(vide)).toEqual([]);
    expect(await lignes(cible)).toEqual({});
  }, DELAI);

  it("base vide, mauvais mot de passe : refus clairs, rien d'écrit", async () => {
    const { url, stockage, sauvegardes } = await installation();
    const vide = await lancer("backup", { DATABASE_URL: await nouvelleBase(), STORAGE_DIR: stockage, BACKUP_DIR: sauvegardes });
    expect(vide.code).toBe(1);
    expect(vide.out).toMatch(/est vide : il n'y a rien à sauvegarder/);
    const refuse = await lancer("backup", { DATABASE_URL: url.replace(MOT_DE_PASSE, "Mdp-Factice-faux"), STORAGE_DIR: stockage, BACKUP_DIR: sauvegardes });
    expect(refuse.code).toBe(1);
    expect(refuse.out).toMatch(/PostgreSQL refuse la connexion/);
    expect(refuse.out).not.toMatch(SECRETS);
    expect(readdirSync(sauvegardes)).toEqual([]);
  }, DELAI);

  it("commande du service systemd tuée net en pleine copie : la suivante passe et nettoie", async () => {
    const { url, stockage, sauvegardes } = await installation();
    // Faux pg_dump qui ne finit jamais (la version, elle, est la vraie).
    const bin = path.join(dossier, "bin");
    mkdirSync(bin);
    writeFileSync(path.join(bin, "pg_dump"), `#!/bin/sh\n[ "$1" = --version ] && exec ${POSTGRES_BIN}/pg_dump --version\nexec sleep 60\n`, { mode: 0o755 });
    const reglages = { DATABASE_URL: url, STORAGE_DIR: stockage, BACKUP_DIR: sauvegardes };
    const enfant = spawn(process.execPath, ["--conditions=react-server", "--import", "tsx", "scripts/backup.ts"], {
      cwd: ROOT,
      env: { ...process.env, ...reglages, NODE_ENV: "production", PATH: `${bin}:${process.env.PATH}` },
      stdio: "ignore",
      detached: true, // son groupe : le faux pg_dump s'arrête avec lui
    });
    try {
      await expect.poll(() => readdirSync(sauvegardes).length, { timeout: 60_000 }).toBe(1);
      expect(readdirSync(sauvegardes)[0]).toMatch(/^\.en-cours-/);
      const refusee = await lancer("backup", reglages);
      expect(refusee.out).toMatch(/une autre sauvegarde est déjà en cours/);
      expect(refusee.code).toBe(1);
      expect(readdirSync(sauvegardes)).toHaveLength(1);
    } finally {
      const fini = new Promise((resolve) => enfant.once("exit", resolve));
      process.kill(-enfant.pid!, "SIGKILL");
      await fini;
    }
    expect((await lancer("backup", reglages)).code).toBe(0);
    expect(readdirSync(sauvegardes)).toEqual([expect.stringMatching(/^sauvegarde-/)]);
  }, DELAI);

  it("les programmes de PostgreSQL visent la base de DATABASE_URL, mot de passe spécial compris", async () => {
    dossier = mkdtempSync(path.join(os.tmpdir(), "tevee-t64-reel-"));
    const url = await nouvelleBase();
    await pg.admin("create role special login superuser password 'Mdp@:/#% é'");
    const adresse = url.replace(`${pg.utilisateur}:${MOT_DE_PASSE}`, `special:${encodeURIComponent("Mdp@:/#% é")}`);
    const env = postgresToolEnv(adresse, { PATH: process.env.PATH, PGDATABASE: "autre", PGPASSWORD: "autre" });
    const r = await runTool("pg_dump", ["--no-password", "--schema-only"], { env });
    expect(r.stderr).toBe("");
    expect(r.code).toBe(0);
  }, DELAI);
});
