// QA T145 : le balayage `literalParts` des tests d'espaces de T102a et T102b
// (morceaux de texte des chaînes du source, commentaires exclus) s'arrête en fin
// de source et échoue clairement sur une chaîne non fermée. La fonction n'est pas
// exportée (elle vit dans les fichiers de test) : ce fichier lit le VRAI code de
// chaque copie, le transpile et l'exécute (même méthode que
// `src/campagnes-exact-text.t139.qa.test.tsx`). Il vérifie :
//   1. que les copies de t102a et t102b sont identiques à celle de t102c1, la
//      version de référence (une copie qui dérive serait vue ici) ;
//   2. les cas délicats : gabarit imbriqué, barre oblique inverse avant un
//      guillemet, commentaire qui contient une apostrophe, expression régulière
//      avec guillemet(s), `//` dans une chaîne, accolades dans `${…}` ;
//   3. qu'aucune entrée ne fait boucler le balayage ni ne donne une autre erreur
//      que « chaîne non fermée » (entrées pseudo-aléatoires, graine fixe).
import { readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

type LiteralParts = (source: string, file?: string) => string[];

const COPIES = ["espaces-taches.t102a.test.ts", "espaces-taches.t102b.test.ts"] as const;
const REFERENCE = "espaces-alertes.t102c1.test.ts";

/** Texte de `function literalParts(` … jusqu'à l'accolade qui la ferme, à la même indentation. */
function literalPartsCode(file: string): string {
  const code = readFileSync(path.join(import.meta.dirname, file), "utf8");
  const start = code.indexOf("function literalParts(");
  if (start < 0) throw new Error(`literalParts introuvable dans ${file}`);
  const indent = code.slice(code.lastIndexOf("\n", start) + 1, start);
  const close = `\n${indent}}\n`;
  const end = code.indexOf(close, start);
  if (end < 0) throw new Error(`fin de literalParts introuvable dans ${file}`);
  return code.slice(start, end + close.length);
}

function load(file: string): LiteralParts {
  const js = ts.transpileModule(literalPartsCode(file), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).outputText;
  return new Function(`${js}\nreturn literalParts;`)() as LiteralParts;
}

/** Même filtre que les balayages : espace ordinaire ou fine (brute ou écrite \u202f) avant « ; : ? ! ». */
const flagged = (parts: string[]) => parts.filter((p) => /[ \u202f](?=[;:?!])|\\u202f(?=[;:?!])/.test(p));

const UNCLOSED = /^chaîne non fermée dans [^ ]+ \(position \d+\)$/;

describe("QA T145 — copies de `literalParts`", () => {
  const squash = (s: string) => s.replace(/\s+/g, " ").trim();

  it("t102a et t102b : même code", () => {
    expect(squash(literalPartsCode(COPIES[0]))).toBe(squash(literalPartsCode(COPIES[1])));
  });

  it("même logique que la version de référence de t102c1, le nom du fichier dans le message en plus", () => {
    const withoutFile = squash(literalPartsCode(COPIES[0]))
      .replace('literalParts(source: string, file = "source")', "literalParts(source: string)")
      .replace("chaîne non fermée dans ${file} (position", "chaîne non fermée (position");
    expect(withoutFile).toBe(squash(literalPartsCode(REFERENCE)));
  });
});

describe.each(COPIES)("QA T145 — %s : cas délicats du balayage", (file) => {
  const literalParts = load(file);

  it("gabarit imbriqué `${`a${b} ; c`}` : chaque morceau lu, l'espace ordinaire vue dans le gabarit intérieur", () => {
    const parts = literalParts("const s = `x${NBSP}: ${`a${b} ; c`} fin`;");
    expect(parts).toEqual(["x", ": ", "a", " ; c", " fin"]);
    expect(flagged(parts)).toEqual([" ; c"]);
  });

  it("barre oblique inverse avant un guillemet : la chaîne ne se ferme pas trop tôt, ni trop tard", () => {
    const parts = literalParts(
      String.raw`const a = "dit \"oui\" : non"; const b = 'l\'écran : x'; const c = "fin\\"; const d = "après\u00a0: rien";`,
    );
    expect(parts).toEqual([String.raw`dit \"oui\" : non`, String.raw`l\'écran : x`, String.raw`fin\\`, String.raw`après\u00a0: rien`]);
    expect(flagged(parts)).toEqual([String.raw`dit \"oui\" : non`, String.raw`l\'écran : x`]);
  });

  it("commentaire contenant une apostrophe (ligne, bloc, dans `${…}`) : ignoré, sans ouvrir de chaîne", () => {
    expect(literalParts("// l'écran : rien\nconst a = \"ok\";\n/* c'est ; fini */ const b = 'oui';")).toEqual(["ok", "oui"]);
    expect(literalParts("const t = `a ${x /* l'id : */} b ${ // l'id ;\n y} c`;")).toEqual(["a ", " b ", " c"]);
  });

  it("expression régulière avec guillemets appariés : seul le texte entre guillemets est lu, aucun faux positif", () => {
    const parts = literalParts('const r = /"x"/; const m = "a\\u00a0: b";');
    expect(parts).toEqual(["x", "a\\u00a0: b"]);
    expect(flagged(parts)).toEqual([]);
  });

  it("expression régulière avec un guillemet isolé : échec clair (fichier, position), jamais de boucle sans fin", () => {
    const started = performance.now();
    expect(() => literalParts("const r = /it's/;", "regex.ts")).toThrow("chaîne non fermée dans regex.ts (position 13)");
    expect(() => literalParts('const r = /["\']/;', "classe.ts")).toThrow("chaîne non fermée dans classe.ts (position 12)");
    // Le guillemet de l'expression s'apparie avec celui d'une chaîne plus loin : la chaîne
    // suivante reste non fermée, l'échec est clair au lieu d'un texte mal lu en silence.
    expect(() => literalParts('const r = /"/; const m = "a : b";', "suite.ts")).toThrow("chaîne non fermée dans suite.ts (position 31)");
    expect(() => literalParts("const r = /'/; const m = \"l'écran : x\";", "apos.ts")).toThrow("chaîne non fermée dans apos.ts (position 37)");
    expect(performance.now() - started).toBeLessThan(1000);
  }, 1000);

  it("`//` dans une chaîne ou un gabarit : pas pris pour un commentaire, la suite reste lue", () => {
    const parts = literalParts('const u = "http://localhost : y"; const v = `http://example.com ${a} : b`; const w = "fin";');
    expect(parts).toEqual(["http://localhost : y", "http://example.com ", " : b", "fin"]);
  });

  it("accolades dans `${…}` (objet, accolade dans une chaîne) : l'expression se ferme au bon endroit", () => {
    expect(literalParts("const o = `${ {a: '}'} } : x`; const p = 'y';")).toEqual(["", "}", " : x", "y"]);
  });

  it("barre oblique inverse en toute fin de gabarit ou de chaîne : échec clair, pas de lecture hors du source", () => {
    expect(() => literalParts("const t = `fin\\", "g.ts")).toThrow("chaîne non fermée dans g.ts (position 10)");
    expect(() => literalParts("const t = 'fin\\", "s.ts")).toThrow("chaîne non fermée dans s.ts (position 10)");
  });

  it("20 000 entrées pseudo-aléatoires (guillemets, gabarits, `${`, accolades, barres, commentaires) : toujours une réponse ou « chaîne non fermée », en moins de 2 s", () => {
    const alphabet = ["'", '"', "`", "${", "}", "{", "/", "\\", "*", "\n", " ", "a", ":"];
    let seed = 145;
    const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const started = performance.now();
    const failures: string[] = [];
    let answered = 0;
    let refused = 0;
    for (let n = 0; n < 20_000; n += 1) {
      let source = "";
      const length = Math.floor(next() * 30);
      for (let k = 0; k < length; k += 1) source += alphabet[Math.floor(next() * alphabet.length)];
      try {
        if (Array.isArray(literalParts(source, "fuzz.ts"))) answered += 1;
        else failures.push(`${JSON.stringify(source)} → pas une liste`);
      } catch (error) {
        if (error instanceof Error && UNCLOSED.test(error.message)) refused += 1;
        else failures.push(`${JSON.stringify(source)} → ${String(error)}`);
      }
    }
    expect(failures).toEqual([]);
    // Les deux issues sont bien exercées (le générateur n'écrit pas que des sources fermées ou ouvertes).
    expect(answered).toBeGreaterThan(1000);
    expect(refused).toBeGreaterThan(1000);
    expect(performance.now() - started).toBeLessThan(2000);
  }, 5000);
});
