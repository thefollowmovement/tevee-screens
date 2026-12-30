// T169 (QA) — cas limites des reprises de T120.
// Oracle : ce que postgres.js (pilote de l'app, du worker et des scripts) tire
// VRAIMENT de l'adresse, et l'ancienne règle de T120 (recopiée ci-dessous) :
// la seule différence permise est la règle étroite de T169 (après `://`, ni
// `/`, ni `?`, ni `@`, et un `:` final).
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { afterEach, describe, expect, it, vi } from "vitest";
import { exitOnInvalidConfig } from "@/server/auth/startup";
import { backup } from "./backup/backup";
import { describeBackupError, requirePostgresUrl } from "./backup/common";
import { restore } from "./backup/restore";
import { createDatabase } from "./client";
import { checkDatabaseUrl, checkPersistentDatabaseUrl, DatabaseConfigError } from "./database-url";
import { describeDatabaseError } from "./migration-state";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const TIMEOUT = 180_000;

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.resetModules();
});

const MAL_LUE = /DATABASE_URL est mal lue.*caractère spécial.*Utilisez seulement des lettres et des chiffres/;
/** Le texte de référence : celui d'une adresse déjà refusée par T120. */
const MESSAGE_T120 = (() => {
  try {
    checkDatabaseUrl("postgres://gerant:Mdp?42@db.example.com:5432/base", "production");
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error("adresse de référence acceptée");
})();

function erreurDe(fn: () => unknown): Error {
  try {
    fn();
  } catch (error) {
    return error as Error;
  }
  throw new Error("aucune erreur levée");
}

function refusee(url: string): boolean {
  try {
    checkDatabaseUrl(url, "production");
    return false;
  } catch (error) {
    expect(error).toBeInstanceOf(DatabaseConfigError);
    return true;
  }
}

const hotes = (url: string) => postgres(url, { max: 1 }).options.host;

/** Copie EXACTE de la règle de `develop` avant T169 (oracle « comme avant »). */
const ANCIEN_HOTE_APRES_AT = /^[A-Za-z0-9._~%[\]:,-]+(?:[/?]|$)/;
function ancienneRegle(value: string): boolean {
  const rest = value.slice(value.indexOf("://") + 3);
  const end = rest.search(/[/?]/);
  const authority = end === -1 ? rest : rest.slice(0, end);
  if (authority.includes("@")) return false;
  const hostWithBadPort = authority
    .split(",")
    .some((part) => !part.startsWith("[") && /^[^:]*:[^:]*$/.test(part) && !/:\d*$/.test(part));
  if (hostWithBadPort) return true;
  for (let at = rest.indexOf("@"); at !== -1; at = rest.indexOf("@", at + 1)) {
    const before = rest.slice(0, at);
    if (/\?.*=/.test(before)) return false;
    if (ANCIEN_HOTE_APRES_AT.test(rest.slice(at + 1))) return before.includes(":");
  }
  return false;
}

describe("seule différence avec T120 : la règle étroite (balayage exhaustif)", () => {
  // Toutes les suites de 0 à 5 caractères pris dans cet alphabet, après
  // postgres:// ET postgresql:// (≈ 2 × 111 111 adresses).
  const ALPHABET = ["a", "1", ":", "/", "?", "@", "#", ",", "[", "="];
  function* suites(longueurMax: number): Generator<string> {
    let niveau = [""];
    yield "";
    for (let n = 1; n <= longueurMax; n++) {
      const suivant: string[] = [];
      for (const debut of niveau) for (const c of ALPHABET) suivant.push(debut + c);
      for (const s of suivant) yield s;
      niveau = suivant;
    }
  }

  it("avec un /, un ? ou un @ : verdict identique à avant ; sans : identique, sauf un « : » final désormais refusé", () => {
    let comptees = 0;
    const nouvellesRefusees: string[] = [];
    for (const rest of suites(5))
      for (const schema of ["postgres://", "postgresql://"]) {
        const url = schema + rest;
        const avant = ancienneRegle(url);
        const apres = refusee(url);
        comptees++;
        if (/[/?@]/.test(rest)) {
          if (apres !== avant) expect.fail(`${url} : ${avant ? "refusée" : "acceptée"} avant, plus maintenant`);
        } else {
          const attendu = avant || rest.endsWith(":");
          if (apres !== attendu) expect.fail(`${url} : attendu ${attendu ? "refusée" : "acceptée"}`);
          if (apres && !avant) nouvellesRefusees.push(url);
        }
      }
    expect(comptees).toBe(2 * 111_111);
    // Et la règle ajoute bien quelque chose (sinon le test ne prouverait rien).
    expect(nouvellesRefusees).toContain("postgres://a:");
    expect(nouvellesRefusees).toContain("postgresql://:");
    expect(nouvellesRefusees).toContain("postgres://a::");
    expect(nouvellesRefusees).toContain("postgres://1,a:");
  });
});

describe("mot de passe qui commence par # : toutes les formes coupées sont refusées", () => {
  const UTILISATEURS = ["gerant", "tevee_app", "Gerant42", "user.name", "u-1", "a~b", "X"];
  const FORMES = [
    (u: string, p: string) => `postgres://${u}:${p}@db.example.com:5432/tevee`,
    (u: string, p: string) => `postgresql://${u}:${p}@db.example.com/tevee?sslmode=require`,
    (u: string, p: string) => `postgres://${u}:${p}@[::1]:5432/tevee`,
    (u: string, p: string) => `postgres://${u}:${p}@h1.example.com:5432,h2.example.com/tevee`,
    (u: string, p: string) => `postgres://${u}:${p}@localhost`,
    (u: string, p: string) => `postgres://${u}:${p}@127.0.0.1:5432/tevee`,
  ];
  // Sans / ni ? : la forme non coupée est lue comme voulue par le pilote.
  const MDP = ["#Mdp42", "#", "##", "#@", "#:x", "#=x", "#12"];

  it("ligne coupée au # : refusée, même texte que T120, et le pilote ne lisait pas l'hôte voulu", () => {
    for (const u of UTILISATEURS)
      for (const p of MDP)
        for (const forme of FORMES) {
          const complete = forme(u, p);
          const coupee = complete.slice(0, complete.indexOf("#"));
          expect(coupee.endsWith(`${u}:`), coupee).toBe(true);
          expect(hotes(coupee), coupee).toEqual([u]);
          expect(erreurDe(() => checkDatabaseUrl(coupee, "production")).message, coupee).toBe(MESSAGE_T120);
          // La même adresse, NON coupée (guillemets, variable d'environnement) : acceptée.
          expect(checkDatabaseUrl(complete, "production"), complete).toBe(complete);
        }
  });

  it.each([
    ["utilisateur vide (postgres://:#…)", "postgres://:"],
    ["deux-points dans le mot de passe avant le # (gerant::#…)", "postgres://gerant::"],
    ["chiffres puis : avant le # (gerant:12:#…)", "postgres://gerant:12:"],
    ["majuscules dans l'utilisateur", "postgres://GERANT:"],
    ["espace dans l'utilisateur", "postgres://ger ant:"],
    ["# laissé dans la valeur (pas de coupure), puis :", "postgres://gerant:ab#cd:"],
    ["deux hôtes puis l'utilisateur coupé", "postgres://h1.example.com,gerant:"],
  ])("%s : refusée, même texte", (_, url) => {
    expect(erreurDe(() => checkDatabaseUrl(url, "production")).message).toBe(MESSAGE_T120);
    expect(erreurDe(() => checkDatabaseUrl(url, "development")).message).toBe(MESSAGE_T120);
  });

  it("espaces, tabulations, retours à la ligne, BOM, espace insécable autour : retirés, puis refusée", () => {
    for (const autour of [
      ["", "\n"],
      ["", "\r\n"],
      ["\t", "\t"],
      ["   ", "   "],
      ["\uFEFF", ""],
      ["", "\u00a0"],
      ["\u00a0", "\u2003"],
      ["\n\n", "\v\f"],
    ]) {
      const valeur = `${autour[0]}postgres://gerant:${autour[1]}`;
      expect(erreurDe(() => checkDatabaseUrl(valeur, "production")).message, JSON.stringify(valeur)).toBe(MESSAGE_T120);
    }
  });

  it("schéma en majuscules (POSTGRES://gerant:) : l'ancien refus « en minuscules », sans l'utilisateur", () => {
    for (const url of ["POSTGRES://gerant:", "Postgresql://gerant:", "PostgreS://tevee_app:"]) {
      const erreur = erreurDe(() => checkDatabaseUrl(url, "production"));
      expect(erreur).toBeInstanceOf(DatabaseConfigError);
      expect(erreur.message).toMatch(/en minuscules/);
      expect(erreur.message).not.toMatch(MAL_LUE);
      expect(erreur.message).not.toMatch(/gerant|tevee_app/i);
    }
  });

  it("le message ne contient jamais l'adresse, l'utilisateur ni le mot de passe (pile comprise)", () => {
    for (const url of ["postgres://Sup3rUser:", "postgresql://Sup3rUser:", "postgres://:", "postgres://h1.example.com,Sup3rUser:"]) {
      for (const appel of [
        () => checkDatabaseUrl(url, "production"),
        () => checkPersistentDatabaseUrl(url, "development"),
        () => requirePostgresUrl(url, "sauvegarde"),
      ]) {
        const erreur = erreurDe(appel);
        expect(erreur.message).toBe(MESSAGE_T120);
        expect(describeDatabaseError(erreur)).toBe(MESSAGE_T120);
        expect(describeBackupError(erreur)).toBe(MESSAGE_T120);
        expect(String(erreur.stack ?? "")).not.toMatch(/Sup3r|h1\.example/);
      }
    }
  });
});

describe("limites (constatées avec le pilote, décrites honnêtement)", () => {
  it.each([
    ["postgres://localhost:", ["localhost"]],
    ["postgres://127.0.0.1:", ["127.0.0.1"]],
    ["postgres://[::1]:", ["::1"]],
    ["postgres://h1.example.com:5432,h2.example.com:", ["h1.example.com", "h2.example.com"]],
    ["postgres://%2Fvar%2Frun%2Fpostgresql:", ["/var/run/postgresql"]],
  ])("refusée à tort (hôte puis « : » sans port, forme sans usage) : %s", (url, lu) => {
    // Le pilote lit l'hôte voulu (port par défaut) : ce refus est un faux positif,
    // de la famille « postgres://localhost: » écrite dans docs/decisions.md.
    expect(hotes(url)).toEqual(lu);
    expect(erreurDe(() => checkDatabaseUrl(url, "production")).message).toBe(MESSAGE_T120);
  });

  it("non vue (hors T169) : # au DÉBUT de l'utilisateur, ligne coupée → postgres:// seul, accepté", () => {
    const complete = "postgres://#gerant:Mdp42@db.example.com:5432/base";
    const coupee = complete.slice(0, complete.indexOf("#"));
    expect(coupee).toBe("postgres://");
    // Le pilote se rabat sur localhost : mal lue, mais acceptée comme avant T169.
    expect(hotes(coupee)).toEqual(["localhost"]);
    expect(checkDatabaseUrl(coupee, "production")).toBe(coupee);
  });
});

describe(".env.local lu par Node (worker, scripts) et par Next (app) : même valeur, refusée", () => {
  let dossier: string | undefined;
  afterEach(() => {
    if (dossier) rmSync(dossier, { recursive: true, force: true });
    dossier = undefined;
  });

  const LIGNES: [string, string, string | null][] = [
    ["A", "postgres://gerant:#Mdp42@db.example.com:5432/base", "postgres://gerant:"],
    ["B", "postgresql://tevee_app:#Mdp42@db.example.com/base?sslmode=require", "postgresql://tevee_app:"],
    ["C", "postgres://gerant:#Mdp42@db.example.com:5432/base   ", "postgres://gerant:"],
    ["D", "postgres://:#Mdp42@db.example.com/base", "postgres://:"],
    ["E", '"postgres://gerant:#Mdp42@db.example.com:5432/base"', null],
    ["F", "'postgres://gerant:#Mdp42@db.example.com:5432/base'", null],
  ];

  it("chaque ligne (fin de ligne Windows comprise) : même valeur pour les deux lectures, et le bon verdict", () => {
    dossier = mkdtempSync(path.join(os.tmpdir(), "tevee-t169qa-env-"));
    const fichier = path.join(dossier, ".env.local");
    writeFileSync(fichier, LIGNES.map(([nom, valeur]) => `QA_URL_${nom}=${valeur}`).join("\r\n") + "\r\n");
    const noms = LIGNES.map(([nom]) => `QA_URL_${nom}`);
    const afficher = `console.log(JSON.stringify(${JSON.stringify(noms)}.map((n) => process.env[n])))`;
    const parNode = JSON.parse(
      execFileSync(process.execPath, [`--env-file=${fichier}`, "-e", afficher], {
        encoding: "utf8",
        env: { PATH: process.env.PATH, NODE_ENV: "development" },
      }),
    ) as string[];
    const nextEnv = createRequire(import.meta.url).resolve("@next/env");
    const parNext = JSON.parse(
      execFileSync(
        process.execPath,
        [
          "-e",
          `const { loadEnvConfig } = require(${JSON.stringify(nextEnv)});` +
            `loadEnvConfig(${JSON.stringify(dossier)}, false, { info() {}, error() {} });` +
            afficher,
        ],
        { encoding: "utf8", env: { PATH: process.env.PATH, NODE_ENV: "production" } },
      ),
    ) as string[];
    LIGNES.forEach(([nom, valeur, coupee], i) => {
      expect(parNext[i], nom).toBe(parNode[i]);
      if (coupee === null) {
        const sansGuillemets = valeur.slice(1, -1);
        expect(parNode[i], nom).toBe(sansGuillemets);
        expect(checkDatabaseUrl(parNode[i], "production"), nom).toBe(sansGuillemets);
      } else {
        expect(parNode[i]!.trim(), nom).toBe(coupee);
        expect(erreurDe(() => checkDatabaseUrl(parNode[i], "production")).message, nom).toBe(MESSAGE_T120);
      }
    });
  });
});

describe("tous les points d'entrée : même refus pour postgres://gerant:", () => {
  const COUPEE = "postgres://gerant:";
  const SECRETS = /Mdp|gerant|db\.example|tevee-t169qa/;

  it("backup() et restore() : refus avant tout outil, toute connexion et tout dossier", async () => {
    const outil = vi.fn();
    const inspecter = vi.fn();
    for (const url of [COUPEE, "postgresql://tevee_app:", `  ${COUPEE}\n`]) {
      const enSauvegarde = await backup({ env: { DATABASE_URL: url }, run: outil, inspect: inspecter }).catch((e: unknown) => e);
      expect(enSauvegarde).toBeInstanceOf(DatabaseConfigError);
      expect(describeBackupError(enSauvegarde)).toBe(MESSAGE_T120);
      const enRestauration = await restore({
        env: { DATABASE_URL: url },
        folder: path.join(os.tmpdir(), "tevee-t169qa-absent"),
        forcePostgres: true,
        run: outil,
        inspect: inspecter,
      }).catch((e: unknown) => e);
      expect(enRestauration).toBeInstanceOf(DatabaseConfigError);
      expect(describeBackupError(enRestauration)).toBe(MESSAGE_T120);
    }
    expect(outil).not.toHaveBeenCalled();
    expect(inspecter).not.toHaveBeenCalled();
  });

  it("worker (createDatabase sans adresse, lit DATABASE_URL) : refusé en production et en développement", () => {
    for (const nodeEnv of ["production", "development"]) {
      vi.stubEnv("NODE_ENV", nodeEnv);
      vi.stubEnv("DATABASE_URL", COUPEE);
      expect(erreurDe(() => createDatabase(undefined, { queryTimeoutSeconds: 0 })).message).toBe(MESSAGE_T120);
    }
  });

  it("démarrage de l'app en développement (exitOnInvalidConfig) : arrêt, message sans l'adresse", () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("DATABASE_URL", "postgresql://gerant:");
    vi.stubEnv("XIBO_CLIENT_SECRET", "");
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const exit = vi.fn();
    expect(exitOnInvalidConfig(exit, () => undefined)).toBe(false);
    expect(exit).toHaveBeenCalledWith(1);
    const lignes = error.mock.calls.map((c) => String(c[0])).join("\n");
    expect(lignes).toContain(`le serveur ne démarre pas\u00a0: ${MESSAGE_T120}`);
    expect(lignes).not.toMatch(SECRETS);
  });

  it(
    "vraie commande npm run db:migrate, .env.local avec # au début du mot de passe : code 1, rien créé, sans l'adresse",
    () => {
      const dossier = mkdtempSync(path.join(os.tmpdir(), "tevee-t169qa-migr-"));
      try {
        writeFileSync(path.join(dossier, ".env.local"), "DATABASE_URL=postgres://gerant:#Mdp42@db.example.com:5432/base\n");
        const scripts = (JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as { scripts: Record<string, string> })
          .scripts;
        const [programme, ...options] = scripts["db:migrate"]!.split(" ");
        expect(programme).toBe("tsx");
        const env: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: "development" };
        delete env.DATABASE_URL;
        delete env.MIGRATIONS_DIR;
        const r = spawnSync(
          path.join(ROOT, "node_modules/.bin/tsx"),
          ["--tsconfig", path.join(ROOT, "tsconfig.json"), ...options.map((o) => (o.startsWith("scripts/") ? path.join(ROOT, o) : o))],
          { cwd: dossier, env, encoding: "utf8", timeout: TIMEOUT },
        );
        const sortie = `${r.stdout}\n${r.stderr}`;
        expect(r.status, sortie).toBe(1);
        expect(sortie).toContain(`Échec\u00a0: ${MESSAGE_T120}`);
        expect(sortie).not.toMatch(SECRETS);
        expect(sortie).not.toMatch(/erreur inattendue|Rien n'a été enregistré/);
        expect(existsSync(path.join(dossier, ".pglite"))).toBe(false);
      } finally {
        rmSync(dossier, { recursive: true, force: true });
      }
    },
    TIMEOUT,
  );
});

describe("MIGRATIONS_FOLDER_FROM_ENV : même lecture qu'avant (trim), une seule fois", () => {
  async function charger(valeur: string | undefined) {
    vi.stubEnv("MIGRATIONS_DIR", valeur);
    vi.resetModules();
    return import("./client");
  }

  it.each([
    ["absente", undefined, false],
    ["vide", "", false],
    ["espaces seulement", "   ", false],
    ["tabulation et retour à la ligne", "\t\r\n", false],
    ["espace insécable seul", "\u00a0", false],
    ["un dossier", "/srv/tevee/drizzle", true],
    ["un dossier entouré d'espaces", "  /srv/tevee/drizzle \n", true],
    ["« 0 »", "0", true],
  ])("MIGRATIONS_DIR %s : comme Boolean(MIGRATIONS_DIR?.trim()) avant T169", async (_, valeur, attendu) => {
    const client = await charger(valeur);
    expect(client.MIGRATIONS_FOLDER_FROM_ENV).toBe(attendu);
    expect(client.MIGRATIONS_FOLDER_FROM_ENV).toBe(Boolean(valeur?.trim()));
    if (attendu) expect(client.MIGRATIONS_FOLDER).toBe(valeur!.trim());
    else expect(client.MIGRATIONS_FOLDER).toBe(path.join(ROOT, "drizzle"));
  });

  it("migrateDatabase : MIGRATIONS_DIR absent au chargement puis vidé, message « MIGRATIONS_DIR », base non créée", async () => {
    const dossier = mkdtempSync(path.join(os.tmpdir(), "tevee-t169qa-dir-"));
    try {
      vi.stubEnv("MIGRATIONS_DIR", path.join(dossier, "absent"));
      vi.resetModules();
      const { migrateDatabase } = await import("./migrate-database");
      vi.stubEnv("MIGRATIONS_DIR", "");
      const base = path.join(dossier, "base");
      const erreur = (await migrateDatabase(`pglite:${base}`).catch((e: unknown) => e)) as Error;
      expect(erreur.name).toBe("DatabaseConfigError");
      expect(erreur.message).toMatch(/le dossier indiqué par MIGRATIONS_DIR.*Videz MIGRATIONS_DIR/);
      expect(erreur.message).not.toContain(dossier);
      expect(existsSync(base)).toBe(false);
    } finally {
      rmSync(dossier, { recursive: true, force: true });
    }
  });

  it("migrateDatabase : chargé sans MIGRATIONS_DIR, variable posée ensuite vers un dossier absent : ignorée, migrations appliquées", async () => {
    const dossier = mkdtempSync(path.join(os.tmpdir(), "tevee-t169qa-dir-"));
    try {
      vi.stubEnv("MIGRATIONS_DIR", "  ");
      vi.resetModules();
      const { migrateDatabase } = await import("./migrate-database");
      vi.stubEnv("MIGRATIONS_DIR", path.join(dossier, "absent"));
      const resultat = await migrateDatabase(`pglite:${path.join(dossier, "base")}`);
      expect(resultat.status).toBe("applied");
    } finally {
      rmSync(dossier, { recursive: true, force: true });
    }
  }, TIMEOUT);
});
