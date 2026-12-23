// @vitest-environment jsdom
// QA T101a : séparateurs « : » du formulaire de campagne (aperçu de la semaine,
// encadré « Conseil ») et avertissements T24 au texte exact. Complète
// campaign-form.t24 : chaque séparateur vérifié seul (nœud exact, français et
// anglais), aucune espace ordinaire ni fine insécable avant « ; : ? ! » dans le
// texte français du formulaire, et l'hypothèse dont dépend l'aide `exactText`
// de campaign-form.t24 (chaque avertissement est UN seul nœud texte : sinon une
// absence vérifiée par `toHaveLength(0)` passerait sans rien voir).
import "@testing-library/jest-dom/vitest";
import { cleanup, getDefaultNormalizer, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { normalizeSpaces } from "@/i18n/spaces";
import { CampaignForm, type FormChoices, type FormValues } from "./campaign-form";
import type { CampaignFormState } from "./campaign-state";

const actions = vi.hoisted(() => ({
  enregistrerCampagne: vi.fn(),
  mettreEnPause: vi.fn(),
  reprendre: vi.fn(),
  dupliquer: vi.fn(),
  supprimer: vi.fn(),
}));
vi.mock("./actions", () => actions);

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
/** Tous les jours de la semaine du 30 novembre 2026, 18:00 – 20:00 : sept jours dans l'aperçu. */
const DAILY: FormValues = {
  ...SHORT_SLOT,
  frequency: "daily",
  startTime: "18:00",
  endTime: "20:00",
  startDate: "2026-11-30",
  endDate: "2026-12-06",
};

const SOON_FR = "Votre campagne commence très bientôt\u00a0: vos écrans risquent de la recevoir avec quelques minutes de retard.";
const SHORT_FR = "Diffusion courte\u00a0: une campagne de moins d'1 heure risque de passer presque inaperçue.";
const SOON_EN = "Your campaign starts very soon: your screens may receive it a few minutes late.";
const SHORT_EN = "Short airtime: a campaign shorter than 1 hour may go almost unnoticed.";

/** 11:09 à Paris le 2 décembre 2026 : début dans 1 minute (« très bientôt »). */
const ONE_MINUTE_BEFORE = Date.parse("2026-12-02T10:09:00Z");
const clock = (at: number) => vi.useFakeTimers({ toFake: ["Date"], now: at });

/** Espace ordinaire ou fine insécable juste avant « ; : ? ! » (le français veut l'insécable U+00A0). */
const WRONG_SPACE_FR = /[ \u202f](?=[;:?!])/;
/** Toute espace juste avant « ; : ? ! » (l'anglais n'en met pas). */
const ANY_SPACE_EN = /[ \u00a0\u202f](?=[;:?!])/;

const warningIds = ["avertissement-bientot-quand", "avertissement-bientot-recap", "avertissement-court-quand", "avertissement-court-recap"];

beforeEach(() => {
  for (const fn of Object.values(actions)) fn.mockReset();
  actions.enregistrerCampagne.mockResolvedValue({ status: "idle", message: null, errors: {} } satisfies CampaignFormState);
  clock(Date.parse("2026-11-30T10:00:00Z"));
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("QA T101a — séparateur de l'aperçu de la semaine (campaign-form.tsx, jour puis créneaux)", () => {
  it("français : chaque jour a un séparateur lu « \\u00a0: » exactement, jamais l'espace ordinaire ni la fine", () => {
    render(<CampaignForm espaceClientId="espace-a" initial={DAILY} choices={CHOICES} />);
    const days = screen.getAllByTestId("apercu-jour");
    expect(days).toHaveLength(7);
    for (const day of days) {
      const separator = day.querySelector(".sr-only");
      expect(separator?.textContent, day.textContent ?? "").toBe("\u00a0: ");
    }
    expect(days[0]!.textContent).toBe("lun. 30 nov.\u00a0: 18:00 – 20:00");
  });

  it("anglais : séparateur « : » collé au jour, sans aucune espace avant", () => {
    render(<CampaignForm locale="en" espaceClientId="espace-a" initial={DAILY} choices={CHOICES} />);
    const days = screen.getAllByTestId("apercu-jour");
    expect(days).toHaveLength(7);
    for (const day of days) {
      expect(day.querySelector(".sr-only")?.textContent, day.textContent ?? "").toBe(": ");
      expect(day.textContent ?? "").not.toMatch(ANY_SPACE_EN);
    }
  });
});

describe("QA T101a — encadré « Conseil » et avertissements au texte exact", () => {
  it("français, deux avertissements : texte exact aux deux endroits, chaque avertissement en un seul nœud texte", () => {
    clock(ONE_MINUTE_BEFORE);
    render(<CampaignForm espaceClientId="espace-a" initial={SHORT_SLOT} choices={CHOICES} />);
    const expected: Record<string, string> = {
      "avertissement-bientot-quand": SOON_FR,
      "avertissement-bientot-recap": SOON_FR,
      "avertissement-court-quand": SHORT_FR,
      "avertissement-court-recap": SHORT_FR,
    };
    for (const id of warningIds) {
      const li = screen.getByTestId(id);
      expect(li.textContent, id).toBe(expected[id]);
      // L'aide `exactText` de campaign-form.t24 (queryAllByText) ne lit que les nœuds texte
      // directs d'un élément : un avertissement coupé en plusieurs nœuds lui échapperait.
      expect([...li.childNodes].map((n) => n.nodeType), id).toEqual([Node.TEXT_NODE]);
    }
  });

  it("français : aucune espace ordinaire ni fine insécable avant « ; : ? ! » dans tout le texte du formulaire", () => {
    clock(ONE_MINUTE_BEFORE);
    const { container } = render(<CampaignForm espaceClientId="espace-a" initial={SHORT_SLOT} choices={CHOICES} />);
    const text = container.textContent ?? "";
    expect(text).toContain("Conseil\u00a0: ");
    // En cas d'échec, le message montre le passage fautif.
    const at = text.search(WRONG_SPACE_FR);
    expect(at === -1 ? null : text.slice(Math.max(0, at - 40), at + 2)).toBeNull();
    for (const id of ["conseil-quand", "conseil-recap"]) {
      expect(screen.getByTestId(id).textContent ?? "", id).not.toMatch(WRONG_SPACE_FR);
    }
  });

  it("anglais, deux avertissements : texte exact, aucune espace avant « : » dans l'encadré", () => {
    clock(ONE_MINUTE_BEFORE);
    render(<CampaignForm locale="en" espaceClientId="espace-a" initial={SHORT_SLOT} choices={CHOICES} />);
    expect(screen.getByTestId("avertissement-bientot-quand").textContent).toBe(SOON_EN);
    expect(screen.getByTestId("avertissement-bientot-recap").textContent).toBe(SOON_EN);
    expect(screen.getByTestId("avertissement-court-quand").textContent).toBe(SHORT_EN);
    expect(screen.getByTestId("avertissement-court-recap").textContent).toBe(SHORT_EN);
    for (const id of ["conseil-quand", "conseil-recap"]) {
      const box = screen.getByTestId(id).textContent ?? "";
      expect(box, id).toMatch(/^Tip: /);
      expect(box, id).not.toMatch(ANY_SPACE_EN);
    }
  });

  it("sans avertissement : aucun élément d'avertissement (absence vue aussi par l'identifiant, pas seulement par le texte)", () => {
    render(<CampaignForm espaceClientId="espace-a" initial={{ ...SHORT_SLOT, endTime: "12:10" }} choices={CHOICES} />);
    for (const id of warningIds) expect(screen.queryByTestId(id), id).toBeNull();
  });
});

describe("QA T101a — hypothèses de l'aide `exactText` (campaign-form.t24)", () => {
  // Les deux recherches faites par `exactText` : texte exact (espaces gardées) et texte
  // normalisé (recherche par défaut, qui change toute espace en espace ordinaire).
  const EXACT_SPACES = { normalizer: getDefaultNormalizer({ collapseWhitespace: false }) };
  const exact = (text: string) => screen.queryAllByText(text, EXACT_SPACES).length;
  const loose = (text: string) => screen.queryAllByText(normalizeSpaces(text)).length;

  it("une espace fine insécable (U+202F) ou ordinaire à la place de l'insécable : les deux recherches divergent, donc vue", () => {
    for (const wrong of [SHORT_FR.replace("\u00a0", "\u202f"), SHORT_FR.replace("\u00a0", " ")]) {
      const { unmount } = render(<p>{wrong}</p>);
      expect(exact(SHORT_FR)).toBe(0);
      expect(loose(SHORT_FR)).toBe(1);
      unmount();
    }
  });

  it("texte juste : les deux recherches le trouvent une fois", () => {
    render(<p>{SHORT_FR}</p>);
    expect(exact(SHORT_FR)).toBe(1);
    expect(loose(SHORT_FR)).toBe(1);
  });
});
