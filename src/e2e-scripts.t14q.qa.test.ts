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
const ID_XIBO = /xibo[A-Za-z]*Id:\s*(\d+)/g;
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
 * `[ "xiboLayoutId" ]:`, `` [`xiboLayoutId`]: ``). Limites d'une lecture du
 * texte : un commentaire entre la clé et les deux-points, une propriété
 * abrégée (`{ xiboLayoutId }`), une clé construite par gabarit ou une
 * affectation (`o.xiboLayoutId = …`) ne sont pas vus.
 */
const CONSTRUIT = /xibo[A-Za-z]*Id[\s"'`\]]*:\s*(?!(?:\d+|null|b\.xiboEventId)\s*(?:[,}\]]|$))\S+/g;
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
