// T215 : reprises du contrôle des identifiants Xibo des scripts de parcours
// (T165 ; règle : docs/decisions.md « 2026-12-29 — T165 », puce T215).
// 1. src/e2e-scripts.t128.qa.test.ts n'a plus sa propre copie de `ID_XIBO` :
//    sa fonction de lecture est tirée de son texte et exécutée ici (c'est elle
//    que `centainesXiboPrises` utilise), et son texte ne contient plus aucune
//    expression qui lirait un nombre Xibo.
// 2. Les faux positifs prudents et les limites écrits dans docs/decisions.md
//    et dans le commentaire de `CONSTRUIT` : comportement actuel figé, avec
//    les expressions relues dans src/e2e-scripts.t14q.qa.test.ts.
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
const DECISIONS = lire("docs/decisions.md");
/** L'expression d'avant T165, que t128 gardait en copie jusqu'à T215 (comparaison seulement). */
const ID_XIBO_AVANT = /xibo[A-Za-z]*Id:\s*(\d+)/g;
const AIDES = new Set(["e2e-png.ts"]);

/** Mêmes scripts que `vraisScripts` de t128. */
const vraisScripts = readdirSync(dossierScripts)
  .filter((nom) => /^e2e-.*\.ts$/.test(nom) && !AIDES.has(nom))
  .sort()
  .map((nom) => ({ nom, texte: readFileSync(path.join(dossierScripts, nom), "utf8") }));

function executer<T>(code: string, nom: string): T {
  const js = ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext } }).outputText;
  return new Function(`${js}\nreturn ${nom};`)() as T;
}

/** Une expression `const NOM = /…/g;` (une seule ligne) telle qu'écrite dans le test T14q. */
function expressionT14q(nom: string): RegExp {
  const m = new RegExp(`^const ${nom} = \\/(.+)\\/([a-z]*);$`, "m").exec(SOURCE_T14Q);
  if (!m) throw new Error(`expression ${nom} introuvable dans src/e2e-scripts.t14q.qa.test.ts`);
  return new RegExp(m[1]!, m[2]);
}

/** `valeurs()` du fichier T14q, celle que t128 reçoit de `lireControle()`. */
function valeursT14q(): (texte: string, re: RegExp) => Set<string> {
  const m = /^function valeurs\([\s\S]*?\n\}$/m.exec(SOURCE_T14Q);
  if (!m) throw new Error("fonction valeurs introuvable dans src/e2e-scripts.t14q.qa.test.ts");
  return executer(m[0], "valeurs");
}

const FIN_LECTURE_T128 = "\nconst ID_XIBO = lireIdXibo(SOURCE_T14Q);";
/** `lireIdXibo` de t128, tirée de son texte : ce que `centainesXiboPrises` utilise réellement. */
function lireIdXiboDeT128(): (source: string) => RegExp {
  const debut = SOURCE_T128.indexOf("function lireIdXibo(");
  const fin = SOURCE_T128.indexOf(FIN_LECTURE_T128);
  if (debut < 0 || fin < debut) {
    throw new Error("src/e2e-scripts.t128.qa.test.ts : `function lireIdXibo(` suivie de `const ID_XIBO = lireIdXibo(SOURCE_T14Q);` introuvable");
  }
  return executer(SOURCE_T128.slice(debut, fin), "lireIdXibo");
}

const valeurs = valeursT14q();
const CONSTRUIT = expressionT14q("CONSTRUIT");
const signales = (texte: string) => [...texte.matchAll(CONSTRUIT)].map((m) => m[0]);
const lus = (texte: string, re: RegExp) => [...texte.matchAll(re)].map((m) => m[1]!);
/** Extraction de `centainesXiboPrises` (t128) sur le texte des scripts. */
const centainesDuTexte = (textes: readonly string[], re: RegExp) =>
  new Set(textes.flatMap((t) => [...valeurs(t, re)].map((n) => Math.floor(Number(n) / 100))));

describe("T215 (1) : t128 relit l'`ID_XIBO` de T14q", () => {
  it("la lecture de t128 rend exactement l'expression écrite dans T14q, avec le drapeau g", () => {
    const idXibo = lireIdXiboDeT128()(SOURCE_T14Q);
    const attendue = expressionT14q("ID_XIBO");
    expect(idXibo.source).toBe(attendue.source);
    expect(idXibo.flags).toBe(attendue.flags);
    expect(idXibo.flags).toContain("g");
    expect(idXibo.source).not.toBe(ID_XIBO_AVANT.source);
  });

  it("erreur claire si l'expression est introuvable (absente, sur plusieurs lignes, ou sans g)", () => {
    const lireIdXibo = lireIdXiboDeT128();
    const sansElle = SOURCE_T14Q.replace(/^const ID_XIBO = .*$/m, "const ID_XIBO_RENOMMEE = /x/g;");
    const sansG = SOURCE_T14Q.replace(/^(const ID_XIBO = \/.+\/)g;$/m, "$1;");
    expect(sansG).not.toBe(SOURCE_T14Q);
    for (const source of [sansElle, sansG, "const ID_XIBO =\n  /xiboId:(\\d+)/g;"]) {
      expect(() => lireIdXibo(source)).toThrow("expression ID_XIBO introuvable dans src/e2e-scripts.t14q.qa.test.ts");
    }
  });

  it("sur les vrais scripts, l'extraction de `centainesXiboPrises` donne les mêmes centaines qu'avec l'ancienne expression", () => {
    const idXibo = lireIdXiboDeT128()(SOURCE_T14Q);
    const textes = vraisScripts.map((s) => s.texte);
    const maintenant = centainesDuTexte(textes, idXibo);
    // Le test ne passe pas à vide : plusieurs scripts écrivent des identifiants Xibo en chiffres.
    expect(maintenant.size).toBeGreaterThan(5);
    expect([...maintenant].sort()).toEqual([...centainesDuTexte(textes, ID_XIBO_AVANT)].sort());
  });

  it("`row.xiboLayoutId = 81600;` et `\"xiboLayoutId\": 81600` sont lus (centaine 816), que l'ancienne expression manquait", () => {
    const idXibo = lireIdXiboDeT128()(SOURCE_T14Q);
    for (const texte of ["row.xiboLayoutId = 81600;", '{ "xiboLayoutId": 81600 }']) {
      expect([...centainesDuTexte([texte], idXibo)], texte).toEqual([816]);
      expect([...centainesDuTexte([texte], ID_XIBO_AVANT)], texte).toEqual([]);
    }
  });

  it("t128 n'a plus de copie : une seule définition de `ID_XIBO`, par la lecture de T14q, et aucune expression qui lit un nombre Xibo", () => {
    // Aucune ligne qui définit `ID_XIBO` par une expression écrite (le message d'erreur de la lecture cite la forme attendue, il n'est pas visé).
    expect(SOURCE_T128).not.toMatch(/^\s*(?:export\s+)?(?:const|let|var)\s+ID_XIBO\s*=\s*\//m);
    const fichier = ts.createSourceFile("t128.ts", SOURCE_T128, ts.ScriptTarget.ESNext, true);
    const definitions: string[] = [];
    const expressions: string[] = [];
    const visiter = (n: ts.Node) => {
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === "ID_XIBO") definitions.push(n.initializer?.getText() ?? "");
      if (n.kind === ts.SyntaxKind.RegularExpressionLiteral) expressions.push(n.getText());
      ts.forEachChild(n, visiter);
    };
    visiter(fichier);
    expect(definitions).toEqual(["lireIdXibo(SOURCE_T14Q)"]);
    // Le fichier a bien des expressions (le relevé ne passe pas à vide)…
    expect(expressions.length).toBeGreaterThan(5);
    // … mais aucune ne lit un nombre après une clé Xibo, sous l'ancienne forme ou la nouvelle.
    const litUnNombreXibo = (texte: string) => {
      const fin = texte.lastIndexOf("/");
      const re = new RegExp(texte.slice(1, fin), texte.slice(fin + 1).replace("g", ""));
      return ["xiboLayoutId: 81600", "row.xiboLayoutId = 81600;", '"xiboLayoutId": 81600'].some((t) => re.exec(t)?.includes("81600"));
    };
    // Le relevé reconnaît bien une copie, de l'ancienne expression comme de celle de T14q.
    expect(litUnNombreXibo(String(ID_XIBO_AVANT))).toBe(true);
    expect(litUnNombreXibo(String(expressionT14q("ID_XIBO")))).toBe(true);
    expect(expressions.filter(litUnNombreXibo)).toEqual([]);
    // `centainesXiboPrises` lit le texte des scripts avec cette `ID_XIBO`.
    const corps = /async function centainesXiboPrises\(\)[\s\S]*?\n\}\n/.exec(SOURCE_T128);
    expect(corps?.[0]).toContain("valeurs(s.texte, ID_XIBO)");
  });
});

/** [texte, signalés par `CONSTRUIT`, nombres lus par `ID_XIBO`]. */
type Cas = [texte: string, signales: string[], lus: string[]];

function figer(cas: readonly Cas[]) {
  const idXibo = lireIdXiboDeT128()(SOURCE_T14Q);
  for (const [texte, attendusSignales, attendusLus] of cas) {
    expect(signales(texte), `signalés : ${JSON.stringify(texte)}`).toEqual(attendusSignales);
    expect(lus(texte, idXibo), `lus : ${JSON.stringify(texte)}`).toEqual(attendusLus);
  }
}

describe("T215 (2) : faux positifs prudents, gardés (comportement figé)", () => {
  it("gabarit `${xiboLayoutId}` : vu comme une propriété abrégée, rien n'est lu", () => {
    figer([
      ["`${xiboLayoutId}`", ["{xiboLayoutId"], []],
      ["const titre = `écran ${xiboLayoutId}`;", ["{xiboLayoutId"], []],
    ]);
  });

  it("valeur admise suivie d'un commentaire `//` sans virgule, puis `}` à la ligne suivante : signalée, nombre lu", () => {
    figer([
      ["{ xiboLayoutId: 79000 // note\n}", ["xiboLayoutId: 79000"], ["79000"]],
      // Contre-épreuve : avec la virgule avant le commentaire, la valeur est admise.
      ["{ xiboLayoutId: 79000, // note\n}", [], ["79000"]],
    ]);
  });

  it("commentaire entre le signe et la valeur : signalé, et rien n'est lu", () => {
    figer([["{ xiboLayoutId: /* x */ 79000, }", ["xiboLayoutId: /*"], []]]);
  });

  it("`xiboLayoutId: 79000;` : signalé, nombre lu", () => {
    figer([
      ["xiboLayoutId: 79000;", ["xiboLayoutId: 79000;"], ["79000"]],
      ["{ xiboLayoutId: 79000; }", ["xiboLayoutId: 79000;"], ["79000"]],
    ]);
  });

  it("clé `xibo…id` qui finit en minuscules : contrôlée comme un identifiant, le nombre après le signe est lu", () => {
    figer([
      ["{ xiboValid: true }", ["xiboValid: true"], []],
      ["{ xiboGrid: 1 + 2 }", ["xiboGrid: 1"], ["1"]],
      ["{ xiboValid: true, xiboGrid: 1 + 2 }", ["xiboValid: true,", "xiboGrid: 1"], ["1"]],
      ["{ xiboPaid: 81600 }", [], ["81600"]],
    ]);
    expect([...centainesDuTexte(["{ xiboPaid: 81600 }"], lireIdXiboDeT128()(SOURCE_T14Q))]).toEqual([816]);
    // Avant T165 (clé en `Id` majuscule seulement), ces nombres n'étaient pas lus.
    expect(lus("{ xiboGrid: 1 + 2, xiboPaid: 81600 }", ID_XIBO_AVANT)).toEqual([]);
  });
});

describe("T215 (4) : limites, déjà avant T165 (ni signalées ni lues)", () => {
  const LIMITES: Cas[] = [
    ["{ xiboLayoutIds: [79000 + 1] }", [], []],
    ["{ xiboLayoutIds: [79000] }", [], []],
    ["{ xibo_layout_id: 79000 + 1 }", [], []],
    ["{ xiboLayoutId?: 79000 + 1 }", [], []],
    ["type Ligne = { xiboLayoutId?: number };", [], []],
  ];

  it("`xiboLayoutIds`, snake_case, `?:` d'une clé optionnelle", () => {
    figer(LIMITES);
    // Déjà ainsi avant T165 : l'ancienne expression ne les lisait pas non plus.
    for (const [texte] of LIMITES) expect(lus(texte, ID_XIBO_AVANT), texte).toEqual([]);
  });

  it("aucun script `scripts/e2e-*.ts` ne les écrit aujourd'hui", () => {
    const formes = /[xX][iI][bB][oO][A-Za-z]*[iI][dD][sS]|xibo_[a-z]|[xX][iI][bB][oO][A-Za-z]*[iI][dD]\s*\?\s*:/;
    // Les trois formes sont vues ; une variable d'environnement en majuscules (`XIBO_URL`) n'est pas visée.
    for (const forme of ["xiboLayoutIds: [79000 + 1]", "xibo_layout_id: 79000 + 1", "xiboLayoutId?: 79000 + 1"]) expect(forme).toMatch(formes);
    expect("process.env.XIBO_URL").not.toMatch(formes);
    const tous = readdirSync(dossierScripts).filter((nom) => /^e2e-.*\.ts$/.test(nom));
    expect(tous.length).toBeGreaterThan(5);
    for (const nom of tous) expect(readFileSync(path.join(dossierScripts, nom), "utf8"), nom).not.toMatch(formes);
  });
});

describe("T215 : écrit dans docs/decisions.md et le commentaire de `CONSTRUIT`", () => {
  const debut = DECISIONS.indexOf("## 2026-12-29 — T165 ");
  const section = DECISIONS.slice(debut, DECISIONS.indexOf("\n## ", debut + 1));

  it("nouvelle puce datée dans l'entrée T165, l'ancien texte gardé", () => {
    expect(debut).toBeGreaterThan(0);
    const puce = section.split("\n").find((l) => l.startsWith("- **2027-01-02 (T215)"));
    expect(puce).toBeDefined();
    for (const mot of ["`${xiboLayoutId}`", "xiboLayoutId: 79000 // note", "xiboLayoutId: /* x */ 79000,", "`xiboLayoutId: 79000;`", "`xiboValid: true`", "`xiboGrid: 1 + 2`", "xiboLayoutIds", "xibo_layout_id", "`?:`", "src/e2e-scripts.t165.qa.test.ts", "src/e2e-scripts.t116.test.ts"]) {
      expect(puce, mot).toContain(mot);
    }
    // Ancien texte de l'entrée toujours là.
    expect(section).toContain("- **Faux positifs prudents, gardés** : une annotation de type");
    expect(section).toContain("- **Limites d'une lecture du texte, toujours pas vues** :");
  });

  it("le test cité pour `createdAt: new Date()` existe dans src/e2e-scripts.t165.qa.test.ts", () => {
    const titre = "contre-épreuve : `now` glissé dans `updatedAt` d'un écran, ou l'heure réelle dans `createdAt` d'un média, est vu";
    expect(section).toContain(`« ${titre} »`);
    expect(SOURCE_T165_QA).toContain(`it("${titre}"`);
    expect(SOURCE_T165_QA).toContain("createdAt: new Date()");
  });

  it("le commentaire de `CONSTRUIT` cite ces cas, et l'expression reste une seule ligne", () => {
    const fin = SOURCE_T14Q.indexOf("\nconst CONSTRUIT = /");
    const commentaire = SOURCE_T14Q.slice(SOURCE_T14Q.lastIndexOf("/**", fin), fin);
    for (const mot of ["T215", "`${xiboLayoutId}`", "xiboLayoutId: 79000 // note", "xiboLayoutId: /* x *\\/ 79000,", "`xiboLayoutId: 79000;`", "`xiboValid: true`", "xiboLayoutIds", "xibo_layout_id", "`?:`"]) {
      expect(commentaire, mot).toContain(mot);
    }
    expect(SOURCE_T14Q.match(/^const CONSTRUIT = \/.+\/g;$/gm)).toHaveLength(1);
  });
});
