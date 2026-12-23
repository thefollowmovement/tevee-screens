// T14zg : encadré /admin pour une base au fournisseur `builtin` : la locale
// builtin ne vaut jamais POSIX, le texte « illisible » ne parle que de C.
// libc inchangé. Composant seul (même rendu que les tests T14zd).
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { visible } from "@/server/auth/auth-test-helpers";
import { databaseProblems, type DatabaseProblem } from "@/server/db/compatibility";
import { BaseCompatible } from "./base-compatible";

const JARGON = /postgres|lc_ctype|datctype|datlocale|builtin|server_version|server_encoding|pg_database|createdb|SHOW |SELECT|template0|\bsql\b|xibo|base de données/i;
/** Texte visible, apostrophes décodées (React les écrit `&#x27;`). */
const texte = (problems: DatabaseProblem[], locale: "fr" | "en" = "fr") =>
  visible(renderToStaticMarkup(<BaseCompatible problems={problems} locale={locale} />)).replaceAll("&#x27;", "'");

describe("encadré /admin, fournisseur builtin", () => {
  it("locale C : même phrase que libc, avec la valeur", () => {
    const problems = databaseProblems({ version: "170002", encoding: "UTF8", ctype: "fr_FR.UTF-8", provider: "b", locale: "C" });
    expect(texte(problems)).toContain(
      "Le réglage de langue des données (C) ne connaît pas les majuscules accentuées\u00a0: chercher « CRÈME » ne trouve pas « Crème ».",
    );
  });

  it("locale illisible : « s'il vaut C », sans POSIX", () => {
    const problems = databaseProblems({ version: "170002", encoding: "UTF8", ctype: "C", provider: "b", locale: null });
    const fr = texte(problems);
    expect(fr).toContain("Le réglage de langue des données n'a pas pu être lu\u00a0: s'il vaut C, chercher « CRÈME » ne trouve pas « Crème ».");
    expect(fr).not.toContain("POSIX");
    const en = texte(problems, "en");
    expect(en).toContain("The data language setting couldn't be read: if it is C, a search typed in accented capitals misses the same name in lowercase.");
    expect(en).not.toContain("POSIX");
  });

  it.each(["fr", "en"] as const)("%s : sans jargon", (locale) => {
    for (const locale_ of ["C", null]) {
      const problems = databaseProblems({ version: "170002", encoding: "UTF8", ctype: "C", provider: "b", locale: locale_ });
      expect(texte(problems, locale)).not.toMatch(JARGON);
    }
  });
});

describe("encadré /admin, libc : inchangé", () => {
  it("LC_CTYPE illisible : « C ou POSIX »", () => {
    const problems = databaseProblems({ version: "160004", encoding: "UTF8", ctype: null, provider: "c" });
    expect(texte(problems)).toContain(
      "Le réglage de langue des données n'a pas pu être lu\u00a0: s'il vaut C ou POSIX, chercher « CRÈME » ne trouve pas « Crème ».",
    );
  });
});
