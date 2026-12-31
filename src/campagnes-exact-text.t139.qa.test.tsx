// @vitest-environment jsdom
// QA T139 : l'aide `exactText` (recherche au texte exact, insécables comprises)
// existe en trois copies dans src/app/(client)/campagnes/ (campaign-form.t24,
// campaign-form.t24.qa et, pour la partie « recherche », campaign-form.t101a.qa) :
// un test du dossier des routes ne peut pas importer d'aide de `src/test-utils/`.
// Ce fichier est hors du dossier des routes, car il exécute le code lu dans ces
// fichiers (`new Function`, refusé dans le dossier des routes par la règle
// `import-boundaries`, permis aux tests ailleurs). Il :
//   1. vérifie que les trois copies sont identiques (une copie qui dérive serait
//      vue ici, même si son propre fichier reste vert) ;
//   2. exécute le VRAI code de chaque copie (lu dans le fichier, transpilé) sur
//      des cas limites : texte coupé sur trois nœuds et plus, imbrication,
//      espace fine insécable (U+202F) ou ordinaire à la place de l'insécable,
//      texte présent deux fois, absence vraie, ancêtre au texte plus long ;
//      `exactText` lève alors « trouvé à l'espace près (autre sorte d'espace,
//      espace en trop ou élément voisin) » : ce message vaut aussi pour une
//      double espace, une espace au bout et un texte mêlé à un élément voisin
//      (`<span>⚠</span>` dans le même élément), cas vérifiés dans
//      campaign-form.t24, campaign-form.t24.qa et
//      src/campagnes-exact-text-coupe.t139.qa.test.tsx (texte coupé) ;
//   3. avec le vrai `exactText` de campaign-form.t24, sur le vrai formulaire :
//      un avertissement affiché seul, l'autre vérifié absent (cas qu'aucun test
//      ne couvrait : un avertissement « très bientôt » affiché à tort à côté de
//      « Diffusion courte » restait vert).
import "@testing-library/jest-dom/vitest";
import fs from "node:fs";
import path from "node:path";
import { cleanup, getDefaultNormalizer, render, screen, within } from "@testing-library/react";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { normalizeSpaces } from "@/i18n/spaces";
import { CampaignForm, type FormChoices, type FormValues } from "@/app/(client)/campagnes/campaign-form";
import type { CampaignFormState } from "@/app/(client)/campagnes/campaign-state";

const actions = vi.hoisted(() => ({
  enregistrerCampagne: vi.fn(),
  mettreEnPause: vi.fn(),
  reprendre: vi.fn(),
  dupliquer: vi.fn(),
  supprimer: vi.fn(),
}));
vi.mock("@/app/(client)/campagnes/actions", () => actions);

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const SHORT_FR = "Diffusion courte\u00a0: une campagne de moins d'1 heure risque de passer presque inaperçue.";
const SOON_FR = "Votre campagne commence très bientôt\u00a0: vos écrans risquent de la recevoir avec quelques minutes de retard.";
/** Message de `exactText` quand le texte n'est trouvé qu'à l'espace près (sorte d'espace, espace en trop, élément voisin). */
const SPACING_ONLY = /trouvé à l'espace près \(autre sorte d'espace, espace en trop ou élément voisin\)/;
/** Fin de SHORT_FR après « Diffusion courte » (commence par l'insécable). */
const SHORT_REST = SHORT_FR.slice("Diffusion courte".length);

type Deepest = (matches: (content: string) => boolean) => HTMLElement[];
type ExactText = (text: string) => HTMLElement[];
type SameText = (text: string) => HTMLElement[];
type Helpers = { deepestWithText: Deepest; sameTextAnySpacing: SameText; exactText: ExactText | null };

const COPIES = ["campaign-form.t24.test.tsx", "campaign-form.t24.qa.test.tsx", "campaign-form.t101a.qa.test.tsx"] as const;
const WITH_EXACT_TEXT = ["campaign-form.t24.test.tsx", "campaign-form.t24.qa.test.tsx"] as const;

/** Dossier des copies de l'aide. */
const CAMPAIGNS_DIR = path.join(import.meta.dirname, "app", "(client)", "campagnes");
const source = (file: string): string => fs.readFileSync(path.join(CAMPAIGNS_DIR, file), "utf8");

/** Texte d'une fonction de premier niveau `function name(` … jusqu'à la ligne `}` qui la ferme ; `null` si absente. */
function topLevelFunction(code: string, name: string): string | null {
  const start = code.indexOf(`\nfunction ${name}(`);
  if (start < 0) return null;
  const end = code.indexOf("\n}\n", start);
  if (end < 0) return null;
  return code.slice(start + 1, end + 2);
}

/**
 * Le code des aides de `file`, transpilé et exécuté (mêmes `normalizeSpaces`,
 * `expect`, `screen` et `getDefaultNormalizer` que la copie).
 */
function loadHelpers(file: string): Helpers {
  const code = source(file);
  const deepest = topLevelFunction(code, "deepestWithText");
  if (deepest === null) throw new Error(`deepestWithText introuvable dans ${file}`);
  const same = topLevelFunction(code, "sameTextAnySpacing");
  if (same === null) throw new Error(`sameTextAnySpacing introuvable dans ${file}`);
  const exact = topLevelFunction(code, "exactText");
  const js = ts.transpileModule(`${deepest}\n${same}\n${exact ?? ""}`, {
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

/** Recherche exacte (copie `h` de `deepestWithText`) et contrôle à la sorte d'espace près (copie `h` de `sameTextAnySpacing`). */
const exactOf = (h: Helpers, text: string) => h.deepestWithText((content) => content === text);
const looseOf = (h: Helpers, text: string) => h.sameTextAnySpacing(text);

describe("QA T139 — les copies de l'aide `exactText` sont identiques", () => {
  const squash = (s: string | null) => (s === null ? null : s.replace(/\s+/g, " ").trim());

  it("`deepestWithText` : même code dans les trois fichiers", () => {
    const bodies = COPIES.map((f) => squash(topLevelFunction(source(f), "deepestWithText")));
    for (const [i, body] of bodies.entries()) expect(body, COPIES[i]).not.toBeNull();
    expect(new Set(bodies).size, "les copies de deepestWithText ont divergé").toBe(1);
  });

  it("`sameTextAnySpacing` (contrôle à la sorte d'espace près) : même code dans les trois fichiers", () => {
    const bodies = COPIES.map((f) => squash(topLevelFunction(source(f), "sameTextAnySpacing")));
    for (const [i, body] of bodies.entries()) expect(body, COPIES[i]).not.toBeNull();
    expect(new Set(bodies).size, "les copies de sameTextAnySpacing ont divergé").toBe(1);
  });

  it("`exactText` : même code dans campaign-form.t24 et campaign-form.t24.qa", () => {
    const bodies = WITH_EXACT_TEXT.map((f) => squash(topLevelFunction(source(f), "exactText")));
    for (const [i, body] of bodies.entries()) expect(body, WITH_EXACT_TEXT[i]).not.toBeNull();
    expect(bodies[0]).toBe(bodies[1]);
  });

  it("campaign-form.t101a.qa : recherche exacte par `deepestWithText` sans normaliser, contrôle par `sameTextAnySpacing`", () => {
    const code = source("campaign-form.t101a.qa.test.tsx");
    expect(code).toContain("const exactElements = (text: string) => deepestWithText((content) => content === text);");
    expect(code).toContain("const looseElements = (text: string) => sameTextAnySpacing(text);");
  });
});

describe.each(COPIES)("QA T139 — `deepestWithText` de %s, cas limites", (file) => {
  const h = loadHelpers(file);

  it("texte coupé sur trois nœuds (`<b>`, `<i>` puis texte) : trouvé une fois, le `<p>`", () => {
    render(
      <div>
        <p>
          Diffusion <b>courte</b>
          <i>{"\u00a0:"}</i>
          {SHORT_REST.slice(2)}
        </p>
      </div>,
    );
    const found = exactOf(h, SHORT_FR);
    expect(found).toHaveLength(1);
    expect(found[0]!.tagName).toBe("P");
    expect(looseOf(h, SHORT_FR)).toHaveLength(1);
  });

  it("insécable seule dans son propre élément, coupure au milieu d'un mot : trouvé, élément le plus profond", () => {
    render(
      <section>
        <article>
          <p>
            Diffusion co
            <b>
              ur<i>te</i>
            </b>
            <span>{"\u00a0"}</span>
            {SHORT_REST.slice(1)}
          </p>
        </article>
      </section>,
    );
    const found = exactOf(h, SHORT_FR);
    expect(found.map((el) => el.tagName)).toEqual(["P"]);
  });

  it("espace fine insécable (U+202F) à la place de l'insécable, texte coupé : recherche exacte vide, recherche souple 1", () => {
    render(
      <p>
        Diffusion <b>courte</b>
        {SHORT_REST.replace("\u00a0", "\u202f")}
      </p>,
    );
    expect(exactOf(h, SHORT_FR)).toHaveLength(0);
    expect(looseOf(h, SHORT_FR)).toHaveLength(1);
  });

  it("texte présent deux fois (deux paragraphes frères) : deux éléments, aucun ancêtre en plus", () => {
    render(
      <div>
        <p>{SHORT_FR}</p>
        <p>
          Diffusion <b>courte</b>
          {SHORT_REST}
        </p>
      </div>,
    );
    expect(exactOf(h, SHORT_FR).map((el) => el.tagName)).toEqual(["P", "P"]);
  });

  it("ancêtre au texte plus long : seul l'élément au texte exact est rendu", () => {
    render(
      <ul>
        <li>
          <span>{SHORT_FR}</span> (à titre indicatif)
        </li>
      </ul>,
    );
    expect(exactOf(h, SHORT_FR).map((el) => el.tagName)).toEqual(["SPAN"]);
  });

  it("absence vraie : aucun élément, ni exact ni à la sorte d'espace près", () => {
    render(
      <p>
        Diffusion <b>longue</b> : rien à signaler.
      </p>,
    );
    expect(exactOf(h, SHORT_FR)).toHaveLength(0);
    expect(looseOf(h, SHORT_FR)).toHaveLength(0);
  });
});

describe.each(WITH_EXACT_TEXT)("QA T139 — `exactText` de %s, cas limites", (file) => {
  const h = loadHelpers(file);
  const exactText = (text: string): HTMLElement[] => {
    if (h.exactText === null) throw new Error(`exactText introuvable dans ${file}`);
    return h.exactText(text);
  };

  it("texte coupé sur trois nœuds, insécable juste : un élément, sans lever", () => {
    render(
      <p>
        Votre campagne <b>commence</b> <i>très bientôt</i>
        {SOON_FR.slice("Votre campagne commence très bientôt".length)}
      </p>,
    );
    const found = exactText(SOON_FR);
    expect(found).toHaveLength(1);
    expect(found[0]!.tagName).toBe("P");
  });

  it("espace fine insécable (U+202F) avant « : », texte coupé sur trois nœuds : lève (une absence ne passe pas sans rien voir)", () => {
    render(
      <p>
        Votre campagne <b>commence</b> <i>très bientôt</i>
        {SOON_FR.slice("Votre campagne commence très bientôt".length).replace("\u00a0", "\u202f")}
      </p>,
    );
    expect(() => exactText(SOON_FR)).toThrow(SPACING_ONLY);
  });

  it("texte présent deux fois, une fois juste et une fois à l'espace ordinaire : lève", () => {
    render(
      <div>
        <p>{SHORT_FR}</p>
        <p>
          Diffusion <b>courte</b>
          {SHORT_REST.replace("\u00a0", " ")}
        </p>
      </div>,
    );
    expect(() => exactText(SHORT_FR)).toThrow(SPACING_ONLY);
  });

  it("texte présent deux fois, juste les deux fois : deux éléments", () => {
    render(
      <div>
        <p>{SHORT_FR}</p>
        <div>
          <p>
            Diffusion <b>courte</b>
            {SHORT_REST}
          </p>
        </div>
      </div>,
    );
    expect(exactText(SHORT_FR)).toHaveLength(2);
  });

  it("absence vraie (autre texte seulement) : liste vide, sans lever", () => {
    render(<p>{SOON_FR}</p>);
    expect(exactText(SHORT_FR)).toEqual([]);
  });
});

describe("QA T139 — vrai `exactText` (campaign-form.t24) sur le formulaire : un avertissement seul, l'autre absent", () => {
  const h = loadHelpers("campaign-form.t24.test.tsx");
  const exactText = (text: string): HTMLElement[] => {
    if (h.exactText === null) throw new Error("exactText introuvable dans campaign-form.t24.test.tsx");
    return h.exactText(text);
  };
  const CHOICES: FormChoices = {
    media: [{ id: "m-menu", name: "Menu du midi", type: "image", thumbnailUrl: null, ready: true }],
    screens: [{ id: "s-vitrine", name: "Vitrine" }],
  };
  /** Une seule fois, le 2 décembre 2026 de 11:10 à 11:15 (heure de Paris) : créneau court. */
  const SHORT_SLOT: FormValues = {
    name: "Promo flash",
    mediaIds: ["m-menu"],
    screenIds: ["s-vitrine"],
    frequency: "once",
    weekdays: [],
    allDay: false,
    startTime: "11:10",
    endTime: "11:15",
    startDate: "2026-12-02",
    endDate: "2026-12-02",
    mode: "replace",
  };
  /** Même jour, 11:10 – 13:10 : créneau de 2 h (pas court). */
  const LONG_SLOT: FormValues = { ...SHORT_SLOT, endTime: "13:10" };
  /** 11:09 à Paris le 2 décembre 2026 : début dans 1 minute (« très bientôt »). */
  const ONE_MINUTE_BEFORE = Date.parse("2026-12-02T10:09:00Z");
  /** 30 novembre 2026, 11:00 à Paris : début dans plus de deux jours. */
  const FAR_BEFORE = Date.parse("2026-11-30T10:00:00Z");
  const clock = (at: number) => vi.useFakeTimers({ toFake: ["Date"], now: at });

  beforeEach(() => {
    for (const fn of Object.values(actions)) fn.mockReset();
    actions.enregistrerCampagne.mockResolvedValue({ status: "idle", message: null, errors: {} } satisfies CampaignFormState);
  });

  it("créneau court, début lointain : « Diffusion courte » aux deux endroits, « très bientôt » nulle part", () => {
    clock(FAR_BEFORE);
    render(<CampaignForm espaceClientId="espace-a" initial={SHORT_SLOT} choices={CHOICES} />);
    expect(exactText(SHORT_FR)).toHaveLength(2);
    expect(exactText(SOON_FR)).toHaveLength(0);
    expect(screen.queryAllByTestId(/^avertissement-bientot-/)).toHaveLength(0);
    const recap = screen.getByRole("complementary", { name: "En clair" });
    expect(within(recap).getByTestId("avertissement-court-recap").textContent).toBe(SHORT_FR);
  });

  it("créneau de 2 h, début dans 1 minute : « très bientôt » aux deux endroits, « Diffusion courte » nulle part", () => {
    clock(ONE_MINUTE_BEFORE);
    render(<CampaignForm espaceClientId="espace-a" initial={LONG_SLOT} choices={CHOICES} />);
    expect(exactText(SOON_FR)).toHaveLength(2);
    expect(exactText(SHORT_FR)).toHaveLength(0);
    expect(screen.queryAllByTestId(/^avertissement-court-/)).toHaveLength(0);
  });
});
