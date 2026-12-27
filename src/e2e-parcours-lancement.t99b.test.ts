// T99b : `scripts/e2e-parcours.ts` lancé par un chemin SANS l'extension `.ts`
// (certains lanceurs le permettent : `tsx scripts/e2e-parcours`). Node garde ce
// chemin tel quel dans `process.argv[1]` ; il n'existe pas sur le disque, donc
// `realpathSync` échouait et le script sortait avec le code 0 sans rien faire.
//
// Même méthode que T98a : base factice qui n'est pas PGlite, `main()` refuse
// aussitôt (« Refusé\u00a0: base PGlite uniquement. », code 1) sans rien écrire.
// Ce refus prouve que `main()` est parti. Aucun réseau.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPTS = path.join(ROOT, "scripts");
const SANS_EXTENSION = path.join(SCRIPTS, "e2e-parcours");
const TSX = path.join(ROOT, "node_modules/.bin/tsx");
const TIMEOUT = 120_000;
const REFUS = "Refusé\u00a0: base PGlite uniquement.";
const IMPORT_OK = "T99B-IMPORT-OK function";

let dir = "";
const p = (...parts: string[]) => path.join(dir, ...parts);

beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), "t99b-lancement-"));
  symlinkSync(SCRIPTS, p("dossier-lien"), "dir");
  mkdirSync(p("mod"));
  // Module qui importe le script après avoir changé process.argv[1].
  writeFileSync(
    p("mod", "importe.mts"),
    [
      "process.argv[1] = process.env.T99B_ARGV1;",
      "const m = await import(process.env.T99B_CIBLE);",
      "console.log('T99B-IMPORT-OK', typeof m.remplirParcours);",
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

describe("T99b — scripts/e2e-parcours.ts lancé par un chemin sans extension : main() part", () => {
  const CAS: readonly [string, () => { commande: string; args: string[]; cwd?: string }][] = [
    ["tsx, chemin absolu sans .ts", () => ({ commande: TSX, args: ["--conditions=react-server", SANS_EXTENSION] })],
    ["tsx, chemin relatif sans .ts", () => ({ commande: TSX, args: ["--conditions=react-server", "scripts/e2e-parcours"] })],
    [
      "node --import tsx, sans .ts",
      () => ({ commande: process.execPath, args: ["--conditions=react-server", "--import", "tsx", SANS_EXTENSION] }),
    ],
    [
      "tsx, sans .ts par un dossier lien symbolique",
      () => ({ commande: TSX, args: ["--conditions=react-server", p("dossier-lien", "e2e-parcours")] }),
    ],
  ];

  it.each(CAS)(
    "%s",
    (_nom, cas) => {
      const { commande, args, cwd } = cas();
      // Le chemin donné n'existe vraiment pas tel quel (sinon le cas ne prouverait rien).
      expect(existsSync(path.resolve(cwd ?? ROOT, args.at(-1)!))).toBe(false);
      const r = lancer(commande, args, { cwd });
      expect(r.out).toContain(REFUS);
      expect(r.code).toBe(1);
    },
    TIMEOUT,
  );
});

describe("T99b — importé par un autre module, process.argv[1] sans extension : main() ne part que pour ce script", () => {
  const importer = (argv1: string) =>
    lancer(TSX, ["--conditions=react-server", p("mod", "importe.mts")], {
      env: { T99B_CIBLE: path.join(SCRIPTS, "e2e-parcours.ts"), T99B_ARGV1: argv1 },
    });

  it(
    "témoin : process.argv[1] = ce script sans .ts → main() part",
    () => {
      const r = importer(SANS_EXTENSION);
      expect(r.out).toContain(IMPORT_OK);
      expect(r.out).toContain(REFUS);
      expect(r.code).toBe(1);
    },
    TIMEOUT,
  );

  it.each([
    ["un autre script du dossier, sans .ts", () => path.join(SCRIPTS, "e2e-png")],
    ["un nom absent, sans extension", () => path.join(SCRIPTS, "absent")],
    ["le script avec une autre extension", () => path.join(SCRIPTS, "e2e-parcours.js")],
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
