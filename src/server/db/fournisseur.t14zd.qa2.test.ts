// T14zd (QA, tour 2) : règle du fournisseur de langue (`datlocprovider` :
// `i` ICU, `b` builtin, `c` libc) et de la locale builtin (`datlocale`), sur
// des valeurs normales, vides, inconnues ou piégées. Puis lecture sur un vrai
// PostgreSQL quand il est installé (sinon sauté).
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { demarrerPostgres, POSTGRES_BIN, type PostgresReel } from "@/test-utils/postgres-reel";
import { checkDatabaseCompatibility, DATABASE_SETTINGS_QUERY, databaseProblems, type DatabaseSettings } from "./compatibility";
import { EXPECTED_MIGRATIONS, readPostgresMigrationState } from "./migration-state";

const base = (ctype: unknown, provider?: unknown, locale?: unknown): DatabaseSettings => ({
  version: "170002",
  encoding: "UTF8",
  ctype,
  provider,
  locale,
});
const MAJ = (ctype: string | null) => [{ kind: "uppercase", setting: ctype }];
/** T14zg : fournisseur builtin, le problème le dit (conseil différent) ; champ provider ajouté, décision du Chef. */
const MAJ_BUILTIN = (ctype: string | null) => [{ kind: "uppercase", setting: ctype, provider: "builtin" }];

describe("ICU (`i`) : jamais signalé, quel que soit LC_CTYPE", () => {
  it.each<unknown>(["i", "I", " i ", "\ti\n"])("fournisseur %j", (provider) => {
    for (const ctype of ["C", "POSIX", "", null, "\u0000", 42]) expect(databaseProblems(base(ctype, provider))).toEqual([]);
  });

  it("ICU n'efface pas les autres problèmes (version, encodage)", () => {
    expect(databaseProblems({ version: "120000", encoding: "LATIN1", ctype: "C", provider: "i" })).toEqual([
      { kind: "version", version: "12" },
      { kind: "encoding", encoding: "LATIN1" },
    ]);
  });

  it("locale builtin illisible ignorée en ICU", () => {
    expect(databaseProblems(base("C", "i", "\u202eC"))).toEqual([]);
  });
});

describe("builtin (`b`) : la locale builtin décide, pas LC_CTYPE", () => {
  it.each<[unknown, unknown, unknown]>([
    ["C", "fr_FR.UTF-8", MAJ_BUILTIN("C")], // T14zg : champ provider ajouté, décision du Chef
    [" c ", "fr_FR.UTF-8", MAJ_BUILTIN("c")], // T14zg : champ provider ajouté, décision du Chef
    ["C.UTF-8", "C", []],
    ["c.utf-8", "POSIX", []],
    ["PG_UNICODE_FAST", "C", []],
  ])("locale %j, LC_CTYPE %j → %j", (locale, ctype, attendu) => {
    expect(databaseProblems(base(ctype, "b", locale))).toEqual(attendu);
    expect(databaseProblems(base(ctype, "B", locale))).toEqual(attendu);
  });

  it.each<unknown>([undefined, null, "", "   ", "C\u0000", "\u200bC", "C\u202e", "x".repeat(65), 67, ["C"], { toString: () => "C" }])(
    "locale illisible %j → problème « à vérifier » (null), jamais la valeur brute",
    (locale) => {
      expect(databaseProblems(base("fr_FR.UTF-8", "b", locale))).toEqual(MAJ_BUILTIN(null)); // T14zg : champ provider ajouté, décision du Chef
    },
  );
});

describe("libc (`c`), absent, vide, inconnu ou piégé : règle LC_CTYPE (prudente)", () => {
  it.each<unknown>([
    "c",
    "C",
    undefined, // PostgreSQL < 15
    null,
    "",
    "  ",
    "x",
    "icu", // nom complet : pas la valeur de pg_database, on reste prudent
    "libc",
    "builtin",
    "ii",
    "i\u0000",
    "\u200bi",
    "i\u202e",
    "\u0456", // i cyrillique
    "\uff49", // i pleine chasse
    "b\u0000",
    105, // code de « i »
    ["i"],
    { toString: () => "i" },
    true,
  ])("fournisseur %j : LC_CTYPE C signalé, fr_FR.UTF-8 accepté, locale builtin ignorée", (provider) => {
    expect(databaseProblems(base("C", provider))).toEqual(MAJ("C"));
    expect(databaseProblems(base("POSIX", provider, "C.UTF-8"))).toEqual(MAJ("POSIX"));
    expect(databaseProblems(base("fr_FR.UTF-8", provider, "C"))).toEqual([]);
    expect(databaseProblems(base("C.UTF-8", provider))).toEqual([]);
  });
});

describe("checkDatabaseCompatibility : colonnes provider / locale reprises de la ligne", () => {
  const ligne = (row: Record<string, unknown>) => checkDatabaseCompatibility(async () => [row]);

  it("ICU avec LC_CTYPE C → rien ; builtin C → signalé ; colonnes absentes (vieux PostgreSQL) → règle LC_CTYPE", async () => {
    expect(await ligne({ version: "160004", encoding: "UTF8", ctype: "C", provider: "i", locale: null })).toEqual({ ok: true, problems: [] });
    expect(await ligne({ version: "170002", encoding: "UTF8", ctype: "C.UTF-8", provider: "b", locale: "C" })).toEqual({
      ok: true,
      problems: MAJ_BUILTIN("C"), // T14zg : champ provider ajouté, décision du Chef
    });
    expect(await ligne({ version: "140010", encoding: "UTF8", ctype: "C" })).toEqual({ ok: true, problems: MAJ("C") });
  });

  it("la requête lit le fournisseur et la locale via to_jsonb (pas de colonne nommée qui ferait échouer avant PostgreSQL 15/17)", () => {
    expect(DATABASE_SETTINGS_QUERY).toMatch(/to_jsonb\(d\) ->> 'datlocprovider'/);
    expect(DATABASE_SETTINGS_QUERY).toMatch(/to_jsonb\(d\) ->> 'datlocale'/);
    expect(DATABASE_SETTINGS_QUERY.replace(/'datlocprovider'|'datlocale'/g, "")).not.toMatch(/datlocprovider|datlocale|daticulocale/);
  });
});

describe.skipIf(!POSTGRES_BIN)("vrai PostgreSQL : fournisseur de langue", () => {
  let pg: PostgresReel;
  beforeAll(async () => {
    pg = await demarrerPostgres("MotDePasseFactice14zdQa2");
    await pg.admin(
      `create database icu_c owner ${pg.utilisateur} template template0 encoding 'UTF8' locale_provider icu icu_locale 'fr' lc_ctype 'C' lc_collate 'C'`,
    );
    await pg.admin(
      `create database icu_posix owner ${pg.utilisateur} template template0 encoding 'UTF8' locale_provider icu icu_locale 'und' lc_ctype 'POSIX' lc_collate 'POSIX'`,
    );
    await pg.admin(`create database libc_c owner ${pg.utilisateur} template template0 encoding 'UTF8' locale_provider libc lc_ctype 'C' lc_collate 'C'`);
    for (const nom of ["icu_c", "icu_posix", "libc_c"]) {
      await executer(nom, [
        "create schema drizzle",
        "create table drizzle.__drizzle_migrations (id serial primary key, hash text not null, created_at bigint)",
        `insert into drizzle.__drizzle_migrations (hash, created_at) values ('x', ${Math.max(...EXPECTED_MIGRATIONS)})`,
      ]);
    }
  }, 90_000);
  afterAll(() => pg?.arreter());

  async function executer(nom: string, requetes: string[]) {
    const client = postgres(pg.url(nom), { max: 1, onnotice: () => {} });
    try {
      const resultats: Record<string, unknown>[][] = [];
      for (const r of requetes) resultats.push([...(await client.unsafe(r))] as Record<string, unknown>[]);
      return resultats;
    } finally {
      await client.end({ timeout: 1 });
    }
  }

  it("la requête des réglages ne lève pas (compte ordinaire) et rend le fournisseur ; datlocale absente avant 17 → null", async () => {
    const [[icu]] = await executer("icu_c", [DATABASE_SETTINGS_QUERY]);
    const [[libc]] = await executer("libc_c", [DATABASE_SETTINGS_QUERY]);
    const version = Number(icu.version);
    expect(icu).toMatchObject({ encoding: "UTF8", ctype: "C", provider: "i" });
    expect(libc).toMatchObject({ encoding: "UTF8", ctype: "C", provider: "c" });
    if (version < 170000) {
      expect(icu.locale).toBeNull();
      expect(libc.locale).toBeNull();
    }
  });

  it("ICU avec LC_CTYPE C ou POSIX : lower() marche et rien n'est signalé", async () => {
    for (const nom of ["icu_c", "icu_posix"]) {
      expect((await executer(nom, ["select lower('CRÈME') as l, 'Crème' ilike 'CRÈME' as i"]))[0]).toEqual([{ l: "crème", i: true }]);
      expect(await readPostgresMigrationState(pg.url(nom))).toEqual({ status: "current", compatibility: { ok: true, problems: [] } });
    }
  });

  it("libc avec LC_CTYPE C : lower() rate « È », et c'est signalé", async () => {
    expect((await executer("libc_c", ["select lower('CRÈME') as l"]))[0]).toEqual([{ l: "crÈme" }]);
    expect((await readPostgresMigrationState(pg.url("libc_c"))).compatibility).toEqual({ ok: true, problems: MAJ("C") });
  });
});
