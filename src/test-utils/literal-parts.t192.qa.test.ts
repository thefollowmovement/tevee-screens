// QA T192 : cas limites de l'aide commune `literalParts`
// (src/test-utils/literal-parts.ts), et contrôle de vérité sur les vrais
// fichiers : sur tous les fichiers de code du périmètre des tests d'espaces de
// T102, l'aide doit lire exactement les mêmes morceaux de texte que l'analyseur
// de TypeScript. Si une limite connue de l'aide (expression régulière après
// `return` ou `=>`, division prise pour une expression…) touchait un jour un
// vrai fichier, un texte pourrait échapper au balayage en silence : ce test le
// voit et nomme le fichier.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { literalParts } from "./literal-parts";

const ROOT = path.resolve(import.meta.dirname, "../..");

/** Même filtre que les balayages : espace ordinaire ou fine (brute ou écrite \u202f) avant « ; : ? ! ». */
const flagged = (parts: string[]) => parts.filter((p) => /[ \u202f](?=[;:?!])|\\u202f(?=[;:?!])/.test(p));

/** Morceaux de texte vus par l'analyseur de TypeScript, dans l'ordre du source, tels qu'écrits (échappements compris). */
function typescriptParts(file: string, source: string): string[] {
  const kind = file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.ES2022, true, kind);
  const parts: string[] = [];
  const visit = (node: ts.Node) => {
    const text = node.getText(tree);
    switch (node.kind) {
      case ts.SyntaxKind.StringLiteral:
      case ts.SyntaxKind.NoSubstitutionTemplateLiteral:
      case ts.SyntaxKind.TemplateTail:
        parts.push(text.slice(1, -1));
        break;
      case ts.SyntaxKind.TemplateHead:
      case ts.SyntaxKind.TemplateMiddle:
        parts.push(text.slice(1, -2));
        break;
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return parts;
}

/** Fichiers de code d'un dossier (sous-dossiers compris), tests exclus. */
function codeFiles(dir: string, recursive = true): string[] {
  return readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
    const file = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return recursive ? codeFiles(file) : [];
    if (!/\.tsx?$/.test(entry.name) || /\.test\.tsx?$/.test(entry.name)) return [];
    return [file];
  });
}

/**
 * Sur-ensemble des fichiers balayés par les sept tests d'espaces de T102
 * (t102a à t102d3) : dossiers entiers, aides aux tests comprises.
 */
const SCOPE = [
  ...codeFiles("src/worker"),
  ...codeFiles("src/server/db"),
  ...codeFiles("src/server/auth"),
  ...codeFiles("src/server/xibo"),
  ...codeFiles("src/server/media"),
  ...codeFiles("scripts", false),
  "src/app/(client)/diffusion-express/actions.ts",
  "src/app/(client)/campagnes/actions.ts",
  "src/app/(client)/ecrans/actions.ts",
  "src/app/(client)/ecrans/today.tsx",
];

describe("QA T192 — l'aide lit les vrais fichiers comme TypeScript", () => {
  it("le périmètre contient bien les fichiers des sept tests (un dossier oublié serait vu)", () => {
    expect(SCOPE).toEqual(
      expect.arrayContaining([
        "src/worker/jobs/runner.ts",
        "src/worker/jobs/campaign.ts",
        "src/worker/alerts.ts",
        "src/worker/loop.ts",
        "src/server/db/backup/restore.ts",
        "src/server/db/compatibility.ts",
        "src/server/db/errors-without-data.ts",
        "src/server/auth/config.ts",
        "src/server/media/tools.ts",
        "src/server/xibo/http.ts",
        "scripts/create-admin.ts",
        "scripts/backup.ts",
        "src/app/(client)/ecrans/today.tsx",
      ]),
    );
    expect(SCOPE.length).toBeGreaterThan(130);
    expect(SCOPE.filter((file) => /\.test\./.test(file))).toEqual([]);
  });

  it("chaque fichier : mêmes morceaux de texte, dans le même ordre, que l'analyseur de TypeScript (aucun texte perdu ni inventé)", () => {
    const differences: string[] = [];
    for (const file of SCOPE) {
      const source = readFileSync(path.join(ROOT, file), "utf8");
      let parts: string[];
      try {
        parts = literalParts(source, file);
      } catch (error) {
        differences.push(`${file} : ${String(error)}`);
        continue;
      }
      const expected = typescriptParts(file, source);
      if (JSON.stringify(parts) === JSON.stringify(expected)) continue;
      const missing = expected.filter((p) => !parts.includes(p));
      const extra = parts.filter((p) => !expected.includes(p));
      differences.push(`${file} : non lus ${JSON.stringify(missing.slice(0, 3))}, en trop ${JSON.stringify(extra.slice(0, 3))}`);
    }
    expect(differences).toEqual([]);
  }, 60_000);

  it("le contrôle de vérité voit bien un texte perdu (une expression après `return` avec `//` cache la fin de la ligne)", () => {
    const source = 'return /a\\//.test(s) ? "oui : non" : "x";';
    expect(typescriptParts("faux.ts", source)).toEqual(["oui : non", "x"]);
    expect(literalParts(source, "faux.ts")).toEqual([]);
  });
});

describe("QA T192 — gabarits", () => {
  it("trois gabarits imbriqués : chaque morceau lu dans l'ordre, l'espace ordinaire vue au plus profond", () => {
    const parts = literalParts("const s = `a${`b${`c ; d`} e`} f`;");
    expect(parts).toEqual(["a", "b", "c ; d", " e", " f"]);
    expect(flagged(parts)).toEqual(["c ; d"]);
  });

  it("`${…}` avec objet et chaînes contenant des accolades : l'expression se ferme au bon endroit", () => {
    expect(literalParts("const s = `x${ {a: '}', b: \"{\"} }y ; z`;")).toEqual(["x", "}", "{", "y ; z"]);
    expect(literalParts("const s = `${ f(\"}\", `{`) } : fin`;")).toEqual(["", "}", "{", " : fin"]);
  });

  it("`${}` vide, `${` dans une chaîne simple, `\\${` échappé : pas d'expression ouverte à tort", () => {
    expect(literalParts("const s = `a${}b`;")).toEqual(["a", "b"]);
    expect(literalParts('const s = "a ${b} ; c";')).toEqual(["a ${b} ; c"]);
    expect(literalParts("const t = `\\${x} ; y`;")).toEqual(["\\${x} ; y"]);
  });

  it("`//` et `/* */` dans le texte d'un gabarit : du texte, pas un commentaire (l'espace ordinaire y est vue)", () => {
    const parts = literalParts("const s = `a // pas un commentaire ; b`; const t = `c /* bloc : */ d`;");
    expect(parts).toEqual(["a // pas un commentaire ; b", "c /* bloc : */ d"]);
    expect(flagged(parts)).toEqual(parts);
  });

  it("commentaires dans `${…}` contenant `}` ou une apostrophe inverse : sautés, l'expression se ferme au bon endroit", () => {
    expect(literalParts("const s = `${ /* } */ x } y ; z`;")).toEqual(["", " y ; z"]);
    expect(literalParts("const s = `${ x // }\n } y ; z`;")).toEqual(["", " y ; z"]);
    expect(literalParts("const s = `a${ /* ` */ b}c ; d`;")).toEqual(["a", "c ; d"]);
  });

  it("expression régulière dans `${…}` (avec `'`, `}` ou une apostrophe inverse) : sautée, le gabarit reste bien lu", () => {
    expect(literalParts("const s = `${ s.replace(/'/g, '') } b ; c`;")).toEqual(["", "", " b ; c"]);
    expect(literalParts("const s = `${ s.match(/}/) } x ; y`;")).toEqual(["", " x ; y"]);
    expect(literalParts("const s = `${ /`/.test(s) } ; y`;")).toEqual(["", " ; y"]);
  });

  it("guillemets d'une autre sorte dans une chaîne ou un gabarit : du texte", () => {
    expect(literalParts("const s = \"a ` b\"; const t = `l'écran ; x`; const u = 'il dit \"oui\" : non';")).toEqual([
      "a ` b",
      "l'écran ; x",
      'il dit "oui" : non',
    ]);
  });
});

describe("QA T192 — échappements", () => {
  it("guillemet échappé dans une chaîne, apostrophe inverse échappée dans un gabarit : la chaîne continue", () => {
    expect(literalParts("const s = 'l\\'écran : x'; const t = \"a \\\" ; b\"; const u = `a \\` b ; c`;")).toEqual([
      "l\\'écran : x",
      'a \\" ; b',
      "a \\` b ; c",
    ]);
  });

  it("barre oblique inverse doublée juste avant le guillemet : la chaîne se ferme bien là", () => {
    expect(literalParts('const s = "a\\\\"; const t = "b : c";')).toEqual(["a\\\\", "b : c"]);
  });

  it("insécable écrite \\u00a0 : lue telle qu'écrite, pas signalée ; \\u202f écrite : signalée", () => {
    const parts = literalParts('const a = "x\\u00a0: y"; const b = "x\\u202f: y";');
    expect(parts).toEqual(["x\\u00a0: y", "x\\u202f: y"]);
    expect(flagged(parts)).toEqual(["x\\u202f: y"]);
  });
});

describe("QA T192 — expressions régulières et divisions", () => {
  it("classe `[/]` et `\\/` dans une expression reconnue : l'expression ne se ferme pas trop tôt, la suite est lue", () => {
    expect(literalParts('const r = /[/]x\'/; const s = "a ; b";')).toEqual(["a ; b"]);
    expect(literalParts('const r = /a\\/b\'/; const s = "a ; b";')).toEqual(["a ; b"]);
    expect(literalParts('const r = /[//]\'/; const s = "a ; b";')).toEqual(["a ; b"]);
    expect(literalParts('const r = /a{2}\'/; const s = "x ; y";')).toEqual(["x ; y"]);
  });

  it("expression reconnue après chacun des signes `( , = : [ ! & | ? { } ;` et en début de source", () => {
    expect(literalParts("/'/.test(s); const m = \"x ; y\";")).toEqual(["x ; y"]);
    expect(literalParts('f(/\'/, "x ; y");')).toEqual(["x ; y"]);
    expect(literalParts('const o = { re: /\'/, s: "x ; y" };')).toEqual(["x ; y"]);
    expect(literalParts('const l = [/\'/]; const m = "x ; y";')).toEqual(["x ; y"]);
    expect(literalParts('const ok = a && /\'/.test(s) || !/"/.test(t); const m = "x ; y";')).toEqual(["x ; y"]);
    expect(literalParts('const r = c ? /\'/ : /"/; const m = "x ; y";')).toEqual(["x ; y"]);
    expect(literalParts('if (a) {}\n/\'/.test(s); const m = "x ; y";')).toEqual(["x ; y"]);
    expect(literalParts('a();/\'/.test(s); const m = "x ; y";')).toEqual(["x ; y"]);
  });

  it("expression suivie d'un commentaire `//` : le commentaire reste ignoré, la ligne suivante est lue", () => {
    expect(literalParts("x = /a/ // l'id ;\nconst s = \"y ; z\";")).toEqual(["y ; z"]);
  });

  it("expression non fermée en fin de ligne : sautée jusqu'à la fin de la ligne seulement", () => {
    expect(literalParts('const r = /abc\nconst s = "x ; y";')).toEqual(["x ; y"]);
  });

  it("vraies divisions (après un nom, `)`, `]`, un nombre) : du code, la suite de la ligne est lue", () => {
    expect(literalParts('const x = a / b; const s = "c ; d";')).toEqual(["c ; d"]);
    expect(literalParts('const x = (a) / 2 / 3; const s = "c ; d";')).toEqual(["c ; d"]);
    expect(literalParts('const x = a[0] / 2 / 4; const s = "c ; d";')).toEqual(["c ; d"]);
    expect(literalParts('const x = 10 / 2 / "x ; y".length;')).toEqual(["x ; y"]);
    expect(literalParts('const x = c ? b / d : "x ; y";')).toEqual(["x ; y"]);
    expect(literalParts('const x = (a)\n  / 2; const s = "x ; y";')).toEqual(["x ; y"]);
  });

  it("limite connue : expression après `=>` (comme après `return`) lue comme du code, son apostrophe fait échouer clairement", () => {
    expect(() => literalParts("const f = (l) => /'/.test(l);", "fleche.ts")).toThrow(/^chaîne non fermée dans fleche\.ts \(position 18\)$/);
    expect(literalParts('const f = (l) => /"x"/.test(l);')).toEqual(["x"]);
  });
});

describe("QA T192 — commentaires", () => {
  it("apostrophes et guillemets dans les commentaires : ignorés, fins de ligne Windows comprises", () => {
    expect(literalParts("// l'id ;\r\nconst s = \"x ; y\";\r\n")).toEqual(["x ; y"]);
    expect(literalParts('/* l\'id ; "a */ const s = "x ; y";')).toEqual(["x ; y"]);
    expect(literalParts('/** doc : l\'écran\n * « x : y »\n */\nconst s = "z";')).toEqual(["z"]);
  });

  it("commentaire `/* …` non fermé en fin de source : le reste est ignoré, pas d'erreur ni de boucle", () => {
    expect(literalParts('const s = "x"; /* non fermé l\'id "a : b"')).toEqual(["x"]);
  });

  it("`//` dans une chaîne : du texte (pas un commentaire), la suite de la ligne est lue", () => {
    expect(literalParts('const u = "http://localhost:3000"; const v = "a ; b";')).toEqual(["http://localhost:3000", "a ; b"]);
  });
});

describe("QA T192 — entrées vides et chaînes non fermées", () => {
  it("entrée vide, espaces seules, « / » seul, commentaire seul : aucun morceau", () => {
    expect(literalParts("")).toEqual([]);
    expect(literalParts("   \n\t ")).toEqual([]);
    expect(literalParts("/")).toEqual([]);
    expect(literalParts("// rien : ici")).toEqual([]);
    expect(literalParts("const x = 1;")).toEqual([]);
  });

  it("chaînes vides de chaque sorte : un morceau vide chacune", () => {
    expect(literalParts("const a = ''; const b = \"\"; const c = ``;")).toEqual(["", "", ""]);
  });

  it("chaîne non fermée en toute fin d'un fichier de plusieurs lignes : nom du fichier et position du guillemet ouvrant", () => {
    const source = 'const a = "ok";\n// fin : ici\nconst b = \'pas fermée';
    const at = source.lastIndexOf("'");
    expect(at).toBe(39);
    expect(() => literalParts(source, "src/worker/faux.ts")).toThrow(/^chaîne non fermée dans src\/worker\/faux\.ts \(position 39\)$/);
  });

  it("chaque sorte de guillemet non fermée seule : position 0", () => {
    for (const source of ['"abc', "'abc", "`abc", '"a\\', "`a\\"]) {
      expect(() => literalParts(source, "f.ts"), source).toThrow(/^chaîne non fermée dans f\.ts \(position 0\)$/);
    }
  });

  it("`${…}` ouvert (simple, imbriqué, accolade d'objet ouverte) : position juste après le `${` resté ouvert", () => {
    expect(() => literalParts("`a${`b${c", "f.ts")).toThrow(/^chaîne non fermée dans f\.ts \(position 8\)$/);
    expect(() => literalParts("`a${ {", "f.ts")).toThrow(/^chaîne non fermée dans f\.ts \(position 4\)$/);
    expect(() => literalParts("x = `${'}'", "f.ts")).toThrow(/^chaîne non fermée dans f\.ts \(position 7\)$/);
  });

  it("le nom du fichier est recopié tel quel (parenthèses et espaces comprises), sans changer les morceaux lus", () => {
    const file = "src/app/(client)/ecrans/mon fichier.tsx";
    expect(() => literalParts('"', file)).toThrow(`chaîne non fermée dans ${file} (position 0)`);
    const source = 'const a = `x ${y} : z`; const b = "c";';
    expect(literalParts(source, file)).toEqual(literalParts(source));
  });
});

describe("QA T192 — pas d'état gardé, pas de lenteur", () => {
  it("deux appels de suite : même résultat, listes distinctes (aucun état partagé, une erreur n'abîme pas l'appel suivant)", () => {
    const source = 'const a = "x : y"; const b = `z${c}`;';
    const first = literalParts(source);
    expect(() => literalParts('"', "f.ts")).toThrow(/chaîne non fermée/);
    const second = literalParts(source);
    expect(second).toEqual(first);
    expect(second).not.toBe(first);
  });

  it("gros source (20 000 lignes de chaînes, gabarits, expressions et commentaires) : lu en entier en moins de 3 s", () => {
    const line = 'const a = "x\\u00a0: y"; const r = /[/\']/g; const t = `v ${f("w")} : z`; // l\'id ;\n';
    const source = line.repeat(20_000);
    const started = performance.now();
    const parts = literalParts(source, "gros.ts");
    expect(performance.now() - started).toBeLessThan(3000);
    expect(parts).toHaveLength(80_000);
    expect(flagged(parts)).toHaveLength(20_000);
  }, 10_000);
});
