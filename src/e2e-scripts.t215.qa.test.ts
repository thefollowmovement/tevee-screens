// QA T215 : cas limites des reprises du contrôle des identifiants Xibo des
// scripts de parcours (T165 ; règle : docs/decisions.md « 2026-12-29 — T165 »,
// puce T215).
// - Lecture de l'`ID_XIBO` de T14q par src/e2e-scripts.t128.qa.test.ts : la
//   fonction `lireIdXibo` est tirée de l'arbre syntaxique de t128 (pas des
//   repères de texte du test du développeur) et essayée sur des sources où la
//   ligne est déplacée, doublée, commentée, suivie d'autre chose.
// - Formes proches des faux positifs décrits.
// - Chaque affirmation de la puce T215 confrontée au comportement réel.
// - Tous les vrais scripts restent acceptés, script par script.
// Lecture de fichiers seulement : ni réseau, ni base.
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const racine = process.cwd();
const dossierScripts = path.join(racine, "scripts");
const lire = (relatif: string) => readFileSync(path.join(racine, relatif), "utf8");
const SOURCE_T14Q = lire("src/e2e-scripts.t14q.qa.test.ts");
const SOURCE_T128 = lire("src/e2e-scripts.t128.qa.test.ts");
const SOURCE_T165_QA = lire("src/e2e-scripts.t165.qa.test.ts");
const SOURCE_T116 = lire("src/e2e-scripts.t116.test.ts");
const SOURCE_T215 = lire("src/e2e-scripts.t215.test.ts");
const DECISIONS = lire("docs/decisions.md");
/** L'expression d'avant T165 (comparaison seulement). */
const ID_XIBO_AVANT = /xibo[A-Za-z]*Id:\s*(\d+)/g;
const AIDES = new Set(["e2e-png.ts"]);
const PARCOURS = "e2e-parcours.ts";
const MESSAGE = "expression ID_XIBO introuvable dans src/e2e-scripts.t14q.qa.test.ts";

const vraisScripts = readdirSync(dossierScripts)
  .filter((nom) => /^e2e-.*\.ts$/.test(nom) && !AIDES.has(nom))
  .sort()
  .map((nom) => ({ nom, texte: readFileSync(path.join(dossierScripts, nom), "utf8") }));

const arbre = (source: string) => ts.createSourceFile("f.ts", source, ts.ScriptTarget.ESNext, true);

function executer<T>(code: string, nom: string): T {
  const js = ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext } }).outputText;
  return new Function(`${js}\nreturn ${nom};`)() as T;
}

/** `lireIdXibo` de t128, trouvée dans son arbre syntaxique. */
function lireIdXiboDeT128(): (source: string) => RegExp {
  const fn = arbre(SOURCE_T128).statements.find((s): s is ts.FunctionDeclaration => ts.isFunctionDeclaration(s) && s.name?.text === "lireIdXibo");
  if (!fn) throw new Error("src/e2e-scripts.t128.qa.test.ts : fonction lireIdXibo introuvable");
  return executer(fn.getText(), "lireIdXibo");
}
const lireIdXibo = lireIdXiboDeT128();

/** `ID_XIBO` telle que TypeScript la lit : seule déclaration de premier niveau, littéral d'expression régulière. */
function idXiboSelonTypeScript(source: string): RegExp {
  const declarations = arbre(source)
    .statements.filter(ts.isVariableStatement)
    .flatMap((s) => s.declarationList.declarations.filter((d) => ts.isIdentifier(d.name) && d.name.text === "ID_XIBO"));
  if (declarations.length !== 1) throw new Error(`${declarations.length} déclaration(s) ID_XIBO de premier niveau`);
  const init = declarations[0]!.initializer;
  if (!init || init.kind !== ts.SyntaxKind.RegularExpressionLiteral) throw new Error("ID_XIBO n'est pas un littéral d'expression régulière");
  const texte = init.getText();
  const fin = texte.lastIndexOf("/");
  return new RegExp(texte.slice(1, fin), texte.slice(fin + 1));
}
const memeExpression = (a: RegExp, b: RegExp) => a.source === b.source && a.flags === b.flags;

/** `CONSTRUIT` telle qu'écrite dans T14q (une seule ligne). */
function construitT14q(): RegExp {
  const m = /^const CONSTRUIT = \/(.+)\/([a-z]*);$/m.exec(SOURCE_T14Q);
  if (!m) throw new Error("expression CONSTRUIT introuvable dans src/e2e-scripts.t14q.qa.test.ts");
  return new RegExp(m[1]!, m[2]);
}
const CONSTRUIT = construitT14q();
const ID_XIBO = lireIdXibo(SOURCE_T14Q);
const signales = (texte: string) => [...texte.matchAll(CONSTRUIT)].map((m) => m[0]);
const lus = (texte: string, re: RegExp = ID_XIBO) => [...texte.matchAll(re)].map((m) => m[1]!);
const centaines = (texte: string, re: RegExp = ID_XIBO) => [...new Set(lus(texte, re).map((n) => Math.floor(Number(n) / 100)))].sort((a, b) => a - b);

const LIGNE = /^const ID_XIBO = .*$/m;
const ligneReelle = LIGNE.exec(SOURCE_T14Q)![0];
const sansLigne = SOURCE_T14Q.replace(LIGNE, "");

describe("QA T215 : lecture d'`ID_XIBO` par t128 (ligne déplacée, doublée, commentée)", () => {
  it("dans le vrai fichier T14q, la ligne lue est l'unique déclaration `ID_XIBO`, et TypeScript y lit la même expression", () => {
    expect(SOURCE_T14Q.match(/^\s*(?:export\s+)?(?:const|let|var)\s+ID_XIBO\b/gm)).toHaveLength(1);
    const ast = idXiboSelonTypeScript(SOURCE_T14Q);
    expect(memeExpression(ID_XIBO, ast)).toBe(true);
    expect(ID_XIBO.flags).toBe("g");
    // L'expression lue fonctionne (pas une lecture tronquée qui compilerait quand même).
    expect(lus("row.xiboLayoutId = 81600; { xiboDisplayId: 81601 }")).toEqual(["81600", "81601"]);
  });

  it("ligne déplacée en tête ou en fin de fichier : même expression lue", () => {
    for (const source of [`${ligneReelle}\n${sansLigne}`, `${sansLigne}\n${ligneReelle}\n`, `${sansLigne}\n${ligneReelle}`]) {
      expect(memeExpression(lireIdXibo(source), ID_XIBO)).toBe(true);
      expect(memeExpression(idXiboSelonTypeScript(source), ID_XIBO)).toBe(true);
    }
  });

  it("ligne seulement commentée (`//`, ligne de JSDoc, `/* … */` sur la ligne) : erreur claire", () => {
    for (const commentee of [`// ${ligneReelle}`, ` * ${ligneReelle}`, `/* ${ligneReelle} */`, `//${ligneReelle}`]) {
      const source = SOURCE_T14Q.replace(LIGNE, commentee);
      expect(() => lireIdXibo(source), commentee).toThrow(MESSAGE);
    }
  });

  it("copie commentée par `//` avant la vraie ligne : c'est la vraie qui est lue", () => {
    const source = `// const ID_XIBO = /xibo[A-Za-z]*Id:\\s*(\\d+)/g;\n${SOURCE_T14Q}`;
    expect(memeExpression(lireIdXibo(source), ID_XIBO)).toBe(true);
  });

  it("ligne suivie d'un commentaire, indentée, exportée, en `let`, sans point-virgule, espacée autrement ou par `new RegExp` : erreur claire, pas de lecture approximative", () => {
    const variantes = [
      `${ligneReelle} // note`,
      `  ${ligneReelle}`,
      `export ${ligneReelle}`,
      ligneReelle.replace(/^const /, "let "),
      ligneReelle.replace(/;$/, ""),
      ligneReelle.replace("const ID_XIBO = ", "const ID_XIBO  = "),
      ligneReelle.replace("const ID_XIBO = ", "const ID_XIBO= "),
      'const ID_XIBO = new RegExp("xiboId:(\\\\d+)", "g");',
    ];
    for (const variante of variantes) {
      expect(variante).not.toBe(ligneReelle);
      expect(() => lireIdXibo(SOURCE_T14Q.replace(LIGNE, variante)), variante).toThrow(MESSAGE);
    }
    expect(() => lireIdXibo("")).toThrow(MESSAGE);
  });

  it("drapeaux : `g` exigé (sinon erreur claire), les autres drapeaux gardés", () => {
    expect(lireIdXibo("const ID_XIBO = /xiboId:(\\d+)/gu;").flags).toBe("gu");
    for (const drapeaux of ["", "i", "y", "u"]) {
      expect(() => lireIdXibo(`const ID_XIBO = /xiboId:(\\d+)/${drapeaux};`), drapeaux).toThrow(MESSAGE);
    }
  });

  it("limites de la lecture du texte (copie en début de ligne dans un `/* … */`, ligne doublée, autre expression sur la même ligne) : vues par l'accord avec TypeScript du premier test", () => {
    const ancienne = "const ID_XIBO = /xibo[A-Za-z]*Id:\\s*(\\d+)/g;";
    const enBloc = SOURCE_T14Q.replace(LIGNE, `/*\n${ancienne}\n*/\n${ligneReelle}`);
    const suivie = SOURCE_T14Q.replace(LIGNE, `${ligneReelle} const AUTRE = /b/g;`);
    const doublee = SOURCE_T14Q.replace(LIGNE, `${ancienne}\n${ligneReelle}`);
    // La lecture du texte se trompe sans erreur…
    expect(memeExpression(lireIdXibo(enBloc), ID_XIBO)).toBe(false);
    expect(memeExpression(lireIdXibo(suivie), ID_XIBO)).toBe(false);
    expect(memeExpression(lireIdXibo(doublee), ID_XIBO)).toBe(false);
    // … mais TypeScript lit autre chose (ou refuse), donc le premier test deviendrait rouge.
    expect(memeExpression(lireIdXibo(enBloc), idXiboSelonTypeScript(enBloc))).toBe(false);
    expect(memeExpression(lireIdXibo(suivie), idXiboSelonTypeScript(suivie))).toBe(false);
    expect(() => idXiboSelonTypeScript(doublee)).toThrow("2 déclaration(s) ID_XIBO");
  });
});

/** [texte, signalés par `CONSTRUIT`, nombres lus par `ID_XIBO`]. */
type Cas = [texte: string, signales: string[], lus: string[]];
function verifier(cas: readonly Cas[]) {
  for (const [texte, attendusSignales, attendusLus] of cas) {
    expect(signales(texte), `signalés : ${JSON.stringify(texte)}`).toEqual(attendusSignales);
    expect(lus(texte), `lus : ${JSON.stringify(texte)}`).toEqual(attendusLus);
  }
}

describe("QA T215 : formes proches des faux positifs décrits", () => {
  it("gabarits : `${ xiboLayoutId }` et `${a}${xiboLayoutId}` signalés ; une lecture `${row.xiboLayoutId}` ou un calcul `${xiboLayoutId + 1}` ne le sont pas", () => {
    verifier([
      ["`${ xiboLayoutId }`", ["{ xiboLayoutId "], []],
      ["`${a}${xiboLayoutId}`", ["{xiboLayoutId"], []],
      ["`${row.xiboLayoutId}`", [], []],
      ["`${xiboLayoutId + 1}`", [], []],
    ]);
  });

  it("commentaire `//` après une valeur admise, puis `,` ou `]` à la ligne suivante, ou en fin de texte : signalé comme avec `}`, nombre lu", () => {
    verifier([
      ["{ xiboLayoutId: 79000 // note\n, a: 1 }", ["xiboLayoutId: 79000"], ["79000"]],
      ["[{ xiboLayoutId: 79000 // note\n]", ["xiboLayoutId: 79000"], ["79000"]],
      ["xiboLayoutId: 79000 // note", ["xiboLayoutId: 79000"], ["79000"]],
      // `null` : signalé, et rien à lire.
      ["{ xiboLayoutId: null // note\n}", ["xiboLayoutId: null"], []],
    ]);
  });

  it("commentaire entre le signe et la valeur, après `=`, `//` ou une clé entre guillemets : signalé, rien n'est lu", () => {
    verifier([
      ["row.xiboLayoutId = /* x */ 79000;", ["xiboLayoutId = /*"], []],
      ["{ xiboLayoutId: // x\n 79000, }", ["xiboLayoutId: //"], []],
      ['{ "xiboLayoutId": /* x */ 79000 }', ['xiboLayoutId": /*'], []],
    ]);
  });

  it("point-virgule : après `:` signalé (même `null;` ou ` ;`), après `=` admis ; le nombre est lu", () => {
    verifier([
      ["{ xiboLayoutId: 79000;\n}", ["xiboLayoutId: 79000;"], ["79000"]],
      ["xiboLayoutId: 79000 ;", ["xiboLayoutId: 79000"], ["79000"]],
      ["xiboLayoutId: null;", ["xiboLayoutId: null;"], []],
      ["row.xiboLayoutId = 79000;", [], ["79000"]],
    ]);
  });

  it("clés `xibo…id` en toute casse : contrôlées et lues ; `xiboPaidAmount`, `xiboIdentifiant` (ne finissent pas par `id`) ne le sont pas", () => {
    verifier([
      ['{ xiboAvoid: "x" }', ['xiboAvoid: "x"'], []],
      ["{ XIBOVOID: 1 }", [], ["1"]],
      ["{ xiboid: 5 }", [], ["5"]],
      ["{ xiboGrid: 12 + 34 }", ["xiboGrid: 12"], ["12"]],
      ["{ xiboLayoutID: 79000 + 1 }", ["xiboLayoutID: 79000"], ["79000"]],
      ['{ "xiboPaid": 81600 }', [], ["81600"]],
      ["row.xiboPaid = 81600;", [], ["81600"]],
      ["{ xiboPaidAmount: 81600 }", [], []],
      ["{ xiboIdentifiant: 3 }", [], []],
    ]);
  });

  it("limites voisines : `xiboLayoutIds` à côté d'une vraie clé (seule la vraie est lue), `?:` espacé, snake_case sans calcul", () => {
    verifier([
      ["{ xiboLayoutIds: [79000], xiboLayoutId: 79001 }", [], ["79001"]],
      ["{ xiboLayoutId ?: 79000 + 1 }", [], []],
      ["{ xibo_layout_id: 79000 }", [], []],
    ]);
  });
});

const debutT165 = DECISIONS.indexOf("## 2026-12-29 — T165 ");
const sectionT165 = DECISIONS.slice(debutT165, DECISIONS.indexOf("\n## ", debutT165 + 1));
const puce = sectionT165.split("\n").find((l) => l.startsWith("- **2027-01-02 (T215)")) ?? "";
const finCommentaire = SOURCE_T14Q.indexOf("\nconst CONSTRUIT = /");
const commentaireConstruit = SOURCE_T14Q.slice(SOURCE_T14Q.lastIndexOf("/**", finCommentaire), finCommentaire);

/** Corps du `it("<titre>", …)` d'un fichier de test, trouvé dans son arbre syntaxique. */
function corpsDuTest(source: string, titre: string): ts.Node {
  let corps: ts.Node | undefined;
  const visiter = (n: ts.Node) => {
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "it") {
      const premier = n.arguments[0];
      if (premier && ts.isStringLiteral(premier) && premier.text === titre) corps = n.arguments[1];
    }
    ts.forEachChild(n, visiter);
  };
  visiter(arbre(source));
  if (corps === undefined) throw new Error(`test « ${titre} » introuvable`);
  return corps;
}

/** Propriétés `nom: valeur` écrites dans le code d'un nœud (les commentaires ne comptent pas). */
function proprietes(noeud: ts.Node): string[] {
  const trouvees: string[] = [];
  const visiter = (n: ts.Node) => {
    if (ts.isPropertyAssignment(n)) trouvees.push(`${n.name.getText()}: ${n.initializer.getText()}`);
    ts.forEachChild(n, visiter);
  };
  visiter(noeud);
  return trouvees;
}

describe("QA T215 : chaque affirmation de la puce T215 correspond à un comportement vérifié", () => {
  /** [extrait exact de la puce, texte essayé, signalé ?, nombres lus]. */
  const AFFIRMATIONS: [extrait: string, texte: string, signale: boolean, lus: string[]][] = [
    ["`row.xiboLayoutId = 81600;`", "row.xiboLayoutId = 81600;", false, ["81600"]],
    ['`"xiboLayoutId": 81600`', '{ "xiboLayoutId": 81600 }', false, ["81600"]],
    ["`` `${xiboLayoutId}` `` est signalé comme une propriété abrégée (`{xiboLayoutId`), rien n'est lu", "`${xiboLayoutId}`", true, []],
    ["(`xiboLayoutId: 79000 // note`) est signalée, 79000 est lu", "{ xiboLayoutId: 79000 // note\n}", true, ["79000"]],
    ["(avec la virgule avant le commentaire : admise)", "{ xiboLayoutId: 79000, // note\n}", false, ["79000"]],
    ["(`xiboLayoutId: /* x */ 79000,`) est signalé et **rien n'est lu**", "{ xiboLayoutId: /* x */ 79000, }", true, []],
    ["`xiboLayoutId: 79000;` est signalé, 79000 est lu", "{ xiboLayoutId: 79000; }", true, ["79000"]],
    ["`xiboValid: true`", "{ xiboValid: true }", true, []],
    ["`xiboGrid: 1 + 2` sont signalés", "{ xiboGrid: 1 + 2 }", true, ["1"]],
    ["`xiboPaid: 81600` est admis", "{ xiboPaid: 81600 }", false, ["81600"]],
    ["`xiboLayoutIds: [79000 + 1]`", "{ xiboLayoutIds: [79000 + 1] }", false, []],
    ["`xibo_layout_id: 79000 + 1`", "{ xibo_layout_id: 79000 + 1 }", false, []],
    ["`xiboLayoutId?: 79000 + 1`", "{ xiboLayoutId?: 79000 + 1 }", false, []],
  ];

  it("la puce existe dans l'entrée T165 et chaque exemple qu'elle cite se comporte comme elle le dit", () => {
    expect(debutT165).toBeGreaterThan(0);
    expect(puce).not.toBe("");
    for (const [extrait, texte, signale, attendus] of AFFIRMATIONS) {
      expect(puce, extrait).toContain(extrait);
      expect(signales(texte).length > 0, `signalé : ${texte}`).toBe(signale);
      expect(lus(texte), `lus : ${texte}`).toEqual(attendus);
    }
    // « 81600, centaine 816 » ; « `1` pour `1 + 2`, pas `2` ».
    expect(puce).toContain("(`1` pour `1 + 2`, pas `2` ; 81600, centaine 816)");
    expect(centaines("{ xiboPaid: 81600 }")).toEqual([816]);
    expect(lus("{ xiboGrid: 1 + 2 }")).not.toContain("2");
    // « (centaine 816) » pour les deux formes que l'ancienne expression manquait.
    for (const texte of ["row.xiboLayoutId = 81600;", '{ "xiboLayoutId": 81600 }']) {
      expect(centaines(texte), texte).toEqual([816]);
      expect(lus(texte, ID_XIBO_AVANT), texte).toEqual([]);
    }
  });

  it("« Sur les vrais scripts, mêmes centaines qu'avec l'ancienne » : vrai script par script, pas seulement pour leur réunion", () => {
    expect(puce).toContain("Sur les vrais scripts, mêmes centaines qu'avec l'ancienne");
    const avecNombres = vraisScripts.filter((s) => lus(s.texte).length > 0);
    expect(avecNombres.length).toBeGreaterThan(5);
    for (const { nom, texte } of vraisScripts) expect(centaines(texte), nom).toEqual(centaines(texte, ID_XIBO_AVANT));
  });

  it("« aucun script `scripts/e2e-*.ts` ne les écrit aujourd'hui (vérifié par le même test) » : le test cité existe", () => {
    expect(puce).toContain("aucun script `scripts/e2e-*.ts` ne les écrit aujourd'hui (vérifié par le même test)");
    expect(puce).toContain("vérifiées par `src/e2e-scripts.t215.test.ts`");
    expect(SOURCE_T215).toContain("it(\"aucun script `scripts/e2e-*.ts` ne les écrit aujourd'hui\"");
  });

  it("(3) le test cité de T165 glisse bien `createdAt: new Date()` dans son propre code (pas en commentaire), et le cas « 400 jours avant » de T116 existe", () => {
    const titre = "contre-épreuve : `now` glissé dans `updatedAt` d'un écran, ou l'heure réelle dans `createdAt` d'un média, est vu";
    expect(puce).toContain(`« ${titre} »`);
    const corps = corpsDuTest(SOURCE_T165_QA, titre);
    expect(proprietes(corps)).toContain("createdAt: new Date()");
    expect(corps.getText()).toContain('"media.createdAt"');
    expect(puce).toContain("`src/e2e-scripts.t116.test.ts` (cas « 400 jours avant »)");
    expect(SOURCE_T116).toMatch(/it\("`now` 400 jours avant /);
  });

  it("(1) la forme de ligne annoncée et « erreur claire » correspondent au code de t128", () => {
    expect(puce).toContain("(ligne `const ID_XIBO = /…/g;`, erreur claire si elle est introuvable)");
    expect(() => lireIdXibo(sansLigne)).toThrow(`${MESSAGE} (attendu : une ligne \`const ID_XIBO = /…/g;\`)`);
  });

  it("le commentaire de `CONSTRUIT` et la puce citent les mêmes exemples", () => {
    const communs = ["`${xiboLayoutId}`", "xiboLayoutId: 79000 // note", "`xiboLayoutId: 79000;`", "`xiboValid: true`", "`xiboGrid: 1 + 2`", "`xiboPaid: 81600`", "xiboLayoutIds: [79000 + 1]", "xibo_layout_id", "xiboLayoutId?:", "`1` pour `1 + 2`, pas `2`"];
    for (const mot of communs) {
      expect(puce, `puce : ${mot}`).toContain(mot);
      expect(commentaireConstruit, `commentaire : ${mot}`).toContain(mot);
    }
    // Le commentaire échappe la fin de commentaire `*\/` ; la puce l'écrit en clair.
    expect(puce).toContain("xiboLayoutId: /* x */ 79000,");
    expect(commentaireConstruit).toContain("xiboLayoutId: /* x *\\/ 79000,");
  });
});

describe("QA T215 : tous les vrais scripts restent acceptés", () => {
  it("aucun script autre que e2e-parcours.ts n'est signalé par `CONSTRUIT`, et chaque nombre Xibo lu est au moins 9000", () => {
    const autres = vraisScripts.filter((s) => s.nom !== PARCOURS);
    expect(autres.length).toBeGreaterThan(5);
    for (const { nom, texte } of autres) {
      expect(signales(texte), nom).toEqual([]);
      for (const n of lus(texte)) expect(Number(n), `${nom} : ${n}`).toBeGreaterThanOrEqual(9000);
    }
  });

  it("chaque nombre que lisait l'ancienne expression est encore lu par celle de T14q, script par script", () => {
    for (const { nom, texte } of vraisScripts) {
      const maintenant = new Set(lus(texte));
      for (const n of lus(texte, ID_XIBO_AVANT)) expect(maintenant.has(n), `${nom} : ${n}`).toBe(true);
    }
  });
});
