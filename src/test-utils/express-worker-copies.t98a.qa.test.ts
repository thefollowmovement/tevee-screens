// QA T98a (point 4) : aides des tests du worker mises en commun dans
// src/test-utils/express-worker.ts. Lecture du texte des fichiers, sans base.
// - Les fichiers repris par T98a importent l'aide commune et n'en gardent pas
//   de copie locale (une copie locale masquerait un défaut de l'aide commune,
//   ou l'inverse).
// - Aucun test du worker ne garde une copie strictement identique de `runAll`
//   (avec ou sans `settle`) : là où elle était identique, elle a été remplacée.
//   Les copies qui diffèrent (limite de boucle autre, paramètre `max`, autre
//   `settle`) restent permises.
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = process.cwd();
const WORKER = path.join(ROOT, "src", "worker");
const HELPER = readFileSync(path.join(ROOT, "src", "test-utils", "express-worker.ts"), "utf8");

/** Bloc `async function <nom>() { ... }` de l'aide, ramené au niveau d'un fichier de test (`b.deps`). */
function helperBlock(nom: string): string {
  const lines = HELPER.split("\n");
  const start = lines.findIndex((l) => l === `  async function ${nom}() {`);
  expect(start, `fonction ${nom} introuvable dans l'aide`).toBeGreaterThan(-1);
  const end = lines.findIndex((l, i) => i > start && l === "  }");
  return lines
    .slice(start, end + 1)
    .map((l) => l.replace(/^ {2}/, "").replaceAll("bench().deps", "b.deps"))
    .join("\n");
}

const REPRIS: Record<string, string[]> = {
  "arret-diffusion-echec.t89.qa.test.ts": ["runAll", "settle"],
  "arret-incomplet.t88.qa.test.ts": ["runAll", "settle"],
  "express-reessai.t53.qa2.test.ts": ["jobsOf"],
  "liberation-express.t94.qa.test.ts": ["runAll", "settle"],
  "preparation-candidates.t94.qa.test.ts": ["runAll", "settle"],
  "preparation-limite.t94.test.ts": ["runAll", "settle"],
  "reactivation-express-echec.t92.test.ts": ["runAll", "settle"],
  "reprises-express.t94.test.ts": ["runAll", "settle"],
};

describe("QA T98a — aides communes des tests express du worker", () => {
  it("les blocs de référence de l'aide se lisent", () => {
    expect(helperBlock("runAll")).toContain("if (++n > 300) throw new Error(\"boucle ?\");");
    expect(helperBlock("settle")).toContain("await scheduleExpressCleanups(b.deps)");
  });

  it.each(Object.entries(REPRIS))("%s importe l'aide commune sans copie locale", (fichier, noms) => {
    const texte = readFileSync(path.join(WORKER, fichier), "utf8");
    expect(texte).toContain('import { expressWorkerHelpers } from "@/test-utils/express-worker";');
    const appel = /const \{ ([^}]+) \} = expressWorkerHelpers\(\(\) => b, \(\) => data\);/.exec(texte);
    expect(appel, "appel expressWorkerHelpers(() => b, () => data)").not.toBeNull();
    expect(appel![1]!.split(",").map((s) => s.trim()).sort()).toEqual([...noms].sort());
    expect(texte).toMatch(/^let data: DataAccess;$/m);
    for (const nom of noms) {
      expect(texte, `copie locale de ${nom}`).not.toMatch(new RegExp(`^(async function ${nom}\\(|const ${nom} = )`, "m"));
      // Chaque aide importée sert vraiment (sinon le fichier ne verrait pas un défaut de l'aide).
      expect(texte.split(`${nom}(`).length - 1, `${nom} utilisé`).toBeGreaterThan(0);
    }
  });

  it("aucun test du worker ne garde une copie strictement identique de runAll", () => {
    const runAll = helperBlock("runAll");
    const copies = readdirSync(WORKER)
      .filter((nom) => /\.test\.tsx?$/.test(nom))
      .filter((nom) => readFileSync(path.join(WORKER, nom), "utf8").includes(runAll));
    expect(copies).toEqual([]);
  });
});
