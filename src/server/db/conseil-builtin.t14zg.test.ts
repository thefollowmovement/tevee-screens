// T14zg : conseil du journal selon le fournisseur de langue. Base au
// fournisseur `builtin` (PostgreSQL 17) : `--lc-ctype` n'y change rien, le
// conseil parle de la locale builtin (`--builtin-locale`) et la commande de
// vérification lit `datlocale`. libc (et fournisseur absent) : conseil
// `--lc-ctype` (texte complété par T96a, puis T97a).
// Mêmes doubles que les tests T14zd : requête injectée (client simulé).
import { describe, expect, it } from "vitest";
import { checkDatabaseCompatibility, databaseProblemMessage, databaseProblems, type DatabaseSettings } from "./compatibility";
import { compatibilityLogLines } from "./migration-state";

const base = (settings: Partial<DatabaseSettings>): DatabaseSettings => ({ version: "170002", encoding: "UTF8", ctype: "C.UTF-8", ...settings });
const lignes = async (row: Record<string, unknown>) => {
  const check = await checkDatabaseCompatibility(async () => [row]);
  return compatibilityLogLines(check);
};

// T96a : conseil complété (createdb --template=template0 --encoding=UTF8, C.UTF-8 avant fr_FR.UTF-8).
// T97a : nom de base à remplacer à la fin de la commande.
const LIBC_C =
  "base avec LC_CTYPE « C »\u00a0: la recherche de la médiathèque ne reconnaît pas les majuscules accentuées (« CRÈME » ne trouve pas « Crème »). " +
  "Créez une base avec « createdb --template=template0 --encoding=UTF8 --lc-ctype=C.UTF-8 <nom_de_la_nouvelle_base> » (remplacez <nom_de_la_nouvelle_base> par le nom de la base à créer\u00a0; fr_FR.UTF-8 convient aussi à la place de C.UTF-8, si le serveur la connaît), puis restaurez-y une sauvegarde (guide d'installation, « Revenir en arrière »).";
const LIBC_ILLISIBLE =
  "réglage LC_CTYPE de la base illisible\u00a0: vérifiez qu'il ne vaut ni C ni POSIX (« SELECT datctype FROM pg_database WHERE datname = current_database(); »), " +
  "sinon la recherche de la médiathèque ne reconnaît pas les majuscules accentuées.";

describe("fournisseur builtin, locale C", () => {
  it.each(["b", "B", " b "])("fournisseur %j : problème marqué builtin, conseil --builtin-locale (ou libc), jamais --lc-ctype seul", async (provider) => {
    const [problem] = databaseProblems(base({ provider, locale: "C", ctype: "fr_FR.UTF-8" }));
    expect(problem).toEqual({ kind: "uppercase", setting: "C", provider: "builtin" });

    const [line, ...autres] = await lignes({ version: "170002", encoding: "UTF8", ctype: "fr_FR.UTF-8", provider, locale: "C" });
    expect(autres).toEqual([]);
    expect(line).toBe(
      "base au fournisseur de langue « builtin » avec la locale « C »\u00a0: la recherche de la médiathèque ne reconnaît pas les majuscules accentuées " +
        "(« CRÈME » ne trouve pas « Crème »). Créez une base avec « createdb --template=template0 --encoding=UTF8 --locale-provider=builtin --builtin-locale=C.UTF-8 <nom_de_la_nouvelle_base> » " +
        "(ou « createdb --template=template0 --encoding=UTF8 --locale-provider=libc --locale=C.UTF-8 <nom_de_la_nouvelle_base> »\u00a0; remplacez <nom_de_la_nouvelle_base> par le nom de la base à créer\u00a0; fr_FR.UTF-8 convient aussi à la place de C.UTF-8, si le serveur la connaît), puis restaurez-y une sauvegarde (guide d'installation, « Revenir en arrière »).",
    );
    expect(line).not.toMatch(/LC_CTYPE|--lc-ctype|datctype/i);
  });

  it("locale « c » en minuscule : montrée telle quelle", () => {
    expect(databaseProblemMessage({ kind: "uppercase", setting: "c", provider: "builtin" })).toMatch(/^base au fournisseur de langue « builtin » avec la locale « c »\u00a0: /);
  });

  it("locale builtin C.UTF-8 ou PG_UNICODE_FAST : rien à signaler (inchangé)", async () => {
    for (const locale of ["C.UTF-8", "PG_UNICODE_FAST"]) {
      expect(await lignes({ version: "170002", encoding: "UTF8", ctype: "C", provider: "b", locale })).toEqual([]);
    }
  });
});

describe("fournisseur builtin, locale illisible", () => {
  it.each([null, undefined, "", "<C>", "C\u0000"])("locale %j : commande qui lit datlocale (pas datctype)", async (locale) => {
    expect(databaseProblems(base({ provider: "b", locale }))).toEqual([{ kind: "uppercase", setting: null, provider: "builtin" }]);
    const lines = await lignes({ version: "170002", encoding: "UTF8", ctype: "C", provider: "b", locale });
    expect(lines).toEqual([
      "locale de la base illisible (fournisseur de langue « builtin »)\u00a0: vérifiez qu'elle ne vaut pas C " +
        "(« SELECT datlocale FROM pg_database WHERE datname = current_database(); »), " +
        "sinon la recherche de la médiathèque ne reconnaît pas les majuscules accentuées.",
    ]);
    expect(lines[0]).not.toMatch(/datctype|LC_CTYPE|POSIX/);
  });
});

describe("libc, fournisseur absent ou inconnu : conseil --lc-ctype, texte exact", () => {
  it.each(["c", undefined, null, "x"])("fournisseur %j, LC_CTYPE C : --lc-ctype ; illisible : datctype", async (provider) => {
    expect(databaseProblems(base({ provider, ctype: "C", locale: "C" }))).toEqual([{ kind: "uppercase", setting: "C" }]);
    expect(await lignes({ version: "160004", encoding: "UTF8", ctype: "C", provider, locale: "C" })).toEqual([LIBC_C]);
    expect(await lignes({ version: "160004", encoding: "UTF8", ctype: null, provider, locale: "C.UTF-8" })).toEqual([LIBC_ILLISIBLE]);
  });

  it("problème sans fournisseur (forme T14zd) : mêmes messages libc, mot pour mot", () => {
    expect(databaseProblemMessage({ kind: "uppercase", setting: "C" })).toBe(LIBC_C);
    expect(databaseProblemMessage({ kind: "uppercase", setting: null })).toBe(LIBC_ILLISIBLE);
  });

  it("ICU : toujours rien (inchangé)", async () => {
    expect(await lignes({ version: "170002", encoding: "UTF8", ctype: "C", provider: "i", locale: "C" })).toEqual([]);
  });
});
