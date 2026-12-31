// @vitest-environment jsdom
// QA T139 (tour 2) : le contrôle `sameTextAnySpacing` de l'aide `exactText`
// (copies de src/app/(client)/campagnes/ : campaign-form.t24, campaign-form.t24.qa,
// campaign-form.t101a.qa) rogne et regroupe les espaces aussi pour un texte COUPÉ en
// plusieurs nœuds (`<b>` au milieu). Les tests des copies ne le vérifient que sur un
// seul nœud texte, où `queryAllByText` le fait déjà : retirer ce rognage des trois
// copies à la fois restait vert. Ici : double espace, espace au début, retour à la
// ligne au bout, tabulation, espace fine (U+2009) à la place de l'insécable, chacun
// sur un texte coupé ; une absence vérifiée doit échouer. Et deux cas justes qui ne
// doivent pas lever (texte coupé exact, voisin dans un élément à part).
// Même lecture du VRAI code des copies que src/campagnes-exact-text.t139.qa.test.tsx
// (`new Function`, refusé dans le dossier des routes par la règle `import-boundaries`).
import "@testing-library/jest-dom/vitest";
import fs from "node:fs";
import path from "node:path";
import { cleanup, getDefaultNormalizer, render, screen } from "@testing-library/react";
import type { ReactElement } from "react";
import ts from "typescript";
import { afterEach, describe, expect, it } from "vitest";
import { normalizeSpaces } from "@/i18n/spaces";
import { fr } from "@/i18n/fr";

afterEach(() => {
  cleanup();
});

const SHORT_FR = "Diffusion courte\u00a0: une campagne de moins d'1 heure risque de passer presque inaperçue.";
const SOON_FR = "Votre campagne commence très bientôt\u00a0: vos écrans risquent de la recevoir avec quelques minutes de retard.";
/** Message de `exactText` quand le texte n'est trouvé qu'à l'espace près (sorte d'espace, espace en trop, élément voisin). */
const SPACING_ONLY = /trouvé à l'espace près \(autre sorte d'espace, espace en trop ou élément voisin\)/;
/** Fin de SHORT_FR après « Diffusion courte » (commence par l'insécable). */
const SHORT_REST = SHORT_FR.slice("Diffusion courte".length);

type Search = (text: string) => HTMLElement[];
type Helpers = {
  deepestWithText: (matches: (content: string) => boolean) => HTMLElement[];
  sameTextAnySpacing: Search;
  exactText: Search | null;
};

const COPIES = ["campaign-form.t24.test.tsx", "campaign-form.t24.qa.test.tsx", "campaign-form.t101a.qa.test.tsx"] as const;
const WITH_EXACT_TEXT = ["campaign-form.t24.test.tsx", "campaign-form.t24.qa.test.tsx"] as const;
const CAMPAIGNS_DIR = path.join(import.meta.dirname, "app", "(client)", "campagnes");

/** Texte d'une fonction de premier niveau `function name(` … jusqu'à la ligne `}` qui la ferme. */
function topLevelFunction(code: string, name: string): string {
  const start = code.indexOf(`\nfunction ${name}(`);
  const end = start < 0 ? -1 : code.indexOf("\n}\n", start);
  if (start < 0 || end < 0) throw new Error(`${name} introuvable`);
  return code.slice(start + 1, end + 2);
}

/** Les aides de `file`, lues dans le fichier, transpilées et exécutées. */
function loadHelpers(file: string): Helpers {
  const code = fs.readFileSync(path.join(CAMPAIGNS_DIR, file), "utf8");
  const parts = [topLevelFunction(code, "deepestWithText"), topLevelFunction(code, "sameTextAnySpacing")];
  if (code.includes("\nfunction exactText(")) parts.push(topLevelFunction(code, "exactText"));
  const js = ts.transpileModule(parts.join("\n"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).outputText;
  const factory = new Function(
    "normalizeSpaces",
    "expect",
    "screen",
    "getDefaultNormalizer",
    `${js}\nreturn { deepestWithText, sameTextAnySpacing, exactText: typeof exactText === "function" ? exactText : null };`,
  ) as (n: typeof normalizeSpaces, e: typeof expect, s: typeof screen, g: typeof getDefaultNormalizer) => Helpers;
  return factory(normalizeSpaces, expect, screen, getDefaultNormalizer);
}

/** Textes mal écrits, tous coupés par un `<b>` (insécable juste sauf mention). */
const WRONG_SPLIT: ReadonlyArray<readonly [string, () => ReactElement]> = [
  [
    "double espace avant le `<b>`",
    () => (
      <p>
        {"Diffusion  "}
        <b>courte</b>
        {SHORT_REST}
      </p>
    ),
  ],
  [
    "espace au début",
    () => (
      <p>
        {" Diffusion "}
        <b>courte</b>
        {SHORT_REST}
      </p>
    ),
  ],
  [
    "retour à la ligne à la fin",
    () => (
      <p>
        {"Diffusion "}
        <b>courte</b>
        {`${SHORT_REST}\n`}
      </p>
    ),
  ],
  [
    "tabulation à la place d'une espace",
    () => (
      <p>
        {"Diffusion\t"}
        <b>courte</b>
        {SHORT_REST}
      </p>
    ),
  ],
  [
    "espace fine sécable (U+2009) à la place de l'insécable",
    () => (
      <p>
        {"Diffusion "}
        <b>courte</b>
        {SHORT_REST.replace("\u00a0", "\u2009")}
      </p>
    ),
  ],
  [
    "espace en trop dans le `<b>` (double espace après « courte »)",
    () => (
      <p>
        {"Diffusion "}
        <b>{"courte "}</b>
        {SHORT_REST.replace("\u00a0", " ")}
      </p>
    ),
  ],
];

describe("QA T139 — les textes de référence sont ceux du dictionnaire", () => {
  it("SHORT_FR et SOON_FR = `campaignAdvice.short` (1 heure) et `campaignAdvice.soon`", () => {
    expect(fr["campaignAdvice.soon"]).toBe(SOON_FR);
    expect(fr["campaignAdvice.short"].replace("{lessThan}", "de moins d'1 heure")).toBe(SHORT_FR);
  });
});

describe.each(COPIES)("QA T139 — contrôle `sameTextAnySpacing` de %s, texte coupé mal espacé", (file) => {
  const h = loadHelpers(file);

  it.each(WRONG_SPLIT)("%s : recherche exacte vide, contrôle 1 (le `<p>`)", (_label, ui) => {
    render(ui());
    expect(h.deepestWithText((content) => content === SHORT_FR)).toHaveLength(0);
    const loose = h.sameTextAnySpacing(SHORT_FR);
    expect(loose).toHaveLength(1);
    expect(loose[0]!.tagName).toBe("P");
  });
});

describe.each(WITH_EXACT_TEXT)("QA T139 — `exactText` de %s, texte coupé", (file) => {
  const h = loadHelpers(file);
  const exactText: Search = (text) => {
    if (h.exactText === null) throw new Error(`exactText introuvable dans ${file}`);
    return h.exactText(text);
  };

  it.each(WRONG_SPLIT)("%s : une absence vérifiée échoue", (_label, ui) => {
    render(ui());
    expect(() => exactText(SHORT_FR)).toThrow(SPACING_ONLY);
  });

  it("texte coupé sur deux niveaux (`<b>` dans `<i>`), écrit juste, à côté d'un autre texte juste : 1 élément chacun, sans lever", () => {
    render(
      <div>
        <p>
          {"Votre campagne "}
          <i>
            commence <b>très bientôt</b>
          </i>
          {SOON_FR.slice("Votre campagne commence très bientôt".length)}
        </p>
        <p>{SHORT_FR}</p>
      </div>,
    );
    expect(exactText(SOON_FR).map((el) => el.tagName)).toEqual(["P"]);
    expect(exactText(SHORT_FR)).toHaveLength(1);
  });

  it("voisin `⚠` dans un élément à part (texte juste dans son propre `<span>`) : trouvé, le `<span>`, sans lever", () => {
    render(
      <ul>
        <li>
          <span aria-hidden="true">⚠</span> <span>{SHORT_FR}</span>
        </li>
      </ul>,
    );
    expect(exactText(SHORT_FR).map((el) => el.tagName)).toEqual(["SPAN"]);
  });

  it("formatage du code (retour à la ligne et retrait autour d'un texte coupé juste) : une absence vérifiée échoue", () => {
    const { container } = render(<p />);
    container.querySelector("p")!.innerHTML = `\n  Diffusion <b>courte</b>${SHORT_REST}\n`;
    expect(() => exactText(SHORT_FR)).toThrow(SPACING_ONLY);
  });
});
