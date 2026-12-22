// T14zg (QA) : conseil du journal selon le fournisseur de langue, cas limites.
// Casse et valeurs bizarres du fournisseur (`datlocprovider`), locale builtin
// (`datlocale`) courte, vide, piégée ou très longue ; une ligne par problème ;
// mêmes lignes au démarrage de l'app (`exitOnOutdatedDatabase`) et du worker
// (`checkPostgresDatabase`). Réglages injectés (requête simulée), état de la
// base simulé pour l'app et le worker.
import { afterEach, describe, expect, it, vi } from "vitest";
import { exitOnOutdatedDatabase } from "@/server/auth/startup";
import { checkPostgresDatabase } from "@/worker/database-check";
import type { Logger } from "@/worker/deps";
import { checkDatabaseCompatibility, databaseProblemMessage, databaseProblems, type DatabaseProblem, type DatabaseSettings } from "./compatibility";
import { compatibilityLogLines, type PostgresDatabaseState } from "./migration-state";

const lireEtat = vi.hoisted(() => vi.fn<(url: string, timeoutMs?: number) => Promise<PostgresDatabaseState>>());
vi.mock("./migration-state", async (original) => ({
  ...(await original<typeof import("./migration-state")>()),
  readPostgresMigrationState: lireEtat,
}));

afterEach(() => {
  vi.unstubAllEnvs();
  lireEtat.mockReset();
});

const URL_PG = "postgres://gerant_base:Mdp-Factice@hote.example.com:5432/tevee";
const RESTORE = "puis restaurez-y une sauvegarde (guide d'installation, « Revenir en arrière »)";
// T96a : conseil complété (createdb --template=template0 --encoding=UTF8, C.UTF-8 avant fr_FR.UTF-8).
const builtinC = (locale: string) =>
  `base au fournisseur de langue « builtin » avec la locale « ${locale} » : la recherche de la médiathèque ne reconnaît pas les majuscules accentuées ` +
  "(« CRÈME » ne trouve pas « Crème »). Créez une base avec « createdb --template=template0 --encoding=UTF8 --locale-provider=builtin --builtin-locale=C.UTF-8 <nom_de_la_nouvelle_base> » " +
  `(ou « createdb --template=template0 --encoding=UTF8 --locale-provider=libc --locale=C.UTF-8 <nom_de_la_nouvelle_base> » ; remplacez <nom_de_la_nouvelle_base> par le nom de la base à créer ; fr_FR.UTF-8 convient aussi à la place de C.UTF-8, si le serveur la connaît), ${RESTORE}.`;
const BUILTIN_ILLISIBLE =
  "locale de la base illisible (fournisseur de langue « builtin ») : vérifiez qu'elle ne vaut pas C " +
  "(« SELECT datlocale FROM pg_database WHERE datname = current_database(); »), " +
  "sinon la recherche de la médiathèque ne reconnaît pas les majuscules accentuées.";
// T96a : conseil complété (createdb --template=template0 --encoding=UTF8, C.UTF-8 avant fr_FR.UTF-8).
const libcC = (ctype: string) =>
  `base avec LC_CTYPE « ${ctype} » : la recherche de la médiathèque ne reconnaît pas les majuscules accentuées (« CRÈME » ne trouve pas « Crème »). ` +
  `Créez une base avec « createdb --template=template0 --encoding=UTF8 --lc-ctype=C.UTF-8 <nom_de_la_nouvelle_base> » (remplacez <nom_de_la_nouvelle_base> par le nom de la base à créer ; fr_FR.UTF-8 convient aussi à la place de C.UTF-8, si le serveur la connaît), ${RESTORE}.`;
const LIBC_ILLISIBLE =
  "réglage LC_CTYPE de la base illisible : vérifiez qu'il ne vaut ni C ni POSIX (« SELECT datctype FROM pg_database WHERE datname = current_database(); »), " +
  "sinon la recherche de la médiathèque ne reconnaît pas les majuscules accentuées.";

/** Réglages d'une base saine, sauf ce que le test change. */
const base = (settings: Partial<DatabaseSettings>): DatabaseSettings => ({ version: "170002", encoding: "UTF8", ctype: "fr_FR.UTF-8", ...settings });
const lignes = async (settings: Partial<DatabaseSettings>) =>
  compatibilityLogLines(await checkDatabaseCompatibility(async () => [{ ...base(settings) }]));
const uppercase = (settings: Partial<DatabaseSettings>) => databaseProblems(base(settings)).filter((p) => p.kind === "uppercase");

/** Une ligne builtin ne parle jamais du réglage libc. */
const SANS_LIBC = /LC_CTYPE|--lc-ctype|datctype|POSIX/;

describe("casse et valeur du fournisseur", () => {
  it.each(["b", "B", " B ", "b "])("fournisseur %j : règle builtin (la locale compte, LC_CTYPE ignoré)", async (provider) => {
    // LC_CTYPE C ignoré, locale builtin saine : rien.
    expect(uppercase({ provider, ctype: "C", locale: "C.UTF-8" })).toEqual([]);
    // LC_CTYPE sain, locale builtin C : problème builtin.
    expect(uppercase({ provider, ctype: "fr_FR.UTF-8", locale: "C" })).toEqual([{ kind: "uppercase", setting: "C", provider: "builtin" }]);
    expect(await lignes({ provider, ctype: "POSIX", locale: "C" })).toEqual([builtinC("C")]);
  });

  it.each(["c", "C", " c "])("fournisseur libc %j : règle LC_CTYPE, pas de champ provider, conseil libc", async (provider) => {
    const problems = uppercase({ provider, ctype: "POSIX", locale: "C" });
    expect(problems).toEqual([{ kind: "uppercase", setting: "POSIX" }]);
    expect(problems[0]).not.toHaveProperty("provider");
    expect(uppercase({ provider, ctype: "fr_FR.UTF-8", locale: "C" })).toEqual([]);
    expect(await lignes({ provider, ctype: "C", locale: "C.UTF-8" })).toEqual([libcC("C")]);
  });

  it.each(["i", "I", " i "])("fournisseur ICU %j : jamais signalé, quels que soient LC_CTYPE et la locale", async (provider) => {
    for (const [ctype, locale] of [["C", "C"], [null, null], ["POSIX", ""], ["", "<C>"]] as const) {
      expect(uppercase({ provider, ctype, locale })).toEqual([]);
      expect(await lignes({ provider, ctype, locale })).toEqual([]);
    }
  });

  // Mots entiers (le vrai `datlocprovider` n'a qu'une lettre) : valeur inconnue,
  // donc règle libc documentée (« absent ou inconnu → LC_CTYPE »).
  it.each<unknown>(["BUILTIN", "builtin", "ICU", "libc", "bb", "x", "", "   ", null, undefined, 98, ["b"], { b: 1 }, "b\u0000", "<b>"])(
    "fournisseur inconnu ou illisible %j : règle libc (LC_CTYPE), jamais le conseil builtin",
    async (provider) => {
      expect(uppercase({ provider, ctype: "C", locale: "C.UTF-8" })).toEqual([{ kind: "uppercase", setting: "C" }]);
      expect(uppercase({ provider, ctype: "fr_FR.UTF-8", locale: "C" })).toEqual([]);
      const lines = await lignes({ provider, ctype: null, locale: "C" });
      expect(lines).toEqual([LIBC_ILLISIBLE]);
      expect(lines.join("\n")).not.toMatch(/builtin|datlocale/);
    },
  );
});

describe("locale builtin", () => {
  it.each([
    ["C", "C"],
    ["c", "c"],
    [" C ", "C"],
    ["\tc\n", "c"],
  ])("locale %j : problème builtin, valeur montrée %j, conseil --builtin-locale", async (locale, shown) => {
    expect(uppercase({ provider: "b", locale })).toEqual([{ kind: "uppercase", setting: shown, provider: "builtin" }]);
    const lines = await lignes({ provider: "b", locale });
    expect(lines).toEqual([builtinC(shown)]);
    expect(lines[0]).toContain("--builtin-locale=C.UTF-8");
    expect(lines[0]).toContain("--locale-provider=builtin");
    expect(lines[0]).not.toMatch(SANS_LIBC);
  });

  // PostgreSQL 17 n'accepte que C et C.UTF-8 pour builtin (PG_UNICODE_FAST
  // en 18) : POSIX n'existe pas pour ce fournisseur, rien à signaler.
  it.each(["C.UTF-8", "c.utf-8", "C.UTF8", "PG_UNICODE_FAST", "POSIX", "posix", "C.", "CC", "fr_FR.UTF-8"])(
    "locale %j : rien à signaler",
    async (locale) => {
      expect(uppercase({ provider: "b", ctype: "C", locale })).toEqual([]);
      expect(await lignes({ provider: "b", ctype: "C", locale })).toEqual([]);
    },
  );

  it.each<[string, unknown]>([
    ["vide", ""],
    ["espaces", "   "],
    ["null", null],
    ["absente", undefined],
    ["nombre", 67],
    ["objet", { locale: "C" }],
    ["tableau", ["C"]],
    ["caractère de contrôle", "C\u0007"],
    ["échappement terminal", "\u001b[31mC"],
    ["retour à la ligne au milieu", "C\nAttention : faux message"],
    ["balise", "<script>C</script>"],
    ["guillemets", "C » ; rm -rf « x"],
    ["invisible", "C\u200b"],
    ["65 caractères", "C".repeat(65)],
    ["très longue", `C.UTF-8${"x".repeat(10_000)}`],
  ])("locale %s : illisible, commande qui lit datlocale, valeur jamais recopiée", async (_, locale) => {
    expect(uppercase({ provider: "b", locale })).toEqual([{ kind: "uppercase", setting: null, provider: "builtin" }]);
    const lines = await lignes({ provider: "b", ctype: "C", locale });
    expect(lines).toEqual([BUILTIN_ILLISIBLE]);
    expect(lines[0]).not.toMatch(SANS_LIBC);
    expect(lines[0]).not.toMatch(/xxxx|<script|rm -rf|faux message|\u001b|\u0007|\u200b/);
  });

  it("64 caractères pile : lisible, pas C, rien à signaler", async () => {
    const locale = `C.${"x".repeat(62)}`;
    expect(locale).toHaveLength(64);
    expect(await lignes({ provider: "b", locale })).toEqual([]);
  });

  it("problème builtin construit à la main avec une valeur montrable : message builtin, jamais libc", () => {
    for (const ctype of ["C", "c", "valeur-quelconque"]) {
      const message = databaseProblemMessage({ kind: "uppercase", setting: ctype, provider: "builtin" });
      expect(message).toBe(builtinC(ctype));
      expect(message).not.toMatch(SANS_LIBC);
    }
    expect(databaseProblemMessage({ kind: "uppercase", setting: null, provider: "builtin" })).toBe(BUILTIN_ILLISIBLE);
  });
});

describe("une ligne par problème", () => {
  it("PostgreSQL 12 (fournisseur builtin impossible mais lu tel quel), LATIN1, locale C : trois lignes, dans l'ordre", async () => {
    const lines = await lignes({ version: "120000", encoding: "LATIN1", provider: "b", locale: "C" });
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe("PostgreSQL 12 : la recherche de la médiathèque ne marchera pas, passez à PostgreSQL 13 ou plus.");
    expect(lines[1]).toMatch(/^base en LATIN1 et non en UTF8 : /);
    expect(lines[2]).toBe(builtinC("C"));
    for (const line of lines) expect(line).not.toMatch(/[\r\n]/);
  });

  it("tout illisible avec builtin : trois lignes « illisible », une seule sur la locale", async () => {
    const lines = await lignes({ version: "x", encoding: "", ctype: "C", provider: "b", locale: "" });
    expect(lines).toHaveLength(3);
    expect(lines.filter((l) => l.includes("datlocale"))).toHaveLength(1);
    expect(lines.filter((l) => /LC_CTYPE|datctype/.test(l))).toHaveLength(0);
    expect(lines[2]).toBe(BUILTIN_ILLISIBLE);
  });

  it("jamais deux problèmes « majuscules » pour une même base (builtin et libc à la fois)", () => {
    for (const provider of ["b", "c", "i", null, "B", "x"]) {
      for (const [ctype, locale] of [["C", "C"], [null, null], ["POSIX", ""]] as const) {
        expect(uppercase({ provider, ctype, locale }).length).toBeLessThanOrEqual(1);
      }
    }
  });

  it("panne de lecture : une seule ligne, quel que soit le fournisseur demandé", async () => {
    const check = await checkDatabaseCompatibility(async () => {
      throw Object.assign(new Error(`panne ${URL_PG}`), { code: "ECONNRESET" });
    });
    const lines = compatibilityLogLines(check);
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toMatch(/builtin|Mdp-Factice/);
  });
});

function journal() {
  const lignes = { info: [] as string[], warn: [] as string[], error: [] as string[] };
  const logger: Logger = {
    info: (m) => void lignes.info.push(m),
    warn: (m) => void lignes.warn.push(m),
    error: (m) => void lignes.error.push(m),
  };
  return { lignes, logger };
}
const etat = (problems: DatabaseProblem[], status: "current" | "newer" = "current"): PostgresDatabaseState => ({
  status,
  compatibility: { ok: true, problems },
});
const BUILTIN_TROIS = databaseProblems({ version: "120000", encoding: "SQL_ASCII", ctype: "fr_FR.UTF-8", provider: "B", locale: "c" });

describe("worker : mêmes lignes builtin", () => {
  it("trois problèmes dont builtin : trois lignes « Attention : », la dernière builtin, démarrage accepté", async () => {
    const { lignes, logger } = journal();
    expect(await checkPostgresDatabase(URL_PG, logger, vi.fn(async () => etat(BUILTIN_TROIS)))).toBeNull();
    expect(lignes.error).toEqual([]);
    expect(lignes.warn).toHaveLength(3);
    expect(lignes.warn[2]).toBe(`Attention : ${builtinC("c")}`);
    // T97a : le conseil d'encodage (ligne 2) reprend la commande libc `--lc-ctype`
    // (il ne connaît pas le fournisseur) ; les autres lignes n'en parlent jamais.
    expect(lignes.warn[1]).toBe(`Attention : ${databaseProblemMessage({ kind: "encoding", encoding: "SQL_ASCII" })}`);
    expect([lignes.warn[0], lignes.warn[2]].join("\n")).not.toMatch(/LC_CTYPE|--lc-ctype/);
  });

  it("locale illisible : une ligne datlocale ; base plus récente : l'avertissement en plus", async () => {
    const { lignes, logger } = journal();
    const problems = databaseProblems({ version: "170002", encoding: "UTF8", ctype: "C", provider: "b", locale: null });
    expect(await checkPostgresDatabase(URL_PG, logger, vi.fn(async () => etat(problems, "newer")))).toBeNull();
    expect(lignes.warn).toHaveLength(2);
    expect(lignes.warn[1]).toBe(`Attention : ${BUILTIN_ILLISIBLE}`);
  });

  it("base en retard : refus T63, aucune ligne builtin", async () => {
    const { lignes, logger } = journal();
    const read = vi.fn(async (): Promise<PostgresDatabaseState> => ({ status: "late", missing: 1, compatibility: { ok: true, problems: BUILTIN_TROIS } }));
    expect(await checkPostgresDatabase(URL_PG, logger, read)).toMatch(/^Le worker ne démarre pas\. /);
    expect(lignes.warn).toEqual([]);
  });
});

describe("démarrage de l'app : mêmes lignes builtin", () => {
  it("trois problèmes dont builtin : l'app démarre, trois lignes, la dernière builtin", async () => {
    vi.stubEnv("DATABASE_URL", URL_PG);
    lireEtat.mockResolvedValue(etat(BUILTIN_TROIS));
    const warn: string[] = [];
    const exit = vi.fn();
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await exitOnOutdatedDatabase(exit, (m) => void warn.push(m), { totalMs: 200, attemptMs: 50, pauseMs: 20 });
      expect(exit).not.toHaveBeenCalled();
      expect(error).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }
    expect(warn).toHaveLength(3);
    expect(warn[2]).toBe(`Attention : ${builtinC("c")}`);
  });

  it("libc en locale C : ligne libc exacte, mot pour mot", async () => {
    vi.stubEnv("DATABASE_URL", URL_PG);
    lireEtat.mockResolvedValue(etat(databaseProblems({ version: "160004", encoding: "UTF8", ctype: "C", provider: "c", locale: null })));
    const warn: string[] = [];
    await exitOnOutdatedDatabase(vi.fn(), (m) => void warn.push(m), { totalMs: 200, attemptMs: 50, pauseMs: 20 });
    expect(warn).toEqual([`Attention : ${libcC("C")}`]);
  });
});
