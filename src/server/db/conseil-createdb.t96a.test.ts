// T96a : chaque conseil qui fait recréer la base avec une autre locale ou un
// autre fournisseur de langue donne une commande `createdb` qui part de
// template0 en UTF8, et propose C.UTF-8 avant fr_FR.UTF-8. Encodage : même sens.
// T97a : chaque commande finit par le même nom de base à remplacer, et le
// conseil d'encodage reprend la commande du conseil LC_CTYPE.
import { describe, expect, it } from "vitest";
import { databaseProblemMessage, databaseProblems, type DatabaseProblem } from "./compatibility";
import { compatibilityLogLines } from "./migration-state";

const RECREER: [string, DatabaseProblem][] = [
  ["libc, LC_CTYPE C", { kind: "uppercase", setting: "C" }],
  ["libc, LC_CTYPE POSIX", { kind: "uppercase", setting: "POSIX" }],
  ["builtin, locale C", { kind: "uppercase", setting: "C", provider: "builtin" }],
];

/** Commandes citées entre guillemets français qui commencent par createdb. */
const commandes = (texte: string) => [...texte.matchAll(/« (createdb [^»]*) »/g)].map((m) => m[1]!);

describe("conseils createdb complets", () => {
  it.each(RECREER)("%s : chaque commande part de template0 en UTF8", (_, problem) => {
    const texte = databaseProblemMessage(problem);
    const cmds = commandes(texte);
    expect(cmds.length).toBeGreaterThanOrEqual(1);
    for (const cmd of cmds) {
      expect(cmd).toMatch(/^createdb --template=template0 --encoding=UTF8 --/);
      expect(cmd).toContain("C.UTF-8");
      expect(cmd).not.toContain("fr_FR");
    }
    expect(texte.indexOf("C.UTF-8")).toBeLessThan(texte.indexOf("fr_FR.UTF-8"));
    expect(texte).toMatch(/fr_FR\.UTF-8 convient aussi à la place de C\.UTF-8, si le serveur la connaît/);
    expect(texte).not.toMatch(/postgres:\/\/|@|DATABASE_URL/);
  });

  it("builtin : la commande builtin d'abord, puis la libc", () => {
    const cmds = commandes(databaseProblemMessage({ kind: "uppercase", setting: "C", provider: "builtin" }));
    expect(cmds).toEqual([
      "createdb --template=template0 --encoding=UTF8 --locale-provider=builtin --builtin-locale=C.UTF-8 <nom_de_la_nouvelle_base>",
      "createdb --template=template0 --encoding=UTF8 --locale-provider=libc --locale=C.UTF-8 <nom_de_la_nouvelle_base>",
    ]);
  });

  it("libc : une commande, --lc-ctype=C.UTF-8", () => {
    expect(commandes(databaseProblemMessage({ kind: "uppercase", setting: "C" }))).toEqual([
      "createdb --template=template0 --encoding=UTF8 --lc-ctype=C.UTF-8 <nom_de_la_nouvelle_base>",
    ]);
  });

  it("encodage non UTF8 (T97a) : même commande et mêmes précisions que le conseil LC_CTYPE", () => {
    expect(databaseProblemMessage({ kind: "encoding", encoding: "LATIN1" })).toBe(
      "base en LATIN1 et non en UTF8\u00a0: la recherche de la médiathèque ne marchera pas. " +
        "Créez une base en UTF8 avec « createdb --template=template0 --encoding=UTF8 --lc-ctype=C.UTF-8 <nom_de_la_nouvelle_base> » " +
        "(remplacez <nom_de_la_nouvelle_base> par le nom de la base à créer\u00a0; fr_FR.UTF-8 convient aussi à la place de C.UTF-8, si le serveur la connaît), " +
        "puis restaurez-y une sauvegarde (guide d'installation, « Revenir en arrière »).",
    );
    const libc = databaseProblemMessage({ kind: "uppercase", setting: "C" });
    const encodage = databaseProblemMessage({ kind: "encoding", encoding: "SQL_ASCII" });
    expect(commandes(encodage)).toEqual(commandes(libc));
    const precisions = (texte: string) => /» \(([^)]*)\)/.exec(texte)?.[1];
    expect(precisions(encodage)).toBeDefined();
    expect(precisions(encodage)).toBe(precisions(libc));
  });

  it("T97a : base recréée selon le conseil d'encodage (UTF8, LC_CTYPE C.UTF-8) : aucun second conseil", () => {
    const [cmd] = commandes(databaseProblemMessage({ kind: "encoding", encoding: "LATIN1" }));
    const ctype = /--lc-ctype=(\S+)/.exec(cmd!)?.[1];
    expect(ctype).toBe("C.UTF-8");
    expect(databaseProblems({ version: "160004", encoding: "UTF8", ctype })).toEqual([]);
    expect(databaseProblems({ version: "160004", encoding: "UTF8", ctype: "fr_FR.UTF-8" })).toEqual([]);
  });

  it("T97a : base builtin non UTF8 : conseil d'encodage builtin (jamais --lc-ctype) ; le suivre ne donne plus aucun problème", () => {
    const problems = databaseProblems({ version: "170002", encoding: "SQL_ASCII", ctype: "C", provider: "b", locale: "C" });
    const encodage = problems.find((p) => p.kind === "encoding")!;
    expect(encodage).toEqual({ kind: "encoding", encoding: "SQL_ASCII", provider: "builtin" });
    const ligne = databaseProblemMessage(encodage);
    expect(ligne).not.toMatch(/--lc-ctype|LC_CTYPE/);
    expect(ligne).toContain("--builtin-locale=C.UTF-8");
    expect(commandes(ligne)).toEqual(commandes(databaseProblemMessage({ kind: "uppercase", setting: "C", provider: "builtin" })));
    expect(ligne).toContain("remplacez <nom_de_la_nouvelle_base> par le nom de la base à créer");
    const [cmd] = commandes(ligne);
    const locale = /--builtin-locale=(\S+)/.exec(cmd!)?.[1];
    expect(locale).toBe("C.UTF-8");
    expect(databaseProblems({ version: "170002", encoding: "UTF8", ctype: "C", provider: "b", locale })).toEqual([]);
  });

  it.each<[string, DatabaseProblem]>([
    ...RECREER,
    ["encodage LATIN1", { kind: "encoding", encoding: "LATIN1" }],
    ["encodage LATIN1, builtin", { kind: "encoding", encoding: "LATIN1", provider: "builtin" }],
  ])(
    "T97a, %s : chaque commande finit par le même nom de base à remplacer, et le message dit de le remplacer",
    (_, problem) => {
      const texte = databaseProblemMessage(problem);
      const cmds = commandes(texte);
      expect(cmds.length).toBeGreaterThanOrEqual(1);
      for (const cmd of cmds) expect(cmd.split(" ").at(-1)).toBe("<nom_de_la_nouvelle_base>");
      expect(texte).toContain("remplacez <nom_de_la_nouvelle_base> par le nom de la base à créer");
    },
  );

  it("illisible : aucune commande createdb (seulement de quoi vérifier)", () => {
    for (const problem of [
      { kind: "uppercase", setting: null },
      { kind: "uppercase", setting: null, provider: "builtin" },
    ] satisfies DatabaseProblem[]) {
      expect(commandes(databaseProblemMessage(problem))).toEqual([]);
    }
  });

  it("une ligne par problème, toujours", () => {
    expect(compatibilityLogLines({ ok: true, problems: RECREER.map(([, p]) => p) })).toHaveLength(3);
  });
});
