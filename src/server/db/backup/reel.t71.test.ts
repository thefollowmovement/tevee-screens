// T71 sur un vrai PostgreSQL, avec les vrais scripts : médias sans fichier,
// root sans STORAGE_DIR, arrêt juste après l'enregistrement de la base. Se
// passe si PostgreSQL n'est pas installé.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { demarrerPostgres, POSTGRES_BIN, type PostgresReel } from "@/test-utils/postgres-reel";
import { migrateDatabase } from "../migrate-database";
import { listBackups } from "./backup";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const DELAI = 180_000;

describe.skipIf(!POSTGRES_BIN)("T71 : vrai PostgreSQL", () => {
  let pg: PostgresReel;
  let dossier: string;
  let sauvegardes: string;
  let sauvegarde: string;

  beforeAll(async () => {
    pg = await demarrerPostgres("Mdp-Factice-71");
    dossier = mkdtempSync(path.join(os.tmpdir(), "tevee-t71-reel-"));
    sauvegardes = path.join(dossier, "sauvegardes");
    mkdirSync(sauvegardes);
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

  function lancer(nom: "backup" | "restore", base: string, stockage: string, args: string[] = [], bin?: string) {
    const enfant = spawn(process.execPath, ["--conditions=react-server", "--import", "tsx", `scripts/${nom}.ts`, ...args], {
      cwd: ROOT,
      env: { ...process.env, NODE_ENV: "production", DATABASE_URL: pg.url(base), STORAGE_DIR: stockage, BACKUP_DIR: sauvegardes, ...(bin && { PATH: `${bin}:${process.env.PATH}` }) },
      stdio: ["ignore", "pipe", "pipe"],
      timeout: DELAI,
    });
    let out = "";
    enfant.stdout.on("data", (d) => (out += d));
    enfant.stderr.on("data", (d) => (out += d));
    return { enfant, fini: new Promise<{ code: number | null; out: string }>((resolve) => enfant.once("close", (code) => resolve({ code, out }))) };
  }

  it("npm run backup dit combien de médias n'ont pas de fichier, sans échouer ; version du serveur notée", async () => {
    const stockage = path.join(dossier, "stockage");
    mkdirSync(path.join(stockage, "media"), { recursive: true });
    await pg.creerBase("source");
    await migrateDatabase(pg.url("source"));
    await sql("source", "insert into clients (id, name) values ('c1', 'Le Comptoir')");
    const ids = ["1", "2", "3"].map((n) => `00000000-0000-4000-8000-00000000000${n}`);
    for (const id of ids) {
      await sql("source", `insert into media (id, client_id, name, type, mime_type, size_bytes) values ('${id}', 'c1', 'm', 'image', 'image/jpeg', 1)`);
    }
    writeFileSync(path.join(stockage, "media", `${ids[0]}.jpg`), "x");
    const { code, out } = await lancer("backup", "source", stockage).fini;
    expect(out).toMatch(/Attention\u00a0: 2 médias de la base n'ont pas de fichier dans STORAGE_DIR/);
    expect(out).toMatch(/Sauvegarde terminée/);
    expect(code).toBe(0);
    const [faite] = await listBackups(sauvegardes);
    const [serveur] = await sql("source", "select current_setting('server_version_num')::int / 10000 as v");
    expect(faite!.manifest.versionServeur).toBe(serveur!.v);
    sauvegarde = faite!.folder;
  }, DELAI);

  it.skipIf(process.getuid?.() !== 0)("restauration en root, STORAGE_DIR absent : refus, ni dossier créé, ni base touchée", async () => {
    await pg.creerBase("root");
    const absent = path.join(dossier, "absent");
    const { code, out } = await lancer("restore", "root", absent, [sauvegarde, "--force-postgres"]).fini;
    expect(code).toBe(1);
    expect(out).toMatch(/ne lancez pas la restauration avec sudo.*Rien n'a été créé/);
    expect(existsSync(absent)).toBe(false);
    expect(await sql("root", "select 1 from pg_tables where schemaname = 'public'")).toEqual([]);
  }, DELAI);

  it("SIGTERM une fois la base enregistrée : les fichiers sont mis en place et le message dit l'état réel", async () => {
    // Le vrai pg_restore, puis une attente : l'arrêt tombe après l'enregistrement de la base.
    const bin = path.join(dossier, "bin");
    const marque = path.join(dossier, "enregistree");
    mkdirSync(bin);
    writeFileSync(
      path.join(bin, "pg_restore"),
      `#!/bin/sh\n[ "$1" = --version ] && exec ${POSTGRES_BIN}/pg_restore --version\n${POSTGRES_BIN}/pg_restore "$@" || exit 1\ntouch ${marque}\nexec >&- 2>&-\nexec sleep 60\n`,
      { mode: 0o755 },
    );
    await pg.creerBase("cible");
    const cible = path.join(dossier, "cible");
    mkdirSync(cible);
    const { enfant, fini } = lancer("restore", "cible", cible, [sauvegarde, "--force-postgres"], bin);
    await expect.poll(() => existsSync(marque), { timeout: 60_000 }).toBe(true);
    enfant.kill("SIGTERM");
    const { code, out } = await fini;
    expect(out).toMatch(/Restauration terminée\u00a0: la base et 1 fichier/);
    expect(out).toMatch(/Arrêt demandé trop tard\u00a0: la base était déjà restaurée/);
    expect(code).toBe(0);
    expect(readdirSync(cible)).toEqual(["media"]);
    expect((await sql("cible", "select count(*)::int as n from media"))[0]!.n).toBe(3);
  }, DELAI);
});
