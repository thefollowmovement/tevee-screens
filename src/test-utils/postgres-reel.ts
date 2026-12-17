// Vrai PostgreSQL pour les tests (T64) : une grappe neuve dans un dossier
// temporaire, sur un port libre, arrêtée et effacée à la fin. `null` quand
// PostgreSQL n'est pas installé : le test se passe (`skipIf`).
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chownSync, existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import postgres from "postgres";

const RACINE = "/usr/lib/postgresql";
const VERSION = existsSync(RACINE)
  ? readdirSync(RACINE)
      .map(Number)
      .sort((a, b) => b - a)
      .find((v) => ["initdb", "postgres", "pg_dump", "pg_restore"].every((p) => existsSync(`${RACINE}/${v}/bin/${p}`)))
  : undefined;

/** Dossier des programmes de PostgreSQL, ou `null`. */
export const POSTGRES_BIN = VERSION ? `${RACINE}/${VERSION}/bin` : null;

/** PostgreSQL refuse de tourner en root : utilisateur système `postgres`, sinon `nobody`. */
function identite(): { uid?: number; gid?: number } {
  if (process.getuid?.() !== 0) return {};
  for (const nom of ["postgres", "nobody"]) {
    const lire = (option: string) => spawnSync("id", [option, nom], { encoding: "utf8" });
    const uid = lire("-u");
    if (uid.status === 0) return { uid: Number(uid.stdout), gid: Number(lire("-g").stdout) };
  }
  throw new Error("Aucun utilisateur système pour lancer PostgreSQL.");
}

export interface PostgresReel {
  port: number;
  utilisateur: string;
  motDePasse: string;
  /** Adresse pour `utilisateur`, un compte ordinaire propriétaire des bases créées (comme dans le guide). */
  url: (base: string) => string;
  creerBase: (nom: string) => Promise<void>;
  /** Requête du super-utilisateur, sur la base `postgres`. */
  admin: (requete: string) => Promise<void>;
  arreter: () => Promise<void>;
}

export async function demarrerPostgres(motDePasse: string): Promise<PostgresReel> {
  if (!POSTGRES_BIN) throw new Error("PostgreSQL n'est pas installé.");
  const qui = identite();
  const dossier = mkdtempSync(path.join(os.tmpdir(), "tevee-postgres-"));
  const effacer = () => rmSync(dossier, { recursive: true, force: true, maxRetries: 5 });
  let tuer = () => {};
  try {
    if (qui.uid !== undefined) chownSync(dossier, qui.uid, qui.gid!);
    const secret = path.join(dossier, "secret");
    writeFileSync(secret, motDePasse, { mode: 0o644 });
    const options = { ...qui, cwd: dossier, env: { PATH: process.env.PATH, LC_ALL: "C", NODE_ENV: "test" as const } };
    const utilisateur = "gerant_base";
    execFileSync(
      path.join(POSTGRES_BIN, "initdb"),
      ["-D", `${dossier}/donnees`, "-U", "postgres", `--pwfile=${secret}`, "--auth=scram-sha-256", "-E", "UTF8", "--no-sync"],
      { ...options, stdio: "pipe" },
    );
    const port = await portLibre();
    // Enfant direct (pas de pg_ctl) : il s'arrête avec nous, même si le test échoue.
    const serveur = spawn(
      path.join(POSTGRES_BIN, "postgres"),
      ["-D", `${dossier}/donnees`, "-p", String(port), "-k", dossier, "-c", "listen_addresses=127.0.0.1", "-c", "fsync=off"],
      { ...options, stdio: "ignore" },
    );
    const fini = new Promise<void>((resolve) => serveur.once("exit", () => resolve()));
    tuer = () => void serveur.kill("SIGQUIT"); // arrêt immédiat
    process.once("exit", tuer);
    const url = (base: string) => `postgres://${utilisateur}:${motDePasse}@127.0.0.1:${port}/${base}`;
    const admin = async (requete: string) => {
      const client = postgres(`postgres://postgres:${motDePasse}@127.0.0.1:${port}/postgres`, { max: 1, connect_timeout: 5 });
      try {
        await client.unsafe(requete);
      } finally {
        await client.end({ timeout: 1 });
      }
    };
    for (let essai = 0; ; essai++) {
      try {
        await admin("select 1");
        break;
      } catch (error) {
        if (essai >= 100 || serveur.exitCode !== null) throw error;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    }
    await admin(`create role ${utilisateur} login password '${motDePasse}'`);
    return {
      port,
      utilisateur,
      motDePasse,
      url,
      creerBase: (nom) => admin(`create database "${nom}" owner ${utilisateur} template template0`),
      admin,
      arreter: async () => {
        process.off("exit", tuer);
        tuer();
        await fini;
        effacer();
      },
    };
  } catch (error) {
    tuer();
    effacer();
    throw error;
  }
}

function portLibre(): Promise<number> {
  return new Promise((resolve, reject) => {
    const serveur = net.createServer();
    serveur.once("error", reject);
    serveur.listen(0, "127.0.0.1", () => {
      const { port } = serveur.address() as net.AddressInfo;
      serveur.close(() => resolve(port));
    });
  });
}
