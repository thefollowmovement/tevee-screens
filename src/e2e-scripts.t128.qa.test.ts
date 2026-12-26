// QA T128 : cas limites du contrôle des médias des scripts e2e
// (src/e2e-scripts.t14q.qa.test.ts, deux formes d'identifiant : courte
// `0e2e0000-0000-4000-8000-0000000000<plage><n>` et longue
// `…-00000000<centaine><nn>` ; règle : docs/decisions.md « 2026-12-26 — T128 »).
// 1. Les fonctions du contrôle sont lues dans le fichier T14q lui-même (pas de
//    copie qui pourrait diverger), puis essayées sur les vrais scripts altérés
//    un identifiant à la fois, et sur des écritures légitimes (faux positifs).
// 2. Arrivée d'un script de la forme de T127 (`scripts/e2e-double-clic.ts`,
//    médias de forme courte, plage `8`) : le fichier T14q entier est exécuté
//    sur les vrais scripts plus ce script (lecture des fichiers simulée pour ce
//    seul fichier et pour la commande webServer). Aucun test ne doit rougir.
// Aucun réseau, base PGlite en mémoire.
import * as fs from "node:fs";
import path from "node:path";
import { inspect } from "node:util";
import { getTableName, is } from "drizzle-orm";
import { PgTable } from "drizzle-orm/pg-core";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import * as schema from "@/server/db/schema";
import { createDatabase } from "@/server/db/unsafe-system";
import { remplirParcours } from "../scripts/e2e-parcours";

const racine = process.cwd();
const dossierScripts = path.join(racine, "scripts");
const FICHIER_T14Q = path.join(racine, "src/e2e-scripts.t14q.qa.test.ts");
const SOURCE_T14Q = fs.readFileSync(FICHIER_T14Q, "utf8");
const P = "0e2e0000-0000-4000-8000-";
const PARCOURS = "e2e-parcours.ts";
const AIDES = new Set(["e2e-png.ts"]);

interface Script {
  nom: string;
  texte: string;
}

const vraisScripts: Script[] = fs
  .readdirSync(dossierScripts)
  .filter((nom) => /^e2e-.*\.ts$/.test(nom) && !AIDES.has(nom))
  .sort()
  .map((nom) => ({ nom, texte: fs.readFileSync(path.join(dossierScripts, nom), "utf8") }));

function transpiler(code: string): string {
  return ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext } }).outputText;
}

// ---------------------------------------------------------------------------
// 1. Fonctions du contrôle, lues dans le fichier T14q
// ---------------------------------------------------------------------------

interface Controle {
  valeurs: (texte: string, re: RegExp) => Set<string>;
  chevauchements: (extraire: (texte: string) => Set<string>, liste?: readonly Script[]) => string[];
  formesInconnues: (nom: string, texte: string) => string[];
  centainesMedia: (texte: string) => Set<string>;
  PLAGE_MEDIA: RegExp;
}

function lireControle(): Controle {
  const debut = SOURCE_T14Q.indexOf("function valeurs(");
  const fin = SOURCE_T14Q.indexOf("\nconst ID_XIBO");
  const parcours = /^const PARCOURS = .*$/m.exec(SOURCE_T14Q);
  if (debut < 0 || fin < debut || !parcours) throw new Error("contrôle des médias introuvable dans src/e2e-scripts.t14q.qa.test.ts");
  const code = transpiler(`${parcours[0]}\n${SOURCE_T14Q.slice(debut, fin)}`);
  return new Function("scripts", `${code}\nreturn { valeurs, chevauchements, formesInconnues, centainesMedia, PLAGE_MEDIA };`)(vraisScripts) as Controle;
}
const { valeurs, chevauchements, formesInconnues, centainesMedia, PLAGE_MEDIA } = lireControle();
const plagesCourtes = (t: string) => valeurs(t, PLAGE_MEDIA);

/** Identifiants de médias écrits en toutes lettres dans un script (forme courte ou longue). */
const idsMedias = (texte: string) => [...new Set(texte.match(/0e2e0000-0000-4000-8000-[0-9a-f]{12}(?![\w-])/g) ?? [])];
/** Le texte du script où seule la première écriture de `id` (entre guillemets) est remplacée. */
const remplacer = (texte: string, id: string, par: string) => texte.replace(`"${id}"`, par);

const scriptsAvecMedias = vraisScripts.filter((s) => s.nom !== PARCOURS && idsMedias(s.texte).length > 0);

describe("QA T128 : vrais scripts altérés un identifiant de média à la fois", () => {
  it("les scripts lus ont bien des médias des deux formes (le test ne passe pas à vide)", () => {
    const tous = scriptsAvecMedias.flatMap((s) => idsMedias(s.texte));
    expect(tous.some((id) => /0000000000[0-9a-f]{2}$/.test(id))).toBe(true);
    expect(tous.some((id) => /00000000(?!00)\d{4}$/.test(id))).toBe(true);
    expect(scriptsAvecMedias.map((s) => s.nom)).toEqual(expect.arrayContaining(["e2e-qa-confirmations.ts", "e2e-voisins.ts", "e2e-telephone.ts"]));
    // Les vrais scripts sont admis tels quels.
    for (const { nom, texte } of vraisScripts) expect(formesInconnues(nom, texte), nom).toEqual([]);
  });

  it("chaque identifiant réécrit d'une façon qu'un développeur pourrait taper est signalé, en le nommant", () => {
    const manques: string[] = [];
    for (const { nom, texte } of scriptsAvecMedias) {
      for (const id of idsMedias(texte)) {
        const suite = id.slice(P.length);
        const ecritures: [quoi: string, par: string, attendu: string][] = [
          ["majuscules", `"${id.toUpperCase()}"`, id.toUpperCase()],
          ["sur deux lignes", `"${P}" +\n      "${suite}"`, P],
          ["sur deux lignes (CRLF)", `"${P}" +\r\n      "${suite}"`, P],
          ["fin calculée", `"${P}${suite.slice(0, 10)}" + ${suite.slice(10)}`, `${P}${suite.slice(0, 10)}`],
          ["gabarit padStart", `\`${P}${suite.slice(0, 10)}\${String(${Number.parseInt(suite.slice(10), 16)}).padStart(2, "0")}\``, `${P}${suite.slice(0, 10)}\${`],
          ["gabarit sur toute la fin", `\`${P}\${"${suite}"}\``, `${P}\${`],
          ["concat", `"${P}".concat("${suite}")`, P],
          ["join", `["${P}", "${suite}"].join("")`, P],
          ["suffixe collé", `"${id}-2"`, `${id}-2`],
          ["un chiffre de trop", `"${id}0"`, `${id}0`],
          ["un chiffre de moins", `"${id.slice(0, -1)}"`, id.slice(0, -1)],
        ];
        // Forme courte à lettres : seule la fin en majuscules.
        if (/[a-f]/.test(suite)) ecritures.push(["fin en majuscules", `"${P}${suite.toUpperCase()}"`, `${P}${suite.toUpperCase()}`]);
        // Forme longue : une lettre hexadécimale dans la centaine ou dans nn.
        if (/^\d+$/.test(suite) && !suite.startsWith("0000000000")) {
          ecritures.push(["centaine hexadécimale", `"${P}00000000a${suite.slice(9)}"`, `${P}00000000a${suite.slice(9)}`]);
          ecritures.push(["nn hexadécimal", `"${P}${suite.slice(0, 11)}b"`, `${P}${suite.slice(0, 11)}b`]);
        }
        for (const [quoi, par, attendu] of ecritures) {
          const trouves = formesInconnues(nom, remplacer(texte, id, par));
          if (trouves.length !== 1 || trouves[0] !== attendu) manques.push(`${nom} ${id} (${quoi}) : ${JSON.stringify(trouves)}`);
        }
      }
    }
    expect(manques).toEqual([]);
  });

  it("une constante de préfixe partagée par plusieurs médias est signalée (une seule fois, à sa définition)", () => {
    const voisins = vraisScripts.find((s) => s.nom === "e2e-voisins.ts")!;
    let texte = `const PREFIXE_MEDIA = "${P}";\n${voisins.texte}`;
    for (const id of idsMedias(voisins.texte)) texte = remplacer(texte, id, `PREFIXE_MEDIA + "${id.slice(P.length)}"`);
    expect(formesInconnues(voisins.nom, texte)).toEqual([P]);
  });

  it("une centaine de forme longue reprise par un autre script est signalée, avec la centaine et les deux scripts", () => {
    const centaines = new Map<string, string>();
    for (const { nom, texte } of vraisScripts) for (const c of centainesMedia(texte)) centaines.set(c, nom);
    expect([...centaines.keys()].sort()).toEqual(["centaine 10", "centaine 11", "centaine 12"]);
    const manques: string[] = [];
    for (const { nom, texte } of scriptsAvecMedias) {
      const id = idsMedias(texte)[0]!;
      for (const [centaine, proprietaire] of centaines) {
        if (proprietaire === nom) continue;
        const altere = remplacer(texte, id, `"${P}00000000${centaine.slice(-2)}99"`);
        const liste = vraisScripts.map((s) => (s.nom === nom ? { nom, texte: altere } : s));
        const attendu = `${centaine} : ${[nom, proprietaire].sort().join(", ")}`;
        const obtenu = chevauchements(centainesMedia, liste);
        if (!obtenu.includes(attendu)) manques.push(`${nom} → ${centaine} : ${JSON.stringify(obtenu)}`);
      }
    }
    expect(manques).toEqual([]);
  });

  it("une plage courte reprise par un autre script est toujours signalée (contrôle T14q non affaibli)", () => {
    const telephone = vraisScripts.find((s) => s.nom === "e2e-telephone.ts")!;
    const lisibilite = vraisScripts.find((s) => s.nom === "e2e-lisibilite.ts")!;
    const id = idsMedias(lisibilite.texte)[0]!;
    const liste = vraisScripts.map((s) => (s.nom === lisibilite.nom ? { ...s, texte: remplacer(s.texte, id, `"${P}0000000000a9"`) } : s));
    expect(chevauchements(plagesCourtes, liste)).toEqual(["a : e2e-lisibilite.ts, e2e-telephone.ts"]);
    expect(idsMedias(telephone.texte).length).toBeGreaterThan(0);
  });

  it("un identifiant d'un autre script cité dans un commentaire compte comme une écriture (règle stricte)", () => {
    const telephone = vraisScripts.find((s) => s.nom === "e2e-telephone.ts")!;
    const liste = vraisScripts.map((s) => (s === telephone ? { ...s, texte: `// comme ${P}000000001201 (voisins)\n${s.texte}` } : s));
    expect(chevauchements(centainesMedia, liste)).toEqual(["centaine 12 : e2e-telephone.ts, e2e-voisins.ts"]);
    // Une écriture abrégée dans un commentaire (« 0000000012xx ») est nommée.
    expect(formesInconnues("e2e-voisins.ts", `// médias ${P}0000000012xx`)).toEqual([`${P}0000000012xx`]);
  });
});

describe("QA T128 : écritures légitimes admises (faux positifs)", () => {
  it("adresse d'API, chemin de vignette, apostrophes, gabarit sans `${`, fin de ligne CRLF", () => {
    const admis: string[] = [
      `"/api/medias/${P}000000001201/fichier"`,
      `"thumbnails/${P}000000001201.jpg"`,
      `"thumbnails/${P}0000000000a1.jpg"`,
      `'${P}000000001201'`,
      `\`${P}000000001201\``,
      `{ id: "${P}000000001201" },\r\n{ id: "${P}000000001202" }`,
      `[${P}000000001201]`,
      `(${P}000000001201)`,
    ];
    for (const texte of admis) expect(formesInconnues("e2e-intrus.ts", texte), texte).toEqual([]);
  });

  it("un script peut avoir une plage courte et des centaines longues ; deux centaines dans un script ne se chevauchent pas", () => {
    const mixte = { nom: "e2e-mixte.ts", texte: `"${P}000000000071", "${P}000000004001", "${P}000000004101"` };
    expect(formesInconnues(mixte.nom, mixte.texte)).toEqual([]);
    expect(chevauchements(centainesMedia, [...vraisScripts, mixte])).toEqual([]);
    expect(chevauchements(plagesCourtes, [...vraisScripts, mixte])).toEqual([]);
    expect([...centainesMedia(mixte.texte)].sort()).toEqual(["centaine 40", "centaine 41"]);
  });

  it("forme courte à chiffres décimaux : jamais lue comme une centaine (centaine 00 exclue)", () => {
    for (const fin of ["000000000012", "000000000091", "000000000099", "000000000080"]) {
      expect(centainesMedia(`"${P}${fin}"`).size, fin).toBe(0);
      expect(formesInconnues("e2e-intrus.ts", `"${P}${fin}"`), fin).toEqual([]);
    }
  });

  it("forme longue de centaine 01 à 09 : lue comme une centaine, pas comme une plage courte", () => {
    expect([...centainesMedia(`"${P}000000000512"`)]).toEqual(["centaine 05"]);
    expect(plagesCourtes(`"${P}000000000512"`).size).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 2. Arrivée d'un script de la forme de T127 (plage courte 8)
// ---------------------------------------------------------------------------

const DOUBLE_CLIC = "e2e-double-clic.ts";
/** Forme des données de `scripts/e2e-double-clic.ts` de T127 : 16 médias `…80` à `…8f`, Xibo 816xx. */
const TEXTE_DOUBLE_CLIC = [
  "const CLIENTS = [",
  ...["ordinateur", "telephone"].map((format, f) =>
    [
      `  { client: "e2e-client-double-clic-${format}", user: { id: "e2e-user-double-clic-${format}", email: "double.${format}@doubleclic.example.com" },`,
      `    screen: { id: "e2e-screen-double-clic-${format}", xiboDisplayId: ${81601 + f * 50}, xiboLayoutId: ${81604 + f * 50} },`,
      "    media: [",
      ...Array.from({ length: 8 }, (_, n) => `      { id: "${P}00000000008${(f * 8 + n).toString(16)}", xiboMediaId: ${81610 + f * 50 + n} },`),
      "    ],",
      "  },",
    ].join("\n"),
  ),
  "];",
].join("\n");

interface Cas {
  nom: string;
  fn: () => unknown;
}

/**
 * Exécute le fichier T14q tel quel, avec `scripts/e2e-double-clic.ts` en plus
 * (s'il n'existe pas encore) et ajouté à la commande webServer. Rend la liste
 * des tests T14q en échec, avec leur message.
 */
async function executerT14qAvecDoubleClic(): Promise<string[]> {
  const existe = fs.existsSync(path.join(dossierScripts, DOUBLE_CLIC));
  const fichierVirtuel = path.join(dossierScripts, DOUBLE_CLIC);
  const lire = (p: fs.PathOrFileDescriptor, enc?: unknown) => {
    if (!existe && p === fichierVirtuel) return TEXTE_DOUBLE_CLIC;
    const texte = fs.readFileSync(p, enc as BufferEncoding);
    if (!existe && typeof p === "string" && path.basename(p) === "playwright.config.ts") {
      return texte.replace("command: `", `command: \`npx tsx scripts/${DOUBLE_CLIC} && `);
    }
    return texte;
  };
  const lister = (p: fs.PathLike) => {
    const noms = fs.readdirSync(p);
    return !existe && path.resolve(String(p)) === dossierScripts ? [...noms, DOUBLE_CLIC] : noms;
  };

  const avant: (() => unknown)[] = [];
  const cas: Cas[] = [];
  const code = transpiler(SOURCE_T14Q.replace(/^import .*$/gm, ""));
  const injecte = {
    readFileSync: lire,
    readdirSync: lister,
    path,
    inspect,
    getTableName,
    is,
    PgTable,
    beforeAll: (fn: () => unknown) => avant.push(fn),
    describe: (_: string, fn: () => void) => fn(),
    it: (nom: string, fn: () => unknown) => cas.push({ nom, fn }),
    expect,
    schema,
    createDatabase,
    remplirParcours,
  };
  new Function(...Object.keys(injecte), code)(...Object.values(injecte));
  for (const fn of avant) await fn();
  expect(cas.length).toBeGreaterThan(10);
  const echecs: string[] = [];
  for (const { nom, fn } of cas) {
    try {
      await fn();
    } catch (e) {
      echecs.push(`${nom} : ${(e as Error).message.split("\n")[0]}`);
    }
  }
  return echecs;
}

describe("QA T128 : un futur scripts/e2e-double-clic.ts (T127, plage courte 8) est accepté", () => {
  it("ses médias ont la forme courte, sa plage 8 et ses centaines Xibo ne sont prises par aucun autre script", () => {
    const doubleClic = { nom: DOUBLE_CLIC, texte: TEXTE_DOUBLE_CLIC };
    const autres = vraisScripts.filter((s) => s.nom !== DOUBLE_CLIC);
    expect(idsMedias(TEXTE_DOUBLE_CLIC)).toHaveLength(16);
    expect(formesInconnues(DOUBLE_CLIC, TEXTE_DOUBLE_CLIC)).toEqual([]);
    expect([...plagesCourtes(TEXTE_DOUBLE_CLIC)]).toEqual(["8"]);
    expect(centainesMedia(TEXTE_DOUBLE_CLIC).size).toBe(0);
    expect(chevauchements(plagesCourtes, [...autres, doubleClic])).toEqual([]);
    // Un second script qui reprendrait la plage 8 serait signalé.
    const intrus = { nom: "e2e-intrus.ts", texte: `"${P}000000000089"` };
    expect(chevauchements(plagesCourtes, [...autres, doubleClic, intrus])).toEqual([`8 : ${DOUBLE_CLIC}, e2e-intrus.ts`]);
  });

  it("le fichier T14q entier reste vert une fois ce script ajouté (fusion de T127 et T128, dans un ordre ou dans l'autre)", async () => {
    expect(await executerT14qAvecDoubleClic()).toEqual([]);
  }, 60_000);
});
