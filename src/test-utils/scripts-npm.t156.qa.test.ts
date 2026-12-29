// QA T156 : `chargeurTsx()` (src/test-utils/scripts-npm.ts), le module donné à
// `--import` quand un script `node ... --import tsx <fichier>` est lancé hors de
// la racine du dépôt.
// - c'est le même fichier que celui que Node lui-même trouve pour `tsx` depuis
//   la racine, avec et sans la condition `react-server` des scripts ;
// - hors de la racine, `--import tsx` tout court ne trouve rien, alors que
//   `--import <chargeurTsx()>` charge bien un fichier TypeScript ;
// - `commandeNodeImportTsx` ne change que `tsx` après `--import` et le fichier
//   lancé : toutes les autres options du script passent telles quelles.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { chargeurTsx, commandeNodeImportTsx, RACINE, scriptNpm } from "@/test-utils/scripts-npm";

const fichierDe = (adresse: string): string => realpathSync(fileURLToPath(adresse));

/** Adresse que Node donne à `import.meta.resolve("tsx")` depuis `dossier`, avec ces options. */
function resolutionParNode(dossier: string, options: string[]): string {
  const r = spawnSync(process.execPath, [...options, "--input-type=module", "-e", "process.stdout.write(import.meta.resolve('tsx'))"], {
    cwd: dossier,
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", NODE_ENV: "test" },
  });
  expect(r.status, r.stderr).toBe(0);
  return r.stdout;
}

const temporaires: string[] = [];
afterAll(() => {
  for (const d of temporaires) rmSync(d, { recursive: true, force: true });
});

describe("QA T156 : chargeurTsx(), le module que `--import tsx` charge", () => {
  it("adresse file:// d'un fichier qui existe, dans node_modules/tsx de la racine", () => {
    const chargeur = chargeurTsx();
    expect(chargeur.startsWith("file:///")).toBe(true);
    expect(existsSync(fileURLToPath(chargeur))).toBe(true);
    const dossierTsx = realpathSync(path.join(RACINE, "node_modules/tsx"));
    expect(fichierDe(chargeur).startsWith(dossierTsx + path.sep), fichierDe(chargeur)).toBe(true);
  });

  it("même fichier que celui que Node trouve depuis la racine, avec la condition react-server des scripts et sans elle", () => {
    const attendu = fichierDe(chargeurTsx());
    expect(fichierDe(resolutionParNode(RACINE, ["--conditions=react-server"]))).toBe(attendu);
    expect(fichierDe(resolutionParNode(RACINE, []))).toBe(attendu);
  });

  it("hors de la racine : `--import tsx` seul ne trouve pas tsx, `--import chargeurTsx()` exécute un fichier .ts", () => {
    const dossier = mkdtempSync(path.join(os.tmpdir(), "tevee-t156-qa-"));
    temporaires.push(dossier);
    writeFileSync(path.join(dossier, "essai.ts"), "const n: number = 41;\nconsole.log(`essai ${n + 1}`);\n");
    const env = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", NODE_ENV: "test" as const };

    const avec = spawnSync(process.execPath, ["--conditions=react-server", "--import", chargeurTsx(), "essai.ts"], { cwd: dossier, encoding: "utf8", env });
    expect(avec.status, avec.stderr).toBe(0);
    expect(avec.stdout.trim()).toBe("essai 42");

    // Un node_modules/tsx dans un dossier parent du dossier temporaire
    // fausserait la seconde moitié : on ne la fait alors pas.
    const parents: string[] = [];
    for (let d = path.dirname(dossier); ; d = path.dirname(d)) {
      parents.push(d);
      if (path.dirname(d) === d) break;
    }
    if (parents.some((d) => existsSync(path.join(d, "node_modules/tsx")))) return;
    const sans = spawnSync(process.execPath, ["--conditions=react-server", "--import", "tsx", "essai.ts"], { cwd: dossier, encoding: "utf8", env });
    expect(sans.status).not.toBe(0);
    expect(sans.stderr).toMatch(/ERR_MODULE_NOT_FOUND|Cannot find (package|module) 'tsx'/);
  });
});

describe("QA T156 : commandeNodeImportTsx ne change que `tsx` et le fichier lancé", () => {
  for (const nom of ["worker", "backup", "restore"] as const) {
    it(`npm run ${nom}`, () => {
      const [, ...options] = scriptNpm(nom).split(" ");
      const { programme, args, env } = commandeNodeImportTsx(nom);
      expect(programme).toBe(process.execPath);
      expect(args).toHaveLength(options.length);
      const iImport = options.indexOf("--import");
      expect(options[iImport + 1]).toBe("tsx");
      args.forEach((a, i) => {
        if (i === iImport + 1) expect(a).toBe(chargeurTsx());
        else if (i === options.length - 1) expect(a).toBe(path.join(RACINE, options[i]!));
        else expect(a).toBe(options[i]);
      });
      expect(existsSync(env.TSX_TSCONFIG_PATH!)).toBe(true);
      expect(env.TSX_TSCONFIG_PATH).toBe(path.join(RACINE, "tsconfig.json"));
    });
  }
});
