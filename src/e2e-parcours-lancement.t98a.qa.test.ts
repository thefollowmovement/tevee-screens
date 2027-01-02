// QA T98a : garde « script lancé directement » de scripts/e2e-parcours.ts
// (comparaison des chemins après `realpathSync`), cas limites.
//
// - Lancé (main() doit partir) : lien vers un lien (fichier, dossier), chemin
//   relatif passant par un lien, chemin relatif « ./ », dossier lien dont le
//   nom a des espaces et des accents, `node --import tsx`, et
//   `--preserve-symlinks-main` (Node garde alors le chemin du lien).
// - Importé depuis un autre module (main() ne doit PAS partir) : par le vrai
//   chemin, par un lien vers un lien, et avec un `process.argv[1]` qui ne se
//   résout pas (boucle de liens, fichier absent), absent, ou qui désigne autre
//   chose (dossier scripts/, lien vers un autre fichier du même dossier).
//   Témoin : le même module, avec `process.argv[1]` pointant sur un lien vers
//   le script, fait partir main() (sinon les cas « ne part pas » ne
//   prouveraient rien).
//
// Comme le test du développeur : base factice qui n'est pas PGlite, donc
// main() refuse aussitôt (« Refusé\u00a0: base PGlite uniquement. », code 1) sans
// rien écrire. Ce refus prouve que main() est parti. Aucun réseau.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPTS = path.join(ROOT, "scripts");
const SCRIPT = path.join(SCRIPTS, "e2e-parcours.ts");
const TSX = path.join(ROOT, "node_modules/.bin/tsx");
const TIMEOUT = 120_000;
const REFUS = "Refusé\u00a0: base PGlite uniquement.";
const IMPORT_OK = "QA-IMPORT-OK function";

let dir = "";
const p = (...parts: string[]) => path.join(dir, ...parts);

beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), "t98a-qa-lien-"));
  // Fichier : lien -> lien -> script.
  symlinkSync(SCRIPT, p("lien1.ts"), "file");
  symlinkSync(p("lien1.ts"), p("lien2.ts"), "file");
  // Dossier : lien -> lien -> scripts/.
  symlinkSync(SCRIPTS, p("dossier1"), "dir");
  symlinkSync(p("dossier1"), p("dossier2"), "dir");
  // Nom avec espaces et accents (encodé dans import.meta.url).
  symlinkSync(SCRIPTS, p("scripts lien éàç"), "dir");
  // Boucle de liens (realpathSync lève ELOOP).
  symlinkSync(p("boucle-b"), p("boucle-a"));
  symlinkSync(p("boucle-a"), p("boucle-b"));
  // Lien vers un autre fichier du même dossier.
  symlinkSync(path.join(SCRIPTS, "e2e-png.ts"), p("autre.ts"), "file");
  mkdirSync(p("mod"));
  // Module qui importe le script ; peut d'abord changer process.argv[1].
  writeFileSync(
    p("mod", "importe.mts"),
    [
      "const cible = process.env.QA_CIBLE;",
      "const argv1 = process.env.QA_ARGV1;",
      "if (!cible) throw new Error('QA_CIBLE manquant');",
      "if (argv1 === '__retire__') process.argv.splice(1);",
      "else if (argv1 !== undefined) process.argv[1] = argv1;",
      "const m = await import(cible);",
      "console.log('QA-IMPORT-OK', typeof m.remplirParcours);",
      "",
    ].join("\n"),
  );
});
afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function lancer(commande: string, args: string[], options: { cwd?: string; env?: Record<string, string> } = {}) {
  const r = spawnSync(commande, args, {
    cwd: options.cwd ?? ROOT,
    env: { ...process.env, DATABASE_URL: "postgres://exemple:factice@localhost:1/tevee", ...options.env },
    encoding: "utf8",
    timeout: TIMEOUT,
    input: "",
  });
  return { code: r.status, out: `${r.stdout}\n${r.stderr}` };
}

function expectMainParti(r: { code: number | null; out: string }) {
  expect(r.out).toContain(REFUS);
  expect(r.code).toBe(1);
}

describe("QA T98a — scripts/e2e-parcours.ts lancé par des chemins inhabituels : main() part", () => {
  const CAS: readonly [string, () => { commande: string; args: string[]; cwd?: string }][] = [
    ["lien vers un lien vers le fichier", () => ({ commande: TSX, args: ["--conditions=react-server", p("lien2.ts")] })],
    [
      "lien vers un lien vers le dossier scripts/",
      () => ({ commande: TSX, args: ["--conditions=react-server", p("dossier2", "e2e-parcours.ts")] }),
    ],
    [
      "chemin relatif qui passe par un lien",
      () => ({ commande: TSX, args: ["--conditions=react-server", path.relative(ROOT, p("dossier2", "e2e-parcours.ts"))] }),
    ],
    [
      "chemin relatif « ./ » depuis scripts/",
      () => ({ commande: TSX, args: ["--conditions=react-server", "./e2e-parcours.ts"], cwd: SCRIPTS }),
    ],
    [
      "dossier lien avec espaces et accents",
      () => ({ commande: TSX, args: ["--conditions=react-server", p("scripts lien éàç", "e2e-parcours.ts")] }),
    ],
    [
      "node --import tsx par un lien",
      () => ({ commande: process.execPath, args: ["--conditions=react-server", "--import", "tsx", p("lien2.ts")] }),
    ],
    [
      "node --preserve-symlinks-main par un dossier lien",
      () => ({
        commande: process.execPath,
        args: ["--conditions=react-server", "--preserve-symlinks-main", "--import", "tsx", p("dossier2", "e2e-parcours.ts")],
      }),
    ],
  ];

  it.each(CAS)(
    "%s",
    (_nom, cas) => {
      const { commande, args, cwd } = cas();
      expectMainParti(lancer(commande, args, { cwd }));
    },
    TIMEOUT,
  );
});

describe("QA T98a — scripts/e2e-parcours.ts importé par un autre module : main() ne part pas", () => {
  const importer = (cible: string, argv1?: string) =>
    lancer(TSX, ["--conditions=react-server", p("mod", "importe.mts")], {
      env: { QA_CIBLE: cible, ...(argv1 === undefined ? {} : { QA_ARGV1: argv1 }) },
    });

  it(
    "témoin : process.argv[1] pointe sur un lien vers le script → main() part",
    () => {
      const r = importer(SCRIPT, p("lien2.ts"));
      expect(r.out).toContain(IMPORT_OK);
      expectMainParti(r);
    },
    TIMEOUT,
  );

  const CAS: readonly [string, () => string, (() => string) | undefined][] = [
    ["import par le vrai chemin", () => SCRIPT, undefined],
    ["import par un lien vers un lien", () => p("lien2.ts"), undefined],
    ["import par un dossier lien", () => p("dossier2", "e2e-parcours.ts"), undefined],
    ["process.argv[1] dans une boucle de liens (illisible)", () => SCRIPT, () => p("boucle-a")],
    ["process.argv[1] vers un fichier absent", () => SCRIPT, () => p("absent", "e2e-parcours.ts")],
    ["process.argv[1] retiré", () => SCRIPT, () => "__retire__"],
    ["process.argv[1] vide", () => SCRIPT, () => ""],
    ["process.argv[1] = le dossier scripts/", () => SCRIPT, () => SCRIPTS],
    ["process.argv[1] = lien vers un autre fichier du dossier", () => p("lien2.ts"), () => p("autre.ts")],
  ];

  it.each(CAS)(
    "%s",
    (_nom, cible, argv1) => {
      if (argv1?.() === p("boucle-a")) expect(() => realpathSync(p("boucle-a"))).toThrow();
      const r = importer(cible(), argv1?.());
      expect(r.out).toContain(IMPORT_OK);
      expect(r.out).not.toContain(REFUS);
      expect(r.out).not.toContain("Échec");
      expect(r.code).toBe(0);
    },
    TIMEOUT,
  );
});
