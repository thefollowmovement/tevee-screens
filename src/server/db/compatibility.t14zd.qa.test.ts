// T14zd (QA) : cas limites des règles de compatibilité de la base avec la
// recherche de la médiathèque, des lignes du journal, et lecture contre un
// vrai PostgreSQL quand il est installé (sinon sauté).
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { demarrerPostgres, POSTGRES_BIN, type PostgresReel } from "@/test-utils/postgres-reel";
import {
  checkDatabaseCompatibility,
  databaseProblemMessage,
  databaseProblems,
  type DatabaseProblem,
  type DatabaseSettings,
} from "./compatibility";
import { compatibilityLogLines, EXPECTED_MIGRATIONS, readPostgresMigrationState } from "./migration-state";

const OK: DatabaseSettings = { version: "160004", encoding: "UTF8", ctype: "fr_FR.UTF-8" };
const avec = (settings: Partial<DatabaseSettings>) => databaseProblems({ ...OK, ...settings });

// Caractères de contrôle et invisibles, écrits en échappements.
const CONTROLE = "\u0000\u0007\u001b[31m\u0008\r\n\u007f\u009b\u200b\u202e\u2028";

describe("version : valeurs limites", () => {
  it.each<[unknown, DatabaseProblem[]]>([
    ["130000", []],
    [130000, []],
    ["129999", [{ kind: "version", version: "12" }]],
    ["99999", [{ kind: "version", version: "9.99" }]],
    ["100000", [{ kind: "version", version: "10" }]],
    ["90000", [{ kind: "version", version: "9.0" }]],
    ["80417", [{ kind: "version", version: "8.4" }]],
    ["1", [{ kind: "version", version: "0.0" }]],
    ["0130000", []],
    ["\t130000\n", []],
    ["999999999", []],
    [Number.MAX_SAFE_INTEGER, []],
  ])("%j → %j", (version, expected) => {
    expect(avec({ version })).toEqual(expected);
  });

  it.each<unknown>([
    "-1",
    "-130000",
    -130000,
    0,
    "0",
    "000000",
    "1000000000",
    "99999999999999999999",
    Number.MAX_SAFE_INTEGER + 1,
    Number.POSITIVE_INFINITY,
    1e300,
    130000.5,
    "130000.0",
    "1.3e5",
    "0x1fbd0",
    "16.4",
    "130000abc",
    "abc130000",
    "13 0000",
    "١٣٠٠٠٠",
    `130000${CONTROLE}`,
    BigInt(130000),
    true,
    [130000],
    { valueOf: () => 130000 },
  ])("illisible %s → problème « à vérifier » (null), jamais la valeur brute", (version) => {
    expect(avec({ version })).toEqual([{ kind: "version", version: null }]);
  });
});

describe("encodage : valeurs limites", () => {
  it.each<unknown>(["UTF8", "utf8", "Utf8", " UTF8 ", "\tUTF8\n", "UTF8\u00a0"])("%j accepté", (encoding) => {
    expect(avec({ encoding })).toEqual([]);
  });

  it.each<[unknown, string]>([
    ["UTF-8", "UTF-8"],
    ["utf-8", "utf-8"],
    ["UTF16", "UTF16"],
    ["WIN1252", "WIN1252"],
    ["EUC_JP", "EUC_JP"],
    ["MULE_INTERNAL", "MULE_INTERNAL"],
    [" LATIN9 ", "LATIN9"],
    ["UTF8 UTF8", "UTF8 UTF8"],
  ])("%j → problème avec %j", (encoding, shown) => {
    expect(avec({ encoding })).toEqual([{ kind: "encoding", encoding: shown }]);
  });

  it.each<unknown>([`UTF8${CONTROLE}`, "UTF8\u0000", "<script>x</script>", "UTF8;drop", "é", "x".repeat(65), ["UTF8"], 8])(
    "dangereux ou illisible %j → problème « à vérifier », sans la valeur",
    (encoding) => {
      expect(avec({ encoding })).toEqual([{ kind: "encoding", encoding: null }]);
    },
  );
});

describe("LC_CTYPE : valeurs limites", () => {
  it.each<unknown>([
    "C.UTF-8",
    "C.utf8",
    "c.utf8",
    "POSIX.UTF-8",
    "posix.utf8",
    "fr_FR.UTF-8",
    "fr_FR.utf8",
    "fr_FR",
    "fr_FR@euro",
    "French_France.1252",
    "en-US",
    "C C",
    "CC",
    "POSIXX",
    "x".repeat(64),
  ])("%j accepté (ni C ni POSIX)", (ctype) => {
    expect(avec({ ctype })).toEqual([]);
  });

  it.each<[unknown, string]>([
    ["C", "C"],
    ["c", "c"],
    ["POSIX", "POSIX"],
    ["Posix", "Posix"],
    ["  C  ", "C"],
    ["\tPOSIX\n", "POSIX"],
    ["C\u00a0", "C"],
    ["\u3000POSIX", "POSIX"],
  ])("%j → problème avec %j", (ctype, shown) => {
    expect(avec({ ctype })).toEqual([{ kind: "uppercase", setting: shown }]);
  });

  it.each<unknown>([`C${CONTROLE}`, "C\u0000", "C\u200b", "\u202eXISOP", "<img src=x onerror=1>", "C'; --", "x".repeat(65), ["C"]])(
    "dangereux ou illisible %j → problème « à vérifier », sans la valeur",
    (ctype) => {
      expect(avec({ ctype })).toEqual([{ kind: "uppercase", setting: null }]);
    },
  );
});

describe("plusieurs problèmes à la fois", () => {
  it.each<[DatabaseSettings, string[]]>([
    [{ version: "120000", encoding: "UTF8", ctype: "C" }, ["version", "uppercase"]],
    [{ version: "160004", encoding: "SQL_ASCII", ctype: "POSIX" }, ["encoding", "uppercase"]],
    [{ version: "90624", encoding: "LATIN1", ctype: "fr_FR" }, ["version", "encoding"]],
    [{ version: null, encoding: null, ctype: null }, ["version", "encoding", "uppercase"]],
    [{ version: CONTROLE, encoding: CONTROLE, ctype: CONTROLE }, ["version", "encoding", "uppercase"]],
  ])("%j → %j, chaque type une seule fois, dans l'ordre", (settings, kinds) => {
    expect(databaseProblems(settings).map((p) => p.kind)).toEqual(kinds);
  });

  it("ligne rendue avec des colonnes en trop ou des majuscules : seules les trois colonnes attendues comptent", async () => {
    const check = await checkDatabaseCompatibility(async () => [
      { VERSION: "120000", Encoding: "LATIN1", version: "160004", encoding: "UTF8", ctype: "C.UTF-8", autre: "C" },
      { version: "120000", encoding: "LATIN1", ctype: "C" },
    ]);
    expect(check).toEqual({ ok: true, problems: [] });
  });

  it.each<[string, () => Promise<readonly Record<string, unknown>[]>]>([
    ["rejet sans erreur", () => Promise.reject(undefined)],
    ["levée synchrone", () => {
      throw new Error("x");
    }],
    ["résultat non itérable", async () => undefined as never],
    ["résultat nul", async () => null as never],
  ])("lecture bizarre (%s) : ne lève jamais", async (_, query) => {
    const check = await checkDatabaseCompatibility(query);
    expect(check.ok).toBe(false);
  });

  it("une ligne vide ou nulle : tout est à vérifier, sans exception", async () => {
    for (const row of [{}, null, undefined]) {
      const check = await checkDatabaseCompatibility(async () => [row as never]);
      expect(check).toEqual({
        ok: true,
        problems: [
          { kind: "version", version: null },
          { kind: "encoding", encoding: null },
          { kind: "uppercase", setting: null },
        ],
      });
    }
  });
});

// Détecte tout caractère de contrôle ou invisible dans une ligne de journal.
const INVISIBLE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/;

describe("lignes du journal", () => {
  it("valeurs pleines de caractères de contrôle : rien de brut dans le journal, une ligne lisible par problème", async () => {
    const check = await checkDatabaseCompatibility(async () => [
      { version: `12${CONTROLE}`, encoding: `LATIN1${CONTROLE}`, ctype: `C${CONTROLE}` },
    ]);
    const lines = compatibilityLogLines(check);
    expect(lines).toHaveLength(3);
    for (const line of lines) {
      expect(line).not.toMatch(INVISIBLE);
      expect(line).not.toContain("[31m");
      expect(line).toMatch(/illisible/);
    }
  });

  it("panne avec un code piégé (caractères de contrôle) ou un message qui cite le mot de passe : ligne propre", () => {
    for (const error of [
      Object.assign(new Error("mdp Secret-Factice"), { code: `28P01${CONTROLE}` }),
      Object.assign(new Error("mdp Secret-Factice"), { code: "x".repeat(500) }),
      { code: 42, message: "Secret-Factice" },
      "Secret-Factice",
      null,
    ]) {
      const lines = compatibilityLogLines({ ok: false, error });
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(/^impossible de vérifier que la base convient à la recherche de la médiathèque\u00a0: /);
      expect(lines[0]).not.toMatch(INVISIBLE);
      expect(lines[0]).not.toContain("Secret-Factice");
      expect(lines[0].length).toBeLessThan(400);
    }
  });

  it("chaque message dit quoi faire, sans caractère invisible, et cite la valeur seulement si elle est sûre", () => {
    const problems: DatabaseProblem[] = [
      { kind: "version", version: "9.6" },
      { kind: "version", version: null },
      { kind: "encoding", encoding: "SQL_ASCII" },
      { kind: "encoding", encoding: null },
      { kind: "uppercase", setting: "POSIX" },
      { kind: "uppercase", setting: null },
    ];
    for (const problem of problems) {
      const line = databaseProblemMessage(problem);
      expect(line).not.toMatch(INVISIBLE);
      expect(line).not.toMatch(/undefined|null|\[object/);
      expect(line).toMatch(/médiathèque/);
    }
    expect(databaseProblemMessage({ kind: "version", version: "9.6" })).toContain("PostgreSQL 9.6");
    expect(databaseProblemMessage({ kind: "uppercase", setting: "POSIX" })).toContain("« POSIX »");
  });
});

describe.skipIf(!POSTGRES_BIN)("vrai PostgreSQL : cas limites", () => {
  let pg: PostgresReel;
  beforeAll(async () => {
    pg = await demarrerPostgres("MotDePasseFactice14zdQa");
    await pg.admin(`create database base_posix owner ${pg.utilisateur} template template0 encoding 'UTF8' lc_ctype 'POSIX' lc_collate 'C'`);
    await pg.admin(`create database base_latin1 owner ${pg.utilisateur} template template0 encoding 'LATIN1' lc_ctype 'C' lc_collate 'C'`);
    await pg.admin(
      `create database base_icu owner ${pg.utilisateur} template template0 encoding 'UTF8' locale_provider icu icu_locale 'fr' lc_ctype 'C' lc_collate 'C'`,
    );
    await pg.creerBase("base_a_jour");
    // Toutes à jour (T63) : sur une base en retard, les réglages ne sont pas lus (tour 2).
    for (const base of ["base_a_jour", "base_posix", "base_latin1", "base_icu"]) {
      await executer(base, [
        "create schema drizzle",
        "create table drizzle.__drizzle_migrations (id serial primary key, hash text not null, created_at bigint)",
        `insert into drizzle.__drizzle_migrations (hash, created_at) values ('x', ${Math.max(...EXPECTED_MIGRATIONS)})`,
      ]);
    }
  }, 90_000);
  afterAll(() => pg?.arreter());

  async function executer(base: string, requetes: string[]) {
    const client = postgres(pg.url(base), { max: 1, onnotice: () => {} });
    try {
      const resultats: Record<string, unknown>[][] = [];
      for (const r of requetes) resultats.push([...(await client.unsafe(r))] as Record<string, unknown>[]);
      return resultats;
    } finally {
      await client.end({ timeout: 1 });
    }
  }

  // PostgreSQL range « POSIX » sous le nom « C » dans pg_database.
  it("base créée en POSIX : signalée (sous le nom C), et c'est vrai", async () => {
    expect((await executer("base_posix", ["select lower('CRÈME') as l"]))[0]).toEqual([{ l: "crÈme" }]);
    expect((await readPostgresMigrationState(pg.url("base_posix"))).compatibility).toEqual({
      ok: true,
      problems: [{ kind: "uppercase", setting: "C" }],
    });
  });

  it("base en LATIN1 : encodage et réglage signalés, et normalize y tombe bien en erreur", async () => {
    await expect(executer("base_latin1", ["select normalize('a', NFC)"])).rejects.toThrow();
    expect((await readPostgresMigrationState(pg.url("base_latin1"))).compatibility).toEqual({
      ok: true,
      problems: [
        { kind: "encoding", encoding: "LATIN1" },
        { kind: "uppercase", setting: "C" },
      ],
    });
  });

  it("base à jour : état « current » et lecture des réglages sur la même connexion", async () => {
    const state = await readPostgresMigrationState(pg.url("base_a_jour"));
    expect(state.status).toBe("current");
    expect(state.compatibility).toEqual({ ok: true, problems: [{ kind: "uppercase", setting: "C" }] });
  });

  // Base ICU (fournisseur de langue « icu ») avec un LC_CTYPE à C : lower()
  // suit ICU et passe bien « È » en « è ». Constat du tour 1 (faux
  // avertissement) corrigé au tour 2 : le fournisseur est lu, rien à signaler.
  it("base ICU avec LC_CTYPE C : lower marche, et rien n'est signalé (constat)", async () => {
    expect((await executer("base_icu", ["select lower('CRÈME') as l"]))[0]).toEqual([{ l: "crème" }]);
    expect((await readPostgresMigrationState(pg.url("base_icu"))).compatibility).toEqual({
      ok: true,
      problems: [],
    });
  });

  // En dernier : retire le droit de lire pg_database à tous (grappe propre à ce fichier).
  it("lecture des réglages refusée (droits) : état des migrations quand même lu, panne rendue sans lever", async () => {
    // Les droits d'un catalogue sont propres à chaque base : retrait dans base_a_jour.
    const su = postgres(`postgres://postgres:${pg.motDePasse}@127.0.0.1:${pg.port}/base_a_jour`, { max: 1, onnotice: () => {} });
    try {
      await su.unsafe("revoke select on pg_catalog.pg_database from public");
    } finally {
      await su.end({ timeout: 1 });
    }
    const state = await readPostgresMigrationState(pg.url("base_a_jour"));
    expect(state.status).toBe("current");
    expect(state.compatibility?.ok).toBe(false);
    const lines = compatibilityLogLines(state.compatibility);
    expect(lines).toEqual([expect.stringMatching(/^impossible de vérifier .*médiathèque\u00a0: droits insuffisants \(code 42501\)/)]);
    expect(lines[0]).not.toMatch(/MotDePasseFactice|gerant_base|127\.0\.0\.1/);
  });
});
