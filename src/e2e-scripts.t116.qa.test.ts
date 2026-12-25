// QA T116 : cas limites des deux reprises de T49.
// 1. Le contrôle « aucun autre script ne construit un identifiant Xibo »
//    (src/e2e-scripts.t14q.qa.test.ts, expression `CONSTRUIT`) : l'expression
//    est relue dans le fichier de test lui-même (pas de copie qui pourrait
//    diverger), puis essayée sur des formes d'écriture piégées et sur les
//    vrais scripts, altérés un identifiant à la fois.
// 2. `remplirParcours(tx, hash, now)` (scripts/e2e-parcours.ts) à des instants
//    piégés (minuit à Paris, changements d'heure, 29 février), et sous une
//    horloge truquée : aucune lecture d'horloge ne doit changer les lignes.
// 3. Les numéros de widget des scripts téléphone, écrits en clair par T116,
//    sont ceux que calculait `develop` (9301 + position, 9801 + position…).
// Aucun réseau, base PGlite en mémoire.
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { getTableName, is } from "drizzle-orm";
import { PgTable } from "drizzle-orm/pg-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as schema from "@/server/db/schema";
import { createDatabase } from "@/server/db/unsafe-system";
import { remplirParcours } from "../scripts/e2e-parcours";

const racine = process.cwd();
const dossierScripts = path.join(racine, "scripts");
const PARCOURS = "e2e-parcours.ts";
const AIDES = new Set(["e2e-png.ts"]);

// ---------------------------------------------------------------------------
// 1. Le contrôle des identifiants construits
// ---------------------------------------------------------------------------

/** L'expression `CONSTRUIT` telle qu'écrite dans le test T14q. */
function lireControle(): RegExp {
  const source = readFileSync(path.join(racine, "src/e2e-scripts.t14q.qa.test.ts"), "utf8");
  const m = /^const CONSTRUIT = \/(.+)\/([a-z]*);$/m.exec(source);
  if (!m) throw new Error("expression CONSTRUIT introuvable dans src/e2e-scripts.t14q.qa.test.ts");
  return new RegExp(m[1]!, m[2]!.includes("g") ? m[2] : `${m[2]}g`);
}
const CONSTRUIT = lireControle();
const construits = (texte: string) => [...texte.matchAll(CONSTRUIT)].map((m) => m[0]);

const autresScripts = readdirSync(dossierScripts)
  .filter((nom) => /^e2e-.*\.ts$/.test(nom) && !AIDES.has(nom) && nom !== PARCOURS)
  .sort()
  .map((nom) => ({ nom, texte: readFileSync(path.join(dossierScripts, nom), "utf8") }));

describe("contrôle des identifiants Xibo construits (T116) : formes piégées", () => {
  it("un calcul est signalé quelle que soit sa mise en forme", () => {
    const signales: string[] = [
      // Retours à la ligne et commentaires entre le nombre et le calcul.
      "xiboLayoutId:\n  79000\n  + 1102,",
      "xiboLayoutId: 79000\r\n  + 1102,",
      "xiboLayoutId: 79000 /* base */ + 1102,",
      "xiboLayoutId: 79000 // base\n  + 1102,",
      "xiboLayoutId: /* base */ 79000 + 1102,",
      // Autres écritures d'un nombre : ce ne sont pas des nombres seuls en chiffres.
      "xiboLayoutId: 0x1F,",
      "xiboLayoutId: 1e3,",
      "xiboLayoutId: -1,",
      "xiboLayoutId: +1,",
      "xiboLayoutId: 7_9000,",
      "xiboLayoutId: 79000.5,",
      "xiboLayoutId: 79000n,",
      // Parenthèses, gabarits, opérateurs.
      "xiboLayoutId: (79000 + 1102),",
      "xiboLayoutId: (79000),",
      "xiboLayoutId: `${79000 + 1102}`,",
      "xiboLayoutId: Number(`79${position}`),",
      "xiboWidgetId: 9301+position,",
      "xiboWidgetId: 9301 * 2 }",
      "xiboWidgetId: 9301 - 1]",
      "xiboWidgetId: 9301 || position,",
      "xiboWidgetId: cond ? 9301 : 9302,",
      // Clé sans lettre entre « xibo » et « Id ».
      "xiboId: 79000 + 1,",
      // Espaces insécables autour du calcul.
      "xiboLayoutId:\u00a079000 + 1102,",
      "xiboLayoutId: 79000\u00a0+\u00a01102,",
      // Calcul sur la ligne d'un objet dont le premier identifiant est un nombre seul.
      "{ xiboLayoutId: 79000, xiboEventId: 79000 + 1 }",
    ];
    for (const texte of signales) expect(construits(texte), JSON.stringify(texte)).toHaveLength(1);
  });

  it("`null` et `b.xiboEventId` ne sont admis que seuls, pas au début d'un calcul", () => {
    const signales: string[] = [
      "xiboEventId: b.xiboEventId + 1,",
      "xiboEventId: b.xiboEventId * 100 }",
      "xiboEventId: b.xiboEventId ?? 79000,",
      "xiboEventId: b.xiboEventId.valueOf(),",
      "xiboEventId: null ?? 79000 + 1,",
      "xiboEventId: null || 79000,",
    ];
    const admis = signales.filter((texte) => construits(texte).length !== 1);
    expect(admis).toEqual([]);
  });

  it("une clé entre guillemets, entre crochets ou suivie d'un blanc avant les deux-points est contrôlée aussi", () => {
    const signales: string[] = [
      '"xiboLayoutId": 79000 + 1102,',
      "'xiboLayoutId': 79000 + 1102,",
      '["xiboLayoutId"]: 79000 + 1102,',
      "xiboLayoutId : 79000 + 1102,",
    ];
    const admis = signales.filter((texte) => construits(texte).length !== 1);
    expect(admis).toEqual([]);
  });

  it("un nombre seul, `null` ou `b.xiboEventId` restent admis, quels que soient les blancs autour", () => {
    const admis: string[] = [
      "xiboLayoutId: 0,",
      "xiboLayoutId: 79000\t,",
      "xiboLayoutId: 79000\r\n    },",
      "xiboLayoutId:\n      79000,",
      "xiboLayoutId:\u00a079000,",
      "xiboLayoutId: 79000\u00a0}",
      "xiboLayoutId: 79000\n",
      "{ xiboLayoutId: 79000, xiboEventId: 79001 }",
      "[{ xiboWidgetId: 9301 }, { xiboWidgetId: 9302 }]",
      "xiboEventId: null\n  }",
      "xiboEventId: b.xiboEventId\n  }",
      // Autres noms (pas des identifiants Xibo) : hors contrôle.
      "xiboUrl: base + 1,",
      "screenId: 79000 + 1,",
    ];
    for (const texte of admis) expect(construits(texte), JSON.stringify(texte)).toEqual([]);
  });
});

describe("contrôle des identifiants Xibo construits (T116, tour 2) : autres formes de clé et de valeur", () => {
  it("une clé entre crochets reste contrôlée avec des blancs ou des retours à la ligne dans les crochets", () => {
    const signales: string[] = [
      '[ "xiboLayoutId" ]: 79000 + 1102,',
      '["xiboLayoutId" ]: 79000 + 1102,',
      "[ 'xiboLayoutId' ]: 79000 + 1102,",
      '[\n  "xiboLayoutId"\n]: 79000 + 1102,',
      // Gabarit sans substitution : une simple chaîne entre accents graves.
      "[`xiboLayoutId`]: 79000 + 1102,",
    ];
    const admis = signales.filter((texte) => construits(texte).length !== 1);
    expect(admis).toEqual([]);
  });

  it("formes déjà signalées : retour à la ligne avant les deux-points, objet sans blancs, accès voisins de `b.xiboEventId`", () => {
    const signales: string[] = [
      "xiboLayoutId\n  : 79000 + 1102,",
      "[ \"xiboLayoutId\"]: 79000 + 1102,",
      "{xiboLayoutId:79000,xiboEventId:79000+1}",
      "xiboLayoutId: 79000\n\n  + 1,",
      "xiboEventId: b?.xiboEventId,",
      "xiboEventId: b['xiboEventId'],",
      "xiboEventId: a.b.xiboEventId + 1,",
      "xiboEventId: nullish,",
      "xiboEventId: b.xiboEventIdBis,",
      "xiboLayoutId: 79000 as number,",
    ];
    for (const texte of signales) expect(construits(texte), JSON.stringify(texte)).toHaveLength(1);
  });

  it("valeurs seules toujours admises : sans blanc, zéros en tête, fin de texte, fermeture collée", () => {
    const admis: string[] = [
      "xiboLayoutId:79000",
      "{xiboLayoutId:79000,xiboEventId:79001}",
      "xiboLayoutId: 007,",
      "xiboLayoutId: 79000 ,\n",
      "xiboLayoutId: null",
      "[{ xiboEventId: b.xiboEventId }]",
      "xiboEventId: b.xiboEventId]",
      // Propriété optionnelle d'un type : pas une valeur, hors contrôle.
      "xiboLayoutId?: number",
    ];
    for (const texte of admis) expect(construits(texte), JSON.stringify(texte)).toEqual([]);
  });
});

describe("contrôle des identifiants Xibo construits (T116) : sur les vrais scripts", () => {
  const CLE = /xibo[A-Za-z]*Id:\s*/g;
  /** Chaque identifiant Xibo d'un script : position de la valeur et valeur (mot qui suit). */
  const occurrences = (texte: string) =>
    [...texte.matchAll(CLE)].map((m) => {
      const debut = m.index + m[0].length;
      const valeur = /^[^\s,}\]]+/.exec(texte.slice(debut))?.[0] ?? "";
      return { debut, valeur };
    });

  it("aucun faux positif : les identifiants des scripts existants sont tous lus, et tous admis", () => {
    let vus = 0;
    for (const { nom, texte } of autresScripts) {
      for (const { valeur } of occurrences(texte)) {
        vus += 1;
        expect(/^(?:\d+|null|b\.xiboEventId)$/.test(valeur), `${nom} : ${valeur}`).toBe(true);
      }
      expect(construits(texte), nom).toEqual([]);
    }
    // Le contrôle porte sur de vraies valeurs (une expression qui ne trouverait rien serait verte sans rien vérifier).
    expect(vus).toBeGreaterThan(100);
  });

  it("chaque identifiant en chiffres d'un vrai script, changé en calcul, est signalé seul", () => {
    let essais = 0;
    for (const { nom, texte } of autresScripts) {
      for (const { debut, valeur } of occurrences(texte)) {
        if (!/^\d+$/.test(valeur)) continue;
        const fin = debut + valeur.length;
        for (const calcul of [" + 1", " + position", "\n        + 1", " * 100"]) {
          const altere = texte.slice(0, fin) + calcul + texte.slice(fin);
          expect(construits(altere), `${nom} : ${valeur}${calcul}`).toEqual([expect.stringContaining(valeur)]);
          essais += 1;
        }
      }
    }
    expect(essais).toBeGreaterThan(400);
  });

  it("la recopie `b.xiboEventId` du vrai script, changée en calcul, est signalée", () => {
    const qa = autresScripts.find((s) => s.nom === "e2e-qa-telephone.ts")!;
    expect(qa.texte).toContain("xiboEventId: b.xiboEventId,");
    const altere = qa.texte.replace("xiboEventId: b.xiboEventId,", "xiboEventId: b.xiboEventId + 1,");
    expect(construits(altere)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// 2. remplirParcours à des instants piégés
// ---------------------------------------------------------------------------

type Lignes = Record<string, Record<string, unknown>[]>;

async function remplir(now?: Date): Promise<Lignes> {
  const handle = createDatabase("pglite:memory");
  const lignes: Lignes = {};
  try {
    await handle.migrate();
    await handle.db.transaction((tx) => remplirParcours(tx, "empreinte-factice", now));
    for (const table of Object.values(schema)) {
      if (!is(table, PgTable)) continue;
      const rows = await handle.db.select().from(table);
      if (rows.length > 0) lignes[getTableName(table)] = rows;
    }
  } finally {
    await handle.close();
  }
  return lignes;
}

/** Identifiant tiré au hasard par la base ou l'authentification (les identifiants des scripts commencent par `0e2e`). */
const UUID_HASARD = /^(?!0e2e)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Lignes sans les colonnes de suivi que la base remplit seule (`created_at`
 * hors tâches, `updated_at`) ni les identifiants tirés au hasard, triées.
 */
function sansSuivi(lignes: Lignes): Lignes {
  return Object.fromEntries(
    Object.entries(lignes).map(([table, rows]) => [
      table,
      rows
        .map((row) =>
          Object.fromEntries(
            Object.entries(row)
              .filter(([k]) => k !== "updatedAt" && (k !== "createdAt" || table === "jobs"))
              .map(([k, v]) => [k, typeof v === "string" && UUID_HASARD.test(v) ? "(hasard)" : v]),
          ),
        )
        .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
    ]),
  );
}

/** Toutes les dates (instants) écrites, colonnes et contenu JSON compris. */
function instantsEcrits(lignes: Lignes): { chemin: string; t: number }[] {
  const trouves: { chemin: string; t: number }[] = [];
  const parcourir = (chemin: string, v: unknown) => {
    if (v instanceof Date) trouves.push({ chemin, t: v.getTime() });
    else if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(v)) trouves.push({ chemin, t: Date.parse(v) });
    else if (Array.isArray(v)) v.forEach((x, i) => parcourir(`${chemin}[${i}]`, x));
    else if (v !== null && typeof v === "object") for (const [k, x] of Object.entries(v)) parcourir(`${chemin}.${k}`, x);
  };
  for (const [table, rows] of Object.entries(sansSuivi(lignes))) {
    for (const row of rows) parcourir(`${table}.${String(row.id)}`, row);
  }
  return trouves;
}

const MINUTE = 60_000;
const HEURE = 60 * MINUTE;
const JOUR = 24 * HEURE;

function verifier(lignes: Lignes, now: Date, debutCampagnes: string) {
  const t = now.getTime();
  const vus = (lignes.screens ?? []).map((s) => (s.lastSeenAt as Date).getTime());
  expect(vus).toHaveLength(5);
  expect(new Set(vus)).toEqual(new Set([t]));
  const preparations = (lignes.jobs ?? []).filter((j) => String(j.id).endsWith("-preparation"));
  expect(preparations).toHaveLength(5);
  for (const j of preparations) {
    expect((j.createdAt as Date).getTime(), String(j.id)).toBe(t - JOUR);
    expect((j.finishedAt as Date).getTime(), String(j.id)).toBe(t - JOUR);
  }
  const debuts = (lignes.campaigns ?? []).map((c) => c.startDate);
  expect(debuts).toHaveLength(4);
  expect(new Set(debuts)).toEqual(new Set([debutCampagnes]));
  for (const e of lignes.express_broadcasts ?? []) {
    expect((e.startsAt as Date).getTime()).toBe(t - 10 * MINUTE);
    expect((e.endsAt as Date).getTime()).toBe(t + 12 * HEURE);
  }
  for (const { chemin, t: v } of instantsEcrits(lignes)) expect(Math.abs(v - t), chemin).toBeLessThanOrEqual(JOUR);
}

afterEach(() => {
  vi.useRealTimers();
});

describe("remplirParcours (T116) : instants piégés, jour de Paris attendu écrit en dur", () => {
  // [instant UTC, heure à Paris, premier jour des campagnes (10 jours avant le jour de Paris)]
  const cas: [string, string, string][] = [
    ["2025-06-14T21:59:59.999Z", "14 juin 23:59:59 (été)", "2025-06-04"],
    ["2025-06-14T22:00:00.000Z", "15 juin minuit (été)", "2025-06-05"],
    ["2025-01-01T22:59:59.999Z", "1er janvier 23:59:59 (hiver)", "2024-12-22"],
    ["2025-01-01T23:00:00.000Z", "2 janvier minuit (hiver)", "2024-12-23"],
    ["2024-12-31T23:00:00.000Z", "1er janvier 2025 minuit", "2024-12-22"],
    ["2025-03-30T00:59:59.999Z", "30 mars 01:59:59, juste avant le passage à l'heure d'été", "2025-03-20"],
    ["2025-03-30T01:00:00.000Z", "30 mars 03:00, juste après le passage à l'heure d'été", "2025-03-20"],
    ["2025-03-30T21:59:59.999Z", "30 mars 23:59:59 (jour de 23 h)", "2025-03-20"],
    ["2025-03-30T22:00:00.000Z", "31 mars minuit (été)", "2025-03-21"],
    ["2025-10-26T00:30:00.000Z", "26 octobre 02:30, première fois (été)", "2025-10-16"],
    ["2025-10-26T01:30:00.000Z", "26 octobre 02:30, seconde fois (hiver)", "2025-10-16"],
    ["2025-10-26T22:59:59.999Z", "26 octobre 23:59:59 (jour de 25 h)", "2025-10-16"],
    ["2025-10-26T23:00:00.000Z", "27 octobre minuit (hiver)", "2025-10-17"],
    ["2024-02-29T12:00:00.000Z", "29 février 13:00", "2024-02-19"],
    ["2024-03-10T11:00:00.000Z", "10 mars 2024 : 10 jours avant = 29 février", "2024-02-29"],
    ["2024-03-01T00:30:00.000Z", "1er mars 2024 01:30 (encore le 1er mars à Paris)", "2024-02-20"],
    ["2024-02-29T23:30:00.000Z", "1er mars 2024 00:30 (encore le 29 février en UTC)", "2024-02-20"],
  ];
  for (const [instant, libelle, debut] of cas) {
    it(`${libelle} : campagnes depuis le ${debut}, toutes les dates calées sur cet instant`, async () => {
      const now = new Date(instant);
      verifier(await remplir(now), now, debut);
    });
  }
});

describe("remplirParcours (T116) : aucune lecture d'horloge", () => {
  it("avec `now` donné, l'heure de la machine ne change aucune ligne écrite", async () => {
    const now = new Date("2025-10-26T01:30:00.000Z");
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2031-07-14T10:00:00.000Z") });
    const a = sansSuivi(await remplir(now));
    vi.setSystemTime(new Date("2019-02-03T04:05:06.000Z"));
    const b = sansSuivi(await remplir(now));
    vi.useRealTimers();
    const c = sansSuivi(await remplir(now));
    expect(b).toEqual(a);
    expect(c).toEqual(a);
    verifier(a, now, "2025-10-16");
  });

  it("sans `now`, les lignes sont celles d'un `now` égal à l'heure de la machine", async () => {
    const machine = new Date("2024-02-29T23:30:00.000Z");
    vi.useFakeTimers({ toFake: ["Date"], now: machine });
    const sans = sansSuivi(await remplir());
    const avec = sansSuivi(await remplir(new Date(machine)));
    vi.useRealTimers();
    expect(sans).toEqual(avec);
    verifier(sans, machine, "2024-02-20");
  });
});

// ---------------------------------------------------------------------------
// 3. Numéros de widget des scripts téléphone : mêmes valeurs que `develop`
// ---------------------------------------------------------------------------

describe("scripts téléphone (T116) : numéros de widget en clair, mêmes valeurs qu'avant", () => {
  // Valeurs de `develop` avant T116 : `9301 + position`, `9801 + position`, `9811 + position`, et 9303 écrit en clair.
  const attendus: [string, Record<string, number>][] = [
    ["e2e-telephone.ts", { "e2e-item-petit-zinc-1": 9301, "e2e-item-petit-zinc-2": 9302, "e2e-item-petit-zinc-3": 9303 }],
    [
      "e2e-qa-telephone.ts",
      { "e2e-item-qa-longs-1": 9801, "e2e-item-qa-longs-2": 9802, "e2e-item-qa-longs-3": 9803, "e2e-item-qa-longs-4": 9811 },
    ],
  ];
  for (const [nom, valeurs] of attendus) {
    it(`${nom} : chaque élément garde son numéro, et l'insertion ne le recalcule plus`, () => {
      const texte = readFileSync(path.join(dossierScripts, nom), "utf8");
      const lus = Object.fromEntries(
        [...texte.matchAll(/\{\s*id: "(e2e-item-[a-z0-9-]+)",[^{}]*?xiboWidgetId: (\d+)\s*\}/g)].map((m) => [m[1]!, Number(m[2])]),
      );
      expect(lus).toEqual(valeurs);
      // Tous les éléments écrits par le script ont leur numéro (aucun élément sans widget).
      const ids = new Set([...texte.matchAll(/id: "(e2e-item-[a-z0-9-]+)"/g)].map((m) => m[1]!));
      expect([...ids].sort()).toEqual(Object.keys(valeurs).sort());
      // L'insertion reprend les éléments tels quels (`...i`), sans écraser leur numéro.
      expect(texte).not.toMatch(/xiboWidgetId:\s*[^\s\d]/);
      expect(texte).not.toMatch(/\+\s*position/);
    });
  }
});
