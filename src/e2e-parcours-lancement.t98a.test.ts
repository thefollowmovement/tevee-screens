// T98a : `scripts/e2e-parcours.ts` lancé par un chemin qui passe par un lien
// symbolique doit vraiment s'exécuter. Avant, il comparait `import.meta.url`
// (vrai chemin, celui que Node charge) à `process.argv[1]` (chemin de la
// commande) : il ne faisait rien et sortait avec le code 0.
//
// Pour ne rien écrire, chaque lancement reçoit une base qui n'est pas PGlite :
// `main()` refuse aussitôt (« Refusé\u00a0: base PGlite uniquement. », code 1).
// Ce refus prouve que `main()` est bien parti.
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "scripts", "e2e-parcours.ts");
// Lancements réels (tsx) : lents sur une machine chargée, d'où le délai large.
const TSX = path.join(ROOT, "node_modules/.bin/tsx");
const TIMEOUT = 120_000;

let dir = "";
beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), "t98a-lien-"));
  symlinkSync(path.join(ROOT, "scripts"), path.join(dir, "scripts-lien"), "dir");
  symlinkSync(SCRIPT, path.join(dir, "parcours-lien.ts"), "file");
});
afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function lancer(fichier: string) {
  const r = spawnSync(TSX, ["--conditions=react-server", fichier], {
    cwd: ROOT,
    env: { ...process.env, DATABASE_URL: "postgres://exemple:factice@localhost:1/tevee" },
    encoding: "utf8",
    timeout: TIMEOUT,
    input: "",
  });
  return { code: r.status, out: `${r.stdout}\n${r.stderr}` };
}

describe("T98a — scripts/e2e-parcours.ts lancé par un lien symbolique", () => {
  const CAS = [
    ["vrai chemin (témoin)", () => SCRIPT],
    ["dossier lien symbolique vers scripts/", () => path.join(dir, "scripts-lien", "e2e-parcours.ts")],
    ["lien symbolique vers le fichier", () => path.join(dir, "parcours-lien.ts")],
  ] as const;

  it.each(CAS)(
    "%s : main() part (refus de la base non PGlite, code 1)",
    (_nom, chemin) => {
      const fichier = chemin();
      // Le cas passe bien par un lien quand il le dit : sans `realpathSync`, l'ancienne garde échouerait.
      expect(realpathSync(fichier)).toBe(realpathSync(SCRIPT));
      if (fichier !== SCRIPT) expect(path.resolve(fichier)).not.toBe(realpathSync(SCRIPT));
      const { code, out } = lancer(fichier);
      expect(out).toContain("Refusé\u00a0: base PGlite uniquement.");
      expect(code).toBe(1);
    },
    TIMEOUT,
  );
});
