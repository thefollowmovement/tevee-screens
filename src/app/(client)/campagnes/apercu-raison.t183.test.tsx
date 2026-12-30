// @vitest-environment jsdom
// T183 — formulaire de campagne : l'aperçu de la semaine montre aussi la raison
// « Aucun des jours choisis ne tombe entre ces deux dates » (jours cochés, après les
// champs du « quand ») ; après un envoi refusé, une raison déjà écrite telle quelle
// sous un champ n'est pas répétée (« Corrigez le point signalé plus haut… ») ; toujours
// ni alerte ni champ marqué avant l'envoi (T09d). Horloge fixée (règle T38) : toutes
// les dates sont explicites, « maintenant » est posé par `vi.useFakeTimers`.
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CampaignForm, type FormChoices, type FormValues } from "./campaign-form";
import { FORM_IDLE, FORM_INVALID, type CampaignFormState } from "./campaign-state";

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
/** Certains jours, du mardi 1er au jeudi 3 décembre 2026, seulement le lundi coché. */
const MONDAY_ONLY: FormValues = {
  name: "Promo",
  mediaIds: ["m-menu"],
  screenIds: ["s-vitrine"],
  frequency: "weekdays",
  weekdays: [1],
  allDay: false,
  startTime: "18:00",
  endTime: "20:00",
  startDate: "2026-12-01",
  endDate: "2026-12-03",
  mode: "replace",
};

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
  fixAbove: "Corrigez le point signalé plus haut pour voir l'aperçu.",
  alreadyEndedPreview: "Cette campagne serait déjà terminée\u00a0: choisissez des dates à venir pour voir l'aperçu.",
  alreadyEndedField: "Cette campagne serait déjà terminée\u00a0: choisissez une date ou une heure à venir.",
  noDayInRange: "Aucun des jours choisis ne tombe entre ces deux dates.",
  nameMissing: "Donnez un nom à la campagne.",
  endTimeNotAfterStart: "L'heure de fin doit être après l'heure de début.",
  endDateBeforeStart: "La date de fin doit être le même jour que la date de début ou après.",
  crossesMidnight:
    "La plage doit finir le même jour\u00a0: choisissez une heure de fin après l'heure de début, ou cochez « Jusqu'à minuit ».",
};
const EN = {
  neutral: "The preview will show up once the dates and times are complete.",
  fixAbove: "Fix the issue shown above to see the preview.",
  noDayInRange: "None of the chosen days falls between these two dates.",
  crossesMidnight:
    "The time slot must end on the same day: choose an end time after the start time, or tick “Until midnight”.",
};

const change = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const tick = (name: string) => fireEvent.click(screen.getByRole("checkbox", { name }));
const days = () => within(screen.getByTestId("apercu-semaine")).getAllByTestId("apercu-jour").map((li) => li.textContent);
const occurrencesOf = (text: string) => document.body.textContent!.split(text).length - 1;

/**
 * Avant l'envoi : l'aperçu montre exactement `text`, sans rien d'une erreur (pas
 * d'alerte, aucun champ marqué invalide, aucun message sous un champ : le texte
 * n'apparaît qu'une fois), hors de la zone annoncée aux lecteurs d'écran.
 */
function expectQuietPreview(text: string) {
  const empty = screen.getByTestId("apercu-vide");
  expect(empty.textContent).toBe(text);
  expect(empty.getAttribute("role")).toBeNull();
  expect(empty.closest("[aria-live]")).toBeNull();
  expect(screen.queryByTestId("apercu-semaine")).toBeNull();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(document.querySelectorAll("[aria-invalid]")).toHaveLength(0);
  expect(document.querySelectorAll('[data-testid^="erreur-champ-"]')).toHaveLength(0);
  expect(occurrencesOf(text)).toBe(1);
}

function expectWeekBack() {
  expect(screen.queryByTestId("apercu-vide")).toBeNull();
  expect(screen.getByTestId("apercu-semaine")).toBeInTheDocument();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(document.querySelectorAll("[aria-invalid]")).toHaveLength(0);
}

/** Texte de l'aperçu vide (après un envoi refusé, les messages sous les champs sont attendus). */
const previewText = () => screen.getByTestId("apercu-vide").textContent;

describe("T183 — aucun des jours cochés dans la période", () => {
  it("mardi-jeudi avec seulement lundi : la raison exacte ; mercredi coché → l'aperçu ; plus aucun jour → neutre", () => {
    render(<CampaignForm espaceClientId={SPACE} initial={MONDAY_ONLY} choices={CHOICES} />);
    expectQuietPreview(FR.noDayInRange);
    tick("mercredi");
    expectWeekBack();
    expect(days()[2]).toBe("mer. 2 déc.\u00a0: 18:00 – 20:00");
    tick("mercredi");
    expectQuietPreview(FR.noDayInRange);
    // Aucun jour coché : champ vide → message neutre (inchangé, T134).
    tick("lundi");
    expectQuietPreview(FR.neutral);
    tick("lundi");
    expectQuietPreview(FR.noDayInRange);
  });

  it("en anglais : la raison anglaise exacte ; aucun jour → neutre anglais", () => {
    render(<CampaignForm espaceClientId={SPACE} initial={MONDAY_ONLY} choices={CHOICES} locale="en" />);
    expectQuietPreview(EN.noDayInRange);
    tick("Monday");
    expectQuietPreview(EN.neutral);
    tick("Thursday");
    expectWeekBack();
  });

  it("un champ du « quand » aussi refusé : la raison de ce champ d'abord ; corrigé → la raison des jours", () => {
    render(<CampaignForm espaceClientId={SPACE} initial={MONDAY_ONLY} choices={CHOICES} />);
    change("À (heure)", "17:00");
    expectQuietPreview(FR.crossesMidnight);
    change("À (heure)", "18:00");
    expectQuietPreview(FR.endTimeNotAfterStart);
    change("À (heure)", "20:00");
    expectQuietPreview(FR.noDayInRange);
    change("Jusqu'au", "2026-11-30");
    expectQuietPreview(FR.endDateBeforeStart);
    // Lundi 7 décembre : le lundi tombe dans la période.
    change("Jusqu'au", "2026-12-07");
    expectWeekBack();
  });

  it("un champ vide reste prioritaire : message neutre, puis la raison des jours une fois rempli", () => {
    render(<CampaignForm espaceClientId={SPACE} initial={MONDAY_ONLY} choices={CHOICES} />);
    change("De (heure)", "");
    expectQuietPreview(FR.neutral);
    change("De (heure)", "18:00");
    expectQuietPreview(FR.noDayInRange);
    // « Sans date de fin » : plus de période fermée, le lundi suivant compte.
    tick("Sans date de fin");
    expectWeekBack();
  });

  it("un refus hors du « quand » et des jours (nom, écrans, designs) ne change rien", () => {
    render(
      <CampaignForm espaceClientId={SPACE} initial={{ ...MONDAY_ONLY, name: "", mediaIds: [], screenIds: [] }} choices={CHOICES} />,
    );
    expectQuietPreview(FR.noDayInRange);
    tick("jeudi");
    expectWeekBack();
  });
});

describe("T183 — nuits de changement d'heure", () => {
  it("28 mars 2027 (passage à l'heure d'été) : samedi-dimanche avec lundi coché → la raison ; dimanche → 01:00 – 04:00", () => {
    render(
      <CampaignForm
        espaceClientId={SPACE}
        initial={{ ...MONDAY_ONLY, startDate: "2027-03-27", endDate: "2027-03-28", startTime: "01:00", endTime: "04:00" }}
        choices={CHOICES}
      />,
    );
    expectQuietPreview(FR.noDayInRange);
    tick("dimanche");
    expectWeekBack();
    expect(days()[6]).toBe("dim. 28 mars\u00a0: 01:00 – 04:00");
  });

  it("31 octobre 2027 (retour à l'heure d'hiver) : vendredi coché seulement → la raison ; dimanche → 01:00 – 04:00", () => {
    render(
      <CampaignForm
        espaceClientId={SPACE}
        initial={{ ...MONDAY_ONLY, weekdays: [5], startDate: "2027-10-30", endDate: "2027-10-31", startTime: "01:00", endTime: "04:00" }}
        choices={CHOICES}
      />,
    );
    expectQuietPreview(FR.noDayInRange);
    tick("dimanche");
    expectWeekBack();
    expect(days()[6]).toBe("dim. 31 oct.\u00a0: 01:00 – 04:00");
  });
});

describe("T183 — après un envoi refusé, pas de raison répétée", () => {
  it("même raison que sous les jours → « Corrigez… » ; autre raison → celle-ci ; de nouveau la même → « Corrigez… »", async () => {
    const user = userEvent.setup();
    const refused: CampaignFormState = { status: "error", message: FORM_INVALID, errors: { weekdays: FR.noDayInRange } };
    actions.enregistrerCampagne.mockResolvedValueOnce(refused);
    render(<CampaignForm espaceClientId={SPACE} initial={MONDAY_ONLY} choices={CHOICES} />);
    expectQuietPreview(FR.noDayInRange);

    await user.click(screen.getByRole("button", { name: "Créer la campagne" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(FORM_INVALID);
    expect(screen.getByTestId("erreur-champ-weekdays").textContent).toBe(FR.noDayInRange);
    expect(previewText()).toBe(FR.fixAbove);
    expect(occurrencesOf(FR.noDayInRange)).toBe(1);
    expect(screen.getByTestId("apercu-vide").closest("[aria-live]")).toBeNull();

    // Une autre raison, pas encore affichée nulle part : l'aperçu la montre.
    change("À (heure)", "17:00");
    expect(previewText()).toBe(FR.crossesMidnight);
    expect(occurrencesOf(FR.crossesMidnight)).toBe(1);
    // Retour à la raison affichée sous les jours : plus répétée.
    change("À (heure)", "20:00");
    expect(previewText()).toBe(FR.fixAbove);
    // Champ vide : message neutre, comme avant l'envoi.
    tick("lundi");
    expect(previewText()).toBe(FR.neutral);
    tick("mercredi");
    expect(screen.queryByTestId("apercu-vide")).toBeNull();
    expect(screen.getByTestId("apercu-semaine")).toBeInTheDocument();
  });

  it("raison d'un champ du « quand » renvoyée par le serveur → « Corrigez… » ; heure changée → la nouvelle raison", async () => {
    const user = userEvent.setup();
    const refused: CampaignFormState = { status: "error", message: FORM_INVALID, errors: { endTime: FR.endTimeNotAfterStart } };
    actions.enregistrerCampagne.mockResolvedValueOnce(refused);
    render(<CampaignForm espaceClientId={SPACE} initial={{ ...MONDAY_ONLY, weekdays: [2], endTime: "18:00" }} choices={CHOICES} />);
    expectQuietPreview(FR.endTimeNotAfterStart);

    await user.click(screen.getByRole("button", { name: "Créer la campagne" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(FORM_INVALID);
    expect(screen.getByTestId("erreur-champ-endTime").textContent).toBe(FR.endTimeNotAfterStart);
    expect(previewText()).toBe(FR.fixAbove);
    expect(occurrencesOf(FR.endTimeNotAfterStart)).toBe(1);

    change("À (heure)", "17:00");
    expect(previewText()).toBe(FR.crossesMidnight);
    change("À (heure)", "19:00");
    expect(screen.getByTestId("apercu-semaine")).toBeInTheDocument();
  });

  it("refus du serveur sur un autre champ (nom) : la raison des jours reste montrée dans l'aperçu", async () => {
    const user = userEvent.setup();
    const refused: CampaignFormState = { status: "error", message: FORM_INVALID, errors: { name: FR.nameMissing } };
    actions.enregistrerCampagne.mockResolvedValueOnce(refused);
    render(<CampaignForm espaceClientId={SPACE} initial={{ ...MONDAY_ONLY, name: "" }} choices={CHOICES} />);

    await user.click(screen.getByRole("button", { name: "Créer la campagne" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(FORM_INVALID);
    expect(screen.getByTestId("erreur-champ-name").textContent).toBe(FR.nameMissing);
    expect(previewText()).toBe(FR.noDayInRange);
  });

  it("en anglais : « Fix the issue shown above… », puis la nouvelle raison anglaise", async () => {
    const user = userEvent.setup();
    const refused: CampaignFormState = { status: "error", message: "The form has errors.", errors: { weekdays: EN.noDayInRange } };
    actions.enregistrerCampagne.mockResolvedValueOnce(refused);
    render(<CampaignForm espaceClientId={SPACE} initial={MONDAY_ONLY} choices={CHOICES} locale="en" />);
    expectQuietPreview(EN.noDayInRange);

    await user.click(screen.getByRole("button", { name: "Create the campaign" }));
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.getByTestId("erreur-champ-weekdays").textContent).toBe(EN.noDayInRange);
    expect(previewText()).toBe(EN.fixAbove);
    change("To (time)", "17:00");
    expect(previewText()).toBe(EN.crossesMidnight);
  });

  it("« déjà terminée » après un envoi refusé : le message de l'aperçu, inchangé", async () => {
    const user = userEvent.setup();
    const refused: CampaignFormState = { status: "error", message: FORM_INVALID, errors: { endDate: FR.alreadyEndedField } };
    actions.enregistrerCampagne.mockResolvedValueOnce(refused);
    render(
      <CampaignForm
        espaceClientId={SPACE}
        initial={{ ...MONDAY_ONLY, frequency: "once", weekdays: [], startDate: "2026-11-20", endDate: "2026-11-20" }}
        choices={CHOICES}
      />,
    );
    expectQuietPreview(FR.alreadyEndedPreview);

    await user.click(screen.getByRole("button", { name: "Créer la campagne" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(FORM_INVALID);
    expect(screen.getByTestId("erreur-champ-quand").textContent).toBe(FR.alreadyEndedField);
    expect(previewText()).toBe(FR.alreadyEndedPreview);
  });
});
