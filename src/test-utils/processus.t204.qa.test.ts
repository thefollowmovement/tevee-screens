// T204 (QA) : cas limites de `estNode` et `estLeWorker` (src/test-utils/processus.ts),
// sur des lignes de commande fabriquées, sans lancer de processus.
// 1. Équivalence avec la logique d'avant le déplacement (copie de référence
//    ci-dessous, reprise de `src/worker/script-npm.t104.test.ts` au commit
//    84103bb0, la lecture de /proc remplacée par des paramètres) sur une grille
//    d'entrées.
// 2. Cas limites : argv[0] vide, exécutable null, `--import=tsx` en un seul
//    argument, liens symboliques, chemin du worker en absolu, arguments répétés.
//    Ces tests notent ce que fait la logique (inchangée), sans la juger.
// Aucune date : compatible TEST_AVANCE_JOURS=366.
import { mkdtempSync, rmSync, symlinkSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { estLeWorker, estNode } from "./processus";

const NODE_VITEST = "/opt/outils/runtime-js-22";

// --- Copie de référence de la logique d'avant T204 (ne pas modifier) ---------
const NOMS_REF = new Set(["node", "nodejs"]);
function estNodeAvant(exe: string | null, ligne: readonly string[], nodeDeVitest: string): boolean {
  if (exe !== null && (exe === nodeDeVitest || NOMS_REF.has(path.basename(exe)))) return true;
  const programme = ligne[0];
  return programme !== undefined && NOMS_REF.has(path.basename(programme));
}
function estLeWorkerAvant(exe: string | null, ligne: readonly string[], nodeDeVitest: string): boolean {
  if (!estNodeAvant(exe, ligne, nodeDeVitest)) return false;
  const args = ligne.slice(1);
  const i = args.findIndex((a, n) => a === "--import" && args[n + 1] === "tsx");
  return i >= 0 && args.indexOf("src/worker/index.ts", i + 2) > i;
}
// -----------------------------------------------------------------------------

const EXES: (string | null)[] = [
  null,
  "",
  "/usr/bin/node",
  "/usr/bin/nodejs",
  "/usr/bin/node/",
  "/usr/bin/Node",
  "/usr/bin/node.exe",
  "/usr/bin/node (deleted)",
  "/usr/local/bin/nodemon",
  "/opt/node/bin/outil",
  NODE_VITEST,
  `${NODE_VITEST}/`,
  "/usr/bin/dash",
  "/usr/bin/ffprobe",
];
const PROGRAMMES: (string | undefined)[] = [
  undefined,
  "",
  "node",
  "nodejs",
  "./node",
  "/usr/bin/node",
  "NODE",
  "node22",
  "sh",
  "runtime-js-22",
  "--import",
];
const ARGS: string[][] = [
  [],
  ["--import", "tsx", "src/worker/index.ts"],
  ["--conditions=react-server", "--env-file-if-exists=.env.local", "--import", "tsx", "src/worker/index.ts"],
  ["--import=tsx", "src/worker/index.ts"],
  ["--import", "tsx"],
  ["src/worker/index.ts", "--import", "tsx"],
  ["--import", "tsx", "/srv/tevee/src/worker/index.ts"],
  ["--import", "tsx", "--import", "tsx", "src/worker/index.ts"],
  ["--import", "--import", "tsx", "src/worker/index.ts"],
  ["src/worker/index.ts", "--import", "tsx", "src/worker/index.ts"],
  ["--import", "tsx", "src/worker/index.ts", "src/worker/index.ts"],
  ["--import", "src/worker/index.ts", "tsx", "src/worker/index.ts"],
  ["--import", "TSX", "src/worker/index.ts"],
  ["--import", "tsx", "src/worker/index.ts "],
  ["--import", "tsx", "src/worker/index.ts", "--import", "tsx"],
  ["--import=tsx", "--import", "x", "src/worker/index.ts"],
];

function lignes(): string[][] {
  const res: string[][] = [];
  for (const p of PROGRAMMES) for (const a of ARGS) res.push(p === undefined ? [...a] : [p, ...a]);
  return res;
}

describe("T204 QA — équivalence avec la logique d'avant le déplacement", () => {
  it("estNode et estLeWorker donnent le même résultat que l'ancienne logique sur toute la grille", () => {
    const ecarts: string[] = [];
    let vrais = 0;
    let workers = 0;
    for (const exe of EXES)
      for (const ligne of lignes())
        for (const vitest of [NODE_VITEST, "/usr/bin/node"]) {
          const n = estNode(exe, ligne, vitest);
          const w = estLeWorker(exe, ligne, vitest);
          if (n) vrais++;
          if (w) workers++;
          if (n !== estNodeAvant(exe, ligne, vitest) || w !== estLeWorkerAvant(exe, ligne, vitest))
            ecarts.push(JSON.stringify({ exe, ligne, vitest, n, w }));
        }
    expect(ecarts).toEqual([]);
    // La grille contient bien des deux cas (sinon elle ne prouverait rien).
    expect(vrais).toBeGreaterThan(100);
    expect(workers).toBeGreaterThan(20);
  });

  it("fonctions pures : mêmes entrées, même résultat ; la ligne de commande n'est pas modifiée", () => {
    const ligne = Object.freeze(["node", "--import", "tsx", "src/worker/index.ts"]);
    for (let k = 0; k < 3; k++) {
      expect(estNode(null, ligne, NODE_VITEST)).toBe(true);
      expect(estLeWorker(null, ligne, NODE_VITEST)).toBe(true);
    }
    expect(ligne).toEqual(["node", "--import", "tsx", "src/worker/index.ts"]);
  });

  it("le Node de Vitest vient du paramètre, pas de process.execPath", () => {
    const vrai = realpathSync(process.execPath);
    // Le vrai exécutable, avec un autre « Node de Vitest » et une ligne sans `node` :
    // reconnu seulement si son nom de base est node/nodejs (pas par égalité cachée).
    const parNom = ["node", "nodejs"].includes(path.basename(vrai));
    expect(estNode(vrai, ["titre-change"], "/ailleurs/runtime")).toBe(parNom);
    expect(estNode("/opt/x/runtime", ["runtime"], "/opt/x/runtime")).toBe(true);
    expect(estNode("/opt/x/runtime", ["runtime"], "/ailleurs/runtime")).toBe(false);
  });
});

describe("T204 QA — estNode : cas limites", () => {
  it("argv[0] vide : pas compté s'il n'y a pas d'autre indice", () => {
    expect(estNode(null, [""], NODE_VITEST)).toBe(false);
    expect(estNode(null, ["", "node"], NODE_VITEST)).toBe(false); // seul argv[0] compte
    expect(estNode("/usr/bin/dash", ["", "--import", "tsx"], NODE_VITEST)).toBe(false);
    expect(estNode("/usr/bin/node", [""], NODE_VITEST)).toBe(true); // l'exécutable suffit
  });

  it("exécutable null et argv[0] absent : pas compté, pas d'erreur", () => {
    expect(estNode(null, [], NODE_VITEST)).toBe(false);
    expect(estLeWorker(null, [], NODE_VITEST)).toBe(false);
  });

  it("exécutable vide (chaîne vide) : n'est pas le Node de Vitest", () => {
    expect(estNode("", [], NODE_VITEST)).toBe(false);
    expect(estNode("", ["node"], NODE_VITEST)).toBe(true);
  });

  it("seul le nom de base compte, casse comprise : Node, NODE, node.exe, node22 ne comptent pas", () => {
    for (const exe of ["/usr/bin/Node", "/usr/bin/NODE", "/usr/bin/node.exe", "/usr/bin/node22", "/usr/bin/nodejs22"])
      expect(estNode(exe, [path.basename(exe)], NODE_VITEST), exe).toBe(false);
  });

  it("argv[0] relatif (`./node`, `bin/nodejs`) : compté par son nom de base", () => {
    expect(estNode(null, ["./node"], NODE_VITEST)).toBe(true);
    expect(estNode(null, ["bin/nodejs"], NODE_VITEST)).toBe(true);
  });

  it("« (deleted) » non retiré : l'exécutable ne compte plus (c'est au lecteur de /proc de le retirer), argv[0] rattrape", () => {
    expect(estNode("/usr/bin/node (deleted)", ["worker-tevee"], NODE_VITEST)).toBe(false);
    expect(estNode("/usr/bin/node (deleted)", ["node"], NODE_VITEST)).toBe(true);
  });

  it("égalité exacte avec le Node de Vitest : une barre finale suffit à la rompre", () => {
    expect(estNode(`${NODE_VITEST}/`, ["runtime-js-22"], NODE_VITEST)).toBe(false);
  });

  it("argv[0] seul compte, pas les arguments suivants (un `node` en argument de sh ne compte pas)", () => {
    expect(estNode("/usr/bin/dash", ["sh", "node", "nodejs"], NODE_VITEST)).toBe(false);
    expect(estNode("/usr/bin/dash", ["sh", "-c", "node"], NODE_VITEST)).toBe(false);
  });
});

describe("T204 QA — estNode : liens symboliques (vrais liens dans un dossier temporaire)", () => {
  const dossier = mkdtempSync(path.join(os.tmpdir(), "tevee-t204-qa-liens-"));
  afterAll(() => rmSync(dossier, { recursive: true, force: true }));
  const vraiNode = realpathSync(process.execPath);

  it("lien au nom quelconque vers le Node de Vitest : reconnu une fois résolu (comme le fait le test T104)", () => {
    const lien = path.join(dossier, "mon-runtime");
    symlinkSync(process.execPath, lien);
    const exe = realpathSync(lien);
    expect(exe).toBe(vraiNode);
    expect(estNode(exe, ["mon-runtime"], vraiNode)).toBe(true);
    // Non résolu, le lien lui-même ne serait pas reconnu par l'exécutable.
    expect(estNode(lien, ["mon-runtime"], vraiNode)).toBe(false);
  });

  it("lien nommé `node` vers sh : compté comme Node par argv[0] (un de trop, ce qui ne peut que faire échouer)", () => {
    const lien = path.join(dossier, "node");
    symlinkSync("/bin/sh", lien);
    const exe = realpathSync(lien);
    expect(path.basename(exe)).not.toBe("node");
    expect(estNode(exe, [lien, "-c", "true"], "/ailleurs/runtime")).toBe(true);
    expect(estNode(exe, ["sh", "-c", "true"], "/ailleurs/runtime")).toBe(false);
  });
});

describe("T204 QA — estLeWorker : cas limites (comportement noté, inchangé)", () => {
  const N = "/usr/bin/node";

  it("`--import=tsx` en un seul argument : PAS reconnu (le script utilise `--import tsx` en deux)", () => {
    expect(estLeWorker(N, ["node", "--import=tsx", "src/worker/index.ts"], NODE_VITEST)).toBe(false);
    expect(estLeWorker(N, ["node", "--conditions=react-server", "--import=tsx", "src/worker/index.ts"], NODE_VITEST)).toBe(false);
  });

  it("chemin du worker en absolu ou avec `./` : PAS reconnu (égalité exacte avec `src/worker/index.ts`)", () => {
    for (const chemin of ["/srv/tevee/src/worker/index.ts", "./src/worker/index.ts", "src/worker/index.ts ", "src/worker/index.mts"])
      expect(estLeWorker(N, ["node", "--import", "tsx", chemin], NODE_VITEST), chemin).toBe(false);
  });

  it("`--import` suivi d'autre chose que `tsx` exactement (TSX, tsx/esm, chemin de tsx) : PAS reconnu", () => {
    for (const valeur of ["TSX", "tsx/esm", "./node_modules/tsx", "tsx "])
      expect(estLeWorker(N, ["node", "--import", valeur, "src/worker/index.ts"], NODE_VITEST), valeur).toBe(false);
  });

  it("arguments répétés : `--import tsx` deux fois, `--import --import tsx`, worker répété : reconnu", () => {
    expect(estLeWorker(N, ["node", "--import", "tsx", "--import", "tsx", "src/worker/index.ts"], NODE_VITEST)).toBe(true);
    expect(estLeWorker(N, ["node", "--import", "--import", "tsx", "src/worker/index.ts"], NODE_VITEST)).toBe(true);
    expect(estLeWorker(N, ["node", "--import", "tsx", "src/worker/index.ts", "src/worker/index.ts"], NODE_VITEST)).toBe(true);
  });

  it("`--import tsx` répété après le worker : reconnu (c'est le premier `--import tsx` qui compte)", () => {
    expect(estLeWorker(N, ["node", "--import", "tsx", "src/worker/index.ts", "--import", "tsx"], NODE_VITEST)).toBe(true);
  });

  it("worker aussi AVANT `--import tsx` : reconnu grâce à l'occurrence qui suit", () => {
    expect(estLeWorker(N, ["node", "src/worker/index.ts", "--import", "tsx", "src/worker/index.ts"], NODE_VITEST)).toBe(true);
  });

  it("`--import src/worker/index.ts tsx …` : le `--import` qui compte est celui suivi de `tsx`", () => {
    expect(estLeWorker(N, ["node", "--import", "src/worker/index.ts", "tsx"], NODE_VITEST)).toBe(false);
    expect(estLeWorker(N, ["node", "--import", "src/worker/index.ts", "tsx", "src/worker/index.ts"], NODE_VITEST)).toBe(false);
  });

  it("`--import tsx` en tout dernier, worker seulement avant : PAS reconnu", () => {
    expect(estLeWorker(N, ["node", "src/worker/index.ts", "--import", "tsx"], NODE_VITEST)).toBe(false);
    expect(estLeWorker(N, ["node", "--import"], NODE_VITEST)).toBe(false);
  });

  it("`tsx` en argv[0] ou en position du programme : ne compte pas comme argument", () => {
    expect(estLeWorker(N, ["tsx", "src/worker/index.ts"], NODE_VITEST)).toBe(false);
    // argv[0] = `--import` : exécutable node, mais `--import` n'est pas un argument.
    expect(estLeWorker(N, ["--import", "tsx", "src/worker/index.ts"], NODE_VITEST)).toBe(false);
    // … même si le reste serait le worker après argv[0]
    expect(estLeWorker(N, ["--import", "tsx", "--import", "tsx", "src/worker/index.ts"], NODE_VITEST)).toBe(true);
  });

  it("ligne réduite au seul programme : PAS reconnu", () => {
    expect(estLeWorker(N, ["node"], NODE_VITEST)).toBe(false);
    expect(estLeWorker(N, [], NODE_VITEST)).toBe(false);
  });

  it("reconnu par le seul Node de Vitest (titre changé, exécutable au nom quelconque)", () => {
    expect(estLeWorker(NODE_VITEST, ["worker-tevee", "--import", "tsx", "src/worker/index.ts"], NODE_VITEST)).toBe(true);
    expect(estLeWorker("/opt/autre/runtime-js-22", ["worker-tevee", "--import", "tsx", "src/worker/index.ts"], NODE_VITEST)).toBe(false);
  });
});
