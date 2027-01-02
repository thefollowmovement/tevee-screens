// T137 : `scripts/e2e-parcours.ts` lancé sans l'extension `.ts` alors qu'un
// DOSSIER du même nom (`e2e-parcours/`) est posé à côté du script. Le chemin de
// `process.argv[1]` existe alors, mais ce n'est pas un fichier : avant T137, le
// script sortait en 0 sans rien faire. Il est maintenant essayé aussi avec
// l'extension du script (`withOwnExtension`), comme quand il n'existe pas.
//
// Le script est relié (lien symbolique) dans un dossier temporaire, à côté d'un
// vrai dossier `e2e-parcours/` : rien n'est créé dans `scripts/`.
//
// Même méthode que T98a et T99b : base factice qui n'est pas PGlite, `main()`
// refuse aussitôt (« Refusé\u00a0: base PGlite uniquement. », code 1) sans rien
// écrire. Ce refus prouve que `main()` est parti. Aucun réseau.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "scripts", "e2e-parcours.ts");
const TSX = path.join(ROOT, "node_modules/.bin/tsx");
const TIMEOUT = 120_000;
const REFUS = "Refusé\u00a0: base PGlite uniquement.";
const IMPORT_OK = "T137-IMPORT-OK function";

let dir = "";
const p = (...parts: string[]): string => path.join(dir, ...parts);

beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), "t137-lancement-"));
  // « avec » : le script (lien) et un dossier du même nom sans extension, côte à côte.
  mkdirSync(p("avec", "e2e-parcours"), { recursive: true });
  symlinkSync(SCRIPT, p("avec", "e2e-parcours.ts"), "file");
  // « seul » : le dossier, sans script à côté.
  mkdirSync(p("seul", "e2e-parcours"), { recursive: true });
  // « autre » : le dossier, à côté d'un AUTRE fichier `e2e-parcours.ts`.
  mkdirSync(p("autre", "e2e-parcours"), { recursive: true });
  writeFileSync(p("autre", "e2e-parcours.ts"), "export {};\n");
  // « dossier-ts » : un dossier qui porte déjà l'extension, à côté de rien.
  mkdirSync(p("dossier-ts", "e2e-parcours.ts"), { recursive: true });
  mkdirSync(p("mod"));
  // Module qui importe le script après avoir changé process.argv[1].
  writeFileSync(
    p("mod", "importe.mts"),
    [
      "if (process.env.T137_ARGV1 !== undefined) process.argv[1] = process.env.T137_ARGV1;",
      "const m = await import(process.env.T137_CIBLE);",
      "console.log('T137-IMPORT-OK', typeof m.remplirParcours);",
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

const isDirectory = (file: string) => statSync(file).isDirectory();

describe("T137 — lancé pour de vrai sans .ts, un dossier du même nom à côté : main() part", () => {
  it.each([
    ["tsx", () => ({ commande: TSX, args: ["--conditions=react-server", p("avec", "e2e-parcours")] })],
    [
      "node --import tsx",
      () => ({ commande: process.execPath, args: ["--conditions=react-server", "--import", "tsx", p("avec", "e2e-parcours")] }),
    ],
  ] as const)(
    "%s",
    (_nom, cas) => {
      const { commande, args } = cas();
      // Le chemin donné existe bien, et c'est un dossier (sinon le cas ne prouverait rien).
      expect(isDirectory(args.at(-1)!)).toBe(true);
      const r = lancer(commande, [...args]);
      expect(r.out).toContain(REFUS);
      expect(r.code).toBe(1);
    },
    TIMEOUT,
  );

  it(
    "chemin exact (avec .ts) à côté du même dossier : inchangé, main() part",
    () => {
      const r = lancer(TSX, ["--conditions=react-server", p("avec", "e2e-parcours.ts")]);
      expect(r.out).toContain(REFUS);
      expect(r.code).toBe(1);
    },
    TIMEOUT,
  );
});

describe("T137 — importé par un autre module, process.argv[1] choisi", () => {
  const importer = (argv1?: string) =>
    lancer(TSX, ["--conditions=react-server", p("mod", "importe.mts")], {
      T137_CIBLE: SCRIPT,
      ...(argv1 === undefined ? {} : { T137_ARGV1: argv1 }),
    });

  it.each([
    ["le dossier « e2e-parcours » à côté du lien vers le script", (): string => p("avec", "e2e-parcours")],
    ["le chemin exact du script (inchangé)", (): string => SCRIPT],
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
    ["le dossier « e2e-parcours » sans script à côté", (): string => p("seul", "e2e-parcours")],
    ["le dossier « e2e-parcours » à côté d'un autre e2e-parcours.ts", (): string => p("autre", "e2e-parcours")],
    ["le dossier, avec une barre finale « avec/e2e-parcours/ »", (): string => `${p("avec", "e2e-parcours")}/`],
    ["un dossier qui porte déjà l'extension « e2e-parcours.ts/ »", (): string => p("dossier-ts", "e2e-parcours.ts")],
  ] as const)(
    "process.argv[1] = %s → main() ne part pas",
    (_nom, argv1) => {
      const file = argv1();
      expect(isDirectory(file)).toBe(true);
      const r = importer(file);
      expect(r.out).toContain(IMPORT_OK);
      expect(r.out).not.toContain(REFUS);
      expect(r.code).toBe(0);
    },
    TIMEOUT,
  );

  it(
    "importé sans toucher à process.argv[1] (le module qui importe) → main() ne part pas",
    () => {
      const r = importer();
      expect(r.out).toContain(IMPORT_OK);
      expect(r.out).not.toContain(REFUS);
      expect(r.code).toBe(0);
    },
    TIMEOUT,
  );
});
