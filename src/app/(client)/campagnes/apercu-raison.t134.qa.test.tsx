// @vitest-environment jsdom
// QA T134 — formulaire de campagne : cas limites de la raison montrée dans l'aperçu
// (modification d'une campagne existante, bascule de fréquence avec des champs déjà
// faux, « Toute la journée », « Jusqu'à minuit », « Sans date de fin », ordre des
// champs du « quand », nuits des changements d'heure, envoi refusé puis corrigé,
// zones annoncées aux lecteurs d'écran, anglais). Horloge fixée (règle T38) : toutes
// les dates sont explicites, « maintenant » est posé par `vi.useFakeTimers`.
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CampaignForm, type FormChoices, type FormValues } from "./campaign-form";
import { FORM_IDLE, FORM_INVALID, type CampaignFormState } from "./campaign-state";
import { validateCampaignRule } from "@/server/campaigns/validate";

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
  actions.enregistrerCampagne.mockResolvedValue(FORM_IDLE);
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const FR = {
  neutral: "L'aperçu s'affichera quand les dates et heures seront complètes.",
  alreadyEnded: "Cette campagne serait déjà terminée\u00a0: choisissez des dates à venir pour voir l'aperçu.",
  endTimeNotAfterStart: "L'heure de fin doit être après l'heure de début.",
  endDateBeforeStart: "La date de fin doit être le même jour que la date de début ou après.",
  crossesMidnight:
    "La plage doit finir le même jour\u00a0: choisissez une heure de fin après l'heure de début, ou cochez « Jusqu'à minuit ».",
  ambiguousHour:
    "Choisissez une heure hors de 02:00–02:59\u00a0: lors des changements d'heure, cette heure n'existe pas ou existe deux fois.",
  skippedEnd0215:
    "Le 28/03/2027 à 02:15 n'existe pas à Paris (passage à l'heure d'été, les horloges sautent de 02:00 à 03:00)\u00a0: choisissez 03:00 ou plus tard.",
  dateOutOfRange: "Choisissez une date entre le 1er janvier 2000 et le 31 décembre 2037.",
};
const EN = {
  neutral: "The preview will show up once the dates and times are complete.",
  endTimeNotAfterStart: "The end time must be after the start time.",
  crossesMidnight:
    "The time slot must end on the same day: choose an end time after the start time, or tick “Until midnight”.",
  ambiguousHour: "Choose a time outside 2:00–2:59 AM: when the clocks change, this hour doesn't exist or happens twice.",
  skippedEnd0215:
    "Sunday, March 28, 2027 at 2:15\u00a0AM doesn't exist in Paris (the clocks go forward from 2:00 AM to 3:00 AM that night): choose 3:00 AM or later.",
};

const END_DAY_ONCE = "Jour de fin (vide : le même jour)";
const change = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const click = (role: "checkbox" | "radio", name: string) => fireEvent.click(screen.getByRole(role, { name }));

/**
 * L'aperçu montre exactement `text`, sans rien d'une erreur (T09d) : pas d'alerte,
 * aucun champ marqué invalide, aucun message sous un champ, le texte une seule
 * fois dans la page, et jamais dans une zone annoncée aux lecteurs d'écran.
 */
function expectQuietPreview(text: string) {
  const empty = screen.getByTestId("apercu-vide");
  expect(empty.textContent).toBe(text);
  expect(screen.queryByTestId("apercu-semaine")).toBeNull();
  expectNothingAlarming();
  expect(document.body.textContent!.split(text).length - 1).toBe(1);
  expect(empty.getAttribute("role")).toBeNull();
  expect(empty.getAttribute("aria-live")).toBeNull();
  expect(empty.closest("[aria-live], [role='status'], [role='alert'], [role='log']")).toBeNull();
  for (const live of document.querySelectorAll("[aria-live], [role='status'], [role='alert']")) {
    expect(live.textContent ?? "").not.toContain(text);
  }
}

function expectNothingAlarming() {
  expect(screen.queryByRole("alert")).toBeNull();
  expect(document.querySelectorAll("[aria-invalid]")).toHaveLength(0);
  expect(document.querySelectorAll("[data-testid^='erreur-']")).toHaveLength(0);
}

function expectWeekBack() {
  expect(screen.queryByTestId("apercu-vide")).toBeNull();
  expect(screen.getByTestId("apercu-semaine")).toBeInTheDocument();
  expectNothingAlarming();
}

describe("QA T134 — modification d'une campagne existante", () => {
  it("campagne passée en modification : l'aperçu reste ; fin avant le début → la raison ; corrigée → l'aperçu", () => {
    render(
      <CampaignForm
        espaceClientId={SPACE}
        campaignId="c-1"
        initial={{ ...ONCE, startDate: "2026-11-20", endDate: "2026-11-20" }}
        choices={CHOICES}
      />,
    );
    expectWeekBack();
    change("Heure de fin", "09:00");
    expectQuietPreview(FR.endTimeNotAfterStart);
    change("Heure de fin", "11:00");
    expectWeekBack();
  });

  it("nuit du 25 octobre 2026 (heure répétée, modification) : 02:30 → 02:15 le même jour est refusé avec la raison exacte", () => {
    render(
      <CampaignForm
        espaceClientId={SPACE}
        campaignId="c-1"
        initial={{ ...ONCE, startDate: "2026-10-25", endDate: "2026-10-25", startTime: "02:30", endTime: "02:45" }}
        choices={CHOICES}
      />,
    );
    // Heure répétée = la première : 02:30 → 02:45 est accepté.
    expectWeekBack();
    change("Heure de fin", "02:15");
    expectQuietPreview(FR.endTimeNotAfterStart);
  });

  it("création d'une campagne passée : « déjà terminée » ; fin avant le début → la raison du champ ; corrigée → « déjà terminée » revient", () => {
    render(<CampaignForm espaceClientId={SPACE} initial={{ ...ONCE, startDate: "2026-11-20", endDate: "2026-11-20" }} choices={CHOICES} />);
    expectQuietPreview(FR.alreadyEnded);
    change("Heure de fin", "09:00");
    expectQuietPreview(FR.endTimeNotAfterStart);
    change("Heure de fin", "12:00");
    expectQuietPreview(FR.alreadyEnded);
    change("Jour de début", "2026-12-20");
    change(END_DAY_ONCE, "");
    expectWeekBack();
  });
});

describe("QA T134 — bascule de fréquence avec des champs déjà faux", () => {
  it("tous les jours (passe minuit) → une seule fois (fin avant début) → certains jours sans jour (neutre) → jour coché (raison)", () => {
    render(<CampaignForm espaceClientId={SPACE} initial={{ ...DAILY, endTime: "17:00" }} choices={CHOICES} />);
    expectQuietPreview(FR.crossesMidnight);
    click("radio", "Une seule fois");
    // Jour de fin vide = le même jour : 18:00 → 17:00 le même jour.
    expectQuietPreview(FR.endTimeNotAfterStart);
    click("radio", "Certains jours");
    expectQuietPreview(FR.neutral);
    click("checkbox", "vendredi");
    expectQuietPreview(FR.crossesMidnight);
    click("radio", "Tous les jours");
    expectQuietPreview(FR.crossesMidnight);
    change("À (heure)", "19:00");
    expectWeekBack();
  });

  it("jour de fin faux saisi en « une seule fois » : ignoré en « tous les jours » quand « Sans date de fin » est coché", () => {
    render(<CampaignForm espaceClientId={SPACE} initial={DAILY} choices={CHOICES} />);
    click("radio", "Une seule fois");
    change(END_DAY_ONCE, "2026-11-24");
    expectQuietPreview(FR.endDateBeforeStart);
    click("radio", "Tous les jours");
    expect(screen.getByRole("checkbox", { name: "Sans date de fin" })).toBeChecked();
    expectWeekBack();
    click("checkbox", "Sans date de fin");
    expectQuietPreview(FR.endDateBeforeStart);
  });

  it("« une seule fois » avec le jour de fin vide et une fin avant le début : la raison, pas le message neutre", () => {
    render(<CampaignForm espaceClientId={SPACE} initial={{ ...ONCE, endDate: "", endTime: "09:00" }} choices={CHOICES} />);
    expectQuietPreview(FR.endTimeNotAfterStart);
  });
});

describe("QA T134 — « Toute la journée »", () => {
  it("coché : les heures fausses ne comptent plus ; décoché : la raison revient ; heures vidées → neutre", () => {
    render(<CampaignForm espaceClientId={SPACE} initial={{ ...DAILY, endTime: "17:00" }} choices={CHOICES} />);
    expectQuietPreview(FR.crossesMidnight);
    click("checkbox", "Toute la journée");
    expectWeekBack();
    click("checkbox", "Toute la journée");
    expectQuietPreview(FR.crossesMidnight);
    change("De (heure)", "");
    expectQuietPreview(FR.neutral);
  });

  it("coché avec des heures vides et une date de fin avant le début : la raison (les heures vides ne comptent pas)", () => {
    render(
      <CampaignForm espaceClientId={SPACE} initial={{ ...DAILY, allDay: true, startTime: "", endTime: "", endDate: "2026-11-20" }} choices={CHOICES} />,
    );
    expect(screen.getByRole("checkbox", { name: "Sans date de fin" })).not.toBeChecked();
    expectQuietPreview(FR.endDateBeforeStart);
    click("checkbox", "Toute la journée");
    expectQuietPreview(FR.neutral);
  });
});

describe("QA T134 — « Jusqu'à minuit »", () => {
  it("passe minuit → coché : l'aperçu ; décoché : l'heure d'avant revient, la raison aussi", () => {
    render(<CampaignForm espaceClientId={SPACE} initial={{ ...DAILY, startTime: "23:00", endTime: "01:00" }} choices={CHOICES} />);
    expectQuietPreview(FR.crossesMidnight);
    click("checkbox", "Jusqu'à minuit");
    expectWeekBack();
    click("checkbox", "Jusqu'à minuit");
    expectQuietPreview(FR.crossesMidnight);
  });

  it("heure de fin vide puis « Jusqu'à minuit » : l'aperçu ; décoché : l'heure redevient vide → neutre", () => {
    render(<CampaignForm espaceClientId={SPACE} initial={{ ...DAILY, endTime: "" }} choices={CHOICES} />);
    expectQuietPreview(FR.neutral);
    click("checkbox", "Jusqu'à minuit");
    expectWeekBack();
    click("checkbox", "Jusqu'à minuit");
    expectQuietPreview(FR.neutral);
  });

  it("« Jusqu'à minuit » avec un début à 02:30 : la raison de l'heure de début", () => {
    render(<CampaignForm espaceClientId={SPACE} initial={{ ...DAILY, startTime: "02:30", endTime: "24:00" }} choices={CHOICES} />);
    expect(screen.getByRole("checkbox", { name: "Jusqu'à minuit" })).toBeChecked();
    expectQuietPreview(FR.ambiguousHour);
  });
});

describe("QA T134 — « Sans date de fin » et ordre des champs du « quand »", () => {
  it("jour de fin avant le début ET plage qui passe minuit : la raison du jour de fin d'abord ; « Sans date de fin » → celle de l'heure", () => {
    render(<CampaignForm espaceClientId={SPACE} initial={{ ...DAILY, endTime: "17:00", endDate: "2026-11-20" }} choices={CHOICES} />);
    expectQuietPreview(FR.endDateBeforeStart);
    click("checkbox", "Sans date de fin");
    expectQuietPreview(FR.crossesMidnight);
    click("checkbox", "Sans date de fin");
    expectQuietPreview(FR.endDateBeforeStart);
    change("Jusqu'au", "");
    expectQuietPreview(FR.neutral);
  });

  it("début à 02:30 ET fin à 01:00 : la raison de l'heure de début (avant celle de l'heure de fin)", () => {
    render(<CampaignForm espaceClientId={SPACE} initial={{ ...DAILY, startTime: "02:30", endTime: "01:00" }} choices={CHOICES} />);
    expectQuietPreview(FR.ambiguousHour);
    change("De (heure)", "00:30");
    expectWeekBack();
  });

  it("jour de début hors des bornes ET heure de fin fausse : la raison du jour de début", () => {
    render(<CampaignForm espaceClientId={SPACE} initial={{ ...DAILY, startDate: "2040-01-01", endTime: "17:00" }} choices={CHOICES} />);
    expectQuietPreview(FR.dateOutOfRange);
    change("À partir du", "2026-12-01");
    expectQuietPreview(FR.crossesMidnight);
  });

  it("le texte de l'aperçu est celui de `validateCampaignRule` pour le premier champ du « quand » refusé", () => {
    const input = { ...DAILY, startTime: "02:30", endTime: "01:00", endDate: "2026-11-20", startDate: "2026-11-25" };
    const result = validateCampaignRule({ ...input, name: "campagne" }, NOW, { creating: true, locale: "fr" });
    expect(result.ok).toBe(false);
    const errors = result.ok ? {} : result.errors;
    expect(Object.keys(errors).sort()).toEqual(["endDate", "endTime", "startTime"]);
    render(<CampaignForm espaceClientId={SPACE} initial={input} choices={CHOICES} />);
    expectQuietPreview(errors.endDate!);
  });

  it("certains jours sans aucun jour dans la période (refus sur les jours, pas sur le « quand ») : la raison des jours (T183)", () => {
    render(<CampaignForm espaceClientId={SPACE} initial={{ ...WEEKDAYS, startDate: "2026-11-26", endDate: "2026-11-28" }} choices={CHOICES} />);
    expectQuietPreview("Aucun des jours choisis ne tombe entre ces deux dates.");
    change("Jusqu'au", "2026-12-02");
    expectWeekBack();
  });
});

describe("QA T134 — nuits des changements d'heure", () => {
  it("dernier dimanche d'octobre 2027 (heure répétée) : 02:30 → 02:45 accepté, 02:30 → 02:15 refusé avec la raison", () => {
    render(
      <CampaignForm
        espaceClientId={SPACE}
        initial={{ ...ONCE, startDate: "2027-10-31", endDate: "", startTime: "02:30", endTime: "02:45" }}
        choices={CHOICES}
      />,
    );
    expectWeekBack();
    change("Heure de fin", "02:15");
    expectQuietPreview(FR.endTimeNotAfterStart);
    change("Heure de fin", "03:00");
    expectWeekBack();
  });

  it("tous les jours à 02:00 ou se terminant à 02:59 : la raison de l'heure ambiguë", () => {
    render(<CampaignForm espaceClientId={SPACE} initial={{ ...DAILY, startTime: "02:00", endTime: "05:00" }} choices={CHOICES} />);
    expectQuietPreview(FR.ambiguousHour);
    change("De (heure)", "01:00");
    change("À (heure)", "02:59");
    expectQuietPreview(FR.ambiguousHour);
    change("À (heure)", "03:00");
    expectWeekBack();
  });

  it("dernier dimanche de mars 2027 (heure sautée) : fin à 02:15, y compris sur une nuit à cheval → la raison avec la date de fin", () => {
    render(
      <CampaignForm
        espaceClientId={SPACE}
        initial={{ ...ONCE, startDate: "2027-03-28", endDate: "", startTime: "01:00", endTime: "02:15" }}
        choices={CHOICES}
      />,
    );
    expectQuietPreview(FR.skippedEnd0215);
    change("Jour de début", "2027-03-27");
    change("Heure de début", "22:00");
    change(END_DAY_ONCE, "2027-03-28");
    expectQuietPreview(FR.skippedEnd0215);
    change("Heure de fin", "03:00");
    expectWeekBack();
  });
});

describe("QA T134 — après un envoi refusé", () => {
  it("raison à l'envoi sous le champ, aperçu « Corrigez… » (T183) ; heure corrigée → l'aperçu revient ; renvoi accepté → la raison n'est plus nulle part", async () => {
    const user = userEvent.setup();
    const refused: CampaignFormState = { status: "error", message: FORM_INVALID, errors: { endTime: FR.endTimeNotAfterStart } };
    actions.enregistrerCampagne.mockResolvedValueOnce(refused).mockResolvedValueOnce(FORM_IDLE);
    render(<CampaignForm espaceClientId={SPACE} initial={{ ...ONCE, endTime: "09:00" }} choices={CHOICES} />);
    expectQuietPreview(FR.endTimeNotAfterStart);

    await user.click(screen.getByRole("button", { name: "Créer la campagne" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(FORM_INVALID);
    expect(screen.getByTestId("erreur-champ-endTime")).toHaveTextContent(FR.endTimeNotAfterStart);
    expect(screen.getByLabelText("Heure de fin")).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByTestId("apercu-vide").textContent).toBe("Corrigez le point signalé plus haut pour voir l'aperçu.");

    change("Heure de fin", "11:00");
    expect(screen.queryByTestId("apercu-vide")).toBeNull();
    expect(screen.getByTestId("apercu-semaine")).toBeInTheDocument();
    expect(screen.getByTestId("apercu-semaine").closest("section")!.textContent).not.toContain(FR.endTimeNotAfterStart);

    await user.click(screen.getByRole("button", { name: "Créer la campagne" }));
    await vi.waitFor(() => expect(actions.enregistrerCampagne).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(document.body.textContent).not.toContain(FR.endTimeNotAfterStart);
    expectWeekBack();
  });
});

describe("QA T134 — en anglais", () => {
  it("bascule de fréquence avec une heure fausse : raisons anglaises exactes, neutre anglais sans jour coché", () => {
    render(<CampaignForm espaceClientId={SPACE} initial={{ ...DAILY, endTime: "17:00" }} choices={CHOICES} locale="en" />);
    expectQuietPreview(EN.crossesMidnight);
    click("radio", "Just once");
    expectQuietPreview(EN.endTimeNotAfterStart);
    click("radio", "Some days");
    expectQuietPreview(EN.neutral);
    click("checkbox", "Friday");
    expectQuietPreview(EN.crossesMidnight);
    click("checkbox", "Until midnight");
    expectWeekBack();
  });

  it("heure ambiguë et heure sautée : textes anglais exacts", () => {
    render(<CampaignForm espaceClientId={SPACE} initial={{ ...DAILY, startTime: "02:30" }} choices={CHOICES} locale="en" />);
    expectQuietPreview(EN.ambiguousHour);
    cleanup();
    render(
      <CampaignForm
        espaceClientId={SPACE}
        initial={{ ...ONCE, startDate: "2027-03-28", endDate: "", startTime: "01:00", endTime: "02:15" }}
        choices={CHOICES}
        locale="en"
      />,
    );
    expectQuietPreview(EN.skippedEnd0215);
    click("checkbox", "All day");
    expectWeekBack();
  });
});
