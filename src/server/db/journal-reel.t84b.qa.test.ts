// QA T84b : migration 0026 sur un vrai PostgreSQL déjà rempli, et sauvegarde
// faite AVANT elle, restaurée puis mise à jour. Se passe si PostgreSQL n'est
// pas installé.
import { spawn } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDataAccess, type AccessContext } from "@/server/auth";
import { writeAudit } from "@/server/auth/audit";
import { demarrerPostgres, POSTGRES_BIN, type PostgresReel } from "@/test-utils/postgres-reel";
import { listBackups } from "./backup/backup";
import { createDatabase, MIGRATIONS_FOLDER } from "./client";
import { migrateDatabase } from "./migrate-database";
import { EXPECTED_MIGRATIONS } from "./migration-state";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const DELAI = 180_000;
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const admin: AccessContext = { userId: "u-admin", role: "admin", clientId: null };
const gerantA: AccessContext = { userId: "u-a", role: "client", clientId: "cA" };
const gerantB: AccessContext = { userId: "u-b", role: "client", clientId: "cB" };

/** Trois transactions anciennes : 400 lignes par date, un tiers pour B, identifiants au hasard. */
const REMPLIR = `
  insert into clients (id, name) values ('cA', 'Le Comptoir'), ('cB', 'Boulangerie Martin');
  insert into users (id, email, name, role, client_id) values
    ('u-admin', 'admin@example.com', 'Admin', 'admin', null), ('u-a', 'a@example.com', 'A', 'client', 'cA'), ('u-b', 'b@example.com', 'B', 'client', 'cB');
  insert into audit_log (id, actor_user_id, client_id, action, target_type, target_id, created_at)
    select md5(d || '-' || i), 'u-admin', case when i % 3 = 0 then 'cB' else 'cA' end, case when i % 2 = 0 then 'client.update' else 'screen.update' end, 'client', d || '-' || i, d::timestamptz
    from unnest(array['2026-03-29T01:00:00.000001Z', '2026-10-25T00:30:00Z', '2026-10-25T01:30:00Z']) d, generate_series(1, 400) i;`;

describe.skipIf(!POSTGRES_BIN)("QA T84b : vrai PostgreSQL", () => {
  let pg: PostgresReel;
  let dossier: string;
  const env = () => ({ STORAGE_DIR: path.join(dossier, "stockage"), BACKUP_DIR: path.join(dossier, "sauvegardes") });
  beforeAll(async () => {
    pg = await demarrerPostgres("Mdp-Factice-84");
    dossier = mkdtempSync(path.join(os.tmpdir(), "tevee-t84b-qa-"));
    mkdirSync(path.join(dossier, "stockage/media"), { recursive: true });
    mkdirSync(path.join(dossier, "sauvegardes"));
  }, DELAI);
  afterAll(async () => {
    await pg?.arreter();
    if (dossier) rmSync(dossier, { recursive: true, force: true });
  });

  /** Base remplie, arrêtée juste avant la migration 0026. */
  async function baseAvant0026(nom: string) {
    await pg.creerBase(nom);
    const copie = path.join(dossier, `drizzle-${nom}`);
    cpSync(MIGRATIONS_FOLDER, copie, { recursive: true });
    const fichier = path.join(copie, "meta/_journal.json");
    const journal = JSON.parse(readFileSync(fichier, "utf8")) as { entries: { tag: string }[] };
    writeFileSync(fichier, JSON.stringify({ ...journal, entries: journal.entries.filter((e) => e.tag < "0026") }));
    const client = postgres(pg.url(nom), { max: 1, onnotice: () => {} });
    try {
      await migrate(drizzle({ client }), { migrationsFolder: copie });
      await client.unsafe(REMPLIR);
    } finally {
      await client.end();
    }
  }
  async function sql<T extends Record<string, unknown>>(base: string, requete: string): Promise<T[]> {
    const client = postgres(pg.url(base), { max: 1, onnotice: () => {} });
    try {
      return (await client.unsafe(requete)).map((r) => ({ ...r })) as T[];
    } finally {
      await client.end();
    }
  }
  /** Date en texte : la microseconde compte. */
  const contenu = (base: string) =>
    sql(base, "select id, actor_user_id, client_id, action, target_id, details::text as details, created_at::text as cree from audit_log order by id");
  const parDefaut = async (base: string) =>
    (await sql<{ d: string }>(base, "select column_default as d from information_schema.columns where table_name = 'audit_log' and column_name = 'created_at'"))[0]!.d;
  const manquantes = EXPECTED_MIGRATIONS.length - 26;

  function lancer(nom: "backup" | "restore", base: string, args: string[] = [], stockage = env().STORAGE_DIR) {
    const enfant = spawn(process.execPath, ["--conditions=react-server", "--import", "tsx", `scripts/${nom}.ts`, ...args], {
      cwd: ROOT,
      env: { ...process.env, ...env(), STORAGE_DIR: stockage, NODE_ENV: "production", DATABASE_URL: pg.url(base), BACKUP_KEEP_DAYS: "14" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    enfant.stdout.on("data", (d) => (out += d));
    enfant.stderr.on("data", (d) => (out += d));
    return new Promise<{ code: number | null; out: string }>((resolve) => enfant.once("close", (code) => resolve({ code, out })));
  }

  /** Lit et écrit par la garde de l'application, comme la page « Journal ». */
  async function verifierJournal(base: string) {
    const handle = createDatabase(pg.url(base));
    try {
      const data = createDataAccess(handle.db);
      const parPages = async (pageSize: number, filtre: { clientId?: string; action?: string } = {}) => {
        const vues: string[] = [];
        for (let page = 1; ; page++) {
          const { rows } = await data.auditLog.search(admin, { page, pageSize, ...filtre });
          if (rows.length === 0) return vues;
          vues.push(...rows.map((r) => r.targetId!));
        }
      };
      const anciennes = await parPages(200);
      expect(anciennes).toHaveLength(1200);
      expect(new Set(anciennes).size).toBe(1200);
      // Les trois dates, de la plus récente à la plus ancienne.
      expect(anciennes.map((t) => t.slice(0, 13)).filter((d, i, tout) => d !== tout[i - 1])).toEqual(["2026-10-25T01", "2026-10-25T00", "2026-03-29T01"]);
      expect(await parPages(37)).toEqual(anciennes);
      const deB = anciennes.filter((t) => Number(t.split("-").at(-1)) % 3 === 0);
      expect(await parPages(37, { clientId: "cB" })).toEqual(deB);
      expect(await parPages(50, { clientId: "cB", action: "client.update" })).toEqual(deB.filter((t) => Number(t.split("-").at(-1)) % 2 === 0));

      // Une seule transaction, deux clients mêlés : la dernière écrite d'abord.
      await handle.db.transaction(async (tx) => {
        for (let i = 0; i < 90; i++) {
          await writeAudit(tx, admin, { action: "client.update", targetType: "client", targetId: `neuve-${i}`, clientId: i % 2 ? "cA" : "cB" });
        }
      });
      const neuves = Array.from({ length: 90 }, (_, i) => `neuve-${89 - i}`);
      expect(await parPages(37)).toEqual([...neuves, ...anciennes]);
      expect((await data.auditLog.list(gerantA, { limit: 45 })).map((r) => r.targetId)).toEqual(neuves.filter((t) => Number(t.slice(6)) % 2 === 1));
      expect((await data.auditLog.list(gerantB, { limit: 45 })).map((r) => r.targetId)).toEqual(neuves.filter((t) => Number(t.slice(6)) % 2 === 0));
      expect((await data.auditLog.list(gerantB, { limit: 500 })).every((r) => r.clientId === "cB")).toBe(true);
    } finally {
      await handle.close();
    }
  }

  it("base remplie puis mise à jour : lignes intactes à la microseconde, journal complet et dans l'ordre", async () => {
    await baseAvant0026("remplie");
    const avant = await contenu("remplie");
    expect(await parDefaut("remplie")).toBe("now()");
    expect(await migrateDatabase(pg.url("remplie"))).toEqual({ status: "applied", count: manquantes });
    expect(await contenu("remplie")).toEqual(avant);
    expect(await parDefaut("remplie")).toBe("clock_timestamp()");
    expect(await migrateDatabase(pg.url("remplie"))).toEqual({ status: "current" });
    await verifierJournal("remplie");
  }, DELAI);

  it("mise à jour pendant qu'une action écrit dans le journal : elle attend, rien n'est perdu", async () => {
    await baseAvant0026("occupee");
    const client = postgres(pg.url("occupee"), { max: 1, onnotice: () => {} });
    try {
      let finie = false;
      let migration!: Promise<unknown>;
      await client.begin(async (tx) => {
        await tx`insert into audit_log (id, actor_user_id, client_id, action, target_type) values ('en-cours', 'u-admin', 'cA', 'x', 'client')`;
        migration = migrateDatabase(pg.url("occupee")).finally(() => (finie = true));
        await pause(1500);
        expect(finie).toBe(false);
        await tx`insert into audit_log (id, actor_user_id, client_id, action, target_type) values ('en-cours-2', 'u-admin', 'cA', 'x', 'client')`;
      });
      expect(await migration).toEqual({ status: "applied", count: manquantes });
    } finally {
      await client.end();
    }
    expect(await sql("occupee", "select id from audit_log where id like 'en-cours%' order by id")).toEqual([{ id: "en-cours" }, { id: "en-cours-2" }]);
  }, DELAI);

  it("sauvegarde faite avant 0026, restaurée dans une base neuve, puis mise à jour", async () => {
    await baseAvant0026("ancienne");
    writeFileSync(path.join(env().STORAGE_DIR, "media/a.jpg"), "contenu");
    const avant = await contenu("ancienne");
    const faite = await lancer("backup", "ancienne");
    expect(faite.out).toMatch(/Sauvegarde terminée/);
    expect(faite.code).toBe(0);
    const [{ folder }] = (await listBackups(env().BACKUP_DIR)) as [{ folder: string }];

    await pg.creerBase("neuve");
    const cible = path.join(dossier, "stockage-neuf");
    mkdirSync(cible);
    const restauree = await lancer("restore", "neuve", [folder, "--force-postgres"], cible);
    // La commande dit de mettre la base à niveau.
    expect(restauree.out).toMatch(/Restauration terminée[\s\S]*npm run db:migrate/);
    expect(restauree.code).toBe(0);
    expect(readFileSync(path.join(cible, "media/a.jpg"), "utf8")).toBe("contenu");
    expect(await contenu("neuve")).toEqual(avant);
    expect(await parDefaut("neuve")).toBe("now()");

    expect(await migrateDatabase(pg.url("neuve"))).toEqual({ status: "applied", count: manquantes });
    expect(await contenu("neuve")).toEqual(avant);
    expect(await parDefaut("neuve")).toBe("clock_timestamp()");
    await verifierJournal("neuve");
  }, DELAI);
});
