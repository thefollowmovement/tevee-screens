// T97a (QA) : conseils base de données du journal (app et worker), pour TOUTES
// les combinaisons de réglages (version, encodage, fournisseur, LC_CTYPE,
// locale builtin, valeurs illisibles).
// - chaque commande `createdb` finit par le nom de base à remplacer, et le
//   message dit de le remplacer ;
// - une ligne libc ne parle jamais de builtin ; une ligne builtin ne donne
//   jamais `--lc-ctype` ;
// - « suivre le conseil » (réglages de la base recréée) ne redonne aucun
//   problème d'encodage ni de majuscules, pour libc comme pour builtin.
import { describe, expect, it } from "vitest";
import { databaseProblemMessage, databaseProblems, type DatabaseProblem, type DatabaseSettings } from "./compatibility";
import { compatibilityLogLines } from "./migration-state";

const NOM = "<nom_de_la_nouvelle_base>";

const VERSIONS: unknown[] = ["170002", "130000", "120004", "90624", 160001, null, "", "dix-sept", "17.2"];
const ENCODAGES: unknown[] = ["UTF8", "utf8", "LATIN1", "SQL_ASCII", "WIN1252", null, "", "UTF8\u0000x", "x".repeat(65)];
const FOURNISSEURS: unknown[] = ["c", "i", "b", "B", "I", null, undefined, "", "z", 42];
const CTYPES: unknown[] = ["C", "POSIX", "posix", "C.UTF-8", "fr_FR.UTF-8", "en_US.utf8", null, "", "C\nPOSIX", "fr«FR»"];
const LOCALES: unknown[] = ["C", "c", "C.UTF-8", "PG_UNICODE_FAST", null, "", "C;drop", undefined];

function* toutesLesCombinaisons(): Generator<DatabaseSettings> {
  for (const version of VERSIONS)
    for (const encoding of ENCODAGES)
      for (const provider of FOURNISSEURS)
        for (const ctype of CTYPES)
          for (const locale of LOCALES) yield { version, encoding, ctype, provider, locale };
}

/** Commandes citées entre guillemets français. */
const commandes = (texte: string) => [...texte.matchAll(/« (createdb[^»]*) »/g)].map((m) => m[1]!);

/** Problème « libc » (encodage ou majuscules sans fournisseur builtin). */
const estLibc = (p: DatabaseProblem) => p.kind !== "version" && p.provider !== "builtin";
const estBuiltin = (p: DatabaseProblem) => p.kind !== "version" && p.provider === "builtin";

/**
 * Réglages de la base recréée par `createdb --template=template0 …` : ce qui
 * n'est pas précisé vient de template0, supposé réglé comme la base actuelle
 * (même serveur). La version du serveur ne change pas.
 */
function apresCreatedb(avant: DatabaseSettings, commande: string): DatabaseSettings {
  const options = new Map<string, string>();
  const mots = commande.split(" ");
  expect(mots[0]).toBe("createdb");
  expect(mots.at(-1)).toBe(NOM);
  for (const mot of mots.slice(1, -1)) {
    const m = /^--([a-z-]+)=(.+)$/.exec(mot);
    expect(m, `option inattendue « ${mot} » dans « ${commande} »`).not.toBeNull();
    options.set(m![1]!, m![2]!);
  }
  expect(options.get("template")).toBe("template0");
  const fournisseur = options.get("locale-provider");
  const provider = fournisseur === "builtin" ? "b" : fournisseur === "libc" ? "c" : fournisseur === undefined ? avant.provider : `?${fournisseur}`;
  const ctype = options.get("lc-ctype") ?? options.get("locale") ?? avant.ctype;
  // `datlocale` : locale builtin (ou `--locale` sous builtin) ; vide en libc.
  const locale =
    provider === "b" ? (options.get("builtin-locale") ?? options.get("locale") ?? avant.locale) : fournisseur === "libc" ? null : avant.locale;
  return { version: avant.version, encoding: options.get("encoding") ?? avant.encoding, ctype, provider, locale };
}

describe("toutes les combinaisons de réglages", () => {
  const cas = [...toutesLesCombinaisons()];

  it("il y a bien des milliers de combinaisons, dont des problèmes de chaque sorte", () => {
    expect(cas.length).toBeGreaterThan(50_000);
    const sortes = new Set(cas.flatMap((s) => databaseProblems(s).map((p) => `${p.kind}:${p.kind === "version" ? "" : (p.provider ?? "libc")}`)));
    expect([...sortes].sort()).toEqual(["encoding:builtin", "encoding:libc", "uppercase:builtin", "uppercase:libc", "version:"]);
  });

  it("chaque commande createdb finit par le nom de base, et le message dit de le remplacer", () => {
    for (const reglages of cas) {
      for (const probleme of databaseProblems(reglages)) {
        const texte = databaseProblemMessage(probleme);
        const cmds = commandes(texte);
        // Aucun « createdb » hors d'une commande complète entre guillemets.
        expect(texte.split("createdb").length - 1, texte).toBe(cmds.length);
        for (const cmd of cmds) {
          expect(cmd, texte).toMatch(/^createdb --template=template0 --encoding=UTF8 .*--\S+ <nom_de_la_nouvelle_base>$/);
        }
        if (cmds.length > 0) expect(texte).toContain(`remplacez ${NOM} par le nom de la base à créer`);
        else expect(texte).not.toContain(NOM);
      }
    }
  });

  it("libc : jamais builtin ; builtin : jamais --lc-ctype", () => {
    for (const reglages of cas) {
      for (const probleme of databaseProblems(reglages)) {
        const texte = databaseProblemMessage(probleme);
        if (estLibc(probleme)) expect(texte, texte).not.toMatch(/builtin/i);
        if (estBuiltin(probleme)) expect(texte, texte).not.toContain("--lc-ctype");
        if (probleme.kind === "version") expect(texte).not.toContain("createdb");
      }
    }
  });

  it("le fournisseur builtin (casse ignorée) marque les problèmes d'encodage et de majuscules, les autres jamais", () => {
    for (const reglages of cas) {
      const builtin = typeof reglages.provider === "string" && reglages.provider.trim().toLowerCase() === "b";
      for (const probleme of databaseProblems(reglages)) {
        if (probleme.kind === "version") continue;
        if (builtin) expect(probleme.provider).toBe("builtin");
        else expect("provider" in probleme, JSON.stringify(reglages)).toBe(false);
      }
    }
  });

  it("suivre chaque commande conseillée : plus aucun problème d'encodage ni de majuscules (la version reste celle du serveur)", () => {
    let suivies = 0;
    for (const reglages of cas) {
      const problemes = databaseProblems(reglages);
      const versionAvant = problemes.filter((p) => p.kind === "version");
      for (const probleme of problemes) {
        for (const cmd of commandes(databaseProblemMessage(probleme))) {
          const apres = apresCreatedb(reglages, cmd);
          const restants = databaseProblems(apres);
          expect(restants, `${cmd} depuis ${JSON.stringify(reglages)}`).toEqual(versionAvant);
          suivies++;
        }
      }
    }
    expect(suivies).toBeGreaterThan(10_000);
  });

  it("les valeurs illisibles ne sont jamais recopiées dans le message", () => {
    const bruts = ["UTF8\u0000x", "x".repeat(65), "C\nPOSIX", "fr«FR»", "C;drop", "dix-sept", "17.2"];
    for (const reglages of cas) {
      for (const ligne of databaseProblems(reglages).map(databaseProblemMessage)) {
        for (const brut of bruts) expect(ligne).not.toContain(brut);
        expect(ligne).not.toMatch(/[\u0000-\u001f]/);
      }
    }
  });

  it("aucune adresse de base ni DATABASE_URL dans les conseils", () => {
    for (const reglages of cas) {
      for (const ligne of compatibilityLogLines({ ok: true, problems: databaseProblems(reglages) })) {
        expect(ligne).not.toMatch(/DATABASE_URL|postgres(ql)?:\/\/|@|localhost|127\.0\.0\.1/);
      }
    }
  });
});

describe("cas précis", () => {
  it("encodage LATIN1 en libc : même commande que LC_CTYPE C, sans builtin", () => {
    const [enc, maj] = databaseProblems({ version: "170000", encoding: "LATIN1", ctype: "C", provider: "c" }).map(databaseProblemMessage);
    expect(commandes(enc!)).toEqual([`createdb --template=template0 --encoding=UTF8 --lc-ctype=C.UTF-8 ${NOM}`]);
    expect(commandes(enc!)).toEqual(commandes(maj!));
    expect(enc).toMatch(/fr_FR\.UTF-8 convient aussi à la place de C\.UTF-8, si le serveur la connaît/);
  });

  it("encodage LATIN1 en builtin : même commandes que la locale builtin C, jamais --lc-ctype", () => {
    const problemes = databaseProblems({ version: "170000", encoding: "LATIN1", ctype: "C", provider: "b", locale: "C" });
    expect(problemes).toEqual([
      { kind: "encoding", encoding: "LATIN1", provider: "builtin" },
      { kind: "uppercase", setting: "C", provider: "builtin" },
    ]);
    const [enc, maj] = problemes.map(databaseProblemMessage);
    expect(commandes(enc!)).toEqual(commandes(maj!));
    expect(commandes(enc!)).toEqual([
      `createdb --template=template0 --encoding=UTF8 --locale-provider=builtin --builtin-locale=C.UTF-8 ${NOM}`,
      `createdb --template=template0 --encoding=UTF8 --locale-provider=libc --locale=C.UTF-8 ${NOM}`,
    ]);
  });

  it("encodage illisible : aucune commande, aucun nom de base", () => {
    for (const provider of ["b", "c", null]) {
      const [enc] = databaseProblems({ version: "170000", encoding: "", ctype: "C.UTF-8", provider, locale: "C.UTF-8" });
      expect(enc).toMatchObject({ kind: "encoding", encoding: null });
      const texte = databaseProblemMessage(enc!);
      expect(texte).not.toContain("createdb");
      expect(texte).not.toContain(NOM);
    }
  });

  it("champ « setting » (et plus « ctype ») pour les majuscules accentuées", () => {
    const [libc] = databaseProblems({ version: "170000", encoding: "UTF8", ctype: "POSIX", provider: "c" });
    const [builtin] = databaseProblems({ version: "170000", encoding: "UTF8", ctype: "fr_FR.UTF-8", provider: "b", locale: "C" });
    expect(libc).toEqual({ kind: "uppercase", setting: "POSIX" });
    expect(builtin).toEqual({ kind: "uppercase", setting: "C", provider: "builtin" });
    expect(Object.keys(libc!)).not.toContain("ctype");
  });
});
