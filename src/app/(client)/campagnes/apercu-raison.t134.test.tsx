// @vitest-environment jsdom
// T134 — formulaire de campagne : l'aperçu de la semaine donne la vraie raison
// dès que les dates et heures sont remplies (même texte que le message du champ
// à l'envoi), le message neutre seulement quand un champ utile est vide, et
// toujours aucune alerte avant l'envoi (T09d). Horloge fixée (règle T38).
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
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
const DAILY: FormValues = {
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
const ONCE: FormValues = { ...DAILY, frequency: "once", startDate: "2026-12-02", endDate: "2026-12-02", startTime: "10:00", endTime: "12:00" };
const WEEKDAYS: FormValues = { ...DAILY, frequency: "weekdays", weekdays: [3] };

/** Mercredi 25 novembre 2026, 11:00 à Paris. */
const NOW = new Date("2026-11-25T10:00:00Z");

beforeEach(() => {
  for (const fn of Object.values(actions)) fn.mockReset();
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const FR = {
  neutral: "L'aperçu s'affichera quand les dates et heures seront complètes.",
  endTimeNotAfterStart: "L'heure de fin doit être après l'heure de début.",
  endDateBeforeStart: "La date de fin doit être le même jour que la date de début ou après.",
  crossesMidnight:
    "La plage doit finir le même jour\u00a0: choisissez une heure de fin après l'heure de début, ou cochez « Jusqu'à minuit ».",
  skippedHour:
    "Le 28/03/2027 à 02:30 n'existe pas à Paris (passage à l'heure d'été, les horloges sautent de 02:00 à 03:00)\u00a0: choisissez 03:00 ou plus tard.",
};
const EN = {
  neutral: "The preview will show up once the dates and times are complete.",
  endTimeNotAfterStart: "The end time must be after the start time.",
  endDateBeforeStart: "The end date must be the same day as the start date or later.",
  crossesMidnight:
    "The time slot must end on the same day: choose an end time after the start time, or tick “Until midnight”.",
};

// Les espaces insécables des libellés sont lus comme des espaces simples.
const END_DAY_ONCE = "Jour de fin (vide : le même jour)";
const change = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const emptyPreview = () => screen.getByTestId("apercu-vide").textContent;

/**
 * L'aperçu montre exactement `text`, sans rien d'une erreur : pas d'alerte, aucun
 * champ marqué invalide, aucun message sous un champ (le texte n'apparaît qu'une fois).
 */
function expectQuietPreview(text: string) {
  const empty = screen.getByTestId("apercu-vide");
  expect(empty.textContent).toBe(text);
  expect(empty.getAttribute("role")).toBeNull();
  expect(screen.queryByTestId("apercu-semaine")).toBeNull();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(document.querySelectorAll("[aria-invalid]")).toHaveLength(0);
  expect(document.body.textContent!.split(text).length - 1).toBe(1);
}

function expectWeekBack() {
  expect(screen.queryByTestId("apercu-vide")).toBeNull();
  expect(screen.getByTestId("apercu-semaine")).toBeInTheDocument();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(document.querySelectorAll("[aria-invalid]")).toHaveLength(0);
}

describe("T134 — une seule fois", () => {
  it("fin avant le début, fin égale au début, jour de fin avant le jour de début : la raison ; corrigé → l'aperçu revient", () => {
    render(<CampaignForm espaceClientId={SPACE} initial={ONCE} choices={CHOICES} />);
    expectWeekBack();

    change("Heure de fin", "09:00");
    expectQuietPreview(FR.endTimeNotAfterStart);
    change("Heure de fin", "10:00");
    expectQuietPreview(FR.endTimeNotAfterStart);
    change("Heure de fin", "12:00");
    expectWeekBack();

    change(END_DAY_ONCE, "2026-12-01");
    expectQuietPreview(FR.endDateBeforeStart);
    // Jour de fin vide = le même jour (ce n'est pas un champ manquant).
    change(END_DAY_ONCE, "");
    expectWeekBack();
    // Du 2 à 22:00 au 3 à 06:00 : la nuit passe, accepté.
    change(END_DAY_ONCE, "2026-12-03");
    change("Heure de début", "22:00");
    change("Heure de fin", "06:00");
    expectWeekBack();
  });

  it("champ vidé → message neutre, même si un autre champ est faux ; rempli → la raison ; corrigé → l'aperçu", () => {
    render(<CampaignForm espaceClientId={SPACE} initial={ONCE} choices={CHOICES} />);
    change("Heure de fin", "09:00");
    expectQuietPreview(FR.endTimeNotAfterStart);
    change("Heure de début", "");
    expectQuietPreview(FR.neutral);
    change("Heure de début", "10:00");
    expectQuietPreview(FR.endTimeNotAfterStart);
    change("Jour de début", "");
    expectQuietPreview(FR.neutral);
    change("Jour de début", "2026-12-02");
    change("Heure de fin", "11:00");
    expectWeekBack();
  });

  it("heure sautée du changement d'heure (28 mars 2027, 02:30) : la raison exacte ; 03:00 → l'aperçu", () => {
    render(
      <CampaignForm
        espaceClientId={SPACE}
        initial={{ ...ONCE, startDate: "2027-03-28", endDate: "", startTime: "02:30", endTime: "05:00" }}
        choices={CHOICES}
      />,
    );
    expectQuietPreview(FR.skippedHour);
    change("Heure de début", "03:00");
    expectWeekBack();
  });
});

describe("T134 — tous les jours", () => {
  it("fin avant le début, fin égale au début, plage qui passe minuit : la raison ; « Jusqu'à minuit » → l'aperçu", () => {
    render(<CampaignForm espaceClientId={SPACE} initial={DAILY} choices={CHOICES} />);
    expectWeekBack();
    change("À (heure)", "17:00");
    expectQuietPreview(FR.crossesMidnight);
    change("À (heure)", "18:00");
    expectQuietPreview(FR.endTimeNotAfterStart);
    change("De (heure)", "23:00");
    change("À (heure)", "01:00");
    expectQuietPreview(FR.crossesMidnight);
    change("À (heure)", "");
    expectQuietPreview(FR.neutral);
    fireEvent.click(screen.getByRole("checkbox", { name: "Jusqu'à minuit" }));
    expectWeekBack();
  });

  it("date de fin attendue mais vide → neutre ; avant le début → la raison ; corrigée → l'aperçu", () => {
    render(<CampaignForm espaceClientId={SPACE} initial={DAILY} choices={CHOICES} />);
    change("À (heure)", "17:00");
    expectQuietPreview(FR.crossesMidnight);
    // « Sans date de fin » décoché : la date de fin devient un champ à remplir.
    fireEvent.click(screen.getByRole("checkbox", { name: "Sans date de fin" }));
    expectQuietPreview(FR.neutral);
    change("À (heure)", "20:00");
    change("Jusqu'au", "2026-11-20");
    expectQuietPreview(FR.endDateBeforeStart);
    change("Jusqu'au", "2026-11-30");
    expectWeekBack();
  });
});

describe("T134 — certains jours", () => {
  it("aucun jour coché → neutre même avec une heure fausse ; jour coché → la raison ; corrigé → l'aperçu", () => {
    render(<CampaignForm espaceClientId={SPACE} initial={WEEKDAYS} choices={CHOICES} />);
    expectWeekBack();
    change("À (heure)", "18:00");
    expectQuietPreview(FR.endTimeNotAfterStart);
    fireEvent.click(screen.getByRole("checkbox", { name: "mercredi" }));
    expectQuietPreview(FR.neutral);
    fireEvent.click(screen.getByRole("checkbox", { name: "jeudi" }));
    expectQuietPreview(FR.endTimeNotAfterStart);
    change("À (heure)", "17:00");
    expectQuietPreview(FR.crossesMidnight);
    change("À (heure)", "19:00");
    expectWeekBack();
  });
});

describe("T134 — en anglais", () => {
  it("tous les jours : raison anglaise exacte, neutre anglais pour un champ vide, puis l'aperçu", () => {
    render(<CampaignForm espaceClientId={SPACE} initial={DAILY} choices={CHOICES} locale="en" />);
    expectWeekBack();
    change("To (time)", "17:00");
    expectQuietPreview(EN.crossesMidnight);
    change("To (time)", "18:00");
    expectQuietPreview(EN.endTimeNotAfterStart);
    change("From (time)", "");
    expectQuietPreview(EN.neutral);
    change("From (time)", "17:00");
    expectWeekBack();
  });

  it("une seule fois : jour de fin avant le jour de début, heure de fin égale au début", () => {
    render(<CampaignForm espaceClientId={SPACE} initial={ONCE} choices={CHOICES} locale="en" />);
    change("End day (empty: same day)", "2026-12-01");
    expectQuietPreview(EN.endDateBeforeStart);
    change("End day (empty: same day)", "2026-12-02");
    change("End time", "10:00");
    expectQuietPreview(EN.endTimeNotAfterStart);
    change("End time", "10:30");
    expectWeekBack();
  });

  it("certains jours : aucun jour coché → neutre anglais", () => {
    render(<CampaignForm espaceClientId={SPACE} initial={{ ...WEEKDAYS, endTime: "18:00" }} choices={CHOICES} locale="en" />);
    expectQuietPreview(EN.endTimeNotAfterStart);
    fireEvent.click(screen.getByRole("checkbox", { name: "Wednesday" }));
    expectQuietPreview(EN.neutral);
  });
});

describe("T134 — cas inchangés", () => {
  it("campagne déjà terminée : le message « déjà terminée » de l'aperçu, pas la raison du champ", () => {
    render(<CampaignForm espaceClientId={SPACE} initial={{ ...ONCE, startDate: "2026-11-20", endDate: "2026-11-20" }} choices={CHOICES} />);
    expectQuietPreview("Cette campagne serait déjà terminée\u00a0: choisissez des dates à venir pour voir l'aperçu.");
  });

  it("l'aperçu vide reste hors de la zone annoncée aux lecteurs d'écran", () => {
    render(<CampaignForm espaceClientId={SPACE} initial={{ ...DAILY, endTime: "17:00" }} choices={CHOICES} />);
    expect(emptyPreview()).toBe(FR.crossesMidnight);
    expect(screen.getByTestId("apercu-vide").closest("[aria-live]")).toBeNull();
  });
});
