// T170 (QA) : cas limites des reprises de la relecture de la base en
// arrière-plan (T121) : arrêt pendant une lecture en cours, deux copies de
// startup.ts, place commune sur globalThis laissée propre, base « plus
// récente » ou « en retard » trouvée par la relecture, autre erreur, démarrage
// sans relecture, minuteries qui rappellent tout de suite. Lecture de la base
// et minuterie simulées (aucune vraie base).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { databaseProblems } from "@/server/db/compatibility";
import {
  compatibilityLogLines,
  lateDatabaseMessage,
  NEWER_DATABASE_MESSAGE,
  type PostgresDatabaseState,
} from "@/server/db/migration-state";
import * as copieA from "./startup";

const lireEtat = vi.hoisted(() => vi.fn<(url: string, timeoutMs?: number) => Promise<PostgresDatabaseState>>());
vi.mock("@/server/db/migration-state", async (original) => ({
  ...(await original<typeof import("@/server/db/migration-state")>()),
  readPostgresMigrationState: lireEtat,
}));

const URL_PG = "postgres://qa_t170_gerant:Secret-QA-T170@base-t170.example.com:6544/tevee_t170";
const SECRETS = /Secret-QA-T170|qa_t170_gerant|base-t170\.example|6544/;
const erreur = (code: string) => Object.assign(new Error(`échec ${code} pour ${URL_PG}`), { code });
const injoignable = () => erreur("ECONNREFUSED");
const COURT = { totalMs: 0, attemptMs: 50, pauseMs: 10 };

const RELECTURE_NEWER = `La base de données répond de nouveau. Attention\u00a0: ${NEWER_DATABASE_MESSAGE}`;
const DEMARRAGE_NEWER = `Attention\u00a0: ${NEWER_DATABASE_MESSAGE}`;
const RELECTURE_LATE = "La base de données répond de nouveau, mais le serveur s'arrête.";
const FIN_AUTRE_ERREUR = "La vérification en arrière-plan s'arrête.";

/** Place commune de la relecture (celle de `processSingleton("databaseRecheck")`). */
const CLE = Symbol.for("tevee.databaseRecheck");
const place = () => (globalThis as unknown as Record<symbol, { stop: (() => void) | null } | undefined>)[CLE];
const clesGlobales = () => [...Object.getOwnPropertyNames(globalThis), ...Object.getOwnPropertySymbols(globalThis).map(String)];

let erreurs: string[];
let avertissements: string[];
let journal: string[];
beforeEach(() => {
  erreurs = [];
  avertissements = [];
  journal = [];
  lireEtat.mockReset();
  vi.spyOn(console, "error").mockImplementation((m) => void erreurs.push(String(m)));
  vi.spyOn(console, "warn").mockImplementation((m) => void avertissements.push(String(m)));
  vi.spyOn(console, "log").mockImplementation((m) => void journal.push(String(m)));
  vi.stubEnv("DATABASE_URL", URL_PG);
});
afterEach(() => {
  copieA.stopDatabaseRecheck();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const tout = () => [...erreurs, ...avertissements, ...journal].join("\n");
const attendre = async () => {
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setImmediate(resolve));
};

type FausseMinuterie = { run: () => void; ms: number; unref: () => void; effacee: boolean };

/** Minuterie simulée : rien ne part tout seul ; `relire()` déclenche la dernière posée. */
function banc() {
  const posees: FausseMinuterie[] = [];
  const recheck: copieA.DatabaseRecheck = {
    intervalMs: 30_000,
    attemptMs: 50,
    setTimer: (run, ms) => {
      const minuterie: FausseMinuterie = { run, ms, unref: () => {}, effacee: false };
      posees.push(minuterie);
      return minuterie;
    },
    clearTimer: (t) => void ((t as FausseMinuterie).effacee = true),
  };
  const exit = vi.fn();
  return {
    posees,
    recheck,
    exit,
    relire: async () => {
      posees.at(-1)!.run();
      await attendre();
    },
  };
}

/** Lecture de la base qui reste en suspens jusqu'à ce que le test la termine. */
function lectureEnSuspens() {
  let resoudre!: (state: PostgresDatabaseState) => void;
  let rejeter!: (error: unknown) => void;
  const promesse = new Promise<PostgresDatabaseState>((res, rej) => {
    resoudre = res;
    rejeter = rej;
  });
  return { promesse, resoudre, rejeter };
}

/** 2e copie du module, comme si Next l'avait mise dans un autre paquet. */
async function autreCopie(): Promise<typeof copieA> {
  vi.resetModules();
  const copieB = await import("./startup");
  expect(copieB.stopDatabaseRecheck).not.toBe(copieA.stopDatabaseRecheck);
  return copieB;
}

describe("T170 QA : arrêt pendant une lecture en cours, puis relance", () => {
  it("arrêtée pendant la lecture, la base revient « en retard » ensuite : ni arrêt du serveur, ni message, ni minuterie", async () => {
    const b = banc();
    const lecture = lectureEnSuspens();
    lireEtat.mockRejectedValueOnce(injoignable()).mockImplementationOnce(() => lecture.promesse);
    await copieA.exitOnOutdatedDatabase(b.exit, undefined, COURT, b.recheck);
    b.posees[0]!.run();
    await attendre();
    expect(lireEtat).toHaveBeenCalledTimes(2);

    expect(copieA.stopDatabaseRecheck()).toBe(true);
    expect(place()?.stop).toBeNull();
    lecture.resoudre({ status: "late", missing: 2 });
    await attendre();
    expect(b.exit).not.toHaveBeenCalled();
    expect(erreurs).toEqual([]);
    expect(avertissements).toHaveLength(1); // celui du démarrage
    expect(journal).toEqual([]);
    expect(b.posees).toHaveLength(1);
    expect(copieA.stopDatabaseRecheck()).toBe(false);
  });

  it("arrêtée pendant la lecture, l'essai finit injoignable : aucune nouvelle minuterie", async () => {
    const b = banc();
    const lecture = lectureEnSuspens();
    lireEtat.mockRejectedValueOnce(injoignable()).mockImplementationOnce(() => lecture.promesse);
    await copieA.exitOnOutdatedDatabase(b.exit, undefined, COURT, b.recheck);
    b.posees[0]!.run();
    await attendre();
    expect(copieA.stopDatabaseRecheck()).toBe(true);
    lecture.rejeter(injoignable());
    await attendre();
    expect(b.posees).toHaveLength(1);
    expect(lireEtat).toHaveBeenCalledTimes(2);
    expect(avertissements).toHaveLength(1);
  });

  it("arrêtée pendant la lecture, l'essai finit sur une autre erreur : aucun avertissement de plus", async () => {
    const b = banc();
    const lecture = lectureEnSuspens();
    lireEtat.mockRejectedValueOnce(injoignable()).mockImplementationOnce(() => lecture.promesse);
    await copieA.exitOnOutdatedDatabase(b.exit, undefined, COURT, b.recheck);
    b.posees[0]!.run();
    await attendre();
    expect(copieA.stopDatabaseRecheck()).toBe(true);
    lecture.rejeter(erreur("28P01"));
    await attendre();
    expect(avertissements).toHaveLength(1);
    expect([...erreurs, ...journal]).toEqual([]);
    expect(b.posees).toHaveLength(1);
    expect(place()?.stop).toBeNull();
  });

  it("arrêtée pendant la lecture puis relancée : l'ancienne lecture qui finit ne retire pas la nouvelle relecture, qui continue", async () => {
    const ancienne = banc();
    const nouvelle = banc();
    const lecture = lectureEnSuspens();
    lireEtat
      .mockRejectedValueOnce(injoignable()) // 1er démarrage
      .mockImplementationOnce(() => lecture.promesse) // 1re relecture, en suspens
      .mockRejectedValueOnce(injoignable()) // 2e démarrage
      .mockResolvedValue({ status: "current" });
    await copieA.exitOnOutdatedDatabase(ancienne.exit, undefined, COURT, ancienne.recheck);
    ancienne.posees[0]!.run();
    await attendre();
    expect(copieA.stopDatabaseRecheck()).toBe(true);

    await copieA.exitOnOutdatedDatabase(nouvelle.exit, undefined, COURT, nouvelle.recheck);
    expect(nouvelle.posees).toHaveLength(1);
    const arretNouvelle = place()?.stop;
    expect(typeof arretNouvelle).toBe("function");

    lecture.resoudre({ status: "current" });
    await attendre();
    expect(journal).toEqual([]); // l'ancienne s'est tue
    expect(place()?.stop).toBe(arretNouvelle);
    expect(nouvelle.posees[0]!.effacee).toBe(false);

    await nouvelle.relire();
    expect(journal).toEqual([copieA.DATABASE_BACK_MESSAGE]);
    expect(place()?.stop).toBeNull();
    expect(copieA.stopDatabaseRecheck()).toBe(false);
    expect([...ancienne.exit.mock.calls, ...nouvelle.exit.mock.calls]).toEqual([]);
  });

  it("deux départs de la minuterie pendant une lecture en cours : une seule lecture, une seule minuterie suivante", async () => {
    const b = banc();
    const lecture = lectureEnSuspens();
    lireEtat.mockRejectedValueOnce(injoignable()).mockImplementationOnce(() => lecture.promesse);
    await copieA.exitOnOutdatedDatabase(b.exit, undefined, COURT, b.recheck);
    b.posees[0]!.run();
    b.posees[0]!.run();
    await attendre();
    expect(lireEtat).toHaveBeenCalledTimes(2);
    lecture.rejeter(injoignable());
    await attendre();
    expect(b.posees).toHaveLength(2);
    expect(lireEtat).toHaveBeenCalledTimes(2);
  });
});

describe("T170 QA : deux copies de startup.ts dans le même processus", () => {
  it("copie A en pleine lecture, copie B démarre sa relecture : la réponse « en retard » de A est ignorée, celle de B arrête le serveur une fois", async () => {
    const copieB = await autreCopie();
    const a = banc();
    const b = banc();
    const lectureA = lectureEnSuspens();
    lireEtat
      .mockRejectedValueOnce(injoignable()) // démarrage A
      .mockImplementationOnce(() => lectureA.promesse) // relecture A, en suspens
      .mockRejectedValueOnce(injoignable()) // démarrage B
      .mockResolvedValue({ status: "late", missing: 1 });
    await copieA.exitOnOutdatedDatabase(a.exit, undefined, COURT, a.recheck);
    a.posees[0]!.run();
    await attendre();
    await copieB.exitOnOutdatedDatabase(b.exit, undefined, COURT, b.recheck);
    const arretB = place()?.stop;

    lectureA.resoudre({ status: "late", missing: 1 });
    await attendre();
    expect(a.exit).not.toHaveBeenCalled();
    expect(erreurs).toEqual([]);
    expect(place()?.stop).toBe(arretB);

    await b.relire();
    expect(b.exit).toHaveBeenCalledTimes(1);
    expect(b.exit).toHaveBeenCalledWith(1);
    expect(erreurs).toEqual([`${RELECTURE_LATE} ${lateDatabaseMessage(1)}`]);
    expect(place()?.stop).toBeNull();
    expect(copieA.stopDatabaseRecheck()).toBe(false);
    expect(copieB.stopDatabaseRecheck()).toBe(false);
    expect(tout()).not.toMatch(SECRETS);
  });

  it("copie B qui démarre sur PGlite (rien à relire) arrête quand même la relecture de la copie A", async () => {
    const copieB = await autreCopie();
    const a = banc();
    lireEtat.mockRejectedValue(injoignable());
    await copieA.exitOnOutdatedDatabase(a.exit, undefined, COURT, a.recheck);
    vi.stubEnv("DATABASE_URL", "");
    lireEtat.mockClear();
    await copieB.exitOnOutdatedDatabase(vi.fn(), undefined, COURT, banc().recheck);
    expect(a.posees[0]!.effacee).toBe(true);
    expect(place()?.stop).toBeNull();
    expect(lireEtat).not.toHaveBeenCalled();
    await a.relire();
    expect(lireEtat).not.toHaveBeenCalled();
  });

  it("arrêt laissé dans la place par une copie plus ancienne : appelé une seule fois au démarrage suivant, puis place vide", async () => {
    const ancienArret = vi.fn();
    const p = place() ?? { stop: null };
    (globalThis as unknown as Record<symbol, unknown>)[CLE] = p;
    p.stop = ancienArret;
    lireEtat.mockResolvedValue({ status: "current" });
    await copieA.exitOnOutdatedDatabase(vi.fn(), undefined, COURT, banc().recheck);
    expect(ancienArret).toHaveBeenCalledTimes(1);
    expect(place()?.stop).toBeNull();
    expect(copieA.stopDatabaseRecheck()).toBe(false);
    expect(ancienArret).toHaveBeenCalledTimes(1);
  });
});

describe("T170 QA : place commune sur globalThis laissée propre", () => {
  const issues: [string, () => void, number][] = [
    ["base à jour", () => void lireEtat.mockResolvedValue({ status: "current" }), 0],
    ["base plus récente", () => void lireEtat.mockResolvedValue({ status: "newer" }), 0],
    ["base en retard", () => void lireEtat.mockResolvedValue({ status: "late", missing: 3 }), 1],
    ["autre erreur", () => void lireEtat.mockRejectedValue(erreur("28P01")), 0],
  ];
  it.each(issues)("relecture qui finit (%s) : place vide, aucune autre clé ajoutée à globalThis", async (_nom, preparer, arrets) => {
    copieA.stopDatabaseRecheck(); // crée la place si besoin
    const avant = clesGlobales();
    const b = banc();
    lireEtat.mockRejectedValueOnce(injoignable());
    await copieA.exitOnOutdatedDatabase(b.exit, undefined, COURT, b.recheck);
    expect(typeof place()?.stop).toBe("function");
    preparer();
    await b.relire();
    expect(place()).toEqual({ stop: null });
    expect(b.exit).toHaveBeenCalledTimes(arrets);
    expect(b.posees).toHaveLength(1);
    expect(clesGlobales()).toEqual(avant);
  });

  it("arrêt : place vide ; stopDatabaseRecheck répond vrai une fois, puis faux", async () => {
    const b = banc();
    lireEtat.mockRejectedValue(injoignable());
    await copieA.exitOnOutdatedDatabase(b.exit, undefined, COURT, b.recheck);
    expect(copieA.stopDatabaseRecheck()).toBe(true);
    expect(place()).toEqual({ stop: null });
    expect(copieA.stopDatabaseRecheck()).toBe(false);
    expect(copieA.stopDatabaseRecheck()).toBe(false);
  });
});

describe("T170 QA : base « plus récente » et lignes de compatibilité (T14zd) dans la relecture", () => {
  const problems = [
    ...databaseProblems({ version: "120000", encoding: "UTF8", ctype: "fr_FR.UTF-8" }),
    ...databaseProblems({ version: "160000", encoding: "UTF8", ctype: "POSIX" }),
  ];
  const lignes = compatibilityLogLines({ ok: true, problems }).map((line) => `Attention\u00a0: ${line}`);

  it("plus récente avec deux problèmes : avertissement de relecture, puis les mêmes lignes qu'au démarrage, dans le même ordre", async () => {
    expect(lignes).toHaveLength(2);
    lireEtat.mockResolvedValue({ status: "newer", compatibility: { ok: true, problems } });
    await copieA.exitOnOutdatedDatabase(vi.fn(), undefined, COURT, banc().recheck);
    const auDemarrage = [...avertissements];
    expect(auDemarrage).toEqual([DEMARRAGE_NEWER, ...lignes]);

    avertissements.length = 0;
    const b = banc();
    lireEtat.mockReset();
    lireEtat.mockRejectedValueOnce(injoignable()).mockResolvedValue({ status: "newer", compatibility: { ok: true, problems } });
    await copieA.exitOnOutdatedDatabase(b.exit, undefined, COURT, b.recheck);
    await b.relire();
    expect(avertissements.slice(1)).toEqual([RELECTURE_NEWER, ...lignes]);
    expect(avertissements.slice(2)).toEqual(auDemarrage.slice(1));
    expect(b.exit).not.toHaveBeenCalled();
    expect(erreurs).toEqual([]);
    expect(journal).toEqual([]);
  });

  it("à jour mais peu compatible : lignes inchangées (sans le préfixe de relecture) et la ligne « répond de nouveau »", async () => {
    const b = banc();
    lireEtat.mockRejectedValueOnce(injoignable()).mockResolvedValue({ status: "current", compatibility: { ok: true, problems } });
    await copieA.exitOnOutdatedDatabase(b.exit, undefined, COURT, b.recheck);
    await b.relire();
    expect(avertissements.slice(1)).toEqual(lignes);
    expect(journal).toEqual([copieA.DATABASE_BACK_MESSAGE]);
  });

  it("le préfixe « répond de nouveau » n'apparaît qu'une fois, avec l'espace insécable avant les deux-points", async () => {
    const b = banc();
    lireEtat.mockRejectedValueOnce(injoignable()).mockResolvedValue({ status: "newer" });
    await copieA.exitOnOutdatedDatabase(b.exit, undefined, COURT, b.recheck);
    await b.relire();
    const message = avertissements[1]!;
    expect(message.match(/répond de nouveau/g)).toHaveLength(1);
    expect(message).toContain("Attention\u00a0: ");
    expect(message).not.toContain("Attention :");
    expect(message.startsWith("La base de données répond de nouveau. ")).toBe(true);
  });
});

describe("T170 QA : base « en retard » trouvée par la relecture", () => {
  it("exit(1) une seule fois, un seul message, plus aucune lecture même si la minuterie repart", async () => {
    const b = banc();
    const problems = databaseProblems({ version: "120000", encoding: "UTF8", ctype: "fr_FR.UTF-8" });
    lireEtat.mockRejectedValueOnce(injoignable()).mockResolvedValue({ status: "late", missing: 2, compatibility: { ok: true, problems } });
    await copieA.exitOnOutdatedDatabase(b.exit, undefined, COURT, b.recheck);
    await b.relire();
    await b.relire();
    await b.relire();
    expect(b.exit.mock.calls).toEqual([[1]]);
    expect(erreurs).toEqual([`${RELECTURE_LATE} ${lateDatabaseMessage(2)}`]);
    expect(avertissements).toHaveLength(1); // pas de lignes de compatibilité : comme au démarrage
    expect(lireEtat).toHaveBeenCalledTimes(2);
    expect(b.posees).toHaveLength(1);
    expect(place()?.stop).toBeNull();
  });

  it("minuterie synchrone : deux essais injoignables puis en retard → exit(1) une fois, trois minuteries de 30 s", async () => {
    const delais: number[] = [];
    const exit = vi.fn();
    const recheck: copieA.DatabaseRecheck = {
      intervalMs: 30_000,
      attemptMs: 50,
      setTimer: (run, ms) => {
        delais.push(ms);
        run();
        return { unref: () => {} };
      },
      clearTimer: () => {},
    };
    lireEtat
      .mockRejectedValueOnce(injoignable())
      .mockRejectedValueOnce(injoignable())
      .mockRejectedValueOnce(injoignable())
      .mockResolvedValue({ status: "late", missing: 5 });
    await copieA.exitOnOutdatedDatabase(exit, undefined, COURT, recheck);
    await attendre();
    expect(exit.mock.calls).toEqual([[1]]);
    expect(delais).toEqual([30_000, 30_000, 30_000]);
    expect(lireEtat).toHaveBeenCalledTimes(4);
    expect(erreurs).toEqual([`${RELECTURE_LATE} ${lateDatabaseMessage(5)}`]);
    expect(place()?.stop).toBeNull();
  });
});

describe("T170 QA : autre erreur pendant la relecture", () => {
  it("un avertissement, puis plus rien (minuterie qui repart, nouvelles heures) ; aucun secret", async () => {
    const b = banc();
    lireEtat.mockRejectedValueOnce(injoignable()).mockRejectedValueOnce(erreur("28P01")).mockResolvedValue({ status: "late", missing: 1 });
    await copieA.exitOnOutdatedDatabase(b.exit, undefined, COURT, b.recheck);
    await b.relire();
    expect(avertissements).toHaveLength(2);
    expect(avertissements[1]).toMatch(/^Attention\u00a0: impossible de vérifier que la base est à jour, /);
    expect(avertissements[1]!.endsWith(FIN_AUTRE_ERREUR)).toBe(true);
    await b.relire();
    await b.relire();
    expect(lireEtat).toHaveBeenCalledTimes(2);
    expect(avertissements).toHaveLength(2);
    expect(b.exit).not.toHaveBeenCalled();
    expect(b.posees).toHaveLength(1);
    expect(place()?.stop).toBeNull();
    expect(tout()).not.toMatch(SECRETS);
  });

  it("minuterie synchrone : injoignable, injoignable, autre erreur → un seul avertissement de plus, plus aucune lecture", async () => {
    const delais: number[] = [];
    const recheck: copieA.DatabaseRecheck = {
      intervalMs: 30_000,
      attemptMs: 50,
      setTimer: (run, ms) => {
        delais.push(ms);
        run();
        return { unref: () => {} };
      },
      clearTimer: () => {},
    };
    lireEtat
      .mockRejectedValueOnce(injoignable())
      .mockRejectedValueOnce(injoignable())
      .mockRejectedValueOnce(injoignable())
      .mockRejectedValueOnce(erreur("3D000"))
      .mockResolvedValue({ status: "current" });
    await copieA.exitOnOutdatedDatabase(vi.fn(), undefined, COURT, recheck);
    await attendre();
    expect(lireEtat).toHaveBeenCalledTimes(4);
    expect(delais).toEqual([30_000, 30_000, 30_000]);
    expect(avertissements).toHaveLength(2);
    expect(avertissements[1]!.endsWith(FIN_AUTRE_ERREUR)).toBe(true);
    expect(journal).toEqual([]);
  });

  it("minuterie qui rappelle deux fois de suite, tout de suite : jamais deux lectures en même temps", async () => {
    let enCours = 0;
    let auPlus = 0;
    let poses = 0;
    const recheck: copieA.DatabaseRecheck = {
      intervalMs: 30_000,
      attemptMs: 50,
      setTimer: (run) => {
        if (++poses <= 4) {
          run();
          run();
        }
        return { unref: () => {} };
      },
      clearTimer: () => {},
    };
    lireEtat.mockRejectedValueOnce(injoignable()).mockImplementation(async () => {
      enCours++;
      auPlus = Math.max(auPlus, enCours);
      await new Promise((resolve) => setImmediate(resolve));
      enCours--;
      throw injoignable();
    });
    await copieA.exitOnOutdatedDatabase(vi.fn(), undefined, COURT, recheck);
    for (let i = 0; i < 6; i++) await attendre();
    expect(auPlus).toBe(1);
    expect(lireEtat).toHaveBeenCalledTimes(1 + 4);
    expect(poses).toBe(5);
    expect(avertissements).toHaveLength(1);
  });
});

describe("T170 QA : démarrage sans relecture (`recheck` absent)", () => {
  it("base injoignable : aucune minuterie, avertissement sans « revérifiée », place vide, plus aucune lecture une heure après", async () => {
    vi.useFakeTimers();
    lireEtat.mockRejectedValue(injoignable());
    const exit = vi.fn();
    await copieA.exitOnOutdatedDatabase(exit, undefined, COURT);
    expect(vi.getTimerCount()).toBe(0);
    expect(avertissements).toHaveLength(1);
    expect(avertissements[0]).toMatch(/Le serveur démarre quand même\.$/);
    expect(avertissements[0]).not.toMatch(/revérifiée/);
    expect(place()?.stop ?? null).toBeNull();
    expect(copieA.stopDatabaseRecheck()).toBe(false);
    const lectures = lireEtat.mock.calls.length;
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(lireEtat.mock.calls.length).toBe(lectures);
    expect(exit).not.toHaveBeenCalled();
  });

  it("démarrage sans relecture après un démarrage avec : l'ancienne relecture est arrêtée, aucune nouvelle", async () => {
    const b = banc();
    lireEtat.mockRejectedValue(injoignable());
    await copieA.exitOnOutdatedDatabase(b.exit, undefined, COURT, b.recheck);
    vi.useFakeTimers();
    await copieA.exitOnOutdatedDatabase(b.exit, undefined, COURT);
    expect(b.posees[0]!.effacee).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(place()?.stop).toBeNull();
  });

  it("vraie minuterie de Node (simulée par vitest) avec relecture : une seule minuterie, 30 s, qui ne retient pas le processus", async () => {
    vi.useFakeTimers();
    lireEtat.mockRejectedValue(injoignable());
    await copieA.exitOnOutdatedDatabase(vi.fn(), undefined, COURT, { intervalMs: 30_000, attemptMs: 50 });
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(lireEtat).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(lireEtat).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(1);
    expect(copieA.stopDatabaseRecheck()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});
