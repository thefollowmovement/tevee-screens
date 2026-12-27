// @vitest-environment jsdom
// T09d — tests QA du formulaire de campagne (aperçu de la semaine) dans un
// navigateur simulé, avec une horloge fixée : saisie partielle ou invalide
// qui ne casse rien, cohérence entre la phrase « En clair » et l'aperçu,
// bord de semaine, changement d'heure, bornes, messages sans jargon.
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CampaignForm, type FormChoices, type FormValues } from "./campaign-form";

const actions = vi.hoisted(() => ({
  enregistrerCampagne: vi.fn(),
  mettreEnPause: vi.fn(),
  reprendre: vi.fn(),
  dupliquer: vi.fn(),
  supprimer: vi.fn(),
}));
vi.mock("./actions", () => actions);

const SPACE = "espace-a";
const CHOICES: FormChoices = {
  media: [{ id: "m-menu", name: "Menu du midi", type: "image", thumbnailUrl: null, ready: true }],
  screens: [{ id: "s-vitrine", name: "Vitrine" }],
};
const BASE: FormValues = {
  name: "Promo",
  mediaIds: ["m-menu"],
  screenIds: ["s-vitrine"],
  frequency: "daily",
  weekdays: [],
  allDay: false,
  startTime: "18:00",
  endTime: "20:00",
  startDate: "2026-11-25",
  endDate: "",
  mode: "replace",
};

/** Mercredi 25 novembre 2026, 11:00 à Paris. */
const NOW = new Date("2026-11-25T10:00:00Z");

function useClock(at: Date) {
  vi.useFakeTimers({ toFake: ["Date"], now: at });
}

beforeEach(() => {
  for (const fn of Object.values(actions)) fn.mockReset();
  useClock(NOW);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const days = () => within(screen.getByTestId("apercu-semaine")).getAllByTestId("apercu-jour").map((li) => li.textContent);
const title = () => screen.getByTestId("apercu-titre").textContent;
const panel = () => screen.getByRole("complementary", { name: "En clair" });
const change = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

/** Rien de technique dans le panneau « En clair » (ni Xibo, ni UTC, ni valeur brute). */
function expectNoJargon() {
  expect(panel().textContent).not.toMatch(/xibo|\butc\b|\bgmt\b|\bnull\b|undefined|\bnan\b|invalid|error|\d{4}-\d{2}-\d{2}|T\d\d:\d\d/i);
}

describe("QA T09d — formulaire : saisie partielle ou invalide, jamais d'erreur", () => {
  it("chaque champ du « quand » vidé ou faux → message neutre (vide) ou la raison (T134), pas d'alerte ; corrigé → l'aperçu revient", () => {
    render(<CampaignForm espaceClientId={SPACE} initial={BASE} choices={CHOICES} />);
    expect(title()).toBe("Semaine du 23 novembre 2026 (cette semaine)");
    const neutral = "L'aperçu s'affichera quand les dates et heures seront complètes.";
    // T134 : champ rempli mais refusé → même texte que le message du champ à l'envoi.
    const outOfRange = "Choisissez une date entre le 1er janvier 2000 et le 31 décembre 2037.";
    const ambiguous =
      "Choisissez une heure hors de 02:00–02:59\u00a0: lors des changements d'heure, cette heure n'existe pas ou existe deux fois.";
    const crossesMidnight =
      "La plage doit finir le même jour\u00a0: choisissez une heure de fin après l'heure de début, ou cochez « Jusqu'à minuit ».";

    const broken: [string, string, string][] = [
      ["À partir du", "", neutral],
      ["À partir du", "1999-12-31", outOfRange],
      ["À partir du", "2038-01-04", outOfRange],
      ["De (heure)", "", neutral],
      ["De (heure)", "02:30", ambiguous],
      ["À (heure)", "02:15", crossesMidnight],
      ["À (heure)", "17:00", crossesMidnight],
      ["À (heure)", "18:00", "L'heure de fin doit être après l'heure de début."],
    ];
    for (const [label, value, expected] of broken) {
      const before = (screen.getByLabelText(label) as HTMLInputElement).value;
      change(label, value);
      expect(screen.getByTestId("apercu-vide").textContent, `${label} = « ${value} »`).toBe(expected);
      expect(screen.queryByTestId("apercu-semaine")).toBeNull();
      expect(screen.getByTestId("en-clair")).toHaveTextContent("Remplissez le formulaire");
      expect(screen.queryByRole("alert")).toBeNull();
      expectNoJargon();
      change(label, before);
      expect(title()).toBe("Semaine du 23 novembre 2026 (cette semaine)");
    }
  });

  it("certains jours sans aucun jour coché, puis un jour hors de la période : message neutre", () => {
    render(
      <CampaignForm
        espaceClientId={SPACE}
        initial={{ ...BASE, frequency: "weekdays", weekdays: [], startDate: "2026-11-30", endDate: "2026-12-01" }}
        choices={CHOICES}
      />,
    );
    expect(screen.getByTestId("apercu-vide")).toBeInTheDocument();
    // Samedi coché, mais la période ne va que du lundi au mardi.
    fireEvent.click(screen.getByRole("checkbox", { name: "samedi" }));
    expect(screen.getByTestId("apercu-vide")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(screen.getByRole("checkbox", { name: "mardi" }));
    expect(title()).toBe("Semaine du 30 novembre 2026");
    expect(days()[1]).toBe("mar. 1er déc.\u00a0: 18:00 – 20:00");
    expectNoJargon();
  });
});

describe("QA T09d — formulaire : phrase et aperçu disent la même chose", () => {
  it("une seule fois du dimanche 22:00 au lundi 06:00 : phrase, dimanche puis lundi de la semaine suivante", async () => {
    const user = userEvent.setup();
    render(
      <CampaignForm
        espaceClientId={SPACE}
        initial={{ ...BASE, frequency: "once", startDate: "2026-11-29", endDate: "2026-11-30", startTime: "22:00", endTime: "06:00" }}
        choices={CHOICES}
      />,
    );
    expect(screen.getByTestId("en-clair")).toHaveTextContent(
      "Une seule fois, du dimanche 29 novembre 2026 à 22:00 au lundi 30 novembre 2026 à 06:00, 1 design sur Vitrine, à la place du contenu habituel.",
    );
    expect(title()).toBe("Semaine du 23 novembre 2026 (cette semaine)");
    expect(days()[6]).toBe("dim. 29 nov.\u00a0: à partir de 22:00");
    await user.click(screen.getByRole("button", { name: "Semaine suivante" }));
    expect(title()).toBe("Semaine du 30 novembre 2026");
    expect(days()[0]).toBe("lun. 30 nov.\u00a0: jusqu'à 06:00");
    expect(days().slice(1).every((t) => t?.endsWith(": rien"))).toBe(true);
    // Le message « terminée » n'apparaît jamais pour une campagne à venir.
    expect(screen.queryByText(/est terminée/)).toBeNull();
  });

  it("tous les jours à partir d'aujourd'hui : rien avant la date de début, le créneau ensuite, chaque jour", () => {
    render(<CampaignForm espaceClientId={SPACE} initial={BASE} choices={CHOICES} />);
    expect(screen.getByTestId("en-clair")).toHaveTextContent(
      "Tous les jours de 18:00 à 20:00, à partir du mercredi 25 novembre 2026, sans date de fin",
    );
    expect(days()).toEqual([
      "lun. 23 nov.\u00a0: rien",
      "mar. 24 nov.\u00a0: rien",
      "mer. 25 nov.\u00a0: 18:00 – 20:00",
      "jeu. 26 nov.\u00a0: 18:00 – 20:00",
      "ven. 27 nov.\u00a0: 18:00 – 20:00",
      "sam. 28 nov.\u00a0: 18:00 – 20:00",
      "dim. 29 nov.\u00a0: 18:00 – 20:00",
    ]);
  });

  it("toute la journée sur plusieurs jours (une seule fois) : « en continu … inclus » et chaque jour plein", () => {
    render(
      <CampaignForm
        espaceClientId={SPACE}
        initial={{ ...BASE, frequency: "once", allDay: true, startDate: "2026-11-27", endDate: "2026-11-29" }}
        choices={CHOICES}
      />,
    );
    expect(screen.getByTestId("en-clair")).toHaveTextContent(
      "Une seule fois, en continu du vendredi 27 novembre 2026 au dimanche 29 novembre 2026 inclus",
    );
    expect(days().slice(4)).toEqual([
      "ven. 27 nov.\u00a0: toute la journée",
      "sam. 28 nov.\u00a0: toute la journée",
      "dim. 29 nov.\u00a0: toute la journée",
    ]);
  });

  it("« Sans date de fin » coché ou décoché : retour à la semaine de départ", async () => {
    const user = userEvent.setup();
    render(<CampaignForm espaceClientId={SPACE} initial={{ ...BASE, endDate: "2026-12-31" }} choices={CHOICES} />);
    await user.click(screen.getByRole("button", { name: "Semaine suivante" }));
    await user.click(screen.getByRole("button", { name: "Semaine suivante" }));
    expect(title()).toBe("Semaine du 7 décembre 2026");
    await user.click(screen.getByRole("checkbox", { name: "Sans date de fin" }));
    expect(title()).toBe("Semaine du 23 novembre 2026 (cette semaine)");
    expect(screen.getByTestId("en-clair")).toHaveTextContent("sans date de fin");
  });
});

describe("QA T09d — formulaire : heure de Paris, changements d'heure, bornes, année", () => {
  it("semaine du 25 octobre 2026 (heure répétée) : 01:00 – 04:00 tous les jours, dimanche compris", () => {
    useClock(new Date("2026-10-20T10:00:00Z"));
    render(
      <CampaignForm
        espaceClientId={SPACE}
        initial={{ ...BASE, startDate: "2026-10-19", endDate: "2026-10-31", startTime: "01:00", endTime: "04:00" }}
        choices={CHOICES}
      />,
    );
    expect(title()).toBe("Semaine du 19 octobre 2026 (cette semaine)");
    expect(days()[6]).toBe("dim. 25 oct.\u00a0: 01:00 – 04:00");
  });

  it("une seule fois 02:30 le 28 mars 2027 (heure sautée) : refusée sans casser l'aperçu", () => {
    useClock(new Date("2027-03-20T10:00:00Z"));
    render(
      <CampaignForm
        espaceClientId={SPACE}
        initial={{ ...BASE, frequency: "once", startDate: "2027-03-28", endDate: "", startTime: "02:30", endTime: "05:00" }}
        choices={CHOICES}
      />,
    );
    expect(screen.getByTestId("apercu-vide")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
    change("Heure de début", "03:00");
    expect(title()).toBe("Semaine du 22 mars 2027");
    expect(days()[6]).toBe("dim. 28 mars\u00a0: 03:00 – 05:00");
  });

  it("31 décembre 23:00 à Paris : campagne du 1er janvier, semaine courante sur deux années", () => {
    useClock(new Date("2026-12-31T22:00:00Z"));
    render(
      <CampaignForm
        espaceClientId={SPACE}
        initial={{ ...BASE, frequency: "once", startDate: "2027-01-01", endDate: "", startTime: "10:00", endTime: "11:00" }}
        choices={CHOICES}
      />,
    );
    expect(title()).toBe("Semaine du 28 décembre 2026 (cette semaine)");
    expect(days()[4]).toBe("ven. 1er janv.\u00a0: 10:00 – 11:00");
    expect(screen.getByTestId("en-clair")).toHaveTextContent("Une seule fois, le vendredi 1er janvier 2027 de 10:00 à 11:00");
  });

  it("dernière semaine possible (28 décembre 2037) : « Semaine suivante » désactivée, « précédente » active", async () => {
    const user = userEvent.setup();
    render(
      <CampaignForm
        espaceClientId={SPACE}
        initial={{ ...BASE, frequency: "once", startDate: "2037-12-31", endDate: "", startTime: "20:00", endTime: "23:00" }}
        choices={CHOICES}
      />,
    );
    expect(title()).toBe("Semaine du 28 décembre 2037");
    expect(days()[3]).toBe("jeu. 31 déc.\u00a0: 20:00 – 23:00");
    expect(screen.getByRole("button", { name: "Semaine suivante" })).toBeDisabled();
    const back = screen.getByRole("button", { name: "Semaine précédente" });
    expect(back).toBeEnabled();
    await user.click(back);
    expect(title()).toBe("Semaine du 21 décembre 2037");
    expect(screen.getByRole("button", { name: "Semaine suivante" })).toBeEnabled();
  });

  it("« (cette semaine) » suit le jour de Paris : lundi 00:30 à Paris = encore dimanche en UTC", () => {
    // Dimanche 23:30 UTC = lundi 00:30 à Paris.
    useClock(new Date("2026-11-29T23:30:00Z"));
    render(<CampaignForm espaceClientId={SPACE} initial={{ ...BASE, startDate: "2026-11-30" }} choices={CHOICES} />);
    expect(title()).toBe("Semaine du 30 novembre 2026 (cette semaine)");
    expect(days()[0]).toBe("lun. 30 nov.\u00a0: 18:00 – 20:00");
  });
});
