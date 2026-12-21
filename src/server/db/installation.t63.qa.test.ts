// T63, QA : cas limites de la mise à jour de la base et du démarrage, et
// cohérence du guide docs/installation.md avec le code. Les pannes de
// PostgreSQL sont jouées par un petit faux serveur local (vrai protocole).
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { assertAuthConfig } from "@/server/auth/config";
import { exitOnOutdatedDatabase } from "@/server/auth/startup";
import { MAX_VIDEO_BYTES } from "@/server/media/formats";
import { assertXiboClientSecret } from "@/server/xibo/secret";
import { createDatabase } from "./client";
import { checkPersistentDatabaseUrl } from "./database-url";
import { migrateDatabase } from "./migrate-database";
import { describeDatabaseError, EXPECTED_MIGRATIONS, isDatabaseUnreachable, readPostgresMigrationState } from "./migration-state";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const DERNIERE = EXPECTED_MIGRATIONS.at(-1)!;
const SECRETS = /Mdp-Factice|gerant_base|127\.0\.0\.1|localhost/;

const aFermer: (() => void)[] = [];
afterEach(() => {
  for (const fermer of aFermer.splice(0)) fermer();
  vi.unstubAllEnvs();
});

/** Faux PostgreSQL : `null` = accepte la connexion et ne répond jamais ; sinon refuse avec ce code. */
async function fauxPostgres(code: string | null): Promise<{ url: string; connexions: () => number }> {
  let connexions = 0;
  const prises = new Set<net.Socket>();
  const serveur = net.createServer((prise) => {
    connexions += 1;
    prises.add(prise);
    prise.on("error", () => {});
    prise.once("data", () => {
      if (code === null) return;
      const corps = Buffer.from(`SFATAL\0VFATAL\0C${code}\0Mrefus pour gerant_base Mdp-Factice\0\0`);
      const entete = Buffer.alloc(5);
      entete.write("E");
      entete.writeInt32BE(corps.length + 4, 1);
      prise.end(Buffer.concat([entete, corps]));
    });
  });
  await new Promise<void>((pret) => serveur.listen(0, "127.0.0.1", pret));
  aFermer.push(() => {
    for (const prise of prises) prise.destroy();
    serveur.close();
  });
  const { port } = serveur.address() as net.AddressInfo;
  return { url: `postgres://gerant_base:Mdp-Factice@127.0.0.1:${port}/tevee`, connexions: () => connexions };
}

async function demarrerApp(url: string) {
  vi.stubEnv("DATABASE_URL", url);
  const exit = vi.fn();
  const avertissements: string[] = [];
  const debut = Date.now();
  await exitOnOutdatedDatabase(exit, (m) => void avertissements.push(m), { totalMs: 1_500, attemptMs: 400, pauseMs: 100 });
  return { exit, avertissements, duree: Date.now() - debut };
}

describe("PostgreSQL en panne (faux serveur)", () => {
  it.each([
    ["28P01", /mot de passe/],
    ["3D000", /n'existe pas/],
    ["57P03", /ne répond pas/],
  ])("refus %s : db:migrate échoue avec un message sans l'adresse", async (code, attendu) => {
    const { url } = await fauxPostgres(code);
    const erreur = await migrateDatabase(url).then(
      () => null,
      (e: unknown) => e,
    );
    expect(erreur).not.toBeNull();
    expect(describeDatabaseError(erreur)).toMatch(attendu);
    expect(describeDatabaseError(erreur)).not.toMatch(SECRETS);
  }, 30_000);

  it("serveur muet : la lecture de l'état rend la main au délai demandé", async () => {
    const { url } = await fauxPostgres(null);
    const debut = Date.now();
    const erreur = await readPostgresMigrationState(url, 500).catch((e: unknown) => e);
    expect(isDatabaseUnreachable(erreur)).toBe(true);
    expect(Date.now() - debut).toBeLessThan(4_000);
  }, 30_000);

  it("serveur muet : l'app réessaie, puis démarre quand même, sans blocage", async () => {
    const { url, connexions } = await fauxPostgres(null);
    const { exit, avertissements, duree } = await demarrerApp(url);
    expect(exit).not.toHaveBeenCalled();
    expect(connexions()).toBeGreaterThan(1);
    expect(duree).toBeLessThan(8_000);
    expect(avertissements).toHaveLength(1);
    expect(avertissements[0]).toMatch(/démarre quand même/);
    expect(avertissements[0]).not.toMatch(SECRETS);
  }, 30_000);

  it("PostgreSQL en cours de démarrage (57P03) : réessayé ; mauvais mot de passe : un seul essai", async () => {
    const demarre = await fauxPostgres("57P03");
    expect((await demarrerApp(demarre.url)).exit).not.toHaveBeenCalled();
    expect(demarre.connexions()).toBeGreaterThan(1);
    const refuse = await fauxPostgres("28P01");
    const { exit, avertissements } = await demarrerApp(refuse.url);
    expect(exit).not.toHaveBeenCalled();
    expect(refuse.connexions()).toBe(1);
    expect(avertissements[0]).toMatch(/mot de passe/);
    expect(avertissements[0]).not.toMatch(SECRETS);
  }, 30_000);

  it.each(["postgres://gerant_base:Mdp-Factice@localhost:1/b", "postgres://gerant_base:Mdp-Factice/x@127.0.0.1:1/b", "postgres://gerant_base:Mdp-Factice@127.0.0.1:port/b"])(
    "adresse fausse ou mal écrite : message connu, sans rien recopier",
    async (url) => {
      const erreur = await migrateDatabase(url).catch((e: unknown) => e);
      expect(describeDatabaseError(erreur)).toMatch(/DATABASE_URL/);
      expect(describeDatabaseError(erreur)).not.toMatch(SECRETS);
    },
    30_000,
  );
});

describe("migration qui échoue, base plus récente (PGlite sur disque)", () => {
  async function base() {
    const dossier = mkdtempSync(path.join(os.tmpdir(), "tevee-t63-qa-"));
    aFermer.push(() => rmSync(dossier, { recursive: true, force: true }));
    const url = `pglite:${path.join(dossier, "base")}`;
    await migrateDatabase(url);
    const executer = async (requete: string) => {
      const handle = createDatabase(url);
      try {
        return ((await handle.db.execute(sql.raw(requete))) as unknown as { rows: Record<string, unknown>[] }).rows;
      } finally {
        await handle.close();
      }
    };
    return { url, executer };
  }
  const COMPTE = "select count(*)::int as n from drizzle.__drizzle_migrations";

  it("une mise à jour échoue en route : rien n'est enregistré, erreur sans requête, nouvel essai possible", async () => {
    const { url, executer } = await base();
    // Les deux dernières sont déjà en place mais plus enregistrées : 0025 échoue (colonne déjà là).
    // T84b : pas la dernière seule, car 0026 ne change qu'une valeur par défaut et se rejoue sans erreur.
    await executer(`delete from drizzle.__drizzle_migrations where created_at >= ${EXPECTED_MIGRATIONS.at(-2)}`);
    for (let essai = 0; essai < 2; essai++) {
      const erreur = await migrateDatabase(url).catch((e: unknown) => e);
      expect(describeDatabaseError(erreur)).toMatch(/^erreur inattendue de la base de données \(code (42P07|42701|42710)\)\.$/);
    }
    expect(await executer(COMPTE)).toEqual([{ n: EXPECTED_MIGRATIONS.length - 2 }]);
  }, 60_000);

  it("base plus récente que le code : db:migrate n'écrit rien", async () => {
    const { url, executer } = await base();
    await executer(`insert into drizzle.__drizzle_migrations (hash, created_at) values ('futur', ${DERNIERE + 1})`);
    expect(await migrateDatabase(url)).toEqual({ status: "newer" });
    expect(await executer(COMPTE)).toEqual([{ n: EXPECTED_MIGRATIONS.length + 1 }]);
  }, 60_000);
});

describe("docs/installation.md suit le code", () => {
  const guide = readFileSync(path.join(ROOT, "docs/installation.md"), "utf8");
  const exemple = readFileSync(path.join(ROOT, ".env.example"), "utf8");
  const blocs = (langue: string) => [...guide.matchAll(new RegExp("```" + langue + "\\n([\\s\\S]*?)```", "g"))].map((m) => m[1]!);
  const reglages = Object.fromEntries(
    blocs("bash")
      .find((b) => b.startsWith("DATABASE_URL="))!
      .trim()
      .split("\n")
      .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
  );

  it("les commandes npm citées existent", () => {
    const { scripts } = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as { scripts: Record<string, string> };
    const citees = new Set([...guide.matchAll(/npm run ([\w:-]+)/g)].map((m) => m[1]!));
    expect(citees.size).toBeGreaterThanOrEqual(3);
    expect([...citees].filter((nom) => !(nom in scripts))).toEqual([]);
    // Hors commentaires : le guide écrit « jamais --omit=dev » derrière un #.
    expect(blocs("bash").join("\n")).not.toMatch(/^npm ci[^#\n]*--omit/m);
  });

  it("les réglages du guide existent et passent les contrôles du démarrage en production", () => {
    for (const nom of Object.keys(reglages)) expect(exemple).toMatch(new RegExp(`^${nom}=`, "m"));
    expect(() => assertAuthConfig({ ...reglages, NODE_ENV: "production", BETTER_AUTH_SECRET: "s".repeat(44) })).not.toThrow();
    expect(checkPersistentDatabaseUrl(reglages.DATABASE_URL, "production")).toBe(reglages.DATABASE_URL);
    expect(() => assertXiboClientSecret(reglages.XIBO_CLIENT_SECRET!)).not.toThrow();
    expect(path.isAbsolute(reglages.STORAGE_DIR!)).toBe(true);
  });

  it("nginx laisse passer la plus grosse vidéo acceptée, et transmet les en-têtes lus par l'app", () => {
    const [nginx] = blocs("nginx");
    const limite = Number(/client_max_body_size (\d+)m;/.exec(nginx!)![1]) * 1024 * 1024;
    expect(limite).toBeGreaterThan(MAX_VIDEO_BYTES);
    for (const entete of ["Host", "X-Forwarded-Host", "X-Forwarded-For"]) expect(nginx).toContain(`proxy_set_header ${entete} `);
  });

  it("mise à jour dans l'ordre : arrêt, sauvegarde, code, npm ci, migration, construction, redémarrage", () => {
    const partie = guide.slice(guide.indexOf("## Mettre à jour"), guide.indexOf("## Revenir en arrière"));
    const commandes = [...partie.matchAll(/```bash\n([\s\S]*?)```/g)].map((m) => m[1]).join("\n");
    const ordre = ["systemctl stop tevee-app tevee-worker", "npm run backup", "git pull", "npm ci", "npm run db:migrate", "npm run build", "systemctl start tevee-app tevee-worker"];
    const places = ordre.map((c) => commandes.indexOf(c));
    expect(places).not.toContain(-1);
    expect(places).toEqual([...places].sort((a, b) => a - b));
  });

  it("les messages cités dans « Pannes courantes » sont ceux du code", () => {
    const sources = ["src/server/db/migration-state.ts", "src/server/db/database-url.ts", "src/server/auth/startup.ts", "src/worker/lock.ts", "src/i18n/fr.ts", "src/server/db/backup/backup.ts"]
      .map((f) => readFileSync(path.join(ROOT, f), "utf8"))
      .join("\n");
    const pannes = guide.slice(guide.indexOf("## Pannes courantes"));
    for (const message of [
      "La base de données est en retard",
      "La base de données est plus récente",
      "la base de données ne répond pas",
      "PostgreSQL refuse la connexion",
      "droits insuffisants",
      "DATABASE_URL manquant",
      "Configuration invalide, le serveur ne démarre pas",
      "Un autre worker tourne déjà sur cette base",
      "Envoi refusé par sécurité",
      "BACKUP_DIR manquant",
      "le dossier des sauvegardes (BACKUP_DIR) n'existe pas",
      "pas assez de place pour la sauvegarde",
    ]) {
      expect(pannes).toContain(message);
      expect(sources).toContain(message);
    }
  });
});
