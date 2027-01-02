// QA T128 : cas limites du contrôle des médias des scripts e2e
// (src/e2e-scripts.t14q.qa.test.ts, deux formes d'identifiant : courte
// `0e2e0000-0000-4000-8000-0000000000<plage><n>` et longue
// `…-00000000<centaine><nn>` ; règle : docs/decisions.md « 2026-12-26 — T128 »).
// 1. Les fonctions du contrôle sont lues dans le fichier T14q lui-même (pas de
//    copie qui pourrait diverger), puis essayées sur les vrais scripts altérés
//    un identifiant à la fois, et sur des écritures légitimes (faux positifs).
// 2. Arrivée de `scripts/e2e-double-clic.ts` (T127) : le fichier T14q entier
//    est exécuté sur les vrais scripts plus ce script. S'il n'existe pas encore,
//    il est simulé (lecture des fichiers simulée pour ce seul fichier et pour la
//    commande webServer) avec la forme annoncée pour T127 (médias de forme
//    longue, deux centaines, au moins 12 médias chacune), mais avec des
//    centaines et des identifiants Xibo choisis libres au moment du test, pas
//    les valeurs exactes de T127. Aucun test ne doit rougir.
// Aucun réseau, base PGlite en mémoire.
import * as fs from "node:fs";
import path from "node:path";
import { inspect } from "node:util";
import { getTableName, is } from "drizzle-orm";
import { PgTable } from "drizzle-orm/pg-core";
import ts from "typescript";
import { beforeAll, describe, expect, it } from "vitest";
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
  plagesLibres: (liste: readonly Script[], combien: number) => string[];
  centainesLibres: (liste: readonly Script[], combien: number) => string[];
  PLAGE_MEDIA: RegExp;
}

function lireControle(): Controle {
  const debut = SOURCE_T14Q.indexOf("function valeurs(");
  const fin = SOURCE_T14Q.indexOf("\nconst ID_XIBO");
  const parcours = /^const PARCOURS = .*$/m.exec(SOURCE_T14Q);
  if (debut < 0 || fin < debut || !parcours) throw new Error("contrôle des médias introuvable dans src/e2e-scripts.t14q.qa.test.ts");
  const code = transpiler(`${parcours[0]}\n${SOURCE_T14Q.slice(debut, fin)}`);
  return new Function("scripts", `${code}\nreturn { valeurs, chevauchements, formesInconnues, centainesMedia, plagesLibres, centainesLibres, PLAGE_MEDIA };`)(vraisScripts) as Controle;
}
const { valeurs, chevauchements, formesInconnues, centainesMedia, plagesLibres, centainesLibres, PLAGE_MEDIA } = lireControle();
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
          // T178 : rien de collé devant le préfixe, pas de concaténation après le guillemet fermant.
          ["lettre collée devant", `"x${id}"`, `x${id}`],
          ["chemin d'URL devant", `"/api/medias/${id}"`, `/api/medias/${id}`],
          ["guillemets différents", `'${id}"`, `'${id}"`],
          ["concaténation", `"${id}" + "1"`, `${id}" +`],
          ["concaténation sans blanc", `"${id}"+"1"`, `${id}"+`],
          ["concaténation après un commentaire", `"${id}" /* suite */ + "1"`, `${id}" /* suite */ +`],
          ["concaténation à la ligne suivante", `"${id}" // suite\n      + "1"`, `${id}" // suite\n      +`],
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
    // Au moins celles d'aujourd'hui (T127 en ajoute) ; toutes sont essayées ci-dessous.
    expect([...centaines.keys()]).toEqual(expect.arrayContaining(["centaine 10", "centaine 11", "centaine 12"]));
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
    const liste = vraisScripts.map((s) => (s === telephone ? { ...s, texte: `// comme "${P}000000001201" (voisins)\n${s.texte}` } : s));
    expect(chevauchements(centainesMedia, liste)).toEqual(["centaine 12 : e2e-telephone.ts, e2e-voisins.ts"]);
    // Tour 2 (plus strict) : sans guillemets dans le commentaire, l'identifiant
    // n'est plus compté comme centaine mais il est refusé, en le nommant.
    const sansGuillemets = `// comme ${P}000000001201 (voisins)\n${telephone.texte}`;
    expect(formesInconnues(telephone.nom, sansGuillemets)).toEqual([` ${P}000000001201 `]);
    // Une écriture abrégée dans un commentaire (« 0000000012xx ») est nommée.
    expect(formesInconnues("e2e-voisins.ts", `// médias ${P}0000000012xx`)).toEqual([` ${P}0000000012xx`]);
  });
});

describe("QA T128 : écritures légitimes admises (faux positifs)", () => {
  it("apostrophes, gabarit sans `${`, fin de ligne CRLF", () => {
    const admis: string[] = [
      `'${P}000000001201'`,
      `\`${P}000000001201\``,
      `{ id: "${P}000000001201" },\r\n{ id: "${P}000000001202" }`,
    ];
    for (const texte of admis) expect(formesInconnues("e2e-intrus.ts", texte), texte).toEqual([]);
  });

  it("tour 2 (plus strict) : identifiant dans une adresse, un chemin, entre crochets ou parenthèses, signalé", () => {
    // Admis au tour 1, refusés depuis la règle « l'identifiant se termine
    // aussitôt par un guillemet » (tour 2) ; aucun vrai script ne les écrit.
    // Depuis T178, nommés aussi avec ce qui est collé devant le préfixe.
    const refuses: [texte: string, nomme: string][] = [
      [`"/api/medias/${P}000000001201/fichier"`, `/api/medias/${P}000000001201/fichier`],
      [`"thumbnails/${P}000000001201.jpg"`, `thumbnails/${P}000000001201.jpg`],
      [`"thumbnails/${P}0000000000a1.jpg"`, `thumbnails/${P}0000000000a1.jpg`],
      [`[${P}000000001201]`, `[${P}000000001201]`],
      [`(${P}000000001201)`, `(${P}000000001201)`],
    ];
    for (const [texte, nomme] of refuses) expect(formesInconnues("e2e-intrus.ts", texte), texte).toEqual([nomme]);
    for (const { nom, texte } of vraisScripts) {
      for (const [, nomme] of refuses) expect(texte.includes(nomme), `${nom} : ${nomme}`).toBe(false);
    }
  });

  it("un script peut avoir une plage courte et des centaines longues ; deux centaines dans un script ne se chevauchent pas", () => {
    // Plage et centaines libres au moment du test (un nouveau script ne casse pas ce cas).
    const [plage] = plagesLibres(vraisScripts, 1);
    const [c1, c2] = centainesLibres(vraisScripts, 2);
    const mixte = { nom: "e2e-mixte.ts", texte: `"${P}0000000000${plage}1", "${P}00000000${c1}01", "${P}00000000${c2}01"` };
    expect(formesInconnues(mixte.nom, mixte.texte)).toEqual([]);
    expect(chevauchements(centainesMedia, [...vraisScripts, mixte])).toEqual([]);
    expect(chevauchements(plagesCourtes, [...vraisScripts, mixte])).toEqual([]);
    expect([...centainesMedia(mixte.texte)].sort()).toEqual([`centaine ${c1}`, `centaine ${c2}`]);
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
// 2. Arrivée de scripts/e2e-double-clic.ts (T127)
// ---------------------------------------------------------------------------

const DOUBLE_CLIC = "e2e-double-clic.ts";
const DOUBLE_CLIC_EXISTE = fs.existsSync(path.join(dossierScripts, DOUBLE_CLIC));

/**
 * L'expression `ID_XIBO` du fichier T14q (nombres Xibo lus pour les
 * centaines), relue dans son texte comme les fonctions de `lireControle()` :
 * pas de copie qui pourrait diverger (T215). Elle y est écrite sur une seule
 * ligne `const ID_XIBO = /…/g;`.
 */
function lireIdXibo(source: string): RegExp {
  const m = /^const ID_XIBO = \/(.+)\/([a-z]*);$/m.exec(source);
  if (!m || !m[2]!.includes("g")) {
    throw new Error("expression ID_XIBO introuvable dans src/e2e-scripts.t14q.qa.test.ts (attendu : une ligne `const ID_XIBO = /…/g;`)");
  }
  return new RegExp(m[1]!, m[2]);
}
const ID_XIBO = lireIdXibo(SOURCE_T14Q);

/**
 * Centaines Xibo (`816` pour 81600-81699) prises par les vrais scripts, lignes écrites par e2e-parcours.ts comprises.
 * Les nombres du texte sont lus par l'`ID_XIBO` de T14q (T215).
 */
async function centainesXiboPrises(): Promise<Set<number>> {
  const prises = new Set(vraisScripts.flatMap((s) => [...valeurs(s.texte, ID_XIBO)].map((n) => Math.floor(Number(n) / 100))));
  const handle = createDatabase("pglite:memory");
  try {
    await handle.migrate();
    await handle.db.transaction((tx) => remplirParcours(tx, "empreinte-factice"));
    for (const table of Object.values(schema)) {
      if (!is(table, PgTable)) continue;
      for (const ligne of await handle.db.select().from(table)) {
        for (const [cle, v] of Object.entries(ligne)) if (/^xibo[A-Za-z]*Id$/.test(cle) && typeof v === "number") prises.add(Math.floor(v / 100));
      }
    }
  } finally {
    await handle.close();
  }
  return prises;
}

/**
 * Texte de `scripts/e2e-double-clic.ts` : le vrai s'il existe, sinon un script
 * simulé de la forme annoncée pour T127 (deux formats d'écran, une centaine de
 * forme longue chacun, 12 médias `…<centaine>00` à `…<centaine>11`), avec des
 * centaines de médias et une centaine Xibo **libres** au moment du test (pas
 * les valeurs exactes de T127 : 13, 14 et 816).
 */
async function texteDoubleClic(): Promise<string> {
  if (DOUBLE_CLIC_EXISTE) return fs.readFileSync(path.join(dossierScripts, DOUBLE_CLIC), "utf8");
  const centainesMedias = centainesLibres(vraisScripts, 2);
  const prises = await centainesXiboPrises();
  const candidates = [...Array.from({ length: 999 - 816 + 1 }, (_, i) => 816 + i), ...Array.from({ length: 816 - 90 }, (_, i) => 90 + i)];
  const xibo = candidates.find((c) => !prises.has(c));
  if (xibo === undefined) throw new Error("aucune centaine Xibo libre");
  return [
    "const CLIENTS = [",
    ...["ordinateur", "telephone"].map((format, f) =>
      [
        `  { client: "e2e-client-double-clic-${format}", user: { id: "e2e-user-double-clic-${format}", email: "double.${format}@doubleclic.example.com" },`,
        `    screen: { id: "e2e-screen-double-clic-${format}", xiboDisplayId: ${xibo * 100 + 1 + f * 50}, xiboLayoutId: ${xibo * 100 + 4 + f * 50} },`,
        "    media: [",
        ...Array.from(
          { length: 12 },
          (_, n) => `      { id: "${P}00000000${centainesMedias[f]}${String(n).padStart(2, "0")}", xiboMediaId: ${xibo * 100 + 10 + f * 50 + n} },`,
        ),
        "    ],",
        "  },",
      ].join("\n"),
    ),
    "];",
  ].join("\n");
}

let TEXTE_DOUBLE_CLIC = "";

interface Cas {
  nom: string;
  fn: () => unknown;
}

/**
 * Exécute le fichier T14q tel quel, où `scripts/e2e-double-clic.ts` a le
 * texte donné (ajouté à la liste des scripts et à la commande webServer s'il
 * n'existe pas encore). Rend la liste des tests T14q en échec : titre et
 * message (avec la valeur obtenue).
 */
async function executerT14qAvecDoubleClic(texteDoubleClic: string): Promise<{ titre: string; message: string }[]> {
  const existe = DOUBLE_CLIC_EXISTE;
  const fichierVirtuel = path.join(dossierScripts, DOUBLE_CLIC);
  const lire = (p: fs.PathOrFileDescriptor, enc?: unknown) => {
    if (p === fichierVirtuel) return texteDoubleClic;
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
  const echecs: { titre: string; message: string }[] = [];
  for (const { nom, fn } of cas) {
    try {
      await fn();
    } catch (e) {
      // Valeur obtenue jointe au message : « centaine 12 : script1, script2 » n'est que là.
      const { actual } = e as { actual?: unknown };
      echecs.push({ titre: nom, message: `${(e as Error).message.split("\n")[0]}${actual === undefined ? "" : ` ; obtenu ${JSON.stringify(actual)}`}` });
    }
  }
  return echecs;
}

describe("QA T128 : scripts/e2e-double-clic.ts (T127, médias de forme longue) est accepté", () => {
  beforeAll(async () => {
    TEXTE_DOUBLE_CLIC = await texteDoubleClic();
  }, 60_000);

  it("ses médias ont une forme admise, ses plages et centaines ne sont prises par aucun autre script", () => {
    const doubleClic = { nom: DOUBLE_CLIC, texte: TEXTE_DOUBLE_CLIC };
    const autres = vraisScripts.filter((s) => s.nom !== DOUBLE_CLIC);
    const centaines = [...centainesMedia(TEXTE_DOUBLE_CLIC)];
    // Forme annoncée pour T127 (tour 2) : forme longue, deux centaines, au moins 12 médias chacune.
    expect(centaines).toHaveLength(2);
    for (const c of centaines) {
      expect(idsMedias(TEXTE_DOUBLE_CLIC).filter((id) => id.slice(P.length, -2) === `00000000${c.slice(-2)}`).length, c).toBeGreaterThanOrEqual(12);
    }
    expect(formesInconnues(DOUBLE_CLIC, TEXTE_DOUBLE_CLIC)).toEqual([]);
    expect(chevauchements(plagesCourtes, [...autres, doubleClic])).toEqual([]);
    expect(chevauchements(centainesMedia, [...autres, doubleClic])).toEqual([]);
    // Un second script qui reprendrait l'une de ses centaines serait signalé.
    for (const c of centaines) {
      const intrus = { nom: "e2e-intrus.ts", texte: `"${P}00000000${c.slice(-2)}99"` };
      expect(chevauchements(centainesMedia, [...autres, doubleClic, intrus])).toEqual([`${c} : ${DOUBLE_CLIC}, e2e-intrus.ts`]);
    }
  });

  it("le fichier T14q entier reste vert une fois ce script ajouté (fusion de T127 et T128, dans un ordre ou dans l'autre)", async () => {
    expect(await executerT14qAvecDoubleClic(TEXTE_DOUBLE_CLIC)).toEqual([]);
  }, 60_000);

  it("garde-fou : la même exécution rougit si ce script reprend une centaine de e2e-voisins.ts (le contrôle est réel)", async () => {
    const voisins = vraisScripts.find((s) => s.nom === "e2e-voisins.ts")!;
    const [centaine] = [...centainesMedia(voisins.texte)];
    expect(centaine).toBeDefined();
    const altere = `${TEXTE_DOUBLE_CLIC}\nconst REPRIS = "${P}00000000${centaine!.slice(-2)}99";\n`;
    const echecs = await executerT14qAvecDoubleClic(altere);
    // Le contrôle des centaines rougit en nommant la centaine et les deux
    // scripts ; la contre-épreuve « centaine libre ajoutée aux vrais scripts »
    // aussi, puisqu'elle compare aux vrais scripts, ici en conflit. Rien d'autre.
    // Lu sans tenir compte de l'ordre des tests (T178) : l'ensemble trié des
    // titres en échec est comparé, et chaque échec nomme la centaine et les scripts.
    const attendu = `${centaine} : ${DOUBLE_CLIC}, e2e-voisins.ts`;
    expect(echecs, JSON.stringify(echecs)).toHaveLength(2);
    expect(echecs.map((e) => e.titre).sort(), JSON.stringify(echecs)).toEqual(
      [
        "médias (T128) : centaines de forme longue `0e2e0000-0000-4000-8000-00000000<centaine><nn>` jamais partagées entre deux scripts",
        "contre-épreuve (T128) : une centaine reprise par un autre script est signalée, avec la centaine et les scripts",
      ].sort(),
    );
    for (const echec of echecs) expect(echec.message, echec.titre).toContain(attendu);
  }, 60_000);
});
