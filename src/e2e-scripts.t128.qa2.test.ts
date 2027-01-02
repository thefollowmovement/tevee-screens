// QA T128, tour 2 : le fichier T14q (src/e2e-scripts.t14q.qa.test.ts) est
// exécuté **entier**, tel quel, sur les vrais scripts dont un seul est altéré
// en mémoire (aucun fichier du disque n'est modifié). On vérifie qu'il rougit,
// sur le bon test, en nommant l'écriture fautive ou la plage / centaine
// partagée avec les deux scripts, et seulement là.
// Cas essayés : fins bizarres de l'identifiant (blanc, point, lettre
// accentuée, `$` seul, barre oblique inverse, `\n` écrit, vrai retour à la
// ligne dans un gabarit, tabulation, espace insécable, caractère invisible,
// virgule, point-virgule), majuscules, centaine de forme longue partagée,
// plage courte partagée, deux plages courtes dans un script.
// Avec scripts/e2e-double-clic.ts (T127, centaines 13 et 14) s'il est présent :
// vert tel quel, rouge si l'une de ses centaines est reprise.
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
const SOURCE_T14Q = fs.readFileSync(path.join(racine, "src/e2e-scripts.t14q.qa.test.ts"), "utf8");
const P = "0e2e0000-0000-4000-8000-";
const DOUBLE_CLIC = "e2e-double-clic.ts";
const DOUBLE_CLIC_EXISTE = fs.existsSync(path.join(dossierScripts, DOUBLE_CLIC));
const NOM_FORMES = "médias (T128) : aucun identifiant";
const NOM_CENTAINES = "médias (T128) : centaines de forme longue";
const NOM_PLAGES = "médias : chaque script a sa propre plage";

const lireScript = (nom: string) => fs.readFileSync(path.join(dossierScripts, nom), "utf8");

interface Echec {
  nom: string;
  message: string;
  obtenu: string;
}

/**
 * Exécute le fichier T14q entier, où les scripts nommés ont le texte donné
 * (lecture du fichier simulée pour eux seuls). Rend les tests en échec, avec
 * la valeur obtenue (JSON) : c'est là que sont nommées les écritures fautives.
 */
async function executerT14q(textes: Record<string, string>): Promise<Echec[]> {
  const lire = (p: fs.PathOrFileDescriptor, enc?: unknown) => {
    if (typeof p === "string" && path.dirname(path.resolve(p)) === dossierScripts) {
      const nom = path.basename(p);
      if (nom in textes) return textes[nom]!;
    }
    return fs.readFileSync(p, enc as BufferEncoding);
  };
  const avant: (() => unknown)[] = [];
  const cas: { nom: string; fn: () => unknown }[] = [];
  const code = ts.transpileModule(SOURCE_T14Q.replace(/^import .*$/gm, ""), {
    compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext },
  }).outputText;
  const injecte = {
    readFileSync: lire,
    readdirSync: fs.readdirSync,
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
  const echecs: Echec[] = [];
  for (const { nom, fn } of cas) {
    try {
      await fn();
    } catch (e) {
      const { actual } = e as { actual?: unknown };
      echecs.push({ nom, message: (e as Error).message.split("\n")[0]!, obtenu: JSON.stringify(actual) ?? "" });
    }
  }
  return echecs;
}

/** Le texte où seule la première écriture `"id"` est remplacée (l'identifiant doit y être). */
function remplacer(texte: string, id: string, par: string): string {
  const cible = `"${id}"`;
  expect(texte, `${id} introuvable`).toContain(cible);
  return texte.replace(cible, par);
}

/** Identifiants de médias de forme longue écrits entre guillemets dans un script. */
const idsLongs = (texte: string) => [...new Set(texte.match(/(?<=")0e2e0000-0000-4000-8000-00000000(?!00)\d{4}(?=")/g) ?? [])];

describe("QA T128 tour 2 : fichier T14q entier exécuté sur un vrai script altéré", () => {
  it("témoin : sans altération, le fichier T14q est vert (le montage ne fausse rien)", async () => {
    expect(await executerT14q({})).toEqual([]);
  }, 60_000);

  it("fins bizarres et majuscules : un seul test rougit, et il nomme chaque écriture telle qu'elle est tapée", async () => {
    const nom = "e2e-qa-confirmations.ts";
    const original = lireScript(nom);
    // Le premier et les derniers restent intacts : les centaines 10 et 11 restent lues (garde-fou T14q).
    const ids = idsLongs(original).slice(1);
    const fins: [quoi: string, fin: string][] = [
      ["espace", " "],
      ["point", "."],
      ["lettre accentuée", "é"],
      ["dollar seul", "$"],
      ["barre oblique inverse", "\\\\"],
      ["\\n écrit", "\\n"],
      ["tabulation brute", String.fromCharCode(9)],
      ["espace insécable", String.fromCharCode(0xa0)],
      ["caractère invisible", String.fromCharCode(0x200b)],
      ["virgule", ","],
      ["point-virgule", ";"],
      ["deux-points", ":"],
    ];
    // Une écriture fautive par identifiant ; + vrai retour à la ligne dans un gabarit, + majuscules.
    expect(ids.length).toBeGreaterThanOrEqual(fins.length + 4);
    let texte = original;
    const attendus: string[] = [];
    fins.forEach(([, fin], i) => {
      texte = remplacer(texte, ids[i]!, `"${ids[i]}${fin}"`);
      attendus.push(`${ids[i]}${fin}`);
    });
    const r = fins.length;
    texte = remplacer(texte, ids[r]!, `\`${ids[r]}\n\``);
    attendus.push(`${ids[r]}\n`);
    texte = remplacer(texte, ids[r + 1]!, `"${ids[r + 1]!.toUpperCase()}"`);
    attendus.push(ids[r + 1]!.toUpperCase());
    texte = remplacer(texte, ids[r + 2]!, `"${P.toUpperCase()}${ids[r + 2]!.slice(P.length)}"`);
    attendus.push(`${P.toUpperCase()}${ids[r + 2]!.slice(P.length)}`);

    const echecs = await executerT14q({ [nom]: texte });
    expect(echecs.map((e) => e.nom), JSON.stringify(echecs)).toEqual([expect.stringContaining(NOM_FORMES)]);
    const obtenu = JSON.parse(echecs[0]!.obtenu) as string[];
    expect(obtenu.sort()).toEqual(attendus.sort());
  }, 60_000);

  it("forme courte : `…a1 `, `…a1é` et `…A1` dans e2e-telephone.ts sont nommés", async () => {
    const nom = "e2e-telephone.ts";
    let texte = lireScript(nom);
    texte = remplacer(texte, `${P}0000000000a1`, `"${P}0000000000a1 "`);
    texte = remplacer(texte, `${P}0000000000a2`, `"${P}0000000000a2é"`);
    texte = remplacer(texte, `${P}0000000000a3`, `"${P}0000000000A3"`);
    const echecs = await executerT14q({ [nom]: texte });
    expect(echecs.map((e) => e.nom), JSON.stringify(echecs)).toEqual([expect.stringContaining(NOM_FORMES)]);
    expect((JSON.parse(echecs[0]!.obtenu) as string[]).sort()).toEqual(
      [`${P}0000000000a1 `, `${P}0000000000a2é`, `${P}0000000000A3`].sort(),
    );
  }, 60_000);

  it("T178 : chemin collé devant et concaténation dans e2e-telephone.ts : un seul test rougit, et il les nomme", async () => {
    const nom = "e2e-telephone.ts";
    let texte = lireScript(nom);
    texte = remplacer(texte, `${P}0000000000a1`, `"/api/medias/${P}0000000000a1"`);
    texte = remplacer(texte, `${P}0000000000a2`, `"x${P}0000000000a2"`);
    texte = remplacer(texte, `${P}0000000000a3`, `"${P}0000000000a3" /* suite */ + ""`);
    const echecs = await executerT14q({ [nom]: texte });
    expect(echecs.map((e) => e.nom), JSON.stringify(echecs)).toEqual([expect.stringContaining(NOM_FORMES)]);
    expect((JSON.parse(echecs[0]!.obtenu) as string[]).sort()).toEqual(
      [`/api/medias/${P}0000000000a1`, `x${P}0000000000a2`, `${P}0000000000a3" /* suite */ +`].sort(),
    );
  }, 60_000);

  it("centaine de forme longue reprise par un autre vrai script : rouge, avec la centaine et les deux scripts", async () => {
    // e2e-voisins.ts prend un média dans la centaine 10 de e2e-qa-confirmations.ts.
    const voisins = lireScript("e2e-voisins.ts");
    const echecs = await executerT14q({ "e2e-voisins.ts": remplacer(voisins, `${P}000000001200`, `"${P}000000001099"`) });
    const centaines = echecs.find((e) => e.nom.startsWith(NOM_CENTAINES));
    expect(centaines, JSON.stringify(echecs)).toBeDefined();
    expect(centaines!.obtenu).toContain("centaine 10 : e2e-qa-confirmations.ts, e2e-voisins.ts");
    // Aucun autre test que ceux des centaines (le contrôle et sa contre-épreuve sur les vrais scripts).
    expect(echecs.every((e) => /centaine/.test(e.nom)), JSON.stringify(echecs)).toBe(true);
  }, 60_000);

  it("plage courte reprise par un autre vrai script : rouge, avec la plage et les deux scripts", async () => {
    const editeur = lireScript("e2e-editeur.ts");
    const echecs = await executerT14q({ "e2e-editeur.ts": remplacer(editeur, `${P}0000000000c1`, `"${P}0000000000a7"`) });
    const plages = echecs.find((e) => e.nom.startsWith(NOM_PLAGES));
    expect(plages, JSON.stringify(echecs)).toBeDefined();
    expect(plages!.obtenu).toContain("a : e2e-editeur.ts, e2e-telephone.ts");
  }, 60_000);

  it("deux plages courtes dans un même script : rouge (une seule plage par script, inchangé)", async () => {
    const tous = fs.readdirSync(dossierScripts).filter((n) => /^e2e-.*\.ts$/.test(n)).map(lireScript).join("\n");
    const prises = new Set([...tous.matchAll(/0e2e0000-0000-4000-8000-0000000000([0-9a-f])/g)].map((m) => m[1]));
    const libre = [..."123456789abcdef"].find((p) => !prises.has(p));
    expect(libre).toBeDefined();
    const editeur = lireScript("e2e-editeur.ts");
    const echecs = await executerT14q({ "e2e-editeur.ts": remplacer(editeur, `${P}0000000000c2`, `"${P}0000000000${libre}2"`) });
    expect(echecs.map((e) => e.nom), JSON.stringify(echecs)).toEqual([expect.stringContaining(NOM_PLAGES)]);
  }, 60_000);
});

describe("QA T128 tour 2 : scripts/e2e-double-clic.ts (T127) présent", () => {
  it.runIf(DOUBLE_CLIC_EXISTE)("ses centaines 13 et 14 sont lues ; reprises par e2e-voisins.ts, le fichier T14q rougit en les nommant", async () => {
    const doubleClic = lireScript(DOUBLE_CLIC);
    expect(new Set(idsLongs(doubleClic).map((id) => id.slice(-4, -2)))).toEqual(new Set(["13", "14"]));
    const voisins = lireScript("e2e-voisins.ts");
    for (const centaine of ["13", "14"]) {
      const echecs = await executerT14q({ "e2e-voisins.ts": remplacer(voisins, `${P}000000001200`, `"${P}00000000${centaine}99"`) });
      const rouge = echecs.find((e) => e.nom.startsWith(NOM_CENTAINES));
      expect(rouge, JSON.stringify(echecs)).toBeDefined();
      expect(rouge!.obtenu).toContain(`centaine ${centaine} : ${DOUBLE_CLIC}, e2e-voisins.ts`);
    }
    // Et l'inverse : e2e-double-clic.ts reprend la centaine 12.
    const echecs = await executerT14q({ [DOUBLE_CLIC]: remplacer(doubleClic, `${P}000000001300`, `"${P}000000001250"`) });
    expect(echecs.find((e) => e.nom.startsWith(NOM_CENTAINES))?.obtenu).toContain(`centaine 12 : ${DOUBLE_CLIC}, e2e-voisins.ts`);
  }, 120_000);
});
