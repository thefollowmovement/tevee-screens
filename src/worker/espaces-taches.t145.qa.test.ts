// QA T145 (revu par T192) : le balayage `literalParts` des tests d'espaces de
// T102 (morceaux de texte des chaînes du source, commentaires et expressions
// régulières exclus) s'arrête en fin de source et échoue clairement sur une
// chaîne non fermée. Depuis T192, une seule version existe, l'aide commune
// src/test-utils/literal-parts.ts : ce fichier la teste directement (avant
// T192, il lisait et transpilait les copies de t102a et t102b). Il vérifie :
//   1. que les sept tests d'espaces de T102 importent l'aide commune et n'en
//      gardent aucune copie (une copie qui dériverait ne peut plus exister) ;
//   2. les cas délicats : gabarit imbriqué, barre oblique inverse avant un
//      guillemet, commentaire qui contient une apostrophe, expression régulière
//      avec guillemet(s) (reconnue ou non), `//` dans une chaîne, accolades
//      dans `${…}` ;
//   3. qu'aucune entrée ne fait boucler le balayage ni ne donne une autre erreur
//      que « chaîne non fermée » (entrées pseudo-aléatoires, graine fixe).
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { literalParts } from "@/test-utils/literal-parts";

const ROOT = path.resolve(import.meta.dirname, "../..");

/** Les sept tests d'espaces de T102 qui balaient des sources avec `literalParts`. */
const USERS = [
  "src/worker/espaces-taches.t102a.test.ts",
  "src/worker/espaces-taches.t102b.test.ts",
  "src/worker/espaces-alertes.t102c1.test.ts",
  "src/worker/espaces-boucle.t102c2.test.ts",
  "src/server/db/espaces-base.t102d1.test.ts",
  "src/server/auth/espaces-comptes.t102d2.test.ts",
  "src/server/espaces-xibo-medias.t102d3.test.ts",
];

/** Même filtre que les balayages : espace ordinaire ou fine (brute ou écrite \u202f) avant « ; : ? ! ». */
const flagged = (parts: string[]) => parts.filter((p) => /[ \u202f](?=[;:?!])|\\u202f(?=[;:?!])/.test(p));

const UNCLOSED = /^chaîne non fermée dans [^ ]+ \(position \d+\)$/;

describe("QA T145 — une seule version de `literalParts`", () => {
  it.each(USERS)("%s : importe l'aide commune, sans copie locale", (file) => {
    const code = readFileSync(path.join(ROOT, file), "utf8");
    expect(code).toContain('import { literalParts } from "@/test-utils/literal-parts";');
    expect(code).not.toMatch(/function\s+literalParts\b/);
    expect(code).not.toMatch(/(const|let|var)\s+literalParts\b/);
  });
});

describe("QA T145 — aide commune : cas délicats du balayage", () => {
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

  it("expression régulière avec guillemets appariés : sautée si reconnue (après « = »), sinon seul le texte entre guillemets est lu ; aucun faux positif", () => {
    // Reconnue : le texte de l'expression n'est pas lu (aide commune, T192).
    const parts = literalParts('const r = /"x"/; const m = "a\\u00a0: b";');
    expect(parts).toEqual(["a\\u00a0: b"]);
    expect(flagged(parts)).toEqual([]);
    // Non reconnue (après `return`) : lue comme du code, ses guillemets appariés donnent un morceau.
    const after = literalParts('return /"x"/.test(m) ? "a\\u00a0: b" : "";');
    expect(after).toEqual(["x", "a\\u00a0: b", ""]);
    expect(flagged(after)).toEqual([]);
  });

  // Le délai de 1 s ne protège pas d'une boucle sans fin synchrone (elle ne rend
  // jamais la main, Vitest ne peut pas l'interrompre) : la vraie protection sont
  // les gardes de l'aide (src/test-utils/literal-parts.ts).
  it("expression régulière avec un guillemet isolé : sautée si reconnue, sinon échec clair (fichier, position), jamais de boucle sans fin", () => {
    const started = performance.now();
    // Reconnue (après « = ») : sautée, guillemet compris, la suite est bien lue (l'espace ordinaire y est vue).
    expect(literalParts("const r = /it's/;", "regex.ts")).toEqual([]);
    expect(literalParts('const r = /["\']/;', "classe.ts")).toEqual([]);
    expect(flagged(literalParts('const r = /"/; const m = "a : b";', "suite.ts"))).toEqual(["a : b"]);
    expect(flagged(literalParts("const r = /'/; const m = \"l'écran : x\";", "apos.ts"))).toEqual(["l'écran : x"]);
    // Non reconnue (après `return`) : le guillemet ouvre une chaîne, échec clair.
    expect(() => literalParts("return /it's/.test(s);", "regex.ts")).toThrow(/^chaîne non fermée dans regex\.ts \(position 10\)$/);
    expect(() => literalParts('return /["\']/.test(s);', "classe.ts")).toThrow(/^chaîne non fermée dans classe\.ts \(position 9\)$/);
    // Le guillemet de l'expression s'apparie avec celui d'une chaîne plus loin : la chaîne
    // suivante reste non fermée, l'échec est clair au lieu d'un texte mal lu en silence.
    expect(() => literalParts('return /"/.test(s) && "a : b";', "suite.ts")).toThrow(/^chaîne non fermée dans suite\.ts \(position 28\)$/);
    expect(() => literalParts("return /'/.test(s) && \"l'écran : x\";", "apos.ts")).toThrow(/^chaîne non fermée dans apos\.ts \(position 34\)$/);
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
