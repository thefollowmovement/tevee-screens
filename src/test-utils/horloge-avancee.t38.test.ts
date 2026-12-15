// T38 : outil d'horloge avancée (voir scripts/horloge-avancee.mjs). Les tests du décalage
// lancent un Node à part, avec le même `--import` que vitest.config.mts.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { sql } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDatabase } from "@/server/db/unsafe-system";
import { joursAvance } from "../../scripts/horloge-avancee.mjs";

const JOUR = 86_400_000;
const PRELOAD = new URL("../../scripts/horloge-avancee.preload.mjs", import.meta.url).href;

/** Évalue `code` (une expression) dans un Node dont l'horloge est avancée. */
async function dansNode<T>(jours: string | undefined, code: string): Promise<T> {
  const env = { ...process.env, TEST_AVANCE_JOURS: jours ?? "" };
  const script = `console.log(JSON.stringify(${code}))`;
  const { stdout } = await promisify(execFile)(process.execPath, ["--import", PRELOAD, "-e", script], { env });
  return JSON.parse(stdout) as T;
}

/** Heure réelle du système, que l'horloge des tests soit avancée ou non (gardée avant `vi.useFakeTimers`, qui la remplace). */
const chrono = performance;
const heureReelle = () => chrono.timeOrigin + chrono.now();

afterEach(() => {
  vi.useRealTimers();
});

describe("TEST_AVANCE_JOURS", () => {
  it("absente ou vide : 0 ; entier : accepté", () => {
    expect([undefined, "", " ", "0", "31", " 366 "].map(joursAvance)).toEqual([0, 0, 0, 0, 31, 366]);
  });

  it.each(["-1", "1.5", "1e3", "un an", "366j", "36501", "NaN", "Infinity"])("« %s » : erreur claire", (valeur) => {
    expect(() => joursAvance(valeur)).toThrow(/^TEST_AVANCE_JOURS=.* : nombre entier de jours attendu/);
  });
});

describe("préchargement", () => {
  const code = `{ now: Date.now(), vide: new Date().getTime(), texte: Date.parse(Date()), fixe: new Date("2026-01-02T03:04:05Z").getTime(),
    parts: new Date(2026, 0, 2).getTime() === new Date("2026-01-02T00:00:00").getTime(), utc: Date.UTC(2026, 0, 2),
    fichier: require("node:fs").statSync(".").mtime instanceof Date, constructeur: new Date().constructor === Date,
    sousClasse: new (class D extends Date {})().getTime() }`;
  type Lu = { now: number; vide: number; texte: number; fixe: number; parts: boolean; utc: number; fichier: boolean; constructeur: boolean; sousClasse: number };

  it.each([
    [undefined, 0],
    ["366", 366],
  ])("TEST_AVANCE_JOURS=%s : « maintenant » avancé de %d jours, les dates explicites ne bougent pas", async (valeur, jours) => {
    const avant = heureReelle();
    const lu = await dansNode<Lu>(valeur, code);
    const apres = heureReelle();
    for (const instant of [lu.now, lu.vide, lu.texte, lu.sousClasse]) {
      // Marge : `Date()` est à la seconde, et les deux horloges dérivent un peu.
      expect(instant - jours * JOUR).toBeGreaterThan(avant - 5_000);
      expect(instant - jours * JOUR).toBeLessThan(apres + 5_000);
    }
    expect(lu).toMatchObject({ fixe: Date.UTC(2026, 0, 2, 3, 4, 5), parts: true, utc: Date.UTC(2026, 0, 2), fichier: true, constructeur: true });
  });
});

// À l'horloge avancée (TEST_AVANCE_JOURS=…), ces tests prouvent que tout suit.
describe("horloge de ce lancement", () => {
  const attendu = () => heureReelle() + joursAvance(process.env.TEST_AVANCE_JOURS) * JOUR;
  const proche = (instant: number) => expect(Math.abs(instant - attendu())).toBeLessThan(60_000);

  it("Date et now() de la base PGlite donnent la même heure", async () => {
    proche(Date.now());
    proche(new Date().getTime());
    const handle = createDatabase("pglite:memory");
    try {
      const { rows } = (await handle.db.execute(sql`select extract(epoch from now()) * 1000 as ms`)) as unknown as { rows: { ms: string }[] };
      proche(Number(rows[0]!.ms));
    } finally {
      await handle.close();
    }
  });

  it("vi.setSystemTime et vi.useFakeTimers gardent l'heure choisie, puis l'horloge du lancement revient", () => {
    const fige = new Date("2026-03-29T01:00:00Z");
    vi.setSystemTime(fige);
    expect(new Date()).toEqual(fige);
    vi.useRealTimers();
    proche(new Date().getTime());
    vi.useFakeTimers();
    proche(Date.now());
    vi.setSystemTime(fige);
    vi.advanceTimersByTime(1_000);
    expect([Date.now(), new Date().getTime()]).toEqual([fige.getTime() + 1_000, fige.getTime() + 1_000]);
    vi.useRealTimers();
    proche(Date.now());
    proche(new Date().getTime());
  });
});
