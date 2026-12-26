// T120 (QA) — cas limites de la règle « DATABASE_URL mal lue ».
// Oracle : ce que postgres.js (le pilote de l'app, du worker et des scripts)
// tire VRAIMENT de l'adresse. Une adresse que le pilote lit comme voulu doit
// rester acceptée telle quelle ; une adresse qu'il lit de travers (hors
// limites écrites dans docs/decisions.md, T120) doit être refusée, avec un
// message unique qui ne recopie rien de l'adresse.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import postgres from "postgres";
import { afterEach, describe, expect, it } from "vitest";
import { requirePostgresUrl } from "./backup/common";
import { checkDatabaseUrl, checkPersistentDatabaseUrl, DatabaseConfigError } from "./database-url";
import { describeDatabaseError } from "./migration-state";

const MAL_LUE = /DATABASE_URL est mal lue.*Utilisez seulement des lettres et des chiffres/;

type Lu = { host: string[]; port: number[]; user: string; pass: string; database: string };
function lu(url: string): Lu {
  const { host, port, user, pass, database } = postgres(url, { max: 1 }).options;
  // Types de postgres.js plus larges (fonction, null) : ici, toujours lus depuis l'adresse.
  return { host, port, user: user as string, pass: pass as string, database: database as string };
}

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

/** Formes d'adresse réelles ; `hote` = premier hôte que le pilote doit lire. */
const FORMES: { nom: string; faire: (u: string, p: string) => string; hote: string; base: (u: string) => string }[] = [
  { nom: "simple", faire: (u, p) => `postgres://${u}:${p}@db.example.com:5432/tevee`, hote: "db.example.com", base: () => "tevee" },
  { nom: "sans port", faire: (u, p) => `postgres://${u}:${p}@db.example.com/tevee`, hote: "db.example.com", base: () => "tevee" },
  {
    nom: "postgresql:// + sslmode",
    faire: (u, p) => `postgresql://${u}:${p}@db.example.com/tevee?sslmode=require`,
    hote: "db.example.com",
    base: () => "tevee",
  },
  { nom: "IPv6", faire: (u, p) => `postgres://${u}:${p}@[::1]:5432/tevee`, hote: "::1", base: () => "tevee" },
  {
    nom: "plusieurs hôtes",
    faire: (u, p) => `postgres://${u}:${p}@h1.example.com:5432,h2.example.com/tevee?target_session_attrs=read-write`,
    hote: "h1.example.com",
    base: () => "tevee",
  },
  // Sans base : le pilote prend le nom de l'utilisateur.
  { nom: "sans base", faire: (u, p) => `postgres://${u}:${p}@localhost:5432`, hote: "localhost", base: (u) => u },
];

function luCommeVoulu(url: string, u: string, p: string, forme: (typeof FORMES)[number]): boolean {
  const r = lu(url);
  return r.host[0] === forme.hote && r.user === u && r.pass === p && r.database === forme.base(u);
}

const UTILISATEURS = ["gerant", "tevee_app"];
const MDP = "Ab3dE9xY";
/** Le mot de passe avec `c` inséré à chaque position possible. */
const insertions = (c: string) => Array.from({ length: MDP.length + 1 }, (_, i) => MDP.slice(0, i) + c + MDP.slice(i));

describe("adresses réelles correctes : acceptées telles quelles, lues comme voulu", () => {
  const CORRECTES: [string, string, Partial<Lu>][] = [
    ["sslmode", "postgres://tevee:abc@localhost:5432/tevee?sslmode=require", { host: ["localhost"], user: "tevee" }],
    [
      "plusieurs hôtes + target_session_attrs",
      "postgres://tevee:abc@h1.example.com,h2.example.com/tevee?target_session_attrs=read-write",
      { host: ["h1.example.com", "h2.example.com"], user: "tevee" },
    ],
    ["IPv6 complète", "postgres://tevee:abc@[2001:db8::1]:5432/tevee", { host: ["2001:db8::1"], user: "tevee" }],
    [
      "deux IPv6",
      "postgres://tevee:abc@[2001:db8::1],[2001:db8::2]:5433/tevee",
      { host: ["2001:db8::1", "2001:db8::2"], port: [5432, 5433] },
    ],
    ["socket, utilisateur seul", "postgres://tevee@/tevee?host=/var/run/postgresql", { host: ["/var/run/postgresql"], user: "tevee" }],
    [
      "socket, utilisateur et mot de passe",
      "postgres://tevee:abc@/tevee?host=/var/run/postgresql",
      { host: ["/var/run/postgresql"], user: "tevee", pass: "abc" },
    ],
    ["options encodées", "postgres://tevee:abc@localhost/tevee?options=-c%20search_path%3Dpublic", { host: ["localhost"], pass: "abc" }],
    ["options non encodées", "postgres://tevee:abc@localhost/tevee?options=-c search_path=public", { host: ["localhost"], pass: "abc" }],
    ["sans mot de passe", "postgres://tevee@localhost/tevee", { host: ["localhost"], user: "tevee", pass: "" }],
    ["mot de passe vide", "postgres://tevee:@localhost/tevee", { host: ["localhost"], user: "tevee", pass: "" }],
    ["mot de passe sans utilisateur", "postgres://:abc@localhost/tevee", { host: ["localhost"], pass: "abc" }],
    ["base vide (barre finale)", "postgres://tevee:abc@localhost:5432/", { host: ["localhost"], database: "tevee" }],
    ["point d'interrogation final", "postgres://tevee:abc@localhost:5432/tevee?", { host: ["localhost"], database: "tevee" }],
    ["souligné dans l'hôte", "postgres://tevee:abc@db_1.example.com:5432/tevee", { host: ["db_1.example.com"] }],
    ["majuscules (hôte, utilisateur, base)", "postgres://Tevee:ABC@LOCALHOST/Tevee", { host: ["LOCALHOST"], user: "Tevee", database: "Tevee" }],
    ["@ et : dans application_name", "postgres://tevee:abc@localhost/tevee?application_name=x:y@z", { host: ["localhost"], user: "tevee" }],
    ["@ encodé dans le mot de passe", "postgres://tevee:abc%40def@localhost/tevee", { pass: "abc@def" }],
    ["points, tirets, tilde", "postgres://user.name:p-a_s.s~1@localhost/tevee", { user: "user.name", pass: "p-a_s.s~1" }],
    ["#… après l'hôte, avec : et @", "postgres://tevee:abc@localhost/tevee#note:x@y", { host: ["localhost"], database: "tevee" }],
    ["IPv4 sans utilisateur", "postgres://127.0.0.1:5432/tevee", { host: ["127.0.0.1"], port: [5432] }],
    ["IPv6 sans utilisateur", "postgres://[::1]/tevee", { host: ["::1"] }],
    ["espace dans le mot de passe", "postgres://tevee:ab cd@localhost/tevee", { host: ["localhost"], pass: "ab cd" }],
    ["@ dans le nom de base, sans utilisateur ni port", "postgres://localhost/base@2024", { host: ["localhost"], database: "base@2024" }],
    ["@ dans le nom de base, avec utilisateur", "postgres://tevee@localhost/base@2024", { user: "tevee", database: "base@2024" }],
  ];

  it.each(CORRECTES)("%s", (_, url, attendu) => {
    expect(lu(url)).toMatchObject(attendu);
    for (const nodeEnv of ["production", "development", "test", undefined]) {
      expect(checkDatabaseUrl(url, nodeEnv)).toBe(url);
      expect(checkDatabaseUrl(`\t ${url} \r\n`, nodeEnv)).toBe(url);
    }
    expect(checkPersistentDatabaseUrl(url, "development")).toBe(url);
    expect(requirePostgresUrl(url, "sauvegarde")).toBe(url);
  });
});

describe("balayage : mot de passe avec un caractère spécial à chaque position", () => {
  // Caractères que le pilote lit correctement dans le mot de passe (# compris,
  // quand la ligne n'est pas coupée) : jamais refusés.
  const SURS = ["#", "@", ":", "=", "!", "$", "&", "*", "+", ",", ";", "[", "]", "-", "_", ".", "~", "^", "(", ")", "'"];

  it.each(SURS)("« %s » : le pilote lit l'adresse comme voulu, elle est acceptée telle quelle", (c) => {
    for (const u of UTILISATEURS)
      for (const p of insertions(c))
        for (const forme of FORMES) {
          const url = forme.faire(u, p);
          expect(luCommeVoulu(url, u, p, forme), url).toBe(true);
          expect(checkDatabaseUrl(url, "production"), url).toBe(url);
        }
  });

  it("deux caractères sûrs ensemble (#@, @#, :#, #=, [#], …) : acceptée", () => {
    for (const p of ["Ab#@3d", "Ab@#3d", "Ab:#3d", "Ab#=3d", "Ab[#]3d", "A#b#c", "Ab@@3d", "Ab,#3d"])
      for (const forme of FORMES) {
        const url = forme.faire("gerant", p);
        expect(luCommeVoulu(url, "gerant", p, forme), url).toBe(true);
        expect(checkDatabaseUrl(url, "production"), url).toBe(url);
      }
  });

  it.each(["?", "/"])("« %s » : le pilote lit l'adresse de travers, elle est refusée", (c) => {
    for (const u of UTILISATEURS)
      for (const p of insertions(c))
        for (const forme of FORMES) {
          const url = forme.faire(u, p);
          expect(luCommeVoulu(url, u, p, forme), url).toBe(false);
          expect(refusee(url), url).toBe(true);
        }
  });

  it("« ? » et « / » ensemble, ou avec des caractères sûrs (sans @ ni =) : refusée", () => {
    for (const p of ["Ab?/3d", "Ab/?3d", "?Ab/", "/Ab?", "A!b?c$", "A[b]/c", "A,b?c", "A:b/c", "A#b?c", "A?b#c"])
      for (const forme of FORMES) {
        const url = forme.faire("gerant", p);
        expect(luCommeVoulu(url, "gerant", p, forme), url).toBe(false);
        expect(refusee(url), url).toBe(true);
      }
  });

  it.each(["?", "/"])("« %s » dans l'utilisateur : refusée", (c) => {
    for (const forme of FORMES)
      for (const u of ["g" + c + "erant", "gerant" + c, "ger" + c + "ant_2"]) {
        const url = forme.faire(u, MDP);
        expect(luCommeVoulu(url, u, MDP, forme), url).toBe(false);
        expect(refusee(url), url).toBe(true);
      }
  });

  it("# dans le mot de passe, ligne coupée au # (.env.local sans guillemets) : le reste est refusé", () => {
    // Position 0 exclue : `gerant:` seul est une limite (voir le rapport QA).
    for (const u of UTILISATEURS)
      for (const p of insertions("#").slice(1))
        for (const forme of FORMES) {
          const complete = forme.faire(u, p);
          const coupee = complete.slice(0, complete.indexOf("#"));
          expect(luCommeVoulu(coupee, u, p, forme), coupee).toBe(false);
          expect(refusee(coupee), coupee).toBe(true);
        }
  });
});

describe("message : toujours le même, jamais un morceau de l'adresse", () => {
  const PIEGEES = [
    "postgres://gerant:Sup3r?Secret@db.example.com:5432/tevee",
    "postgres://gerant:Sup3r/Secret@db.example.com:5432/tevee",
    "postgresql://tevee_app:Xy/Zz@[::1]:5432/tevee?sslmode=require",
    "postgres://gerant:Sup3r",
    "postgres://h1.example.com:5432,gerant:Sup3r",
    "postgres://ger?ant:Sup3rSecret@db.example.com/tevee",
  ];
  const MORCEAUX = /Sup3r|Secret|gerant|ger\?ant|tevee_app|Xy|Zz|example|::1|tevee\b/;

  it("un seul texte pour toutes les adresses refusées, sans rien de l'adresse", () => {
    const messages = new Set<string>();
    for (const url of PIEGEES) {
      for (const appel of [
        () => checkDatabaseUrl(url, "production"),
        () => checkDatabaseUrl(`  ${url}  `, "development"),
        () => checkPersistentDatabaseUrl(url, "development"),
        () => requirePostgresUrl(url, "restauration"),
      ]) {
        const erreur = erreurDe(appel);
        expect(erreur.message).toMatch(MAL_LUE);
        expect(erreur.message).not.toMatch(MORCEAUX);
        expect(describeDatabaseError(erreur)).toBe(erreur.message);
        expect(String(erreur.stack ?? "")).not.toMatch(/Sup3r|Secret/);
        messages.add(erreur.message);
      }
    }
    expect(messages.size).toBe(1);
  });

  it("schéma en majuscules : l'ancien refus (« en minuscules »), pas le nouveau, sans le mot de passe", () => {
    const erreur = erreurDe(() => checkDatabaseUrl("POSTGRES://gerant:Sup3r?Secret@db.example.com/tevee", "production"));
    expect(erreur.message).toMatch(/en minuscules/);
    expect(erreur.message).not.toMatch(MAL_LUE);
    expect(erreur.message).not.toMatch(/Sup3r|Secret|gerant|example/);
  });
});

describe(".env.local lu par Node (worker, scripts) ET par Next (app) : même verdict", () => {
  let dossier: string | undefined;
  afterEach(() => {
    if (dossier) rmSync(dossier, { recursive: true, force: true });
    dossier = undefined;
  });

  const LIGNES: [string, string, "refusee" | "acceptee"][] = [
    ["A", "postgres://gerant:Sup3r#Secret@db.example.com:5432/tevee", "refusee"],
    ["B", '"postgres://gerant:Sup3r#Secret@db.example.com:5432/tevee"', "acceptee"],
    ["C", "postgres://gerant:Sup3r #Secret@db.example.com:5432/tevee", "refusee"],
    ["D", "postgres://gerant:Sup3rSecret@db.example.com:5432/tevee # commentaire", "acceptee"],
    ["E", "postgres://gerant:Sup3r?Secret@db.example.com:5432/tevee", "refusee"],
    ["F", "'postgres://gerant:Sup3r/Secret@db.example.com:5432/tevee'", "refusee"],
    ["G", "postgres://gerant:Sup3rSecret@db.example.com:5432/tevee?sslmode=require#note", "acceptee"],
  ];

  it("chaque ligne : refusée ou acceptée de la même façon par les deux lectures", () => {
    dossier = mkdtempSync(path.join(os.tmpdir(), "tevee-t120qa-env-"));
    writeFileSync(path.join(dossier, ".env.local"), LIGNES.map(([nom, valeur]) => `QA_URL_${nom}=${valeur}`).join("\n") + "\n");
    const noms = LIGNES.map(([nom]) => `QA_URL_${nom}`);
    const parNode = JSON.parse(
      execFileSync(
        process.execPath,
        [`--env-file=${path.join(dossier, ".env.local")}`, "-e", `console.log(JSON.stringify(${JSON.stringify(noms)}.map((n) => process.env[n])))`],
        { encoding: "utf8", env: { PATH: process.env.PATH } as unknown as NodeJS.ProcessEnv },
      ),
    ) as string[];
    // Next (lecture de l'app, `next start`) : hors du processus de test, car en
    // mode « test » Next ignore .env.local.
    const nextEnv = createRequire(import.meta.url).resolve("@next/env");
    const parNext = JSON.parse(
      execFileSync(
        process.execPath,
        [
          "-e",
          `const { loadEnvConfig } = require(${JSON.stringify(nextEnv)});` +
            `loadEnvConfig(${JSON.stringify(dossier)}, false, { info() {}, error() {} });` +
            `console.log(JSON.stringify(${JSON.stringify(noms)}.map((n) => process.env[n])))`,
        ],
        { encoding: "utf8", env: { PATH: process.env.PATH, NODE_ENV: "production" } },
      ),
    ) as string[];
    LIGNES.forEach(([nom, , verdict], i) => {
      const valeurNode = parNode[i]!;
      expect(parNext[i], nom).toBe(valeurNode);
      expect(refusee(valeurNode), `${nom} : ${valeurNode}`).toBe(verdict === "refusee");
    });
  });
});
