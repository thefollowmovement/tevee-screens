// QA T99b : garde « script lancé directement » de scripts/e2e-parcours.ts,
// chemin donné SANS l'extension `.ts` (repli « même chemin + extension du
// fichier courant »), cas limites.
//
// - Lancé pour de vrai (main() doit partir) : `node --import tsx` avec un
//   chemin relatif « ./scripts/e2e-parcours », nom nu depuis scripts/, chemin
//   non normalisé (« scripts/../scripts/… »), dossier lien dont le nom
//   contient un point (l'extension se lit sur le dernier élément seulement).
// - Importé avec un `process.argv[1]` choisi :
//   - main() part : relatif « ./ » sans extension, lien `x.ts` vers le script
//     appelé « x », lien SANS extension vers le script ;
//   - main() ne part pas : autre extension (`.mts`, `.TS`, point final), le
//     dossier scripts/, une barre finale, un autre fichier `e2e-parcours.ts`
//     ailleurs, un lien cassé, un texte vide.
//
// Même méthode que T98a : base factice qui n'est pas PGlite, main() refuse
// aussitôt (« Refusé\u00a0: base PGlite uniquement. », code 1) sans rien écrire.
// Ce refus prouve que main() est parti. Aucun réseau.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
const IMPORT_OK = "QA-T99B-IMPORT-OK function";

let dir = "";
const p = (...parts: string[]): string => path.join(dir, ...parts);

beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), "t99b-qa-lancement-"));
  // Dossier lien dont le nom contient un point.
  symlinkSync(SCRIPTS, p("scripts.v2"), "dir");
  // Lien `parcours.ts` vers le script (argv[1] = « parcours »).
  symlinkSync(SCRIPT, p("parcours.ts"), "file");
  // Lien SANS extension vers le script.
  symlinkSync(SCRIPT, p("parcours-nu"), "file");
  // Autre fichier qui porte le même nom, ailleurs.
  mkdirSync(p("ailleurs"));
  writeFileSync(p("ailleurs", "e2e-parcours.ts"), "export {};\n");
  // Lien cassé sans extension, et sa version `.ts` absente.
  symlinkSync(p("absent-cible"), p("casse"));
  mkdirSync(p("mod"));
  writeFileSync(
    p("mod", "importe.mts"),
    [
      "process.argv[1] = process.env.QA_T99B_ARGV1;",
      "const m = await import(process.env.QA_T99B_CIBLE);",
      "console.log('QA-T99B-IMPORT-OK', typeof m.remplirParcours);",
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

describe("QA T99b — lancé pour de vrai, chemin sans .ts : main() part", () => {
  const CAS: readonly [string, () => { commande: string; args: string[]; cwd?: string }][] = [
    [
      "node --import tsx ./scripts/e2e-parcours (relatif « ./ »)",
      () => ({ commande: process.execPath, args: ["--conditions=react-server", "--import", "tsx", "./scripts/e2e-parcours"] }),
    ],
    ["tsx e2e-parcours (nom nu, depuis scripts/)", () => ({ commande: TSX, args: ["--conditions=react-server", "e2e-parcours"], cwd: SCRIPTS })],
    [
      "tsx scripts/../scripts/e2e-parcours (non normalisé)",
      () => ({ commande: TSX, args: ["--conditions=react-server", "scripts/../scripts/e2e-parcours"] }),
    ],
    [
      "tsx par un dossier lien nommé « scripts.v2 »",
      () => ({ commande: TSX, args: ["--conditions=react-server", p("scripts.v2", "e2e-parcours")] }),
    ],
  ];

  it.each(CAS)(
    "%s",
    (_nom, cas) => {
      const { commande, args, cwd } = cas();
      expect(existsSync(path.resolve(cwd ?? ROOT, args.at(-1)!))).toBe(false);
      const r = lancer(commande, args, { cwd });
      expect(r.out).toContain(REFUS);
      expect(r.code).toBe(1);
    },
    TIMEOUT,
  );
});

describe("QA T99b — importé, process.argv[1] choisi", () => {
  const importer = (argv1: string) =>
    lancer(TSX, ["--conditions=react-server", p("mod", "importe.mts")], {
      env: { QA_T99B_CIBLE: SCRIPT, QA_T99B_ARGV1: argv1 },
    });

  it.each([
    ["relatif « ./scripts/e2e-parcours » (sans .ts)", (): string => "./scripts/e2e-parcours"],
    ["lien « parcours.ts » vers le script, donné « parcours »", (): string => p("parcours")],
    ["lien SANS extension vers le script", (): string => p("parcours-nu")],
  ] as const)(
    "%s → main() part",
    (_nom, argv1) => {
      const r = importer(argv1());
      expect(r.out).toContain(IMPORT_OK);
      expect(r.out).toContain(REFUS);
      expect(r.code).toBe(1);
    },
    TIMEOUT,
  );

  it.each([
    ["extension .mts (fichier absent)", (): string => path.join(SCRIPTS, "e2e-parcours.mts")],
    ["extension en majuscules .TS (fichier absent)", (): string => path.join(SCRIPTS, "e2e-parcours.TS")],
    ["point final « e2e-parcours. »", (): string => path.join(SCRIPTS, "e2e-parcours.")],
    ["le dossier scripts/", (): string => SCRIPTS],
    ["barre finale « scripts/e2e-parcours/ »", (): string => `${path.join(SCRIPTS, "e2e-parcours")}/`],
    ["un autre fichier e2e-parcours.ts ailleurs, donné sans .ts", (): string => p("ailleurs", "e2e-parcours")],
    ["lien cassé sans extension", (): string => p("casse")],
    ["texte vide", (): string => ""],
  ] as const)(
    "%s → main() ne part pas",
    (_nom, argv1) => {
      const r = importer(argv1());
      expect(r.out).toContain(IMPORT_OK);
      expect(r.out).not.toContain(REFUS);
      expect(r.code).toBe(0);
    },
    TIMEOUT,
  );
});
