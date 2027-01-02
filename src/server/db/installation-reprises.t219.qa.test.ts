// T219 (QA) — cas limites des précisions de la reprise T169.
// (1) Module partagé src/test-utils/adresses-postgres-t120.ts : retirer une
//     adresse ne faisait rougir aucun test. Garde-fous sans recopier les
//     listes : nombre minimal d'adresses par liste, adresses-témoins (les plus
//     proches de la règle T169), union exacte, pas de doublon, et les trois
//     tests consommateurs importent bien le module.
// (2) Doc et commentaire ↔ comportement : chaque adresse citée comme faux
//     refus dans la puce T219 de docs/decisions.md et dans le commentaire de
//     postgresCredentialsMisread est vraiment refusée, et le pilote la lit bien.
// (3) Bords de la formulation « sans `/`, `?` ni `@`, qui se termine par `:` » :
//     dès qu'il y a un `/`, un `?` ou un `@`, l'adresse finie par `:` passe.
// (4) `@` avant un `#` dans le mot de passe : même coupure par Node et par
//     Next, guillemets → adresse entière, partout acceptée (limite).
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ACCEPTEES_T120, ADRESSES_CORRECTES_T120, CORRECTES_T120_QA } from "@/test-utils/adresses-postgres-t120";
import { requirePostgresUrl } from "./backup/common";
import { resolveDatabaseTarget } from "./client";
import { checkDatabaseUrl, checkPersistentDatabaseUrl, DatabaseConfigError } from "./database-url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const lire = (relatif: string) => readFileSync(path.join(ROOT, relatif), "utf8");

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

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

const hotes = (url: string) => postgres(url, { max: 1 }).options.host;

describe("module partagé des adresses T120 : rien ne peut en disparaître sans bruit", () => {
  // Tailles au moment du déplacement (T219) : on peut en ajouter, pas en retirer.
  it("nombre minimal d'adresses par liste, union exacte des deux listes", () => {
    expect(ACCEPTEES_T120.length).toBeGreaterThanOrEqual(26);
    expect(CORRECTES_T120_QA.length).toBeGreaterThanOrEqual(24);
    expect(ADRESSES_CORRECTES_T120).toEqual([...ACCEPTEES_T120.map(([, u]) => u), ...CORRECTES_T120_QA.map(([, u]) => u)]);
  });

  it("noms uniques dans chaque liste (titres de it.each), adresses uniques, toutes postgres:// ou postgresql://", () => {
    for (const liste of [ACCEPTEES_T120, CORRECTES_T120_QA]) {
      const noms = liste.map(([nom]) => nom);
      expect(new Set(noms).size).toBe(noms.length);
      for (const nom of noms) expect(nom.trim()).not.toBe("");
    }
    expect(new Set(ADRESSES_CORRECTES_T120).size).toBe(ADRESSES_CORRECTES_T120.length);
    for (const url of ADRESSES_CORRECTES_T120) expect(url).toMatch(/^postgres(?:ql)?:\/\//);
  });

  it("chaque adresse QA garde une attente non vide (ce que le pilote doit lire)", () => {
    for (const [nom, , attendu] of CORRECTES_T120_QA) expect(Object.keys(attendu).length, nom).toBeGreaterThan(0);
  });

  // Adresses-témoins : celles qui touchent de plus près les règles T120/T169
  // (hôte et `:`, `:` sans port, `#` lu correctement, socket, IPv6).
  it.each([
    "postgres://localhost",
    "postgres://localhost:5432",
    "postgres://localhost:/base",
    "postgres://::1/base",
    "postgres:///base?host=/var/run/postgresql",
    "postgres://gerant@%2Fvar%2Frun%2Fpostgresql/base",
    "postgres://gerant:Mdp#42@db.example.com:5432/base",
    "postgres://ger#ant:Mdp42@db.example.com:5432/base",
    "postgres://gerant:Mdp:42@db.example.com/base",
    "postgres://gerant:Mdp@42@db.example.com:5432/base",
    "postgres://h1.example.com:5432,h2.example.com/base",
  ])("témoin de ACCEPTEES_T120 : %s", (url) => {
    expect(ACCEPTEES_T120.map(([, u]) => u)).toContain(url);
  });

  it.each([
    ["postgres://tevee:abc@[2001:db8::1],[2001:db8::2]:5433/tevee", { host: ["2001:db8::1", "2001:db8::2"], port: [5432, 5433] }],
    ["postgres://tevee:abc@localhost/tevee#note:x@y", { host: ["localhost"], database: "tevee" }],
    ["postgres://localhost/base@2024", { host: ["localhost"], database: "base@2024" }],
    ["postgres://tevee:abc@localhost/tevee?application_name=x:y@z", { host: ["localhost"], user: "tevee" }],
    ["postgres://127.0.0.1:5432/tevee", { host: ["127.0.0.1"], port: [5432] }],
    ["postgres://[::1]/tevee", { host: ["::1"] }],
    ["postgres://tevee:@localhost/tevee", { host: ["localhost"], user: "tevee", pass: "" }],
  ])("témoin de CORRECTES_T120_QA, attente intacte : %s", (url, attendu) => {
    const trouve = CORRECTES_T120_QA.find(([, u]) => u === url);
    expect(trouve).toBeDefined();
    expect(trouve![2]).toEqual(attendu);
  });

  it("les trois tests consommateurs lisent le module (plus de copie à la main)", () => {
    const IMPORT = /from "@\/test-utils\/adresses-postgres-t120"/;
    expect(lire("src/server/db/database-url.t120.test.ts")).toMatch(IMPORT);
    expect(lire("src/server/db/database-url.t120.test.ts")).toMatch(/const ACCEPTEES = ACCEPTEES_T120;/);
    expect(lire("src/server/db/database-url.t120.qa.test.ts")).toMatch(IMPORT);
    expect(lire("src/server/db/database-url.t120.qa.test.ts")).toMatch(/const CORRECTES = CORRECTES_T120_QA;/);
    const t169 = lire("src/server/db/installation-reprises.t169.test.ts");
    expect(t169).toMatch(IMPORT);
    expect(t169).toMatch(/const CORRECTES_T120 = ADRESSES_CORRECTES_T120;/);
  });
});

describe("doc et commentaire : chaque faux refus cité est vraiment refusé, et bien lu par le pilote", () => {
  const citees = (texte: string) => [...texte.matchAll(/`(postgres(?:ql)?:\/\/[^`]*:)`/g)].map((m) => m[1]!);

  function pucesT219(): string {
    const doc = lire("docs/decisions.md");
    const debut = doc.indexOf("- **2027-01-02 — T219**");
    expect(debut).toBeGreaterThan(-1);
    const fin = doc.indexOf("\n", debut);
    return doc.slice(debut, fin);
  }

  it("docs/decisions.md (puce T219) : toutes les adresses finies par « : » citées sont refusées", () => {
    const urls = citees(pucesT219());
    expect(urls.length).toBeGreaterThanOrEqual(6);
    for (const url of urls) {
      expect(erreurDe(() => checkDatabaseUrl(url, "production")).message, url).toBe(MESSAGE_T120);
      // Faux refus : le pilote lit un vrai hôte (pas un identifiant pris pour un hôte).
      expect(hotes(url).length, url).toBeGreaterThan(0);
      for (const h of hotes(url)) expect(h, url).not.toMatch(/gerant|^$/);
    }
  });

  it("commentaire de postgresCredentialsMisread : idem (bloc « refusée aussi »)", () => {
    const source = lire("src/server/db/database-url.ts");
    const debut = source.indexOf("(T169, précisé");
    const fin = source.indexOf("Ne sont pas vus", debut);
    expect(debut).toBeGreaterThan(-1);
    expect(fin).toBeGreaterThan(debut);
    const urls = citees(source.slice(debut, fin).replace(/\n \* /g, " "));
    expect(urls).toEqual(
      expect.arrayContaining([
        "postgres://localhost:",
        "postgres://127.0.0.1:",
        "postgres://[::1]:",
        "postgres://h1:5432,h2:",
        "postgres://:",
        "postgres://%2Fvar%2Frun%2Fpostgresql:",
      ]),
    );
    for (const url of urls) expect(erreurDe(() => checkDatabaseUrl(url, "production")).message, url).toBe(MESSAGE_T120);
  });

  it("la doc et le commentaire citent les mêmes faux refus", () => {
    const source = lire("src/server/db/database-url.ts");
    const bloc = source.slice(source.indexOf("(T169, précisé"), source.indexOf("Ne sont pas vus"));
    expect(new Set(citees(pucesT219()))).toEqual(new Set(citees(bloc)));
  });
});

describe("faux refus T219 : même refus à tous les points d'entrée, tout NODE_ENV, espaces, postgresql://", () => {
  const FAUX = ["postgres://127.0.0.1:", "postgres://[::1]:", "postgres://h1:5432,h2:", "postgres://:", "postgres://%2Fvar%2Frun%2Fpostgresql:"];
  const VARIANTES = FAUX.flatMap((u) => [u, u.replace("postgres://", "postgresql://")]);

  it.each(VARIANTES)("%s", (url) => {
    for (const nodeEnv of ["production", "development", "test", undefined]) {
      for (const valeur of [url, `  ${url}  `, `\t${url}\r\n`]) {
        const erreur = erreurDe(() => checkDatabaseUrl(valeur, nodeEnv));
        expect(erreur).toBeInstanceOf(DatabaseConfigError);
        expect(erreur.message).toBe(MESSAGE_T120);
        expect(erreur.message).not.toContain("127.0.0.1");
        expect(erreur.message).not.toContain("%2F");
      }
    }
    expect(erreurDe(() => checkPersistentDatabaseUrl(url, "development")).message).toBe(MESSAGE_T120);
    expect(erreurDe(() => resolveDatabaseTarget(url, "production")).message).toBe(MESSAGE_T120);
    vi.stubEnv("NODE_ENV", "production");
    expect(erreurDe(() => requirePostgresUrl(url, "sauvegarde")).message).toBe(MESSAGE_T120);
  });
});

describe("bords de la formulation : avec un /, un ? ou un @, une adresse finie par « : » n'est pas concernée", () => {
  it.each([
    ["postgres://localhost:/", { host: ["localhost"], port: [5432] }],
    ["postgres://localhost:?", { host: ["localhost"], port: [5432] }],
    ["postgres://h1:5432,h2:/base", { host: ["h1", "h2"], database: "base" }],
    ["postgres://gerant@localhost:", { host: ["localhost"], user: "gerant" }],
    ["postgresql://gerant:Mdp42@db.example.com:", { host: ["db.example.com"], user: "gerant", pass: "Mdp42" }],
  ])("%s : acceptée telle quelle, lue comme voulu", (url, attendu) => {
    expect(checkDatabaseUrl(url, "production")).toBe(url);
    const { host, port, user, pass, database } = postgres(url, { max: 1 }).options;
    expect({ host, port, user, pass, database }).toMatchObject(attendu);
  });
});

describe("@ avant un # dans le mot de passe (limite T219) : Node et Next coupent pareil", () => {
  let dossier: string | undefined;
  afterEach(() => {
    if (dossier) rmSync(dossier, { recursive: true, force: true });
    dossier = undefined;
  });

  const LIGNES: [string, string, string][] = [
    ["A", "postgres://gerant:a@b#c@h/base", "postgres://gerant:a@b"],
    ["B", "postgresql://gerant:a@b#c#d@h:5432/base?sslmode=require", "postgresql://gerant:a@b"],
    ["C", '"postgres://gerant:a@b#c@h/base"', "postgres://gerant:a@b#c@h/base"],
    ["D", "'postgres://gerant:a@b#c@h/base'", "postgres://gerant:a@b#c@h/base"],
  ];

  it("même valeur pour les deux lectures ; coupée : acceptée mais serveur « b » ; entre guillemets : entière, lue comme voulu", () => {
    dossier = mkdtempSync(path.join(os.tmpdir(), "tevee-t219qa-env-"));
    const fichier = path.join(dossier, ".env.local");
    writeFileSync(fichier, LIGNES.map(([nom, valeur]) => `QA_URL_${nom}=${valeur}`).join("\n") + "\n");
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
    LIGNES.forEach(([nom, , attendu], i) => {
      expect(parNext[i], nom).toBe(parNode[i]);
      expect(parNode[i], nom).toBe(attendu);
      expect(checkDatabaseUrl(parNode[i], "production"), nom).toBe(attendu);
    });
    // Coupées : le pilote cherche le serveur « b » (limite écrite, ancien comportement).
    expect(hotes(parNode[0]!)).toEqual(["b"]);
    expect(hotes(parNode[1]!)).toEqual(["b"]);
    // Entières : hôte voulu et mot de passe complet.
    const { host, pass } = postgres(parNode[2]!, { max: 1 }).options;
    expect({ host, pass }).toEqual({ host: ["h"], pass: "a@b#c" });
  });
});
