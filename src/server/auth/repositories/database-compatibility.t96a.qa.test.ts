// T96a — QA : cas limites de la lecture de compatibilité de /admin (délai
// propre, une ligne de journal par panne, jamais le message d'origine) et
// valeur des essais au démarrage. Minuteurs simulés : aucune attente réelle.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AccessDeniedError, createDataAccess, type AccessContext } from "@/server/auth";
import { DATABASE_STARTUP_RETRY } from "@/server/auth/startup";
import type { Database } from "@/server/db";
import { DATABASE_ATTEMPT_MS } from "@/server/db/migration-state";
import { databaseCompatibilityRepository } from "./database-compatibility";

const ADMIN: AccessContext = { userId: "admin-1", role: "admin", clientId: null };
const ANCIENNE = [{ version: "120000", encoding: "UTF8", ctype: "C.UTF-8" }];
const SAINE = [{ version: "160004", encoding: "UTF8", ctype: "C.UTF-8" }];
const DEBUT = "Vue d'ensemble admin\u00a0: impossible de vérifier que la base convient à la recherche de la médiathèque\u00a0: ";
const SECRETS = /Mdp-Factice|gerant_base|hote\.example\.com|5432|postgres:\/\/|motdepasse|SELECT|pg_database/i;
const ADRESSE = "postgres://gerant_base:Mdp-Factice@hote.example.com:5432/tevee";

/** Base simulée pilotée par une file de réponses ; `attente` = réponse retardée (ms). */
type Reponse =
  | { kind: "rows"; rows: unknown; attente?: number }
  | { kind: "erreur"; erreur: unknown; attente?: number }
  | { kind: "leve"; erreur: unknown }
  | { kind: "muette" };

function fausseBase(defaut: Reponse) {
  const file: Reponse[] = [];
  const etat = { lectures: 0, defaut };
  const db = {
    execute: vi.fn(() => {
      etat.lectures += 1;
      const r = file.shift() ?? etat.defaut;
      switch (r.kind) {
        case "leve":
          throw r.erreur;
        case "muette":
          return new Promise<never>(() => {});
        case "rows":
          return r.attente === undefined ? Promise.resolve(r.rows) : new Promise((ok) => setTimeout(() => ok(r.rows), r.attente));
        case "erreur":
          return r.attente === undefined ? Promise.reject(r.erreur) : new Promise((_, ko) => setTimeout(() => ko(r.erreur), r.attente));
      }
    }),
  } as unknown as Database;
  return { db, etat, file };
}

let journal: { warn: unknown[][]; error: unknown[][]; log: unknown[][]; info: unknown[][] };
const lignes = () => journal.warn.map((c) => String(c[0]));
const toutLeJournal = () =>
  [...journal.warn, ...journal.error, ...journal.log, ...journal.info].map((c) => c.map((x) => (x instanceof Error ? `${x.message} ${String(x.cause)}` : String(x))).join(" ")).join("\n");

beforeEach(() => {
  journal = { warn: [], error: [], log: [], info: [] };
  for (const niveau of ["warn", "error", "log", "info"] as const) {
    vi.spyOn(console, niveau).mockImplementation((...args: unknown[]) => void journal[niveau].push(args));
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("valeurs du délai", () => {
  it("DATABASE_STARTUP_RETRY garde exactement les mêmes valeurs qu'avant T96a", () => {
    expect(DATABASE_STARTUP_RETRY).toStrictEqual({ totalMs: 10_000, attemptMs: 3_000, pauseMs: 2_000 });
    expect(DATABASE_STARTUP_RETRY.attemptMs).toBe(DATABASE_ATTEMPT_MS);
  });

  it("createDataAccess (utilisé par getDataAccess) : délai par défaut de 3 s, pas d'attente infinie", async () => {
    vi.useFakeTimers();
    const { db } = fausseBase({ kind: "muette" });
    let fini = false;
    const lecture = createDataAccess(db).databaseCompatibility.problems(ADMIN).then((r) => ((fini = true), r));
    await vi.advanceTimersByTimeAsync(2_999);
    expect(fini).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await lecture).toEqual([]);
    expect(lignes()).toEqual([expect.stringContaining("(code ETIMEDOUT)")]);
  });
});

describe("délai à la limite", () => {
  it("réponse à 2 999 ms : problèmes rendus, aucune ligne, aucun minuteur restant", async () => {
    vi.useFakeTimers();
    const { db } = fausseBase({ kind: "rows", rows: ANCIENNE, attente: DATABASE_ATTEMPT_MS - 1 });
    const lecture = databaseCompatibilityRepository(db).problems(ADMIN);
    await vi.advanceTimersByTimeAsync(DATABASE_ATTEMPT_MS - 1);
    expect(await lecture).toEqual([{ kind: "version", version: "12" }]);
    expect(lignes()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("réponse à 3 001 ms : rien d'affiché, une ligne ETIMEDOUT ; la réponse tardive ne change rien", async () => {
    vi.useFakeTimers();
    const { db } = fausseBase({ kind: "rows", rows: ANCIENNE, attente: DATABASE_ATTEMPT_MS + 1 });
    const repo = databaseCompatibilityRepository(db);
    const lecture = repo.problems(ADMIN);
    await vi.advanceTimersByTimeAsync(DATABASE_ATTEMPT_MS);
    expect(await lecture).toEqual([]);
    await vi.advanceTimersByTimeAsync(10);
    expect(lignes()).toHaveLength(1);
    expect(lignes()[0]).toBe(`${DEBUT}la base de données ne répond pas (code ETIMEDOUT). Vérifiez que PostgreSQL est démarré et que l'hôte et le port de DATABASE_URL sont justes.`);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("réponse pile à 3 000 ms : jamais d'exception, jamais plus d'une ligne, aucun minuteur restant", async () => {
    vi.useFakeTimers();
    const { db } = fausseBase({ kind: "rows", rows: ANCIENNE, attente: DATABASE_ATTEMPT_MS });
    const lecture = databaseCompatibilityRepository(db).problems(ADMIN);
    await vi.advanceTimersByTimeAsync(DATABASE_ATTEMPT_MS);
    const r = await lecture;
    if (r.length === 0) expect(lignes()).toHaveLength(1);
    else expect([r, lignes()]).toEqual([[{ kind: "version", version: "12" }], []]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("erreur tardive après le délai : pas de rejet non géré, pas de deuxième ligne", async () => {
    vi.useFakeTimers();
    const nonGeres: unknown[] = [];
    const surRejet = (e: unknown) => nonGeres.push(e);
    process.on("unhandledRejection", surRejet);
    try {
      const { db } = fausseBase({ kind: "erreur", erreur: Object.assign(new Error(`échec ${ADRESSE}`), { code: "ECONNRESET" }), attente: 5_000 });
      const lecture = databaseCompatibilityRepository(db).problems(ADMIN);
      await vi.advanceTimersByTimeAsync(DATABASE_ATTEMPT_MS);
      expect(await lecture).toEqual([]);
      await vi.advanceTimersByTimeAsync(5_000);
      vi.useRealTimers();
      await new Promise((ok) => setTimeout(ok, 20));
      expect(nonGeres).toEqual([]);
      expect(lignes()).toHaveLength(1);
      expect(lignes()[0]).toContain("(code ETIMEDOUT)");
      expect(toutLeJournal()).not.toMatch(SECRETS);
    } finally {
      process.off("unhandledRejection", surRejet);
    }
  });
});

describe("jamais le message d'origine au journal", () => {
  it.each<[string, unknown]>([
    ["message avec mot de passe", Object.assign(new Error(`connexion à ${ADRESSE} refusée`), { code: "28P01" })],
    ["cause Drizzle avec la requête et l'adresse", new Error(`Failed query: SELECT … pg_database`, { cause: Object.assign(new Error(ADRESSE), { code: "57P01" }) })],
    ["code piégé qui contient l'adresse", Object.assign(new Error("x"), { code: ADRESSE })],
    ["code en minuscules avec mot de passe", Object.assign(new Error("x"), { code: "Mdp-Factice" })],
    ["chaîne nue avec l'adresse", ADRESSE],
    ["objet avec l'adresse", { message: ADRESSE, detail: ADRESSE }],
    ["null", null],
    [
      "erreur dont la lecture lève",
      new Proxy(
        {},
        {
          get() {
            throw new Error(ADRESSE);
          },
        },
      ),
    ],
  ])("%s : rien d'affiché, une ligne sans secret, jamais d'exception", async (_, erreur) => {
    const { db } = fausseBase({ kind: "erreur", erreur });
    expect(await databaseCompatibilityRepository(db).problems(ADMIN)).toEqual([]);
    expect(lignes()).toHaveLength(1);
    expect(lignes()[0]!.startsWith(DEBUT)).toBe(true);
    expect(toutLeJournal()).not.toMatch(SECRETS);
  });

  it("db.execute qui lève tout de suite (sans promesse) : traité comme une panne, pas d'exception", async () => {
    const { db } = fausseBase({ kind: "leve", erreur: Object.assign(new Error(ADRESSE), { code: "ECONNREFUSED" }) });
    expect(await databaseCompatibilityRepository(db).problems(ADMIN)).toEqual([]);
    expect(lignes()).toEqual([expect.stringContaining("(code ECONNREFUSED)")]);
    expect(toutLeJournal()).not.toMatch(SECRETS);
  });

  it("réponse inattendue (ni tableau ni { rows }) : pas d'exception, une seule ligne", async () => {
    const { db } = fausseBase({ kind: "rows", rows: null });
    const repo = databaseCompatibilityRepository(db);
    expect(await repo.problems(ADMIN)).toEqual([]);
    expect(await repo.problems(ADMIN)).toEqual([]);
    expect(lignes()).toHaveLength(1);
  });

  it("format PGlite ({ rows }) et postgres.js (tableau) : même résultat", async () => {
    const pglite = fausseBase({ kind: "rows", rows: { rows: ANCIENNE } });
    const pg = fausseBase({ kind: "rows", rows: ANCIENNE });
    expect(await databaseCompatibilityRepository(pglite.db).problems(ADMIN)).toEqual([{ kind: "version", version: "12" }]);
    expect(await databaseCompatibilityRepository(pg.db).problems(ADMIN)).toEqual([{ kind: "version", version: "12" }]);
  });
});

describe("une ligne par panne, affichages simultanés", () => {
  it("trois affichages en cours pendant que la base se tait, puis réussite, puis nouvelle panne : 2 lignes en tout", async () => {
    vi.useFakeTimers();
    const { db, etat } = fausseBase({ kind: "muette" });
    const repo = databaseCompatibilityRepository(db);
    const trois = Promise.all([repo.problems(ADMIN), repo.problems(ADMIN), repo.problems(ADMIN)]);
    await vi.advanceTimersByTimeAsync(DATABASE_ATTEMPT_MS);
    expect(await trois).toEqual([[], [], []]);
    expect(etat.lectures).toBe(3);
    expect(lignes()).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);

    etat.defaut = { kind: "rows", rows: ANCIENNE };
    expect(await repo.problems(ADMIN)).toEqual([{ kind: "version", version: "12" }]);
    expect(await repo.problems(ADMIN)).toEqual([{ kind: "version", version: "12" }]);
    expect(lignes()).toHaveLength(1);

    etat.defaut = { kind: "erreur", erreur: Object.assign(new Error(ADRESSE), { code: "57P01" }) };
    await Promise.all([repo.problems(ADMIN), repo.problems(ADMIN), repo.problems(ADMIN)]);
    expect(lignes()).toHaveLength(2);
    expect(lignes()[1]).toContain("(code 57P01)");
    expect(toutLeJournal()).not.toMatch(SECRETS);
  });

  it("panne mêlant délai et refus en même temps : une seule ligne (la première panne venue)", async () => {
    vi.useFakeTimers();
    const { db, file } = fausseBase({ kind: "muette" });
    file.push({ kind: "erreur", erreur: { code: "ECONNREFUSED" } }, { kind: "muette" }, { kind: "erreur", erreur: { code: "57P03" }, attente: 100 });
    const repo = databaseCompatibilityRepository(db);
    const lectures = Promise.all([repo.problems(ADMIN), repo.problems(ADMIN), repo.problems(ADMIN)]);
    await vi.advanceTimersByTimeAsync(DATABASE_ATTEMPT_MS);
    expect(await lectures).toEqual([[], [], []]);
    expect(lignes()).toEqual([expect.stringContaining("(code ECONNREFUSED)")]);
  });

  it("lecture saine sans problème : clôt la panne comme une lecture avec problèmes", async () => {
    const { db, etat } = fausseBase({ kind: "erreur", erreur: { code: "ECONNREFUSED" } });
    const repo = databaseCompatibilityRepository(db);
    await repo.problems(ADMIN);
    etat.defaut = { kind: "rows", rows: SAINE };
    expect(await repo.problems(ADMIN)).toEqual([]);
    etat.defaut = { kind: "erreur", erreur: { code: "ECONNREFUSED" } };
    await repo.problems(ADMIN);
    expect(lignes()).toHaveLength(2);
  });

  it("deux jeux de dépôts (deux paquets Next) : chacun sa panne, une ligne chacun", async () => {
    const { db } = fausseBase({ kind: "erreur", erreur: { code: "ECONNREFUSED" } });
    const a = createDataAccess(db).databaseCompatibility;
    const b = createDataAccess(db).databaseCompatibility;
    await a.problems(ADMIN);
    await a.problems(ADMIN);
    await b.problems(ADMIN);
    await b.problems(ADMIN);
    expect(lignes()).toHaveLength(2);
  });

  it("cent affichages pendant une longue panne : une seule ligne", async () => {
    const { db } = fausseBase({ kind: "erreur", erreur: { code: "ECONNREFUSED" } });
    const repo = databaseCompatibilityRepository(db);
    for (let i = 0; i < 100; i++) await repo.problems(ADMIN);
    expect(lignes()).toHaveLength(1);
  });
});

describe("garde", () => {
  it.each<[string, AccessContext]>([
    ["commerçant", { userId: "u", role: "client", clientId: "client-b" }],
    ["commerçant sans client", { userId: "u", role: "client", clientId: null }],
    ["admin dans l'espace d'un client", { userId: "admin-1", role: "admin", clientId: null, actingAsClientId: "client-b" }],
  ])("%s : refusé avant toute lecture, même pendant que la base se tait (pas d'attente de 3 s)", async (_, ctx) => {
    vi.useFakeTimers();
    const { db, etat } = fausseBase({ kind: "muette" });
    await expect(databaseCompatibilityRepository(db).problems(ctx)).rejects.toThrow(AccessDeniedError);
    expect(etat.lectures).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(lignes()).toEqual([]);
  });
});
