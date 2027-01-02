// QA T14q : les clients à part des parcours de bout en bout (scripts/e2e-*.ts,
// lancés par la commande `webServer` de playwright.config.ts) ne se marchent
// pas dessus. Une seule base e2e pour tout le lancement : deux scripts qui
// reprennent le même identifiant, la même adresse e-mail ou la même capture
// feraient échouer le démarrage du serveur (clé primaire) ou mélangeraient les
// données de deux parcours. Règle : docs/decisions.md, « 2026-12-01 — T14q ».
// Lecture du texte des fichiers, sauf scripts/e2e-parcours.ts (T49) : ses
// identifiants sont construits (`c.xibo + 1`, `e2e-client-${c.key}`…) et
// n'apparaissent pas dans son texte. Il est donc exécuté sur une base en
// mémoire, et les lignes réellement écrites sont ajoutées à son texte : tous
// les contrôles ci-dessous portent aussi sur elles. Aucun réseau.
// Médias (T128, docs/decisions.md « 2026-12-26 — T128 ») : deux formes
// d'identifiant seulement, `0e2e0000-0000-4000-8000-` suivi de
// - forme courte `0000000000<plage><n>` (plage et n en hexadécimal) : une
//   seule plage par script, jamais la même dans deux scripts ;
// - forme longue `00000000<centaine><nn>` (chiffres décimaux, centaine de 01
//   à 99) : une centaine n'est jamais utilisée par deux scripts, mais un script
//   peut en avoir plusieurs (e2e-qa-confirmations.ts : 10 et 11, une par
//   format d'écran).
// L'identifiant se termine immédiatement par un guillemet, une apostrophe ou
// un accent grave. Toute autre écriture après ce préfixe (forme nouvelle,
// majuscules, caractère en trop avant le guillemet, identifiant construit par
// calcul ou gabarit) fait échouer le test en la nommant. Seule exception : les
// gabarits `…0000000000<plage>${…}` de e2e-parcours.ts, dont les valeurs
// réelles sont relues dans ses lignes. Depuis T178, l'identifiant commence
// aussi juste après le guillemet ouvrant (rien de collé devant le préfixe :
// `"/api/medias/0e2e…"` est refusé), se ferme par le même guillemet, et n'est
// pas suivi d'un `+` (concaténation, même après des blancs ou commentaires).
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { inspect } from "node:util";
import { getTableName, is } from "drizzle-orm";
import { PgTable } from "drizzle-orm/pg-core";
import { beforeAll, describe, expect, it } from "vitest";
import * as schema from "@/server/db/schema";
import { createDatabase } from "@/server/db/unsafe-system";
import { remplirParcours } from "../scripts/e2e-parcours";

const racine = process.cwd();
const dossierScripts = path.join(racine, "scripts");
/** Aide sans données (image PNG encodée), pas un script de remplissage. */
const AIDES = new Set(["e2e-png.ts"]);

interface Script {
  nom: string;
  texte: string;
}

const scripts: Script[] = readdirSync(dossierScripts)
  .filter((nom) => /^e2e-.*\.ts$/.test(nom) && !AIDES.has(nom))
  .sort()
  .map((nom) => ({ nom, texte: readFileSync(path.join(dossierScripts, nom), "utf8") }));

function valeurs(texte: string, re: RegExp): Set<string> {
  return new Set([...texte.matchAll(re)].map((m) => m[1]!));
}

/** Pour chaque valeur trouvée dans plus d'un script : « valeur : script1, script2 ». */
function chevauchements(extraire: (texte: string) => Set<string>, liste: readonly Script[] = scripts): string[] {
  const proprietaires = new Map<string, string[]>();
  for (const { nom, texte } of liste) {
    for (const v of extraire(texte)) proprietaires.set(v, [...(proprietaires.get(v) ?? []), nom]);
  }
  return [...proprietaires].filter(([, noms]) => noms.length > 1).map(([v, noms]) => `${v} : ${noms.join(", ")}`);
}

const ID_BASE = /["'`](0e2e[0-9a-f-]{32}|e2e-[a-z0-9-]+)["'`]/g;
const PLAGE_MEDIA = /0e2e0000-0000-4000-8000-0000000000([0-9a-f])[0-9a-f]/g;
/**
 * Forme longue des médias (T128) : la plage est la centaine (`10`, `11`, `12`…).
 * Comptée seulement si l'identifiant se termine aussitôt par un guillemet
 * (`…1200é"` ou `…1200.5"` ne sont pas des centaines : formesInconnues les nomme).
 */
const PLAGE_MEDIA_LONGUE = /0e2e0000-0000-4000-8000-00000000(?!00)([0-9]{2})[0-9]{2}(?=["'`])/g;
/**
 * Tout ce qui suit le préfixe des médias (T128), recherché sans tenir compte
 * de la casse : `…-0E2E0000-…` ou `…-0000000000A1` sont des formes inconnues.
 * La suite va jusqu'au premier guillemet, apostrophe, accent grave, `$` ou
 * blanc ; le second groupe est ce qui la termine : un guillemet (seule fin
 * admise), un gabarit (`${`), tout autre caractère (blanc, `$` seul), ou rien
 * (fin du texte).
 */
const APRES_PREFIXE_MEDIA = /0e2e0000-0000-4000-8000-([^"'`$\s]*)(\$\{|[\s\S])?/gi;
/**
 * Ce qui est collé devant le préfixe (T178), lu en arrière depuis le
 * préfixe : tout jusqu'au premier guillemet, apostrophe, accent grave ou
 * blanc (exclu), ou jusqu'au début du texte (`/api/medias/`, `x`, `[`).
 * Un blanc juste avant le préfixe est rendu lui-même (`" <id>"` nommé
 * ` <id>`), pour que le nom ne ressemble pas à un identifiant valide ; seul
 * le début du texte ne rend rien.
 */
function colleDevant(texte: string, position: number): string {
  let debut = position;
  while (debut > 0 && !/["'`\s]/.test(texte[debut - 1]!)) debut--;
  if (debut === position && debut > 0 && /\s/.test(texte[debut - 1]!)) debut--;
  return texte.slice(debut, position);
}
/**
 * Après le guillemet fermant d'un identifiant (T178) : blancs, retours à la
 * ligne et commentaires `/* *\/` ou `//` (jusqu'au bout de la ligne) sautés,
 * puis un `+` : l'identifiant est concaténé, sa vraie valeur n'est pas écrite.
 * `(?![^\n])` après `\/\/[^\n]*` : le commentaire `//` est lu jusqu'au bout
 * de sa ligne, sans revenir en arrière sur un `+` qu'il contient.
 */
const CONCATENE = /(?:\s|\/\*(?:[^*]|\*(?!\/))*\*\/|\/\/[^\n]*(?![^\n]))*\+/y;
const PREFIXE_MEDIA = "0e2e0000-0000-4000-8000-";
const GUILLEMETS = new Set(['"', "'", "`"]);
const FORME_COURTE = /^0000000000[0-9a-f]{2}$/;
const FORME_LONGUE = /^00000000(?!00)[0-9]{4}$/;
/**
 * Identifiants de médias d'un script qui ne sont ni de forme courte ni de
 * forme longue, qui ne se terminent pas aussitôt par un guillemet (T128),
 * qui ne commencent pas juste après un guillemet ouvrant, ou qui sont suivis
 * d'un `+` après leur guillemet fermant (T178). Le guillemet fermant doit
 * être le même que l'ouvrant. Chacun est nommé tel qu'il est écrit, avec ce
 * qui est collé devant (`/api/medias/0e2e…`, `x0e2e…`, ` 0e2e…` pour un
 * blanc), le caractère qui le termine mal (`…1300 ` pour une espace en trop,
 * `…a1$`), avec ses deux guillemets s'ils diffèrent (`'0e2e…1300"`,
 * `"0e2e…e${`), ou jusqu'au `+` (`…1300" +`). Dans e2e-parcours.ts
 * seulement, un gabarit `` `…0000000000<plage>${…} `` est admis : ses valeurs
 * réelles sont dans les lignes ajoutées à son texte, contrôlées comme les
 * autres.
 */
function formesInconnues(nom: string, texte: string): string[] {
  const inconnues: string[] = [];
  for (const m of texte.matchAll(APRES_PREFIXE_MEDIA)) {
    const [tout, suite, fin] = m;
    const devant = colleDevant(texte, m.index);
    const ouvrant = texte[m.index - 1];
    const guillemet = fin !== undefined && GUILLEMETS.has(fin);
    // Ouvert par un guillemet et fermé par un autre (ou gabarit hors accent grave) : nommé avec les deux.
    const meles = ouvrant !== undefined && GUILLEMETS.has(ouvrant) && (fin === "${" ? ouvrant !== "`" : guillemet && fin !== ouvrant);
    const ecrit = meles ? ouvrant + tout : devant + (guillemet ? tout.slice(0, -1) : tout);
    // L'ouvrant est forcément un guillemet : accent grave pour le gabarit, sinon égal à `fin`, elle-même un guillemet.
    const admis =
      tout.startsWith(PREFIXE_MEDIA) &&
      (fin === "${"
        ? nom === PARCOURS && ouvrant === "`" && /^0000000000[0-9a-f]$/.test(suite!)
        : guillemet && fin === ouvrant && (FORME_COURTE.test(suite!) || FORME_LONGUE.test(suite!)));
    if (!admis) {
      inconnues.push(ecrit);
      continue;
    }
    if (fin === "${") continue;
    CONCATENE.lastIndex = m.index + tout.length;
    const concatene = CONCATENE.exec(texte);
    if (concatene) inconnues.push(`${tout}${concatene[0]}`);
  }
  return inconnues;
}
/** Plages courtes prises par les scripts (gabarits `…0000000000<plage>${` compris). */
const plagesCourtesPrises = (liste: readonly Script[]) =>
  new Set(liste.flatMap((s) => [...valeurs(s.texte, PLAGE_MEDIA), ...valeurs(s.texte, /0e2e0000-0000-4000-8000-0000000000([0-9a-f])\$\{/g)]));
/**
 * Plages courtes et centaines libres sur les scripts lus, pour les
 * contre-épreuves : un nouveau script (T127…) ne doit pas les faire échouer.
 */
function plagesLibres(liste: readonly Script[], combien: number): string[] {
  const prises = plagesCourtesPrises(liste);
  const libres = [..."123456789abcdef0"].filter((p) => !prises.has(p)).slice(0, combien);
  if (libres.length < combien) throw new Error(`moins de ${combien} plage(s) courte(s) libre(s)`);
  return libres;
}
function centainesLibres(liste: readonly Script[], combien: number): string[] {
  const prises = new Set(liste.flatMap((s) => [...valeurs(s.texte, PLAGE_MEDIA_LONGUE)]));
  const toutes = Array.from({ length: 99 }, (_, i) => String(i + 1).padStart(2, "0"));
  const libres = toutes.filter((c) => !prises.has(c)).slice(0, combien);
  if (libres.length < combien) throw new Error(`moins de ${combien} centaine(s) libre(s)`);
  return libres;
}
/** Centaines de médias de forme longue d'un script, nommées pour le message d'échec. */
const centainesMedia = (t: string) => new Set([...valeurs(t, PLAGE_MEDIA_LONGUE)].map((c) => `centaine ${c}`));
/**
 * Valeur d'un identifiant Xibo écrite en chiffres, lue pour les centaines.
 * Depuis T165, mêmes clés que `CONSTRUIT` (toute casse, commentaire ou
 * guillemets avant le signe) et aussi après `=` (affectation) : tout nombre
 * seul admis par `CONSTRUIT` est lu ici, sinon il échapperait au contrôle
 * des centaines.
 */
const ID_XIBO = /[xX][iI][bB][oO][A-Za-z]*[iI][dD](?:[\s"'`\]]|\/\*(?:[^*]|\*(?!\/))*\*\/|\/\/[^\n]*(?![^\n]))*(?::|=(?![=>]))\s*(\d+)/g;
const EMAIL = /["'`]([a-z0-9.+-]+@[a-z0-9.-]+)["'`]/gi;
const IMAGE = /["'`]((?:screenshots|thumbnails)\/[^"'`]+)["'`]/g;
/**
 * Identifiants Xibo écrits autrement qu'en valeur seule (T49, renforcé par
 * T116). Seules valeurs admises : un nombre en chiffres, `null` ou
 * `b.xiboEventId` (recopie d'une valeur écrite en chiffres plus haut dans le
 * même script), chacun **seul**, c'est-à-dire suivi (après d'éventuels blancs
 * ou retours à la ligne) d'une virgule, d'une accolade ou d'un crochet
 * fermant, ou de la fin du texte. `79000 + 1102`, `b.xiboEventId + 1` ou
 * `null ?? 79000` sont donc signalés. La clé est reconnue aussi entre
 * guillemets, apostrophes, accents graves ou crochets, avec des blancs ou des
 * retours à la ligne entre la clé et les deux-points (`"xiboLayoutId":`,
 * `[ "xiboLayoutId" ]:`, `` [`xiboLayoutId`]: ``).
 * Depuis T165, l'expression voit aussi :
 * - une **propriété abrégée** (`{ xiboLayoutId }`, `{ a, xiboLayoutId }`,
 *   `{ xiboLayoutId, a }`) : la clé seule entre `{` ou `,` et `,` ou `}`,
 *   toujours signalée (sa valeur est une variable) ;
 * - un **commentaire** entre la clé et le signe (`xiboLayoutId /* x *\/ :`,
 *   `xiboLayoutId // x` puis `:` à la ligne suivante) ;
 * - une **affectation** (`row.xiboLayoutId = …`, `row["xiboLayoutId"] = …`),
 *   avec les mêmes valeurs seules admises qu'après `:`, terminées aussi par
 *   un point-virgule (`row.xiboLayoutId = 79000;`). Une affectation composée
 *   (`+=`, `??=`, `||=`…) est toujours signalée. Les comparaisons (`==`,
 *   `===`, `!=`, `<=`, `>=`) et les flèches (`=>`) ne sont pas des affectations ;
 * - une **casse différente** de la clé (`xiboLayoutID`, `XIBOLAYOUTID`).
 * Faux positifs prudents, gardés : une annotation de type (`xiboLayoutId:
 * number;`), une déstructuration (`const { xiboLayoutId } = row`), une clé
 * citée dans une liste (`f(a, xiboLayoutId, b)`, même dans un commentaire),
 * une affectation sans point-virgule suivie d'une autre ligne. Depuis T215
 * (vérifiés par src/e2e-scripts.t215.test.ts), aussi : un gabarit
 * `` `${xiboLayoutId}` `` (vu comme propriété abrégée, rien n'est lu) ; une
 * valeur admise suivie d'un commentaire `//` sans virgule puis `}` à la ligne
 * suivante (`xiboLayoutId: 79000 // note`, 79000 lu) ; un commentaire entre
 * le signe et la valeur (`xiboLayoutId: /* x *\/ 79000,`, rien n'est lu) ;
 * `xiboLayoutId: 79000;` (79000 lu) ; toute clé `xibo…id` qui finit en
 * minuscules est contrôlée comme un identifiant (`xiboValid: true`,
 * `xiboGrid: 1 + 2` signalées ; `xiboPaid: 81600` admis) et le nombre qui
 * suit son signe est lu par `ID_XIBO` (`1` pour `1 + 2`, pas `2` ; 81600,
 * centaine 816). Limites
 * d'une lecture du texte, non vues : une clé construite par gabarit
 * (`` [`xibo${x}Id`] ``) ou par une variable (`row[cle] = …`), une recopie
 * d'objet (`{ ...ligne }`, `Object.assign`), une méthode ou un accesseur
 * (`get xiboLayoutId()`), une affectation après `!` (`row.xiboLayoutId! = …`) ;
 * déjà avant T165, ni signalées ni lues : `xiboLayoutIds` (colonne tableau de
 * `campaigns`, `xiboLayoutIds: [79000 + 1]`), le snake_case
 * (`xibo_layout_id`), `?:` d'une clé optionnelle (`xiboLayoutId?: …`).
 * Une seule ligne : src/e2e-scripts.t116.qa.test.ts la relit telle quelle.
 */
const CONSTRUIT = /[{,](?:\s|\/\*(?:[^*]|\*(?!\/))*\*\/|\/\/[^\n]*(?![^\n]))*[xX][iI][bB][oO][A-Za-z]*[iI][dD](?:\s|\/\*(?:[^*]|\*(?!\/))*\*\/|\/\/[^\n]*(?![^\n]))*(?=[,}])|[xX][iI][bB][oO][A-Za-z]*[iI][dD](?:[\s"'`\]]|\/\*(?:[^*]|\*(?!\/))*\*\/|\/\/[^\n]*(?![^\n]))*(?::\s*(?!(?:\d+|null|b\.xiboEventId)\s*(?:[,}\]]|$))|=(?![=>])\s*(?!(?:\d+|null|b\.xiboEventId)\s*(?:[,;}\]]|$))|(?:\*\*|<<|>>>?|&&|\|\||\?\?|[-+*\/%&|^])=\s*)\S+/g;
const construits = (texte: string) => [...texte.matchAll(CONSTRUIT)].map((m) => m[0]);
const centaines = (t: string) => new Set([...valeurs(t, ID_XIBO)].map((n) => String(Math.floor(Number(n) / 100))));

const PARCOURS = "e2e-parcours.ts";
/** Lignes écrites par scripts/e2e-parcours.ts, par table. */
const lignesParcours: Record<string, Record<string, unknown>[]> = {};

beforeAll(async () => {
  const handle = createDatabase("pglite:memory");
  try {
    await handle.migrate();
    await handle.db.transaction((tx) => remplirParcours(tx, "empreinte-factice"));
    for (const table of Object.values(schema)) {
      if (!is(table, PgTable)) continue;
      const lignes = await handle.db.select().from(table);
      if (lignes.length > 0) lignesParcours[getTableName(table)] = lignes;
    }
  } finally {
    await handle.close();
  }
  // Même écriture que dans un script : `xiboDisplayId: 80101`, `id: 'e2e-…'`.
  const ecrit = inspect(lignesParcours, { depth: null, maxArrayLength: null, maxStringLength: null, breakLength: Infinity });
  const parcours = scripts.find((s) => s.nom === PARCOURS)!;
  parcours.texte += `\n${ecrit}`;
});

describe("scripts de données e2e (T14q) : aucun chevauchement entre clients à part", () => {
  it("trouve les scripts attendus (le test ne passe pas à vide)", () => {
    const noms = scripts.map((s) => s.nom);
    for (const attendu of ["e2e-editeur.ts", "e2e-langue.ts", "e2e-telephone.ts", "e2e-qa-telephone.ts"]) {
      expect(noms).toContain(attendu);
    }
  });

  it("chaque script de données est lancé par la commande webServer de playwright.config.ts", () => {
    const config = readFileSync(path.join(racine, "playwright.config.ts"), "utf8");
    const commande = config.match(/command:\s*`([^`]*)`/)?.[1] ?? "";
    expect(commande, "commande webServer introuvable").not.toBe("");
    const absents = scripts.map((s) => s.nom).filter((nom) => !commande.includes(`scripts/${nom}`));
    expect(absents).toEqual([]);
  });

  it("identifiants de base `e2e-…` et `0e2e…` : jamais repris par deux scripts", () => {
    // Garde-fou : chaque script de remplissage déclare bien des identifiants.
    for (const { nom, texte } of scripts.filter((s) => s.nom !== "e2e-capture.ts" && s.nom !== "e2e-alertes.ts")) {
      expect(valeurs(texte, ID_BASE).size, nom).toBeGreaterThan(0);
    }
    expect(chevauchements((t) => valeurs(t, ID_BASE))).toEqual([]);
  });

  it("médias : chaque script a sa propre plage `0e2e0000-0000-4000-8000-0000000000<plage><n>`", () => {
    const plages = chevauchements((t) => valeurs(t, PLAGE_MEDIA));
    expect(plages).toEqual([]);
    // Chaque script qui crée des médias n'utilise qu'une seule plage.
    for (const { nom, texte } of scripts) {
      expect(valeurs(texte, PLAGE_MEDIA).size, nom).toBeLessThanOrEqual(1);
    }
  });

  it("médias (T128) : centaines de forme longue `0e2e0000-0000-4000-8000-00000000<centaine><nn>` jamais partagées entre deux scripts", () => {
    expect(chevauchements(centainesMedia)).toEqual([]);
    // Plusieurs centaines dans un même script sont admises (seul le partage
    // entre scripts est interdit) : e2e-qa-confirmations.ts en a une par
    // format d'écran. Garde-fou : la forme longue est bien lue.
    const qa = scripts.find((s) => s.nom === "e2e-qa-confirmations.ts")!;
    expect([...centainesMedia(qa.texte)].sort()).toEqual(["centaine 10", "centaine 11"]);
    const voisins = scripts.find((s) => s.nom === "e2e-voisins.ts")!;
    expect([...centainesMedia(voisins.texte)]).toEqual(["centaine 12"]);
  });

  it("médias (T128) : aucun identifiant `0e2e0000-0000-4000-8000-…` d'une autre forme que courte ou longue", () => {
    for (const { nom, texte } of scripts) expect(formesInconnues(nom, texte), nom).toEqual([]);
    // Garde-fou : les gabarits de e2e-parcours.ts sont bien vus, et admis.
    const source = readFileSync(path.join(dossierScripts, PARCOURS), "utf8");
    expect(formesInconnues("e2e-autre.ts", source)).toEqual([
      "0e2e0000-0000-4000-8000-0000000000e${",
      "0e2e0000-0000-4000-8000-0000000000e${",
    ]);
  });

  it("contre-épreuve (T128) : une centaine reprise par un autre script est signalée, avec la centaine et les scripts", () => {
    const fictifs: Script[] = [
      { nom: "e2e-a.ts", texte: `id: "0e2e0000-0000-4000-8000-000000004200"` },
      { nom: "e2e-b.ts", texte: `{ id: "0e2e0000-0000-4000-8000-000000004213" }, { id: "0e2e0000-0000-4000-8000-000000004300" }` },
      { nom: "e2e-c.ts", texte: `id: "0e2e0000-0000-4000-8000-000000004301", autre: "0e2e0000-0000-4000-8000-000000004400"` },
    ];
    expect(chevauchements(centainesMedia, fictifs)).toEqual([
      "centaine 42 : e2e-a.ts, e2e-b.ts",
      "centaine 43 : e2e-b.ts, e2e-c.ts",
    ]);
    // Deux centaines dans un seul script, sans partage : admis.
    expect(chevauchements(centainesMedia, fictifs.slice(0, 1).concat({ nom: "e2e-d.ts", texte: fictifs[1]!.texte.replace("4213", "4513") }))).toEqual([]);
    // Sur les vrais scripts : un nouveau script avec deux centaines libres (calculées) est admis.
    const [c1, c2] = centainesLibres(scripts, 2);
    const nouveau = { nom: "e2e-nouveau.ts", texte: `"0e2e0000-0000-4000-8000-00000000${c1}00", "0e2e0000-0000-4000-8000-00000000${c2}11"` };
    expect(formesInconnues(nouveau.nom, nouveau.texte)).toEqual([]);
    expect([...centainesMedia(nouveau.texte)]).toEqual([`centaine ${c1}`, `centaine ${c2}`]);
    expect(chevauchements(centainesMedia, [...scripts, nouveau])).toEqual([]);
    // Une centaine suivie d'un caractère en trop n'est pas comptée (formesInconnues la nomme).
    expect(centainesMedia(`"0e2e0000-0000-4000-8000-000000001200é", "0e2e0000-0000-4000-8000-000000001200.5", "0e2e0000-0000-4000-8000-000000001200 "`).size).toBe(0);
    // Sur les vrais scripts : un média `…1200` ajouté ailleurs que dans e2e-voisins.ts.
    const intrus = { nom: "e2e-intrus.ts", texte: `{ id: "0e2e0000-0000-4000-8000-000000001299" }` };
    expect(chevauchements(centainesMedia, [...scripts, intrus])).toEqual(["centaine 12 : e2e-voisins.ts, e2e-intrus.ts"]);
    // La forme courte n'est pas lue comme une centaine (`…0000000000a1` : centaine 00).
    expect(centainesMedia(`"0e2e0000-0000-4000-8000-0000000000a1", "0e2e0000-0000-4000-8000-000000000091"`).size).toBe(0);
  });

  it("contre-épreuve (T128) : une forme inconnue après le préfixe des médias est signalée en la nommant", () => {
    const signales: string[] = [
      `"0e2e0000-0000-4000-8000-00000000a100"`, // centaine hexadécimale
      `"0e2e0000-0000-4000-8000-0000000012a0"`, // nn hexadécimal
      `"0e2e0000-0000-4000-8000-0000000001234"`, // 13 caractères
      `"0e2e0000-0000-4000-8000-00000000123"`, // 11 caractères
      `"0e2e0000-0000-4000-8000-0000000000A1"`, // majuscules
      `"0E2E0000-0000-4000-8000-0000000000a1"`,
      `"0e2e0000-0000-4000-8000-0000000000g1"`, // pas hexadécimal
      `"0e2e0000-0000-4000-8000-000000001200-bis"`,
      `"0e2e0000-0000-4000-8000-000000001200_2"`,
      `"0e2e0000-0000-4000-8000-" + n`, // construit par calcul
      "`0e2e0000-0000-4000-8000-0000000000e${n}`", // gabarit hors e2e-parcours.ts
      "`0e2e0000-0000-4000-8000-00000000${c}00`",
      "`0e2e0000-0000-4000-8000-${suite}`",
      // Caractère en trop avant le guillemet fermant : l'identifiant doit finir aussitôt.
      `"0e2e0000-0000-4000-8000-000000001300 "`,
      `"0e2e0000-0000-4000-8000-000000001300\t"`,
      `"0e2e0000-0000-4000-8000-000000001300.5"`,
      `"0e2e0000-0000-4000-8000-000000001200é"`,
      `"0e2e0000-0000-4000-8000-0000000000a1$"`,
      `"0e2e0000-0000-4000-8000-0000000000a1é"`,
      `"0e2e0000-0000-4000-8000-000000001200/fichier"`,
      `"0e2e0000-0000-4000-8000-000000001200`, // pas de guillemet fermant (fin du texte)
      `"0e2e0000-0000-4000-8000-000000001200\n"`,
    ];
    for (const texte of signales) {
      const trouves = formesInconnues("e2e-intrus.ts", texte);
      expect(trouves, texte).toHaveLength(1);
      expect(texte.toLowerCase(), texte).toContain(trouves[0]!.toLowerCase());
    }
    // Le caractère qui termine mal l'identifiant fait partie du nom signalé.
    expect(formesInconnues("e2e-intrus.ts", `"0e2e0000-0000-4000-8000-000000001300 "`)).toEqual(["0e2e0000-0000-4000-8000-000000001300 "]);
    expect(formesInconnues("e2e-intrus.ts", `"0e2e0000-0000-4000-8000-000000001300.5"`)).toEqual(["0e2e0000-0000-4000-8000-000000001300.5"]);
    expect(formesInconnues("e2e-intrus.ts", `"0e2e0000-0000-4000-8000-000000001200é"`)).toEqual(["0e2e0000-0000-4000-8000-000000001200é"]);
    expect(formesInconnues("e2e-intrus.ts", `"0e2e0000-0000-4000-8000-0000000000a1$"`)).toEqual(["0e2e0000-0000-4000-8000-0000000000a1$"]);
    // Même dans e2e-parcours.ts, seul `${` est admis après la suite (pas `$` seul ni un blanc).
    expect(formesInconnues(PARCOURS, "`0e2e0000-0000-4000-8000-0000000000e$`")).toHaveLength(1);
    expect(formesInconnues(PARCOURS, `"0e2e0000-0000-4000-8000-0000000000e1 "`)).toHaveLength(1);
    // Dans e2e-parcours.ts, seul le gabarit de forme courte `…0000000000<plage>${` est admis.
    expect(formesInconnues(PARCOURS, "`0e2e0000-0000-4000-8000-0000000000e${2 + i}`")).toEqual([]);
    expect(formesInconnues(PARCOURS, "`0e2e0000-0000-4000-8000-00000000${c}00`")).toHaveLength(1);
    expect(formesInconnues(PARCOURS, "`0e2e0000-0000-4000-8000-000000001${n}`")).toHaveLength(1);
    expect(formesInconnues(PARCOURS, `"0e2e0000-0000-4000-8000-00000000a100"`)).toHaveLength(1);

    const admis: string[] = [
      `"0e2e0000-0000-4000-8000-0000000000a1"`,
      `"0e2e0000-0000-4000-8000-000000000091"`,
      `"0e2e0000-0000-4000-8000-0000000000ff"`,
      `'0e2e0000-0000-4000-8000-000000001000'`,
      "`0e2e0000-0000-4000-8000-000000001213`",
      `"0e2e0000-0000-4000-8000-000000000100"`, // centaine 01
      `"0e2e0000-0000-4000-8000-000000009999"`,
      // Les captures et vignettes ont un autre préfixe (0e2e0e2e) : hors de ce contrôle.
      `"screenshots/0e2e0e2e-0000-4000-8000-00000000c0de.png"`,
    ];
    for (const texte of admis) expect(formesInconnues("e2e-intrus.ts", texte), texte).toEqual([]);
    // Une forme courte d'une plage libre (nouveau script, plage calculée sur les vrais scripts) est admise.
    const [libre] = plagesLibres(scripts, 1);
    const nouveau = { nom: "e2e-nouveau.ts", texte: `"0e2e0000-0000-4000-8000-0000000000${libre}1", "0e2e0000-0000-4000-8000-0000000000${libre}2"` };
    expect(formesInconnues(nouveau.nom, nouveau.texte)).toEqual([]);
    expect(chevauchements((t) => valeurs(t, PLAGE_MEDIA), [...scripts, nouveau])).toEqual([]);
    // Garde-fou : la plage du gabarit de e2e-parcours.ts compte comme prise.
    expect(plagesCourtesPrises(scripts).has("e")).toBe(true);
  });

  it("contre-épreuve (T178) : rien de collé devant le préfixe, pas de concaténation après le guillemet fermant", () => {
    const id = `${PREFIXE_MEDIA}000000001300`;
    // Caractère ou chemin collé devant : nommé avec ce qui le précède, jusqu'au guillemet ouvrant.
    const devant: [texte: string, nomme: string][] = [
      [`"x${id}"`, `x${id}`],
      [`"/api/medias/${id}"`, `/api/medias/${id}`],
      [`'/api/medias/${id}'`, `/api/medias/${id}`],
      [`"thumbnails/${id}"`, `thumbnails/${id}`],
      [`"-${id}"`, `-${id}`],
      [`"$${id}"`, `$${id}`],
      ["`${x}" + id + "`", "${x}" + id],
      [`id: x${id}`, `x${id}`], // sans guillemet, collé à un mot
      [`[${id}"]`, `[${id}`],
      // Blanc devant : refusé, nommé avec le blanc ; début du texte : nommé sans rien devant.
      [`" ${id}"`, ` ${id}`],
      [`${id}"`, id],
      // Le guillemet fermant n'est pas celui qui ouvre : nommé avec les deux.
      [`'${id}"`, `'${id}"`],
      [`"${id}\``, `"${id}\``],
    ];
    for (const [texte, nomme] of devant) expect(formesInconnues("e2e-intrus.ts", texte), texte).toEqual([nomme]);
    // Le gabarit de e2e-parcours.ts : admis seulement juste après un accent grave.
    expect(formesInconnues(PARCOURS, "`" + PREFIXE_MEDIA + "0000000000e${2 + i}`")).toEqual([]);
    expect(formesInconnues(PARCOURS, "`x" + PREFIXE_MEDIA + "0000000000e${2 + i}`")).toEqual(["x" + PREFIXE_MEDIA + "0000000000e${"]);
    expect(formesInconnues(PARCOURS, '"' + PREFIXE_MEDIA + "0000000000e${2 + i}`")).toEqual(['"' + PREFIXE_MEDIA + "0000000000e${"]);
    // Concaténation après le guillemet fermant : nommée jusqu'au `+`.
    const concatenes: [texte: string, nomme: string][] = [
      [`"${id}" + "1"`, `${id}" +`],
      [`"${id}"+"1"`, `${id}"+`],
      [`'${id}'+ n`, `${id}'+`],
      [`\`${id}\` + n`, `${id}\` +`],
      [`"${id}"\n  + "1"`, `${id}"\n  +`],
      [`"${id}" /* suite */ + "1"`, `${id}" /* suite */ +`],
      [`"${id}"/* a */ /* b */+"1"`, `${id}"/* a */ /* b */+`],
      [`"${id}" // suite\n  + "1"`, `${id}" // suite\n  +`],
      [`"${id}" += "1"`, `${id}" +`],
    ];
    for (const [texte, nomme] of concatenes) expect(formesInconnues("e2e-intrus.ts", texte), texte).toEqual([nomme]);
    // Pas une concaténation : virgule, accolade, point-virgule, `+` dans un commentaire ou après une virgule.
    const admis: string[] = [
      `{ id: "${id}" },`,
      `"${id}",\n  "${PREFIXE_MEDIA}000000001301"`,
      `const a = "${id}";\nconst b = 1 + 2;`,
      `"${id}" // un + dans le commentaire\n]`,
      `"${id}" /* un + ici */ ,`,
      `"${id}", +1`,
      `["${id}"]`,
    ];
    for (const texte of admis) expect(formesInconnues("e2e-intrus.ts", texte), texte).toEqual([]);
    // Données actuelles : vues par le test « aucun identifiant … d'une autre forme »
    // ci-dessus (pas redites ici, pour qu'un script fautif ne rougisse qu'un seul test).
  });

  it("e2e-parcours.ts (T128) : les identifiants de médias écrits sont tous des médias, de forme courte", () => {
    // Chaque valeur de ce préfixe dans les lignes écrites (colonnes et contenu
    // JSON) est soit l'identifiant d'un média, soit une référence à un média
    // (clé `mediaId`).
    const trouves: { ou: string; v: string }[] = [];
    const parcourir = (ou: string, v: unknown): void => {
      if (typeof v === "string") {
        if (v.toLowerCase().includes("0e2e0000-")) trouves.push({ ou, v });
      } else if (Array.isArray(v)) {
        v.forEach((x) => parcourir(ou, x));
      } else if (v !== null && typeof v === "object" && !(v instanceof Date)) {
        for (const [cle, x] of Object.entries(v)) parcourir(`${ou}.${cle}`, x);
      }
    };
    for (const [table, lignes] of Object.entries(lignesParcours)) lignes.forEach((l) => parcourir(table, l));
    expect(trouves.length).toBeGreaterThan(0);
    expect(trouves.filter(({ ou }) => ou !== "media.id" && !ou.endsWith(".mediaId"))).toEqual([]);
    expect(trouves.filter(({ v }) => !v.startsWith(PREFIXE_MEDIA) || !FORME_COURTE.test(v.slice(PREFIXE_MEDIA.length)))).toEqual([]);
  });

  it("identifiants Xibo factices : centaines distinctes d'un script à l'autre", () => {
    expect(chevauchements(centaines)).toEqual([]);
    // Aucun ne retombe sur ceux des données de démonstration (écrans Xibo 1 à 4).
    for (const { nom, texte } of scripts) {
      for (const n of valeurs(texte, ID_XIBO)) expect(Number(n), `${nom} : ${n}`).toBeGreaterThanOrEqual(9000);
    }
  });

  it("adresses e-mail, captures d'écran et vignettes : jamais partagées entre deux scripts", () => {
    expect(chevauchements((t) => valeurs(t, EMAIL))).toEqual([]);
    expect(chevauchements((t) => valeurs(t, IMAGE))).toEqual([]);
  });

  it("e2e-parcours.ts (T49) : les valeurs construites restent dans les plages réservées, sans doublon", () => {
    const lignes = Object.values(lignesParcours).flat();
    const xibo = lignes.flatMap((l) =>
      Object.entries(l).filter(([cle, v]) => /^xibo[A-Za-z]*Id$/.test(cle) && v !== null).map(([, v]) => Number(v)),
    );
    // 5 clients : 5 identifiants d'écran et 1 de média chacun, plus 2 diffusions express.
    expect(xibo).toHaveLength(32);
    expect(new Set(xibo).size).toBe(xibo.length);
    expect(xibo.filter((n) => !(n >= 80100 && n <= 80599))).toEqual([]);

    expect(lignesParcours.media!.map((m) => m.id).sort()).toEqual(
      [1, 2, 3, 4, 5].map((n) => `0e2e0000-0000-4000-8000-0000000000e${n}`),
    );
    expect(lignesParcours.users!.map((u) => u.email).sort()).toEqual([
      "gerant@laverriere.example.com",
      "manager@laverriere.example.com",
      "nino.ordinateur@cheznino.example.com",
      "nino.telephone@cheznino.example.com",
      "parcours-admin@example.com",
    ]);
  });

  it("aucun autre script ne construit un identifiant Xibo (T49) : sinon, l'exécuter comme e2e-parcours.ts", () => {
    for (const { nom, texte } of scripts.filter((s) => s.nom !== PARCOURS)) {
      expect(construits(texte), nom).toEqual([]);
    }
  });

  it("contre-épreuve (T116) : un calcul qui commence par un chiffre est signalé, un nombre seul ne l'est pas", () => {
    const signales: string[] = [
      "xiboLayoutId: 79000 + 1102,",
      "{ xiboLayoutId: 79000 + 1102 }",
      "xiboWidgetId: 9301 + position })),",
      "xiboEventId: 80207 + i * 100,",
      "xiboLayoutId: 79000\n      + 1102,",
      "xiboLayoutId: 79000 ?? 1,",
      "xiboLayoutId: 79000;",
      "xiboLayoutId: c.xibo + 4,",
      "xiboEventId: nullish,",
      "xiboEventId: b.xiboEventIdBis,",
    ];
    for (const texte of signales) expect(construits(texte), texte).toHaveLength(1);
    const admis: string[] = [
      "xiboLayoutId: 79000,",
      "xiboLayoutId: 79000",
      "{ xiboLayoutId: 79000 }",
      "{ xiboLayoutId: 79000}",
      "[{ xiboLayoutId: 79000 }]",
      "xiboLayoutId:79000]",
      "xiboLayoutId: 79000\n    },",
      "xiboEventId: null,",
      "xiboEventId: null }",
      "xiboEventId: b.xiboEventId,",
      "xiboEventId: b.xiboEventId }",
    ];
    for (const texte of admis) expect(construits(texte), texte).toEqual([]);
  });

  /** T165 : chaque cas refusé l'est une seule fois, chaque cas admis ne l'est pas, et un nombre admis est lu pour les centaines. */
  function verifier(signales: string[], admis: [texte: string, nombre?: string][]) {
    for (const texte of signales) expect(construits(texte), JSON.stringify(texte)).toHaveLength(1);
    for (const [texte, nombre] of admis) {
      expect(construits(texte), JSON.stringify(texte)).toEqual([]);
      if (nombre !== undefined) expect([...valeurs(texte, ID_XIBO)], JSON.stringify(texte)).toEqual([nombre]);
    }
  }

  it("contre-épreuve (T165) : un commentaire entre la clé et les deux-points ne cache pas un calcul", () => {
    verifier(
      [
        "xiboLayoutId /* x */ : 1 + 2",
        "xiboLayoutId // x\n : 1 + 2",
        "xiboLayoutId /** doc */: c.xibo + 4,",
        '"xiboLayoutId" /* x */ : 1 + 2,',
        "xiboLayoutId /* a */ /* b */\n  // c\n  : 1 + 2,",
        "xiboLayoutId // x\r\n : 1 + 2,",
      ],
      [
        ["xiboLayoutId /* x */ : 79000,", "79000"],
        ["xiboLayoutId // x\n : 79000,", "79000"],
        ['{ "xiboLayoutId" /** doc */: 79000 }', "79000"],
        ["xiboEventId /* recopie */ : b.xiboEventId,"],
        // Un commentaire qui se ferme avant la clé suivante ne la relie pas à un autre signe.
        ["xiboLayoutId /* a */, x /* b */ : 1 + 2"],
      ],
    );
  });

  it("contre-épreuve (T165) : une propriété abrégée est signalée, une clé avec sa valeur seule ne l'est pas", () => {
    verifier(
      [
        "{ xiboLayoutId }",
        "{ a, xiboLayoutId }",
        "{ xiboLayoutId, a }",
        "{a,xiboLayoutId,b}",
        "{\n  a,\n  xiboLayoutId,\n}",
        "{ a, /* x */ xiboLayoutId }",
        "{ // x\n  xiboLayoutId }",
        "{ a, XiboLayoutId }",
      ],
      [
        ["{ xiboLayoutId: 79000 }", "79000"],
        ["{ a, xiboLayoutId: 79000 }", "79000"],
        ["{ xiboLayoutId: 79000, a }", "79000"],
        ["{ a, xiboEventId: b.xiboEventId }"],
        // Une recopie `b.xiboEventId` n'est pas une propriété abrégée.
        ["[a, b.xiboEventId]"],
        ["{ a, b: b.xiboEventId }"],
      ],
    );
  });

  it("contre-épreuve (T165) : une affectation est contrôlée comme `:`, une comparaison n'est pas une affectation", () => {
    verifier(
      [
        "row.xiboLayoutId = 1 + 2",
        "row.xiboLayoutId = 1 + 2;",
        'row["xiboLayoutId"] = 1 + 2;',
        "row['xiboLayoutId'] = c.xibo + 4;",
        "row.xiboLayoutId=1+2;",
        "row.xiboLayoutId = 79000\n  + 1;",
        "row.xiboLayoutId /* x */ = 1 + 2;",
        "row.xiboEventId = b.xiboEventId + 1;",
        "row.xiboEventId = nullish;",
        "xiboLayoutId = position;",
        // Affectations composées : toujours un calcul.
        "row.xiboLayoutId += 1;",
        "row.xiboLayoutId -= 1;",
        "row.xiboLayoutId *= 2;",
        "row.xiboLayoutId /= 2;",
        "row.xiboLayoutId **= 2;",
        "row.xiboLayoutId <<= 1;",
        "row.xiboLayoutId >>= 1;",
        "row.xiboLayoutId >>>= 1;",
        "row.xiboLayoutId ??= 79000;",
        "row.xiboLayoutId ||= 79000;",
        "row.xiboLayoutId &&= 79000;",
        "row.xiboLayoutId |= 1;",
        // Valeur par défaut d'une déstructuration : affectation aussi.
        "{ xiboLayoutId = c.xibo }",
      ],
      [
        ["row.xiboLayoutId = 79000;", "79000"],
        ["row.xiboLayoutId = 79000", "79000"],
        ["row.xiboLayoutId=79000;", "79000"],
        ['row["xiboLayoutId"] = 79000;', "79000"],
        ["row.xiboLayoutId = 79000\n", "79000"],
        ["row.xiboEventId = null;"],
        ["row.xiboEventId = b.xiboEventId;"],
        ["{ xiboLayoutId = 79000 }", "79000"],
        // Comparaisons et flèches : pas des affectations, pas de nombre lu.
        ["if (row.xiboLayoutId === 1 + 2) {}"],
        ["if (row.xiboLayoutId == c.xibo + 4) {}"],
        ["if (row.xiboLayoutId !== 1 + 2) {}"],
        ["if (row.xiboLayoutId != 1 + 2) {}"],
        ["if (row.xiboLayoutId <= 1 + 2) {}"],
        ["if (row.xiboLayoutId >= 1 + 2) {}"],
        ["if (row.xiboLayoutId < 1 + 2 || row.xiboLayoutId > 3) {}"],
        ['if (row["xiboLayoutId"]===c.xibo) {}'],
        ["const f = xiboLayoutId => xiboLayoutId + 1;"],
        ["const f = (xiboLayoutId) => xiboLayoutId + 1;"],
      ],
    );
    for (const comparaison of ["===", "==", "!==", "!=", "<=", ">="]) {
      expect([...valeurs(`row.xiboLayoutId ${comparaison} 79000`, ID_XIBO)], comparaison).toEqual([]);
    }
  });

  it("contre-épreuve (T165) : la clé est reconnue quelle que soit sa casse", () => {
    verifier(
      [
        "xiboLayoutID: 1 + 2,",
        "XiboLayoutId: 1 + 2,",
        "XIBOLAYOUTID: 1 + 2,",
        "xibolayoutid: c.xibo + 4,",
        '"XiboLayoutId": 1 + 2,',
        "row.XIBOLAYOUTID = 1 + 2;",
        "{ a, xiboLayoutID }",
      ],
      [
        ["xiboLayoutID: 79000,", "79000"],
        ["XiboLayoutId: 79000,", "79000"],
        ["XIBOLAYOUTID: 79000 }", "79000"],
        ["row.XiboLayoutId = 79000;", "79000"],
        // La valeur, elle, garde sa casse : `NULL` n'est pas `null` (c'est une variable).
        ["xiboEventId: null,"],
      ],
    );
    expect(construits("xiboEventId: NULL,")).toHaveLength(1);
    expect(construits("xiboEventId: b.XiboEventId,")).toHaveLength(1);
  });

  it("limites écrites (T165) : faux positifs prudents gardés, clé par gabarit non vue", () => {
    // Faux positifs prudents : signalés alors que ce ne sont pas des identifiants construits.
    for (const texte of ["xiboLayoutId: number;", "const { xiboLayoutId } = row;", "f(a, xiboLayoutId, b);"]) {
      expect(construits(texte), texte).toHaveLength(1);
    }
    // Limite d'une lecture du texte : une clé construite par gabarit n'est pas vue.
    expect(construits("{ [`xibo${x}Id`]: 1 + 2 }")).toEqual([]);
  });

  it("contre-épreuve (T49) : une valeur construite par e2e-parcours.ts et reprise ailleurs est signalée", () => {
    // Aucune de ces valeurs n'est écrite en toutes lettres dans le script.
    const source = readFileSync(path.join(dossierScripts, PARCOURS), "utf8");
    const cas: [valeur: string, texte: string, extraire: (t: string) => Set<string>, signale: string][] = [
      ["e2e-job-vieux-four-telephone-arret", `id: "e2e-job-vieux-four-telephone-arret"`, (t) => valeurs(t, ID_BASE), "e2e-job-vieux-four-telephone-arret"],
      ["0000000000e5", `id: "0e2e0000-0000-4000-8000-0000000000e5"`, (t) => valeurs(t, ID_BASE), "0e2e0000-0000-4000-8000-0000000000e5"],
      ["80502", "xiboDisplayGroupId: 80502", (t) => valeurs(t, ID_XIBO), "80502"],
      ["80307", "xiboEventId: 80342", centaines, "803"],
      ["nino.telephone@cheznino.example.com", `email: "nino.telephone@cheznino.example.com"`, (t) => valeurs(t, EMAIL), "nino.telephone@cheznino.example.com"],
    ];
    for (const [valeur, texte, extraire, signale] of cas) {
      expect(source, valeur).not.toContain(valeur);
      const intrus = { nom: "e2e-intrus.ts", texte };
      expect(chevauchements(extraire, [...scripts, intrus])).toEqual([`${signale} : ${PARCOURS}, e2e-intrus.ts`]);
    }
  });
});
