// QA T165 : cas limites des reprises du contrôle des scripts de parcours.
// 1. Les expressions `CONSTRUIT` et `ID_XIBO` de src/e2e-scripts.t14q.qa.test.ts
//    sont relues dans ce fichier (pas de copie qui pourrait diverger), puis
//    essayées sur des formes piégées : mots voisins, CRLF, commentaires
//    multiples, `//` en fin de ligne, flèches et comparaisons collées,
//    affectations en chaîne, fin de texte, propriétés abrégées sur plusieurs
//    lignes, `null` en majuscules.
// 2. Les vrais scripts `scripts/e2e-*.ts` : tous acceptés, les nombres lus par
//    `ID_XIBO` sont ceux que lisait l'expression d'avant T165, et chaque
//    identifiant, réécrit sous une forme cachée (commentaire, casse, CRLF,
//    propriété abrégée, affectation), est signalé.
// 3. `remplirParcours` (scripts/e2e-parcours.ts) ne donne jamais lui-même les
//    colonnes que src/e2e-scripts.t116.test.ts exclut par leur nom
//    (`updatedAt`, `createdAt` hors tâches) : un `now` (ou une heure réelle)
//    glissé dans l'une d'elles est vu.
// Aucun réseau, base PGlite en mémoire.
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { getTableColumns, getTableName, is } from "drizzle-orm";
import { PgTable } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import * as schema from "@/server/db/schema";
import { createDatabase } from "@/server/db/unsafe-system";
import { remplirParcours } from "../scripts/e2e-parcours";

const racine = process.cwd();
const dossierScripts = path.join(racine, "scripts");
const PARCOURS = "e2e-parcours.ts";
const AIDES = new Set(["e2e-png.ts"]);
const SOURCE_T14Q = readFileSync(path.join(racine, "src/e2e-scripts.t14q.qa.test.ts"), "utf8");

/** Une expression `const NOM = /…/g;` (une seule ligne) telle qu'écrite dans le test T14q. */
function lireExpression(nom: string): RegExp {
  const m = new RegExp(`^const ${nom} = \\/(.+)\\/([a-z]*);$`, "m").exec(SOURCE_T14Q);
  if (!m) throw new Error(`expression ${nom} introuvable dans src/e2e-scripts.t14q.qa.test.ts`);
  return new RegExp(m[1]!, m[2]!.includes("g") ? m[2] : `${m[2]}g`);
}
const CONSTRUIT = lireExpression("CONSTRUIT");
const ID_XIBO = lireExpression("ID_XIBO");
/** `ID_XIBO` de `develop` avant T165 (copiée aussi dans src/e2e-scripts.t128.qa.test.ts jusqu'à T215, qui relit maintenant celle de T14q). */
const ID_XIBO_AVANT = /xibo[A-Za-z]*Id:\s*(\d+)/g;

const construits = (texte: string) => [...texte.matchAll(CONSTRUIT)].map((m) => m[0]);
const lus = (texte: string, re: RegExp = ID_XIBO) => [...texte.matchAll(re)].map((m) => m[1]!);

const tousLesScripts = readdirSync(dossierScripts)
  .filter((nom) => /^e2e-.*\.ts$/.test(nom))
  .sort()
  .map((nom) => ({ nom, texte: readFileSync(path.join(dossierScripts, nom), "utf8") }));
const autresScripts = tousLesScripts.filter((s) => s.nom !== PARCOURS && !AIDES.has(s.nom));

/** [texte, nombre de signalements attendu, nombres lus par `ID_XIBO` (non contrôlés si absent)]. */
type Cas = [texte: string, signales: number, nombres?: string[]];

function verifier(cas: Cas[]) {
  for (const [texte, signales, nombres] of cas) {
    expect(construits(texte), `signalés : ${JSON.stringify(texte)}`).toHaveLength(signales);
    if (nombres !== undefined) expect(lus(texte), `lus : ${JSON.stringify(texte)}`).toEqual(nombres);
  }
}

describe("contrôle des identifiants Xibo (T165) : formes piégées", () => {
  it("mots voisins : `xiboLayoutIds` et `notxiboLayoutId` ne sont pas des propriétés abrégées, un mot dans une chaîne reste prudent", () => {
    verifier([
      ["{ a, xiboLayoutIds }", 0, []],
      ["{ notxiboLayoutId }", 0, []],
      ['const s = "xiboLayoutId";', 0, []],
      // Un élément de tableau n'est pas une propriété abrégée.
      ["[a, xiboLayoutId]", 0, []],
      // Faux positifs prudents (clé reconnue à l'intérieur d'un mot ou d'un
      // texte, ou entre deux virgules d'une liste : docs/decisions.md, T165).
      ["[\n  a,\n  xiboLayoutId,\n]", 1, []],
      ["notxiboLayoutId: 1 + 2,", 1],
      ['f("xiboLayoutId = 1 + 2");', 1],
      ["const t = `xiboLayoutId: ${a + b}`;", 1],
    ]);
  });

  it("CRLF : fins de ligne Windows après la valeur, dans les commentaires et les propriétés abrégées", () => {
    verifier([
      ["xiboLayoutId: 1 + 2,\r\n", 1],
      ["xiboLayoutId: 79000,\r\n", 0, ["79000"]],
      ["{\r\n  xiboLayoutId: 79000\r\n}", 0, ["79000"]],
      ["row.xiboLayoutId = 79000\r\n", 0, ["79000"]],
      ["row.xiboLayoutId = 79000;\r\n", 0, ["79000"]],
      ["row.xiboLayoutId = 1 + 2;\r\n", 1],
      ["{\r\n  a,\r\n  xiboLayoutId\r\n}", 1, []],
      ["xiboLayoutId // x\r\n  // y\r\n  : 1 + 2,", 1],
      ["xiboLayoutId // x\r\n  : 79000,", 0, ["79000"]],
    ]);
  });

  it("commentaires multiples : `/**/`, étoiles dans le commentaire, `//` puis `/* */`, faux signe dans un commentaire", () => {
    verifier([
      ["xiboLayoutId /* a */ /* b */ : 79000,", 0, ["79000"]],
      ["xiboLayoutId /**/ /* a * b */ /* c **/ : 1 + 2,", 1],
      ["xiboLayoutId /* a * b */ : 79000,", 0, ["79000"]],
      ["xiboLayoutId /*: 1 + 2 */ : 79000,", 0, ["79000"]],
      ["xiboLayoutId /* a */ // b\n /* c */ = 1 + 2;", 1],
      ["xiboLayoutId /* a */ // b\n /* c */ = 79000;", 0, ["79000"]],
      ["row.XIBOLAYOUTID /* x */ = 79000;", 0, ["79000"]],
      // Un signe dans un commentaire `//` n'est pas un signe.
      ["xiboLayoutId // : 1 + 2\n", 0, []],
    ]);
  });

  it("`//` en fin de ligne après une valeur admise suivie de sa fin (virgule, point-virgule) : admis et lu", () => {
    verifier([
      ["xiboLayoutId: 79000, // commentaire\n", 0, ["79000"]],
      ["row.xiboLayoutId = 79000; // commentaire\n", 0, ["79000"]],
      ["row.xiboEventId = b.xiboEventId; // recopie\n", 0, []],
      ["row.xiboEventId = null; // rien\r\n", 0, []],
    ]);
  });

  it("flèches et comparaisons collées (`=>`, `==`, `===`, `!=`, `!==`) : ni signalées ni lues", () => {
    verifier([
      ["const f = xiboLayoutId=>1+2;", 0, []],
      ["const f = (xiboLayoutId)=>xiboLayoutId+1;", 0, []],
      ["if (row.xiboLayoutId==1+2) {}", 0, []],
      ["if (row.xiboLayoutId===1+2) {}", 0, []],
      ["if (row.xiboLayoutId!==1+2) {}", 0, []],
      ["if (row.xiboLayoutId!=1+2) {}", 0, []],
      ["if (row.xiboLayoutId==79000) {}", 0, []],
      ["if (row.xiboLayoutId!==79000) {}", 0, []],
      ["a.xiboLayoutId===b.xiboLayoutId", 0, []],
      ['if (row["xiboLayoutId"]!==1+2) {}', 0, []],
    ]);
  });

  it("affectation en chaîne : la première clé reçoit une variable, signalée une fois ; le nombre du bout reste lu", () => {
    verifier([
      ["a.xiboLayoutId = b.xiboLayoutId = 1;", 1],
      ["a.xiboLayoutId = b.xiboLayoutId = 79000;", 1, ["79000"]],
      ["a.xiboLayoutId = b.xiboEventId = 79000;", 1, ["79000"]],
      // Seule, la recopie admise.
      ["a.xiboLayoutId = b.xiboEventId;", 0, []],
    ]);
  });

  it("fin du texte juste après la clé, le signe ou la valeur : rien de signalé, la valeur lue", () => {
    verifier([
      ["xiboLayoutId:", 0, []],
      ["{ xiboLayoutId:", 0, []],
      ["{ xiboLayoutId: 79000", 0, ["79000"]],
      ["row.xiboLayoutId =", 0, []],
      ["row.xiboLayoutId = 79000", 0, ["79000"]],
      ["row.xiboEventId = null", 0, []],
      ["{ a, xiboLayoutId", 0, []],
    ]);
  });

  it("propriétés abrégées sur plusieurs lignes : une par clé, avec étalement, commentaires ou voisine à valeur", () => {
    verifier([
      ["{\n  xiboLayoutId,\n  xiboEventId,\n}", 2, []],
      ["{\n  a,\n  xiboLayoutId\n}", 1, []],
      ["{\n  ...row,\n  xiboLayoutId,\n}", 1, []],
      ["{\n  a, // x\n  xiboLayoutId /* y */\n}", 1, []],
      ["{\n  xiboLayoutId: 79000,\n  xiboEventId,\n}", 1, ["79000"]],
    ]);
  });

  it("`null` n'est admis qu'en minuscules et seul : `Null`, `NULL`, `nuLL`, `nullx`, `null1` sont des variables", () => {
    verifier([
      ["xiboEventId: Null,", 1, []],
      ["xiboEventId: NULL }", 1, []],
      ["xiboEventId: nuLL,", 1, []],
      ["row.xiboEventId = NULL;", 1, []],
      ["row.xiboEventId = Null", 1, []],
      ["xiboEventId: nullx,", 1, []],
      ["row.xiboEventId = null1;", 1, []],
      ["xiboEventId: null,", 0, []],
    ]);
  });

  it("un nombre qui n'est pas fait de chiffres seuls est signalé, après `:` comme après `=`", () => {
    verifier([
      ["xiboLayoutId: 0x1F,", 1],
      ["xiboLayoutId: 1e3,", 1],
      ["xiboLayoutId: 79_000,", 1],
      ["xiboLayoutId: -1,", 1],
      ["row.xiboLayoutId = 79000.5;", 1],
      ["row.xiboLayoutId = 79000n;", 1],
      ["row.xiboLayoutId = (79000);", 1],
      ["row['XiboLayoutID'] = 1 + 2;", 1],
    ]);
  });

  it("deux identifiants voisins : chacun contrôlé et lu pour lui-même, retours à la ligne autour de `=`", () => {
    verifier([
      ["xiboLayoutId: 79000,xiboDisplayId: 1+2", 1, ["79000", "1"]],
      ["row.xiboLayoutId = 79000;\nrow.xiboDisplayId = 1 + 2;", 1, ["79000", "1"]],
      ["row.xiboLayoutId\n  = 1 + 2;", 1],
      ["row.xiboLayoutId\n=\n79000;", 0, ["79000"]],
    ]);
  });

  it("limites constatées (T165) : faux positifs prudents et formes non vues, écrits pour qu'un changement se voie", () => {
    // Faux positifs prudents : un commentaire après une valeur admise sans
    // virgule, ou entre le signe et la valeur ; une clé qui finit par « id »
    // en minuscules (casse libre depuis T165) ; un point-virgule après `:`.
    verifier([
      ["xiboLayoutId: 79000 // commentaire\n}", 1, ["79000"]],
      ["row.xiboLayoutId = 79000 // commentaire\n", 1, ["79000"]],
      ["xiboLayoutId: /* x */ 79000,", 1, []],
      ["xiboLayoutId /* x */ : 79000 /* y */,", 1, ["79000"]],
      ["{ xiboGrid: 1 + 2 }", 1],
      ["xiboValid: true,", 1, []],
      ["xiboLayoutId: 79000;", 1, ["79000"]],
    ]);
    // Non vus : les listes d'identifiants (`xiboLayoutIds`, colonne des
    // campagnes), l'écriture en snake_case, `?:` d'une annotation optionnelle.
    verifier([
      ["{ xiboLayoutIds: [79000 + 1] }", 0, []],
      ["xibo_layout_id = 1 + 2", 0, []],
      ["xiboLayoutId?: 1 + 2", 0, []],
    ]);
  });
});

describe("contrôle des identifiants Xibo (T165) : les vrais scripts", () => {
  it("chaque script `scripts/e2e-*.ts` (sauf e2e-parcours.ts, exécuté à part) est accepté tel quel", () => {
    expect(autresScripts.length).toBeGreaterThanOrEqual(10);
    for (const { nom, texte } of autresScripts) expect(construits(texte), nom).toEqual([]);
    for (const nom of AIDES) expect(construits(tousLesScripts.find((s) => s.nom === nom)!.texte), nom).toEqual([]);
  });

  it("les nombres lus par `ID_XIBO` sur chaque script sont ceux de l'expression d'avant T165, dans le même ordre", () => {
    let total = 0;
    for (const { nom, texte } of tousLesScripts) {
      expect(lus(texte), nom).toEqual(lus(texte, ID_XIBO_AVANT));
      total += lus(texte).length;
    }
    // Sinon le test serait vert sans rien comparer.
    expect(total).toBeGreaterThan(150);
  });

  /** Chaque identifiant écrit en chiffres d'un script : début de la clé, clé, nombre, fin du nombre. */
  function identifiants(texte: string) {
    return [...texte.matchAll(ID_XIBO)].map((m) => {
      const cle = /^[A-Za-z]+/.exec(m[0])![0];
      return { debut: m.index, cle, nombre: m[1]!, fin: m.index + m[0].length };
    });
  }

  it("chaque identifiant d'un vrai script, réécrit sous une forme cachée avec un calcul, est signalé ; avec son nombre seul, admis et lu", () => {
    let essais = 0;
    for (const { nom, texte } of autresScripts) {
      const avant = lus(texte);
      for (const { debut, cle, nombre, fin } of identifiants(texte)) {
        const formes: [cache: string, admis: string][] = [
          [`${cle} /* qa */ : ${nombre} + 1`, `${cle} /* qa */ : ${nombre}`],
          [`${cle.toUpperCase()}: ${nombre} + 1`, `${cle.toUpperCase()}: ${nombre}`],
          [`${cle} // qa\r\n  : ${nombre} + 1`, `${cle} // qa\r\n  : ${nombre}`],
          [`${cle.replace(/Id$/, "ID")} = ${nombre} + 1;`, `${cle.replace(/Id$/, "ID")} = ${nombre};`],
        ];
        for (const [cache, admis] of formes) {
          const altere = texte.slice(0, debut) + cache + texte.slice(fin);
          expect(construits(altere), `${nom} : ${cache}`).toHaveLength(1);
          const garde = texte.slice(0, debut) + admis + texte.slice(fin);
          expect(construits(garde), `${nom} : ${admis}`).toEqual([]);
          expect(lus(garde), `${nom} : ${admis}`).toEqual(avant);
          essais += 1;
        }
        // Propriété abrégée : la clé seule, sans valeur.
        const abrege = texte.slice(0, debut) + cle + texte.slice(fin);
        const avantCle = texte.slice(0, debut).trimEnd().at(-1);
        if (avantCle === "{" || avantCle === ",") {
          expect(construits(abrege), `${nom} : { ${cle} }`).toHaveLength(1);
          essais += 1;
        }
      }
    }
    expect(essais).toBeGreaterThan(700);
  });
});

// ---------------------------------------------------------------------------
// 3. remplirParcours ne donne pas les colonnes remplies par la base
// ---------------------------------------------------------------------------

type Tx = Parameters<typeof remplirParcours>[0];
/** Défaut glissé dans une ligne avant son écriture (faux script). */
type Defaut = (table: string, ligne: Record<string, unknown>, now: Date) => Record<string, unknown>;

/**
 * Exécute `remplirParcours` sur une base en mémoire en relevant, pour chaque
 * table, les colonnes que le script donne lui-même dans `insert().values()`.
 * `defaut` modifie une ligne avant son écriture (contre-épreuve).
 */
async function colonnesDonnees(now: Date, defaut?: Defaut) {
  const donnees = new Map<string, Set<string>>();
  const valeurs: { table: string; colonne: string; valeur: unknown }[] = [];
  const handle = createDatabase("pglite:memory");
  try {
    await handle.migrate();
    await handle.db.transaction(async (tx) => {
      const espion = new Proxy(tx, {
        get(cible, cle) {
          if (cle !== "insert") {
            const v: unknown = Reflect.get(cible, cle, cible);
            return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(cible) : v;
          }
          return (table: PgTable) => {
            const nom = getTableName(table);
            const constructeur = cible.insert(table);
            return new Proxy(constructeur, {
              get(c, k) {
                const v: unknown = Reflect.get(c, k, c);
                if (k !== "values") return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(c) : v;
                return (entree: Record<string, unknown> | Record<string, unknown>[]) => {
                  const lignes = (Array.isArray(entree) ? entree : [entree]).map((l) => (defaut ? defaut(nom, { ...l }, now) : l));
                  for (const l of lignes) {
                    for (const [colonne, valeur] of Object.entries(l)) {
                      donnees.set(nom, new Set([...(donnees.get(nom) ?? []), colonne]));
                      valeurs.push({ table: nom, colonne, valeur });
                    }
                  }
                  return c.values(Array.isArray(entree) ? lignes : lignes[0]!);
                };
              },
            });
          };
        },
      }) as Tx;
      await remplirParcours(espion, "empreinte-factice", now);
    });
  } finally {
    await handle.close();
  }
  return { donnees, valeurs };
}

/** Colonnes que src/e2e-scripts.t116.test.ts laisse à la base (exclues par leur nom). */
function laisseeALaBase(table: string, colonne: string): boolean {
  return colonne === "updatedAt" || (colonne === "createdAt" && table !== "jobs");
}

/** Colonnes données par le script alors que le contrôle des dates les croit remplies par la base. */
function donneesAlorsQueLaissees(donnees: Map<string, Set<string>>): string[] {
  return [...donnees].flatMap(([table, colonnes]) => [...colonnes].filter((c) => laisseeALaBase(table, c)).map((c) => `${table}.${c}`)).sort();
}

const JOUR = 24 * 3_600_000;

describe("remplirParcours (T165) : les dates exclues par leur nom viennent bien de la base", () => {
  it("le script ne donne jamais `updatedAt`, ni `createdAt` hors des tâches ; les tâches donnent leur `createdAt`", async () => {
    const { donnees } = await colonnesDonnees(new Date(Date.now() - 400 * JOUR));
    // L'espion voit bien les lignes écrites (sinon le test serait vert sans rien voir).
    expect([...donnees.keys()]).toEqual(expect.arrayContaining(["clients", "screens", "media", "campaigns", "jobs", "users"]));
    expect(donneesAlorsQueLaissees(donnees)).toEqual([]);
    expect(donnees.get("jobs")).toContain("createdAt");
  });

  it("contre-épreuve : `now` glissé dans `updatedAt` d'un écran, ou l'heure réelle dans `createdAt` d'un média, est vu", async () => {
    const now = new Date(Date.now() - 400 * JOUR);
    const { donnees, valeurs } = await colonnesDonnees(now, (table, ligne, n) => {
      if (table === "screens") return { ...ligne, updatedAt: n };
      if (table === "media") return { ...ligne, createdAt: new Date() };
      return ligne;
    });
    expect(donneesAlorsQueLaissees(donnees)).toEqual(["media.createdAt", "screens.updatedAt"]);
    // Le contrôle « proche de l'heure réelle » de src/e2e-scripts.t116.test.ts
    // voit le `now` (400 jours d'écart) mais pas l'heure réelle : seul le
    // relevé des colonnes données (ci-dessus) voit ce second défaut.
    const ecart = (table: string, colonne: string) =>
      valeurs.filter((v) => v.table === table && v.colonne === colonne).map((v) => Math.abs(Date.now() - (v.valeur as Date).getTime()));
    expect(ecart("screens", "updatedAt").every((e) => e > 300 * JOUR)).toBe(true);
    expect(ecart("media", "createdAt").every((e) => e < 10 * 60_000)).toBe(true);
  });
});

// Garde : le fichier lit bien les colonnes du schéma (les noms comparés existent).
describe("schéma (T165) : les colonnes comparées existent", () => {
  it("`updatedAt` et `createdAt` sont des colonnes des tables écrites par le script", () => {
    const colonnes = new Map<string, string[]>();
    for (const table of Object.values(schema)) {
      if (is(table, PgTable)) colonnes.set(getTableName(table), Object.keys(getTableColumns(table)));
    }
    const avecColonne = (c: string) => [...colonnes].filter(([, cs]) => cs.includes(c)).map(([nom]) => nom);
    expect(avecColonne("createdAt")).toEqual(expect.arrayContaining(["screens", "media", "jobs"]));
    expect(avecColonne("updatedAt")).toEqual(expect.arrayContaining(["screens"]));
  });
});
