// QA T64 : le parcours « Revenir en arrière » du guide, rejoué avec ses propres
// commandes SQL sur un vrai PostgreSQL, et les arrêts brutaux. Se passe si
// PostgreSQL n'est pas installé.
import { spawn, type ChildProcess } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { demarrerPostgres, POSTGRES_BIN, type PostgresReel } from "@/test-utils/postgres-reel";
import { MIGRATIONS_FOLDER } from "../client";
import { migrateDatabase } from "../migrate-database";
import { listBackups } from "./backup";
import { listFiles } from "./common";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const SPECIAL = "Qa64 $'/:@#%\\é"; // mot de passe réel ; encodé dans l'adresse
const TRACE = /Qa64/;
const DELAI = 180_000;
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe.skipIf(!POSTGRES_BIN)("QA : vrai PostgreSQL", () => {
  let pg: PostgresReel;
  let dossier: string;
  let stockage: string;
  let sauvegardes: string;
  const enfants = new Set<ChildProcess>();

  beforeAll(async () => {
    pg = await demarrerPostgres("Mdp-Factice-64");
    await pg.admin(`create role tevee login password '${SPECIAL.replaceAll("'", "''")}'`);
  }, DELAI);
  afterAll(() => pg?.arreter());
  beforeEach(() => {
    dossier = mkdtempSync(path.join(os.tmpdir(), "tevee-t64-qa-reel-"));
    stockage = path.join(dossier, "stockage");
    sauvegardes = path.join(dossier, "sauvegardes");
    mkdirSync(path.join(stockage, "media/incoming"), { recursive: true });
    mkdirSync(sauvegardes);
  });
  afterEach(() => {
    for (const e of enfants) e.kill("SIGKILL");
    enfants.clear();
    rmSync(dossier, { recursive: true, force: true });
  });

  const adresse = (base: string) => `postgres://tevee:${encodeURIComponent(SPECIAL).replaceAll("'", "%27")}@127.0.0.1:${pg.port}/${base}`;
  const creer = (base: string) => pg.admin(`create database "${base}" owner tevee template template0`);

  async function sql(base: string, requete: string) {
    const client = postgres(adresse(base), { max: 1, onnotice: () => {} });
    try {
      return [...(await client.unsafe(requete))];
    } finally {
      await client.end();
    }
  }

  /** Base à l'avant-dernière version de l'application (toutes les migrations sauf la dernière). */
  async function migrerSaufLaDerniere(base: string) {
    const copie = path.join(dossier, "drizzle");
    cpSync(MIGRATIONS_FOLDER, copie, { recursive: true });
    const fichier = path.join(copie, "meta/_journal.json");
    const journal = JSON.parse(readFileSync(fichier, "utf8")) as { entries: unknown[] };
    writeFileSync(fichier, JSON.stringify({ ...journal, entries: journal.entries.slice(0, -1) }));
    const client = postgres(adresse(base), { max: 1, onnotice: () => {} });
    try {
      await migrate(drizzle({ client }), { migrationsFolder: copie });
    } finally {
      await client.end();
    }
  }

  function lancer(nom: "backup" | "restore", base: string, args: string[] = []) {
    const enfant = spawn(process.execPath, ["--conditions=react-server", "--import", "tsx", `scripts/${nom}.ts`, ...args], {
      cwd: ROOT,
      env: { ...process.env, NODE_ENV: "production", DATABASE_URL: adresse(base), STORAGE_DIR: stockage, BACKUP_DIR: sauvegardes, BACKUP_KEEP_DAYS: "14" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    enfants.add(enfant);
    let out = "";
    enfant.stdout.on("data", (d) => (out += d));
    enfant.stderr.on("data", (d) => (out += d));
    const fini = new Promise<{ code: number | null; out: string }>((resolve) =>
      enfant.once("exit", (code) => setImmediate(() => resolve({ code, out }))),
    );
    return { enfant, fini };
  }

  /** Lignes de commande visibles dans `ps` pour les programmes de PostgreSQL visant ce dossier. */
  function commandesVisibles(): string[] {
    return readdirSync("/proc")
      .filter((p) => /^\d+$/.test(p))
      .flatMap((p) => {
        try {
          return [readFileSync(`/proc/${p}/cmdline`, "utf8").replaceAll("\0", " ")];
        } catch {
          return [];
        }
      })
      .filter((c) => c.includes(dossier) && /pg_(dump|restore)/.test(c));
  }

  /**
   * Attend que pg_dump ou pg_restore soit arrêté par `bloquer` (vu dans la base
   * elle-même), et rend toutes les lignes de commande vues dans `ps` entre-temps,
   * une par une. T83a : la première apparition dans `ps` ne suffit pas.
   * `/usr/bin/pg_dump` est un petit programme qui se remplace par le vrai ; à cet
   * instant sa ligne de commande est vide. Une fois bloqué, le vrai ne bouge plus.
   */
  async function vuesJusquAuBlocage(base: string, programme: "pg_dump" | "pg_restore"): Promise<string[]> {
    const vues = new Set<string>();
    const client = postgres(adresse(base), { max: 1, onnotice: () => {} });
    try {
      await expect
        .poll(
          async () => {
            for (const c of commandesVisibles()) vues.add(c);
            const bloques = await client`select 1 from pg_stat_activity
              where datname = current_database() and application_name = ${programme} and wait_event_type = 'Lock'`;
            return bloques.length;
          },
          { timeout: 60_000, interval: 10 },
        )
        .toBe(1);
    } finally {
      await client.end();
    }
    const bloque = commandesVisibles();
    expect(bloque, `${programme} bloqué, absent de ps`).not.toEqual([]);
    return [...new Set([...vues, ...bloque])];
  }

  /** Bloque pg_dump ou pg_restore tant que la transaction n'est pas rendue. */
  async function bloquer(base: string, requete: string) {
    const client = postgres(adresse(base), { max: 1, onnotice: () => {} });
    const reservee = await client.reserve();
    await reservee.unsafe("begin");
    await reservee.unsafe(requete);
    return async () => {
      await reservee.unsafe("rollback");
      reservee.release();
      await client.end();
    };
  }

  it("guide « Revenir en arrière » puis abandon : anciennes données intactes, base plus ancienne remise à niveau, mot de passe absent de ps", async () => {
    const guide = readFileSync(path.join(ROOT, "docs/installation.md"), "utf8");
    const section = guide.slice(guide.indexOf("\n## Revenir en arrière"), guide.indexOf("\n## Pannes courantes"));
    const jour = "20261217_0430";
    const renommages = [...section.matchAll(/psql -c "(ALTER DATABASE [^"]+)"/g)].map((m) => m[1]!.replace("$JOUR", jour).replace(/DATE/, jour));
    expect(renommages).toHaveLength(3);

    await creer("tevee");
    await migrerSaufLaDerniere("tevee");
    await sql("tevee", "insert into clients (id, name) values ('c1', 'Boulangerie d''Été « 7 »')");
    writeFileSync(path.join(stockage, "media/a.jpg"), "avant");

    const liberer = await bloquer("tevee", "lock table clients in access exclusive mode");
    const sauvegarde = lancer("backup", "tevee");
    const vues = await vuesJusquAuBlocage("tevee", "pg_dump");
    for (const vue of vues) expect(vue).toMatch(/pg_dump --format=custom/);
    expect(vues.join("\n")).not.toMatch(TRACE);
    await liberer();
    const faite = await sauvegarde.fini;
    expect(faite.out).not.toMatch(TRACE);
    expect(faite.code).toBe(0);
    const folder = (await listBackups(sauvegardes))[0]!.folder;

    // La « nouvelle version » : mise à jour, puis activité à ne pas perdre.
    expect(await migrateDatabase(adresse("tevee"))).toEqual({ status: "applied", count: 1 });
    await sql("tevee", "insert into clients (id, name) values ('c2', 'Après')");
    writeFileSync(path.join(stockage, "media/b.jpg"), "après");

    // Étape 1 du guide.
    await pg.admin(renommages[0]!);
    await creer("tevee");
    renameSync(stockage, `${stockage}.avant-retour`);
    mkdirSync(stockage, { mode: 0o750 });
    // La sauvegarde de nuit tombe au mauvais moment : elle refuse la base vide, rien n'est chassé.
    const nuit = await lancer("backup", "tevee").fini;
    expect(nuit.code).toBe(1);
    expect(nuit.out).toMatch(/est vide/);

    const restauree = await lancer("restore", "tevee", [folder, "--force-postgres"]).fini;
    expect(restauree.out).toMatch(/Restauration terminée[\s\S]*npm run db:migrate/);
    expect(restauree.out).not.toMatch(TRACE);
    expect(restauree.code).toBe(0);
    expect(await migrateDatabase(adresse("tevee"))).toEqual({ status: "applied", count: 1 });
    expect((await sql("tevee", "select id, name from clients")).map((c) => ({ ...c }))).toEqual([{ id: "c1", name: "Boulangerie d'Été « 7 »" }]);
    expect(readdirSync(path.join(stockage, "media"))).toEqual(["a.jpg"]);

    // « Pour abandonner et tout remettre comme avant ce retour ».
    await pg.admin(renommages[1]!);
    await pg.admin(renommages[2]!);
    expect((await sql("tevee", "select id from clients order by id")).map((c) => c.id)).toEqual(["c1", "c2"]);
    expect(readdirSync(`${stockage}.avant-retour/media`).sort()).toEqual(["a.jpg", "b.jpg", "incoming"]);
    expect(await migrateDatabase(adresse("tevee"))).toEqual({ status: "current" });
  }, DELAI);

  it("envois et suppressions sans arrêt, arrêts brutaux répétés : toute sauvegarde au nom définitif est complète", async () => {
    await creer("activite");
    await migrateDatabase(adresse("activite"));
    for (let i = 0; i < 1500; i++) writeFileSync(path.join(stockage, `media/fixe-${i}.jpg`), `contenu ${i}`.repeat(50));
    let actif = true;
    const activite = (async () => {
      for (let i = 0; actif; i++) {
        const provisoire = path.join(stockage, `media/incoming/${i}.part`);
        writeFileSync(provisoire, "x".repeat((i % 7) * 10_000));
        renameSync(provisoire, path.join(stockage, `media/envoi-${i}.jpg`));
        if (i >= 20) rmSync(path.join(stockage, `media/envoi-${i - 20}.jpg`));
        await pause(1);
      }
    })();
    const enCours = () => readdirSync(sauvegardes).some((n) => n.startsWith(".en-cours-"));
    try {
      for (const delai of [0, 60, 150, 300, 500]) {
        const { enfant, fini } = lancer("backup", "activite");
        await Promise.race([fini, expect.poll(enCours, { timeout: 60_000, interval: 5 }).toBe(true)]);
        await pause(delai);
        enfant.kill("SIGKILL");
        await fini;
      }
      for (let i = 0; i < 2; i++) {
        const { code, out } = await lancer("backup", "activite").fini;
        expect(out).toMatch(/Sauvegarde terminée/);
        expect(code).toBe(0);
      }
    } finally {
      actif = false;
      await activite;
    }
    expect(enCours()).toBe(false);
    const faites = await listBackups(sauvegardes);
    expect(faites).toHaveLength(readdirSync(sauvegardes).length);
    expect(faites.length).toBeGreaterThanOrEqual(2);
    for (const { folder, manifest } of faites) {
      const { files, bytes } = await listFiles(path.join(folder, "fichiers"));
      expect({ nombre: files.length, octets: bytes }).toEqual(manifest.fichiers);
      expect(files.some((f) => f.relative.includes("incoming"))).toBe(false);
      expect(files.filter((f) => f.relative.startsWith("media/fixe-"))).toHaveLength(1500);
    }
  }, DELAI);

  it("restauration arrêtée en pleine base : rien d'annoncé, rien d'abîmé, on recommence", async () => {
    await creer("source");
    await migrateDatabase(adresse("source"));
    writeFileSync(path.join(stockage, "media/a.jpg"), "contenu");
    expect((await lancer("backup", "source").fini).code).toBe(0);
    const folder = (await listBackups(sauvegardes))[0]!.folder;
    stockage = path.join(dossier, "cible");
    mkdirSync(stockage);
    await creer("cible");
    for (const signal of ["SIGTERM", "SIGKILL"] as const) {
      const liberer = await bloquer("cible", "create schema drizzle"); // pg_restore attend ici
      const { enfant, fini } = lancer("restore", "cible", [folder, "--force-postgres"]);
      const vues = await vuesJusquAuBlocage("cible", "pg_restore");
      expect(vues.some((c) => /pg_restore --single/.test(c))).toBe(true);
      expect(vues.join("\n")).not.toMatch(TRACE);
      if (signal === "SIGKILL") {
        // Arrêt de tout le service : pg_restore meurt aussi. T84b : s'il était
        // manqué, il finirait seul la restauration, et la reprise trouverait une base pleine.
        let arretes = 0;
        for (const p of readdirSync("/proc").filter((n) => /^\d+$/.test(n))) {
          try {
            const commande = readFileSync(`/proc/${p}/cmdline`, "utf8");
            if (commande.includes(dossier) && commande.includes("pg_restore") && process.kill(Number(p), "SIGKILL")) arretes++;
          } catch {
            // déjà fini
          }
        }
        expect(arretes, "pg_restore en marche, à arrêter").toBe(1);
      }
      enfant.kill(signal);
      const { code, out } = await fini;
      await liberer();
      expect(code).not.toBe(0);
      expect(out).not.toMatch(/Restauration terminée/);
      expect(existsSync(path.join(stockage, "media"))).toBe(false);
      await expect.poll(async () => (await sql("cible", "select count(*)::int as n from pg_tables where schemaname = 'public'"))[0]!.n).toBe(0);
    }
    const reprise = await lancer("restore", "cible", [folder, "--force-postgres"]).fini;
    expect(reprise.out).toMatch(/Restauration terminée/);
    expect(reprise.code).toBe(0);
    expect(readdirSync(stockage)).toEqual(["media"]);
  }, DELAI);
});
