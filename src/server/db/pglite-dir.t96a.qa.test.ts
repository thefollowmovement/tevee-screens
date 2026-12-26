// T96a — QA : `ensurePgliteParentDir` (une seule vérification de l'adresse)
// comparé, adresse par adresse, à l'ancienne version (develop avant T96a,
// recopiée ici telle quelle) : même refus, même message, mêmes dossiers créés.
// Plus les conseils `createdb` du journal, cas limites.
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveDatabaseTarget } from "./client";
import { databaseProblemMessage, type DatabaseProblem } from "./compatibility";
import { checkDatabaseUrl, pgliteDiskPath } from "./database-url";
import { ensurePgliteParentDir } from "./pglite-dir";

/** Version d'avant T96a (develop, src/server/db/pglite-dir.ts), recopiée à l'identique. */
function ancienneVersion(url: string | undefined): void {
  const target = resolveDatabaseTarget(url);
  if (target.kind !== "pglite" || !target.dataDir) return;
  const diskPath = pgliteDiskPath(checkDatabaseUrl(url));
  if (diskPath) mkdirSync(path.dirname(path.resolve(diskPath)), { recursive: true });
}

/** Tout ce qui est créé sous `dir` (chemins relatifs, triés). */
function arbre(dir: string, prefixe = ""): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? [`${prefixe}${e.name}/`, ...arbre(path.join(dir, e.name), `${prefixe}${e.name}/`)] : [`${prefixe}${e.name}`]))
    .sort();
}

type Issue = { erreur: string | null; nom: string | null; cree: string[] };

function essayer(fn: (url: string | undefined) => void, url: string | undefined, dir: string): Issue {
  const avant = process.cwd();
  process.chdir(dir);
  try {
    fn(url);
    return { erreur: null, nom: null, cree: arbre(dir) };
  } catch (e) {
    return { erreur: (e as Error).message, nom: (e as Error).name, cree: arbre(dir) };
  } finally {
    process.chdir(avant);
  }
}

const ADRESSES: (string | undefined)[] = [
  undefined,
  "",
  "   ",
  "\t\n",
  "pglite:",
  "pglite:   ",
  "pglite:memory",
  "pglite:MEMORY",
  "pglite:memory://",
  "pglite:memory://nom",
  "pglite:Memory://nom",
  "pglite:file://",
  "pglite:file://   ",
  "pglite:FILE://",
  "pglite:FILE://maj/base",
  "pglite:File://./maj2/base",
  "pglite:file://./dossier/base",
  "pglite:file://dossier2/base",
  "pglite:file:///ABSOLU",
  "pglite:file://file://",
  "pglite:file://idb://",
  "pglite:file://memory",
  "pglite:idb://",
  "pglite:idb://nom",
  "pglite:IDB://nom",
  "pglite:opfs-ahp://",
  "pglite:opfs-ahp://nom",
  "pglite:memfs2opfs://",
  "pglite:memfs2opfs://nom",
  " pglite: idb://nom ",
  "pglite:./.pglite/dev",
  "pglite:.pglite/dev2",
  "pglite:base-seule",
  "pglite:./a/b/c/d",
  "pglite:./fin/",
  "pglite:..",
  "pglite:.",
  "PGLITE:./x",
  "Pglite:./x",
  "pglite",
  "pglite//x",
  "postgres://gerant:Mdp-Factice@localhost:5432/tevee",
  "postgresql://localhost/tevee",
  "POSTGRES://localhost/tevee",
  "mysql://gerant:Mdp-Factice@localhost/tevee",
  "http://example.com/base",
  "./dossier/base",
  "file://./dossier/base",
];

let racine: string;
beforeEach(() => {
  racine = mkdtempSync(path.join(os.tmpdir(), "tevee-t96a-qa-"));
});
afterEach(() => {
  rmSync(racine, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

/** `pglite:file:///ABSOLU` → absolu dans le dossier de test. */
const local = (url: string | undefined, dir: string) => url?.replace("file:///ABSOLU", `file://${dir}/absolu/base`);

describe.each(["test", "development", "production", " Production ", "PRODUCTION", ""])("NODE_ENV %j : même résultat qu'avant T96a", (env) => {
  it.each(ADRESSES.map((u) => [u]))("%j", (url) => {
    vi.stubEnv("NODE_ENV", env);
    const a = mkdtempSync(path.join(racine, "ancien-"));
    const n = mkdtempSync(path.join(racine, "nouveau-"));
    const attendu = essayer(ancienneVersion, local(url, a), a);
    const obtenu = essayer(ensurePgliteParentDir, local(url, n), n);
    expect(obtenu).toEqual(attendu);
    // Jamais l'adresse (ni le mot de passe) dans un message de refus.
    if (obtenu.erreur) expect(obtenu.erreur).not.toMatch(/Mdp-Factice|gerant|nom\b|maj\/base/);
  });
});

describe("dossier préparé pour db:migrate, db:seed, create-admin", () => {
  it("`pglite:file://./dossier/base` : seul `dossier/` est créé (la base elle-même non)", () => {
    expect(essayer(ensurePgliteParentDir, "pglite:file://./dossier/base", racine).cree).toEqual(["dossier/"]);
  });

  it("chemin profond relatif : toute la chaîne de dossiers parents est créée", () => {
    expect(essayer(ensurePgliteParentDir, "pglite:./a/b/c/base", racine).cree).toEqual(["a/", "a/b/", "a/b/c/"]);
  });

  it("dossier parent déjà là ou appel répété : pas d'erreur", () => {
    ensurePgliteParentDir(`pglite:file://${racine}/x/base`);
    expect(() => ensurePgliteParentDir(`pglite:file://${racine}/x/base`)).not.toThrow();
    expect(arbre(racine)).toEqual(["x/"]);
  });
});

describe("conseils createdb du journal (cas limites)", () => {
  const RECREER: [string, DatabaseProblem][] = [
    ["libc C", { kind: "uppercase", setting: "C" }],
    ["libc c (minuscule)", { kind: "uppercase", setting: "c" }],
    ["libc POSIX", { kind: "uppercase", setting: "POSIX" }],
    ["libc posix", { kind: "uppercase", setting: "posix" }],
    ["builtin C", { kind: "uppercase", setting: "C", provider: "builtin" }],
    ["builtin c", { kind: "uppercase", setting: "c", provider: "builtin" }],
  ];

  it.each(RECREER)("%s : chaque option de locale est précédée de --template=template0 --encoding=UTF8, C.UTF-8 avant fr_FR.UTF-8", (_, problem) => {
    const texte = databaseProblemMessage(problem);
    const commandes = [...texte.matchAll(/« ([^»]*--[^»]*) »/g)].map((m) => m[1]!);
    expect(commandes.length).toBeGreaterThan(0);
    for (const c of commandes) {
      expect(c.startsWith("createdb --template=template0 --encoding=UTF8 ")).toBe(true);
      // Une seule occurrence de chaque drapeau (pas de doublon par concaténation).
      expect(c.match(/--template=/g)).toHaveLength(1);
      expect(c.match(/--encoding=/g)).toHaveLength(1);
      expect(c).not.toContain("fr_FR");
    }
    // Aucune option de locale « orpheline » hors d'une commande createdb.
    expect(texte.replace(/« createdb [^»]* »/g, "")).not.toMatch(/--(lc-ctype|locale|builtin-locale|locale-provider)/);
    expect(texte.indexOf("C.UTF-8")).toBeGreaterThanOrEqual(0);
    expect(texte.indexOf("C.UTF-8")).toBeLessThan(texte.indexOf("fr_FR.UTF-8"));
    expect(texte).toContain("si le serveur la connaît");
    expect(texte).not.toMatch(/postgres:\/\/|@|localhost|DATABASE_URL|motdepasse/);
  });

  it("conseil libc : pas d'option builtin ; conseil builtin : pas d'option --lc-ctype", () => {
    expect(databaseProblemMessage({ kind: "uppercase", setting: "C" })).not.toMatch(/builtin/);
    expect(databaseProblemMessage({ kind: "uppercase", setting: "C", provider: "builtin" })).not.toMatch(/--lc-ctype|LC_CTYPE/);
  });

  // T97a : le conseil d'encodage reprend la commande du conseil LC_CTYPE (nom de base à remplacer compris).
  it("encodage non UTF8 : texte exact du conseil (même commande que pour LC_CTYPE) ; illisible : inchangé", () => {
    expect(databaseProblemMessage({ kind: "encoding", encoding: "LATIN1" })).toBe(
      "base en LATIN1 et non en UTF8\u00a0: la recherche de la médiathèque ne marchera pas. Créez une base en UTF8 avec « createdb --template=template0 --encoding=UTF8 --lc-ctype=C.UTF-8 <nom_de_la_nouvelle_base> » " +
        "(remplacez <nom_de_la_nouvelle_base> par le nom de la base à créer\u00a0; fr_FR.UTF-8 convient aussi à la place de C.UTF-8, si le serveur la connaît), puis restaurez-y une sauvegarde (guide d'installation, « Revenir en arrière »).",
    );
    expect(databaseProblemMessage({ kind: "encoding", encoding: null })).toBe(
      "encodage de la base illisible\u00a0: vérifiez qu'il s'agit d'UTF8 (« SHOW server_encoding; »), sinon la recherche de la médiathèque ne marchera pas.",
    );
  });

  it("réglages illisibles et version : inchangés, sans createdb", () => {
    for (const p of [
      { kind: "uppercase", setting: null },
      { kind: "uppercase", setting: null, provider: "builtin" },
      { kind: "version", version: "12" },
      { kind: "version", version: null },
    ] as DatabaseProblem[]) {
      expect(databaseProblemMessage(p)).not.toContain("createdb");
    }
  });
});
