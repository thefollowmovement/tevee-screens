// T96a : chaque conseil qui fait recréer la base avec une autre locale ou un
// autre fournisseur de langue donne une commande `createdb` qui part de
// template0 en UTF8, et propose C.UTF-8 avant fr_FR.UTF-8. Encodage : même sens.
import { describe, expect, it } from "vitest";
import { databaseProblemMessage, type DatabaseProblem } from "./compatibility";
import { compatibilityLogLines } from "./migration-state";

const RECREER: [string, DatabaseProblem][] = [
  ["libc, LC_CTYPE C", { kind: "uppercase", ctype: "C" }],
  ["libc, LC_CTYPE POSIX", { kind: "uppercase", ctype: "POSIX" }],
  ["builtin, locale C", { kind: "uppercase", ctype: "C", provider: "builtin" }],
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
    const cmds = commandes(databaseProblemMessage({ kind: "uppercase", ctype: "C", provider: "builtin" }));
    expect(cmds).toEqual([
      "createdb --template=template0 --encoding=UTF8 --locale-provider=builtin --builtin-locale=C.UTF-8",
      "createdb --template=template0 --encoding=UTF8 --locale-provider=libc --locale=C.UTF-8",
    ]);
  });

  it("libc : une commande, --lc-ctype=C.UTF-8", () => {
    expect(commandes(databaseProblemMessage({ kind: "uppercase", ctype: "C" }))).toEqual([
      "createdb --template=template0 --encoding=UTF8 --lc-ctype=C.UTF-8",
    ]);
  });

  it("encodage non UTF8 : même conseil qu'avant (base en UTF8, template0)", () => {
    expect(databaseProblemMessage({ kind: "encoding", encoding: "LATIN1" })).toBe(
      "base en LATIN1 et non en UTF8 : la recherche de la médiathèque ne marchera pas. " +
        "Créez une base en UTF8 (« createdb --encoding=UTF8 --template=template0 »), " +
        "puis restaurez-y une sauvegarde (guide d'installation, « Revenir en arrière »).",
    );
  });

  it("illisible : aucune commande createdb (seulement de quoi vérifier)", () => {
    for (const problem of [
      { kind: "uppercase", ctype: null },
      { kind: "uppercase", ctype: null, provider: "builtin" },
    ] satisfies DatabaseProblem[]) {
      expect(commandes(databaseProblemMessage(problem))).toEqual([]);
    }
  });

  it("une ligne par problème, toujours", () => {
    expect(compatibilityLogLines({ ok: true, problems: RECREER.map(([, p]) => p) })).toHaveLength(3);
  });
});
