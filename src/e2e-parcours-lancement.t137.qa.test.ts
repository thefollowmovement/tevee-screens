// QA T137 : `launchedDirectly()` de scripts/e2e-parcours.ts quand
// `process.argv[1]` existe mais n'est pas un fichier (dossier, lien vers un
// dossier), ou existe et EST un fichier sans extension, ou est un lien cassé.
//
// Tout se passe dans un dossier temporaire (rien n'est créé dans `scripts/`).
// Même méthode que T98a, T99b et T137 : base factice qui n'est pas PGlite,
// `main()` refuse aussitôt (« Refusé\u00a0: base PGlite uniquement. », code 1) sans
// rien écrire ; ce refus prouve que `main()` est parti. Aucun réseau.
import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "scripts", "e2e-parcours.ts");
const TSX = path.join(ROOT, "node_modules/.bin/tsx");
const TIMEOUT = 120_000;
const REFUS = "Refusé\u00a0: base PGlite uniquement.";
const IMPORT_OK = "T137QA-IMPORT-OK function";

let dir = "";
const p = (...parts: string[]): string => path.join(dir, ...parts);

beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), "t137qa-lancement-"));
  // « copie » : un dossier e2e-parcours/ à côté d'une COPIE du script (autre fichier, même contenu).
  mkdirSync(p("copie", "e2e-parcours"), { recursive: true });
  writeFileSync(p("copie", "e2e-parcours.ts"), readFileSync(SCRIPT));
  // « fichier » : un FICHIER e2e-parcours (sans extension, autre contenu) à côté d'un lien vers le script.
  mkdirSync(p("fichier"));
  writeFileSync(p("fichier", "e2e-parcours"), "console.log('autre script');\n");
  symlinkSync(SCRIPT, p("fichier", "e2e-parcours.ts"), "file");
  // « lien-fichier » : e2e-parcours (sans extension) est un lien vers le script lui-même.
  mkdirSync(p("lien-fichier"));
  symlinkSync(SCRIPT, p("lien-fichier", "e2e-parcours"), "file");
  // « lien-dossier » : e2e-parcours est un lien vers un dossier, à côté d'un lien vers le script.
  mkdirSync(p("cible"));
  mkdirSync(p("lien-dossier"));
  symlinkSync(p("cible"), p("lien-dossier", "e2e-parcours"), "dir");
  symlinkSync(SCRIPT, p("lien-dossier", "e2e-parcours.ts"), "file");
  // « lien-dossier-seul » : le même lien vers un dossier, sans script à côté.
  mkdirSync(p("lien-dossier-seul"));
  symlinkSync(p("cible"), p("lien-dossier-seul", "e2e-parcours"), "dir");
  // « casse » : e2e-parcours est un lien cassé, à côté d'un lien vers le script.
  mkdirSync(p("casse"));
  symlinkSync(p("nulle-part"), p("casse", "e2e-parcours"), "file");
  symlinkSync(SCRIPT, p("casse", "e2e-parcours.ts"), "file");
  // « chaine » : un dossier e2e-parcours/ à côté d'un lien vers un lien vers le script.
  mkdirSync(p("chaine", "e2e-parcours"), { recursive: true });
  symlinkSync(SCRIPT, p("chaine", "relais.ts"), "file");
  symlinkSync(p("chaine", "relais.ts"), p("chaine", "e2e-parcours.ts"), "file");
  // « avec » : un dossier e2e-parcours/ à côté d'un lien vers le script (pour le chemin relatif).
  mkdirSync(p("avec", "e2e-parcours"), { recursive: true });
  symlinkSync(SCRIPT, p("avec", "e2e-parcours.ts"), "file");
  mkdirSync(p("mod"));
  writeFileSync(
    p("mod", "importe.mts"),
    [
      "if (process.env.T137QA_ARGV1 !== undefined) process.argv[1] = process.env.T137QA_ARGV1;",
      "const m = await import(process.env.T137QA_CIBLE);",
      "console.log('T137QA-IMPORT-OK', typeof m.remplirParcours);",
      "",
    ].join("\n"),
  );
});
afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function lancer(commande: string, args: string[], env: Record<string, string> = {}) {
  const r = spawnSync(commande, args, {
    cwd: ROOT,
    env: { ...process.env, DATABASE_URL: "postgres://exemple:factice@localhost:1/tevee", ...env },
    encoding: "utf8",
    timeout: TIMEOUT,
    input: "",
  });
  return { code: r.status, out: `${r.stdout}\n${r.stderr}` };
}

const importer = (argv1: string) =>
  lancer(TSX, ["--conditions=react-server", p("mod", "importe.mts")], { T137QA_CIBLE: SCRIPT, T137QA_ARGV1: argv1 });

describe("QA T137 — importé, process.argv[1] choisi", () => {
  it("les cas préparés sont bien ce qu'ils disent être", () => {
    expect(statSync(p("copie", "e2e-parcours")).isDirectory()).toBe(true);
    expect(lstatSync(p("copie", "e2e-parcours.ts")).isSymbolicLink()).toBe(false);
    expect(lstatSync(p("fichier", "e2e-parcours")).isFile()).toBe(true);
    expect(lstatSync(p("lien-fichier", "e2e-parcours")).isSymbolicLink()).toBe(true);
    expect(lstatSync(p("lien-dossier", "e2e-parcours")).isSymbolicLink()).toBe(true);
    expect(statSync(p("lien-dossier", "e2e-parcours")).isDirectory()).toBe(true);
    expect(lstatSync(p("casse", "e2e-parcours")).isSymbolicLink()).toBe(true);
    expect(() => statSync(p("casse", "e2e-parcours"))).toThrow();
  });

  it.each([
    ["lien vers un dossier, à côté d'un lien vers le script", (): string => p("lien-dossier", "e2e-parcours")],
    ["fichier sans extension qui est un lien vers le script", (): string => p("lien-fichier", "e2e-parcours")],
    ["lien cassé, à côté d'un lien vers le script", (): string => p("casse", "e2e-parcours")],
    ["dossier, à côté d'un lien vers un lien vers le script", (): string => p("chaine", "e2e-parcours")],
    ["dossier donné en chemin RELATIF, à côté d'un lien vers le script", (): string => path.relative(ROOT, p("avec", "e2e-parcours"))],
  ] as const)(
    "process.argv[1] = %s → main() part",
    (_nom, argv1) => {
      const r = importer(argv1());
      expect(r.out).toContain(IMPORT_OK);
      expect(r.out).toContain(REFUS);
      expect(r.code).toBe(1);
    },
    TIMEOUT,
  );

  it.each([
    ["dossier, à côté d'une COPIE du script (autre fichier, même contenu)", (): string => p("copie", "e2e-parcours")],
    ["FICHIER sans extension (autre script), même s'il y a un lien vers le script à côté", (): string => p("fichier", "e2e-parcours")],
    ["lien vers un dossier, sans script à côté", (): string => p("lien-dossier-seul", "e2e-parcours")],
    ["le dossier visé par les liens lui-même", (): string => p("cible")],
  ] as const)(
    "process.argv[1] = %s → main() ne part pas",
    (_nom, argv1) => {
      const r = importer(argv1());
      expect(r.out).toContain(IMPORT_OK);
      expect(r.out).not.toContain(REFUS);
      expect(r.code).toBe(0);
    },
    TIMEOUT,
  );
});

describe("QA T137 — lancé pour de vrai", () => {
  it(
    "tsx sur un lien vers un dossier, sans .ts, à côté d'un lien vers le script : main() part",
    () => {
      const r = lancer(TSX, ["--conditions=react-server", p("lien-dossier", "e2e-parcours")]);
      expect(r.out).toContain(REFUS);
      expect(r.code).toBe(1);
    },
    TIMEOUT,
  );

  it(
    "tsx sur un dossier donné en chemin relatif, sans .ts : main() part",
    () => {
      const r = lancer(TSX, ["--conditions=react-server", path.relative(ROOT, p("avec", "e2e-parcours"))]);
      expect(r.out).toContain(REFUS);
      expect(r.code).toBe(1);
    },
    TIMEOUT,
  );
});
