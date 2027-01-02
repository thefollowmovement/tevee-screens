// QA T178 : cas limites du contrôle des identifiants de médias des scripts e2e
// (src/e2e-scripts.t14q.qa.test.ts, `formesInconnues` ; règle :
// docs/decisions.md « 2026-12-26 — T128 », paragraphe T178).
// 1. Les fonctions du contrôle sont lues dans le fichier T14q lui-même (pas de
//    copie qui pourrait diverger), comme dans src/e2e-scripts.t128.qa.test.ts.
// 2. Cas construits : caractère collé devant le préfixe (chaque sorte de
//    caractère, chaque guillemet, deux formes d'identifiant), blanc ou début
//    du texte devant, guillemets mêlés, concaténation (séparateurs, commentaires
//    sur une ou plusieurs lignes, CRLF), écritures qui ne sont pas des
//    concaténations, gabarit de e2e-parcours.ts.
// 3. Vrais scripts : relus par un contrôle indépendant (aucun faux positif).
// 4. Fichier T14q exécuté entier sur un vrai script altéré en mémoire : un
//    seul test rougit, et il nomme chaque écriture fautive.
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
const DECISIONS = fs.readFileSync(path.join(racine, "docs/decisions.md"), "utf8");
const P = "0e2e0000-0000-4000-8000-";
const PARCOURS = "e2e-parcours.ts";
const AIDES = new Set(["e2e-png.ts"]);
const NOM_FORMES = "médias (T128) : aucun identifiant";
const GUILLEMETS = ['"', "'", "`"] as const;
const COURT = `${P}0000000000a1`;
const LONG = `${P}000000001300`;
const IDS = [COURT, LONG];

interface Script {
  nom: string;
  texte: string;
}

const lireScript = (nom: string) => fs.readFileSync(path.join(dossierScripts, nom), "utf8");
const vraisScripts: Script[] = fs
  .readdirSync(dossierScripts)
  .filter((nom) => /^e2e-.*\.ts$/.test(nom) && !AIDES.has(nom))
  .sort()
  .map((nom) => ({ nom, texte: lireScript(nom) }));

const transpiler = (code: string) =>
  ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext } }).outputText;

function lireFormesInconnues(): (nom: string, texte: string) => string[] {
  const debut = SOURCE_T14Q.indexOf("function valeurs(");
  const fin = SOURCE_T14Q.indexOf("\nconst ID_XIBO");
  const parcours = /^const PARCOURS = .*$/m.exec(SOURCE_T14Q);
  if (debut < 0 || fin < debut || !parcours) throw new Error("contrôle des médias introuvable dans src/e2e-scripts.t14q.qa.test.ts");
  const code = transpiler(`${parcours[0]}\n${SOURCE_T14Q.slice(debut, fin)}`);
  return new Function("scripts", `${code}\nreturn formesInconnues;`)(vraisScripts) as (nom: string, texte: string) => string[];
}
const formesInconnues = lireFormesInconnues();

/** Pour chaque cas [texte, attendu], la liste des écarts (vide si tout est conforme). */
function ecarts(nom: string, cas: readonly (readonly [texte: string, attendu: string[]])[]): string[] {
  const manques: string[] = [];
  for (const [texte, attendu] of cas) {
    const obtenu = formesInconnues(nom, texte);
    if (JSON.stringify(obtenu) !== JSON.stringify(attendu)) manques.push(`${JSON.stringify(texte)} : attendu ${JSON.stringify(attendu)}, obtenu ${JSON.stringify(obtenu)}`);
  }
  return manques;
}

const car = (code: number) => String.fromCharCode(code);

describe("QA T178 : rien de collé devant le préfixe", () => {
  it("chaque sorte de caractère collé devant, avec chaque guillemet et chaque forme : refusé, nommé avec ce qui précède", () => {
    // Lettres, chiffres, ponctuation d'adresse, `$`, barre oblique inverse,
    // accent, caractère invisible (pas un blanc pour JavaScript).
    const devant = ["x", "Z", "é", "0", "9", "/", "-", "$", "\\", "_", ".", ":", "#", "{", "(", "[", "=", "@", "%", "+", "&", "?", car(0x200b), car(0x2060)];
    const cas: [string, string[]][] = [];
    for (const id of IDS) {
      for (const q of GUILLEMETS) {
        for (const c of devant) {
          cas.push([`${q}${c}${id}${q}`, [`${c}${id}`]]);
          cas.push([`${q}${c}${c}${id}${q}`, [`${c}${c}${id}`]]);
        }
      }
    }
    expect(ecarts("e2e-intrus.ts", cas)).toEqual([]);
  });

  it("adresses et chemins collés devant : nommés depuis le guillemet ouvrant", () => {
    const cas: [string, string[]][] = [];
    for (const id of IDS) {
      cas.push([`"/api/medias/${id}"`, [`/api/medias/${id}`]]);
      cas.push([`'http://localhost:3000/medias/${id}'`, [`http://localhost:3000/medias/${id}`]]);
      cas.push([`"media:${id}"`, [`media:${id}`]]);
      cas.push([`"thumbnails/${id}"`, [`thumbnails/${id}`]]);
      // Sans guillemet, collé à un mot : jusqu'au blanc qui précède.
      cas.push([`const a = b/${id}"`, [`b/${id}`]]);
      // Collé au début du texte : tout ce qui précède est nommé.
      cas.push([`x/y${id}"`, [`x/y${id}`]]);
      // Sur la ligne d'après : seulement ce qui est collé sur cette ligne.
      cas.push([`abc\n/def${id}"`, [`/def${id}`]]);
    }
    expect(ecarts("e2e-intrus.ts", cas)).toEqual([]);
  });

  it("blanc devant le préfixe : refusé, nommé avec le blanc ; début du texte : refusé, nommé sans rien devant", () => {
    // Tous des blancs pour JavaScript (\s) : espace, tabulation, retours,
    // espace insécable, BOM, séparateur de ligne.
    const blancs = [" ", "\t", "\n", "\r", car(0xa0), car(0xfeff), car(0x2028)];
    const cas: [string, string[]][] = [];
    for (const id of IDS) {
      for (const q of GUILLEMETS) {
        for (const b of blancs) cas.push([`${q}${b}${id}${q}`, [`${b}${id}`]]);
        cas.push([`${id}${q}`, [id]]); // début du texte
      }
      cas.push([id, [id]]); // ni guillemet ouvrant ni fermant
      cas.push([`// comme ${id} (sans guillemets)`, [` ${id} `]]);
    }
    expect(ecarts("e2e-intrus.ts", cas)).toEqual([]);
  });

  it("guillemets mêlés : chaque paire différente refusée, nommée avec les deux guillemets ; chaque paire identique admise", () => {
    const cas: [string, string[]][] = [];
    for (const id of IDS) {
      for (const ouvrant of GUILLEMETS) {
        for (const fermant of GUILLEMETS) cas.push([`${ouvrant}${id}${fermant}`, ouvrant === fermant ? [] : [`${ouvrant}${id}${fermant}`]]);
      }
      // Un identifiant entre apostrophes dans une chaîne entre guillemets : écrit tel quel, admis.
      cas.push([`"voir '${id}' ici"`, []]);
    }
    expect(ecarts("e2e-intrus.ts", cas)).toEqual([]);
  });
});

describe("QA T178 : concaténation après le guillemet fermant", () => {
  // Ce qui sépare le guillemet fermant du `+` : nommé tel quel, jusqu'au `+`.
  const separateurs = [
    "",
    " ",
    "\t",
    "   ",
    "\n",
    "\r\n",
    "\r\n      ",
    "\n\n  ",
    "/* a */",
    " /* a */ ",
    "/**/",
    "/***/",
    " /** doc */ ",
    " /* a * b */ ",
    " /* plusieurs\n   lignes */ ",
    " /* un // dedans */ ",
    " // suite\n",
    " // suite\r\n  ",
    " // a\n  // b\n  ",
    " /* a */ // b\n  /* c */ ",
    "\n// commentaire seul\n",
  ];

  it("chaque séparateur, chaque guillemet, chaque forme : refusé, nommé jusqu'au `+` (`+=` compris)", () => {
    const cas: [string, string[]][] = [];
    for (const id of IDS) {
      for (const q of GUILLEMETS) {
        for (const s of separateurs) {
          cas.push([`${q}${id}${q}${s}+ "1"`, [`${id}${q}${s}+`]]);
          cas.push([`${q}${id}${q}${s}+= "1"`, [`${id}${q}${s}+`]]);
          cas.push([`${q}${id}${q}${s}+n`, [`${id}${q}${s}+`]]);
        }
      }
    }
    expect(ecarts("e2e-intrus.ts", cas)).toEqual([]);
  });

  it("seul l'identifiant concaténé est nommé, les voisins sont admis ; un identifiant déjà refusé n'est nommé qu'une fois", () => {
    const voisin = `${P}000000001301`;
    expect(formesInconnues("e2e-intrus.ts", `["${voisin}", "${LONG}" + "1", "${COURT}"]`)).toEqual([`${LONG}" +`]);
    expect(formesInconnues("e2e-intrus.ts", `["${LONG}" + "1", "${voisin}" + "2"]`)).toEqual([`${LONG}" +`, `${voisin}" +`]);
    // Refusé pour sa forme (caractère devant, majuscules, mauvais guillemet) : nommé une fois, sans la concaténation.
    expect(formesInconnues("e2e-intrus.ts", `"x${LONG}" + "1"`)).toEqual([`x${LONG}`]);
    expect(formesInconnues("e2e-intrus.ts", `"${LONG.toUpperCase()}" + "1"`)).toEqual([LONG.toUpperCase()]);
    expect(formesInconnues("e2e-intrus.ts", `'${LONG}" + "1"`)).toEqual([`'${LONG}"`]);
  });

  it("pas une concaténation : virgule, point-virgule, fermants, `+` dans un commentaire, commentaire non fermé", () => {
    const suites = [
      ",",
      ";",
      " }",
      "]",
      ")",
      " :",
      ", +1",
      ",\n  +1",
      " // un + dans le commentaire\n]",
      " // a + b\r\n}",
      " /* un + ici */ ,",
      " /* + */\n  ,",
      " /* commentaire non fermé + 1",
      "\n",
      "",
      " - 1",
      " === x",
      " ?? y",
      ".length",
    ];
    const cas: [string, string[]][] = [];
    for (const id of IDS) for (const q of GUILLEMETS) for (const s of suites) cas.push([`${q}${id}${q}${s}`, []]);
    expect(ecarts("e2e-intrus.ts", cas)).toEqual([]);
  });
});

describe("QA T178 : gabarit de e2e-parcours.ts", () => {
  const gabarit = (plage: string) => `${P}0000000000${plage}\${`;

  it("admis juste après un accent grave, pour chaque plage, dans e2e-parcours.ts seulement", () => {
    const cas: [string, string[]][] = [];
    for (const plage of "0123456789abcdef") cas.push(["`" + gabarit(plage) + "2 + i}`", []]);
    // Sur plusieurs lignes, comme dans le vrai script.
    cas.push(["mediaId: `" + gabarit("e") + "4 +\n      i}`,", []]);
    expect(ecarts(PARCOURS, cas)).toEqual([]);
    // Hors de e2e-parcours.ts : refusé.
    expect(formesInconnues("e2e-autre.ts", "`" + gabarit("e") + "i}`")).toEqual([gabarit("e")]);
  });

  it("dans e2e-parcours.ts, refusé si autre chose qu'un accent grave le précède", () => {
    const cas: [string, string[]][] = [];
    for (const c of ["x", "/", "-", "$", "\\", "0", "/api/medias/"]) cas.push(["`" + c + gabarit("e") + "i}`", [c + gabarit("e")]]);
    // Blanc devant : nommé avec le blanc ; guillemet ou apostrophe qui ouvre le gabarit : nommé avec lui.
    for (const c of [" ", "\n", '"', "'"]) cas.push(["`" + c + gabarit("e") + "i}`", [c + gabarit("e")]]);
    cas.push([gabarit("e") + "i}`", [gabarit("e")]]); // début du texte
    // Gabarit d'un identifiant entier (12 caractères avant `${`) : refusé.
    cas.push(["`" + `${P}0000000000e1\${i}` + "`", [`${P}0000000000e1\${`]]);
    expect(ecarts(PARCOURS, cas)).toEqual([]);
  });

  it("le vrai e2e-parcours.ts est admis, et ses gabarits sont bien lus (garde-fou)", () => {
    const texte = lireScript(PARCOURS);
    expect(formesInconnues(PARCOURS, texte)).toEqual([]);
    expect((texte.match(/`0e2e0000-0000-4000-8000-0000000000[0-9a-f]\$\{/g) ?? []).length).toBeGreaterThan(0);
  });
});

describe("QA T178 : vrais scripts (aucun faux positif)", () => {
  it("chaque identifiant écrit est relu par un contrôle indépendant ; tous admis", () => {
    const avant: string[] = [];
    let vus = 0;
    for (const { nom, texte } of vraisScripts) {
      expect(formesInconnues(nom, texte), nom).toEqual([]);
      for (const m of texte.matchAll(/0e2e0000-0000-4000-8000-/gi)) {
        vus++;
        const ouvrant = texte[m.index - 1];
        const reste = texte.slice(m.index);
        const gabarit = nom === PARCOURS && ouvrant === "`" && /^0e2e0000-0000-4000-8000-0000000000[0-9a-f]\$\{/.test(reste);
        const entier = new RegExp(`^${P}(?:0000000000[0-9a-f]{2}|00000000(?!00)[0-9]{4})\\${ouvrant}\\s*([^\\s])?`).exec(reste);
        const ok = ouvrant !== undefined && GUILLEMETS.includes(ouvrant as (typeof GUILLEMETS)[number]) && (gabarit || (entier !== null && entier[1] !== "+"));
        if (!ok) avant.push(`${nom} : ${JSON.stringify(texte.slice(Math.max(0, m.index - 8), m.index + 40))}`);
      }
    }
    expect(avant).toEqual([]);
    // Le test ne passe pas à vide.
    expect(vus).toBeGreaterThan(50);
  });
});

describe("QA T178 : limites écrites (docs/decisions.md)", () => {
  it("les limites annoncées sont bien des limites, et sont écrites dans l'entrée T178", () => {
    // Si l'une de ces lignes rougit parce que le contrôle est devenu plus
    // strict, retirer la limite de docs/decisions.md en même temps.
    expect(formesInconnues("e2e-intrus.ts", `"0e2e0000-0000-${car(0x200b)}4000-8000-000000001300"`)).toEqual([]);
    expect(formesInconnues("e2e-intrus.ts", `"0e2e0000-0000-" + "4000-8000-000000001300"`)).toEqual([]);
    expect(formesInconnues("e2e-intrus.ts", `"x" + "${LONG}"`)).toEqual([]);
    expect(formesInconnues(PARCOURS, "`" + `${P}0000000000e\${i}` + "` + \"1\"")).toEqual([]);
    // Écritures calculées que le `+` ne suit pas juste après le guillemet fermant.
    expect(formesInconnues("e2e-intrus.ts", `("${LONG}") + "1"`)).toEqual([]);
    expect(formesInconnues("e2e-intrus.ts", "`${\"" + LONG + "\"}1`")).toEqual([]);
    expect(formesInconnues("e2e-intrus.ts", `"${LONG}".slice(0, -1)`)).toEqual([]);
    // Faux positif prudent, gardé : identifiant cité entre guillemets dans un commentaire, suivi d'un `+`.
    expect(formesInconnues("e2e-intrus.ts", `// voir "${LONG}" + "1"`)).toEqual([`${LONG}" +`]);
    const t178 = DECISIONS.split("\n").find((l) => l.includes("**T178 (2026-12-30)"));
    expect(t178).toBeDefined();
    for (const mot of ["caractère invisible", "coupé en deux chaînes", "constante importée", "concaténation **à gauche**", "`+=` compte aussi", '`("<id>") + "1"`', '`"<id>".slice(0, -1)`', '`// voir "<id>" + "1"`) est refusé']) {
      expect(t178, mot).toContain(mot);
    }
  });
});

// ---------------------------------------------------------------------------
// Fichier T14q exécuté entier (même montage que src/e2e-scripts.t128.qa2.test.ts)
// ---------------------------------------------------------------------------

interface Echec {
  nom: string;
  obtenu: string;
}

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
  const code = transpiler(SOURCE_T14Q.replace(/^import .*$/gm, ""));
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
      echecs.push({ nom, obtenu: JSON.stringify((e as { actual?: unknown }).actual) ?? "" });
    }
  }
  return echecs;
}

function remplacer(texte: string, id: string, par: string): string {
  const cible = `"${id}"`;
  expect(texte, `${id} introuvable`).toContain(cible);
  return texte.replace(cible, par);
}

describe("QA T178 : fichier T14q entier sur un vrai script altéré", () => {
  it("e2e-qa-confirmations.ts (forme longue) : barre oblique inverse, `$`, chiffre, tiret devant, guillemets mêlés, concaténation CRLF : un seul test rougit et les nomme", async () => {
    const nom = "e2e-qa-confirmations.ts";
    const original = lireScript(nom);
    // Le premier reste intact : ses centaines restent lues (garde-fou T14q).
    const ids = [...new Set(original.match(/(?<=")0e2e0000-0000-4000-8000-00000000(?!00)\d{4}(?=")/g) ?? [])].slice(1);
    expect(ids.length).toBeGreaterThanOrEqual(7);
    const alterations: [par: (id: string) => string, nomme: (id: string) => string][] = [
      [(id) => `"\\${id}"`, (id) => `\\${id}`],
      [(id) => `"$${id}"`, (id) => `$${id}`],
      [(id) => `"9${id}"`, (id) => `9${id}`],
      [(id) => `"-${id}"`, (id) => `-${id}`],
      [(id) => `'${id}"`, (id) => `'${id}"`],
      [(id) => `"${id}"\r\n      + ""`, (id) => `${id}"\r\n      +`],
      [(id) => `"${id}" // suite\n      /* encore */ += ""`, (id) => `${id}" // suite\n      /* encore */ +`],
    ];
    let texte = original;
    const attendus: string[] = [];
    alterations.forEach(([par, nomme], i) => {
      texte = remplacer(texte, ids[i]!, par(ids[i]!));
      attendus.push(nomme(ids[i]!));
    });
    const echecs = await executerT14q({ [nom]: texte });
    expect(echecs.map((e) => e.nom), JSON.stringify(echecs)).toEqual([expect.stringContaining(NOM_FORMES)]);
    expect((JSON.parse(echecs[0]!.obtenu) as string[]).sort()).toEqual(attendus.sort());
  }, 60_000);
});
