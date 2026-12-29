// T116 : `remplirParcours(tx, hash, now)` (scripts/e2e-parcours.ts) cale TOUTES
// les dates qu'il écrit sur `now`, y compris celles posées par ses aides
// (écran vu, préparation d'hier, début des campagnes). Le script est exécuté
// sur une base PGlite en mémoire, comme dans src/e2e-scripts.t14q.qa.test.ts,
// et chaque date trouvée dans les lignes écrites (colonnes et contenu JSON)
// est comparée à `now`. Seules exceptions : `created_at` et `updated_at`
// laissés vides par le script, que la base remplit seule avec son heure : dans
// le cas « 400 jours avant », elles sont vérifiées proches de l'heure réelle
// (T165), pour prouver qu'elles ne viennent pas d'un `now` oublié.
import { getTableColumns, getTableName, is } from "drizzle-orm";
import { PgTable } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import * as schema from "@/server/db/schema";
import { createDatabase } from "@/server/db/unsafe-system";
import { remplirParcours } from "../scripts/e2e-parcours";

const MINUTE = 60_000;
const HEURE = 60 * MINUTE;
const JOUR = 24 * HEURE;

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

/** Date trouvée dans une ligne : chemin (« table.id.colonne[.clé JSON] ») et valeur. */
interface DateTrouvee {
  chemin: string;
  instant?: Date;
  jour?: string;
}

const JOUR_SEUL = /^\d{4}-\d{2}-\d{2}$/;
const INSTANT_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;

/** Colonnes de suivi remplies par la base quand le script ne les donne pas. */
function remplieParLaBase(table: string, colonne: string): boolean {
  if (colonne === "updatedAt") return true;
  // Les tâches reçoivent une date de création explicite (préparation, arrêt).
  return colonne === "createdAt" && table !== "jobs";
}

/** T165 : valeurs (non vides) des colonnes que `remplieParLaBase` exclut, avec leur table. */
function datesRempliesParLaBase(lignes: Lignes): { table: string; chemin: string; valeur: unknown }[] {
  return Object.entries(lignes).flatMap(([table, rows]) =>
    rows.flatMap((row, n) =>
      Object.entries(row)
        .filter(([colonne, v]) => remplieParLaBase(table, colonne) && v !== null)
        .map(([colonne, valeur]) => ({ table, chemin: `${table}.${typeof row.id === "string" ? row.id : n}.${colonne}`, valeur })),
    ),
  );
}

/** T165 : tables écrites par le script qui ont au moins une colonne exclue par `remplieParLaBase` (d'après le schéma). */
function tablesAvecColonnesDeLaBase(lignes: Lignes): string[] {
  const tables: string[] = [];
  for (const table of Object.values(schema)) {
    if (!is(table, PgTable)) continue;
    const nom = getTableName(table);
    if (nom in lignes && Object.keys(getTableColumns(table)).some((c) => remplieParLaBase(nom, c))) tables.push(nom);
  }
  return tables;
}

function datesEcrites(lignes: Lignes): DateTrouvee[] {
  const trouvees: DateTrouvee[] = [];
  const parcourir = (chemin: string, v: unknown) => {
    if (v instanceof Date) trouvees.push({ chemin, instant: v });
    else if (typeof v === "string" && JOUR_SEUL.test(v)) trouvees.push({ chemin, jour: v });
    else if (typeof v === "string" && INSTANT_ISO.test(v)) trouvees.push({ chemin, instant: new Date(v) });
    else if (Array.isArray(v)) v.forEach((x, i) => parcourir(`${chemin}[${i}]`, x));
    else if (v !== null && typeof v === "object") for (const [k, x] of Object.entries(v)) parcourir(`${chemin}.${k}`, x);
  };
  for (const [table, rows] of Object.entries(lignes)) {
    for (const [n, row] of rows.entries()) {
      const nom = `${table}.${typeof row.id === "string" ? row.id : n}`;
      for (const [colonne, v] of Object.entries(row)) {
        if (remplieParLaBase(table, colonne)) continue;
        parcourir(`${nom}.${colonne}`, v);
      }
    }
  }
  return trouvees;
}

const parValeur = (trouvees: DateTrouvee[], fin: string) => trouvees.filter((d) => d.chemin.endsWith(fin));
const instants = (trouvees: DateTrouvee[], fin: string) => parValeur(trouvees, fin).map((d) => d.instant?.toISOString());
const jours = (trouvees: DateTrouvee[], fin: string) => parValeur(trouvees, fin).map((d) => d.jour);
const iso = (t: number) => new Date(t).toISOString();

/** Contrôles communs : chaque date attendue, et aucune autre date que celles-ci. */
function verifierCalage(lignes: Lignes, now: Date, debutCampagnes: string) {
  const t = now.getTime();
  const trouvees = datesEcrites(lignes);

  // Écrans : vus à `now` (5 clients).
  expect(instants(trouvees, ".lastSeenAt")).toEqual(Array(5).fill(iso(t)));
  // Préparations réussies « hier » : créées et finies 24 h avant `now`.
  const preparations = trouvees.filter((d) => /^jobs\.e2e-job-.*-preparation\./.test(d.chemin));
  expect(preparations.map((d) => d.chemin.split(".").at(-1)).sort()).toEqual(Array(5).fill(["createdAt", "finishedAt"]).flat().sort());
  expect(preparations.map((d) => d.instant?.toISOString())).toEqual(Array(10).fill(iso(t - JOUR)));
  // Arrêts en échec : une heure avant `now`, finis une minute plus tard, même heure dans le contenu de la tâche.
  const arrets = trouvees.filter((d) => /^jobs\.e2e-job-.*-arret\./.test(d.chemin));
  expect(Object.fromEntries(arrets.map((d) => [d.chemin, d.instant?.toISOString()]))).toEqual(
    Object.fromEntries(
      ["ordinateur", "telephone"].flatMap((f) => [
        [`jobs.e2e-job-vieux-four-${f}-arret.createdAt`, iso(t - HEURE)],
        [`jobs.e2e-job-vieux-four-${f}-arret.finishedAt`, iso(t - HEURE + MINUTE)],
        [`jobs.e2e-job-vieux-four-${f}-arret.payload.clientStateAt`, iso(t - HEURE)],
      ]),
    ),
  );
  // Campagnes : début 10 jours (de Paris) avant le jour de `now`, sans fin.
  expect(jours(trouvees, ".startDate")).toEqual(Array(4).fill(debutCampagnes));
  // Diffusions express : commencées 10 min avant `now`, jusqu'à 12 h après.
  expect(instants(trouvees, ".startsAt")).toEqual(Array(2).fill(iso(t - 10 * MINUTE)));
  expect(instants(trouvees, ".endsAt")).toEqual(Array(2).fill(iso(t + 12 * HEURE)));

  // Rien d'autre : 5 + 10 + 6 + 4 + 2 + 2 dates, toutes à moins de 11 jours de `now`.
  expect(trouvees).toHaveLength(29);
  for (const d of trouvees) {
    const instant = d.instant?.getTime() ?? Date.parse(`${d.jour}T12:00:00Z`);
    expect(Math.abs(instant - t), d.chemin).toBeLessThan(11 * JOUR);
  }
}

describe("scripts/e2e-parcours.ts (T116) : toutes les dates écrites suivent `now`", () => {
  it("`now` 400 jours avant l'heure actuelle : aucune date proche de l'heure réelle", async () => {
    const now = new Date(Date.now() - 400 * JOUR);
    const lignes = await remplir(now);
    // Jour de Paris de `now`, puis 10 jours avant, calculés sans les aides du calendrier.
    const jourParis = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Paris" }).format(now);
    const debut = new Date(Date.parse(`${jourParis}T00:00:00Z`) - 10 * JOUR).toISOString().slice(0, 10);
    verifierCalage(lignes, now, debut);
    for (const d of datesEcrites(lignes)) {
      const instant = d.instant?.getTime() ?? Date.parse(`${d.jour}T12:00:00Z`);
      expect(Date.now() - instant, d.chemin).toBeGreaterThan(380 * JOUR);
    }
    // T165 : les colonnes exclues par leur nom viennent bien de la base (son
    // heure, proche de l'heure réelle), pas d'un `now` oublié dans le script.
    // Avec TEST_AVANCE_JOURS, la base et `Date.now()` sont avancées ensemble (T38).
    const remplies = datesRempliesParLaBase(lignes);
    const attendues = tablesAvecColonnesDeLaBase(lignes);
    expect(attendues).toEqual(expect.arrayContaining(["clients", "screens", "media", "campaigns", "jobs"]));
    for (const table of attendues) expect(remplies.filter((d) => d.table === table).length, table).toBeGreaterThan(0);
    const maintenant = Date.now();
    for (const d of remplies) {
      expect(d.valeur, d.chemin).toBeInstanceOf(Date);
      expect(Math.abs(maintenant - (d.valeur as Date).getTime()), d.chemin).toBeLessThan(10 * MINUTE);
    }
  });

  it("changement d'heure de mars : 00:30 à Paris le 30 mars 2025 (encore le 29 en UTC) → campagnes depuis le 20 mars", async () => {
    const now = new Date("2025-03-29T23:30:00Z");
    verifierCalage(await remplir(now), now, "2025-03-20");
  });

  it("changement d'heure d'octobre : 02:30 (heure d'été) le 26 octobre 2025 → campagnes depuis le 16 octobre", async () => {
    const now = new Date("2025-10-26T00:30:00Z");
    verifierCalage(await remplir(now), now, "2025-10-16");
  });

  it("sans `now` (comme `main()`) : les dates suivent l'heure actuelle, comme avant", async () => {
    const avant = Date.now();
    const lignes = await remplir();
    const apres = Date.now();
    const trouvees = datesEcrites(lignes);
    const vus = parValeur(trouvees, ".lastSeenAt").map((d) => d.instant!.getTime());
    expect(vus).toHaveLength(5);
    for (const v of vus) expect(v >= avant && v <= apres).toBe(true);
    // Tout le remplissage a lu une seule heure : les écarts à l'écran vu sont exacts.
    verifierCalage(lignes, new Date(vus[0]!), jours(trouvees, ".startDate")[0]!);
    const jourParis = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Paris" }).format(new Date(vus[0]!));
    expect(jours(trouvees, ".startDate")[0]).toBe(new Date(Date.parse(`${jourParis}T00:00:00Z`) - 10 * JOUR).toISOString().slice(0, 10));
  });
});
