// @vitest-environment jsdom
// QA T183 — cas limites de l'aperçu de la campagne : raison « Aucun des jours
// choisis… » (après les champs du « quand »), « Corrigez le point signalé plus
// haut… » seulement quand la raison est exactement celle écrite sous un champ
// affiché, jamais d'alerte ni de champ marqué avant l'envoi (T09d).
// Horloge fixée (règle T38) : toutes les dates sont explicites, « maintenant » est
// posé par `vi.useFakeTimers` (mercredi 25 novembre 2026).
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { en } from "@/i18n/en";
import { fr } from "@/i18n/fr";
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
  noDayInRange: "Aucun des jours choisis ne tombe entre ces deux dates.",
  endTimeNotAfterStart: "L'heure de fin doit être après l'heure de début.",
  endDateBeforeStart: "La date de fin doit être le même jour que la date de début ou après.",
  crossesMidnight:
    "La plage doit finir le même jour\u00a0: choisissez une heure de fin après l'heure de début, ou cochez « Jusqu'à minuit ».",
  ambiguousHour:
    "Choisissez une heure hors de 02:00–02:59\u00a0: lors des changements d'heure, cette heure n'existe pas ou existe deux fois.",
  alreadyEndedPreview: "Cette campagne serait déjà terminée\u00a0: choisissez des dates à venir pour voir l'aperçu.",
};
const EN = {
  fixAbove: "Fix the issue shown above to see the preview.",
  noDayInRange: "None of the chosen days falls between these two dates.",
  endTimeNotAfterStart: en["campaignError.endTimeNotAfterStart"],
  formInvalid: en["campaignActions.formInvalid"],
};

const change = (label: string | RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const tick = (name: string) => fireEvent.click(screen.getByRole("checkbox", { name }));
const pick = (name: string) => fireEvent.click(screen.getByRole("radio", { name }));
const days = () => within(screen.getByTestId("apercu-semaine")).getAllByTestId("apercu-jour").map((li) => li.textContent);
const occurrencesOf = (text: string) => document.body.textContent!.split(text).length - 1;
const previewText = () => screen.getByTestId("apercu-vide").textContent;
const refuse = (errors: CampaignFormState["errors"], message = FORM_INVALID) =>
  actions.enregistrerCampagne.mockResolvedValueOnce({ status: "error", message, errors } satisfies CampaignFormState);

/** Avant l'envoi : l'aperçu montre exactement `text`, sans rien d'une erreur (T09d). */
function expectQuietPreview(text: string) {
  const empty = screen.getByTestId("apercu-vide");
  expect(empty.textContent).toBe(text);
  expect(empty.getAttribute("role")).toBeNull();
  expect(empty.closest("[aria-live]")).toBeNull();
  expect(empty.closest("[role]")).toBeNull();
  expect(screen.queryByTestId("apercu-semaine")).toBeNull();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(document.querySelectorAll("[aria-invalid]")).toHaveLength(0);
  expect(document.querySelectorAll('[data-testid^="erreur-champ-"]')).toHaveLength(0);
  // Aucun champ relié à un message d'erreur.
  for (const el of document.querySelectorAll("[aria-describedby]")) {
    expect(el.getAttribute("aria-describedby")).not.toMatch(/champ-/);
  }
  expect(occurrencesOf(text)).toBe(1);
}

function expectWeek() {
  expect(screen.queryByTestId("apercu-vide")).toBeNull();
  expect(screen.getByTestId("apercu-semaine")).toBeInTheDocument();
}

/** Après un envoi refusé : le paragraphe de l'aperçu reste un simple texte, jamais annoncé. */
function expectPreviewNotAnnounced() {
  const empty = screen.getByTestId("apercu-vide");
  expect(empty.getAttribute("role")).toBeNull();
  expect(empty.closest("[aria-live]")).toBeNull();
  expect(empty.closest("[role]")).toBeNull();
  expect(empty.id === "" || document.querySelector(`[aria-describedby~="${empty.id}"]`) === null).toBe(true);
  expect(screen.getByRole("alert").contains(empty)).toBe(false);
}

async function submit(name = "Créer la campagne") {
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name }));
  expect(await screen.findByRole("alert")).toBeInTheDocument();
}

describe("QA T183 — bascules de fréquence après un envoi refusé sur les jours", () => {
  it("« Certains jours » → « Tous les jours » : plus de message sous les jours, l'aperçu revient (pas de « Corrigez » à tort) ; retour → « Corrigez »", async () => {
    refuse({ weekdays: FR.noDayInRange });
    render(<CampaignForm espaceClientId={SPACE} initial={MONDAY_ONLY} choices={CHOICES} />);
    await submit();
    expect(screen.getByTestId("erreur-champ-weekdays").textContent).toBe(FR.noDayInRange);
    expect(previewText()).toBe(FR.fixAbove);

    pick("Tous les jours");
    expect(screen.queryByTestId("erreur-champ-weekdays")).toBeNull();
    expectWeek();
    expect(occurrencesOf(FR.fixAbove)).toBe(0);
    expect(occurrencesOf(FR.noDayInRange)).toBe(0);
    // En « Tous les jours », une autre raison : montrée telle quelle.
    change("À (heure)", "17:00");
    expect(previewText()).toBe(FR.crossesMidnight);
    change("À (heure)", "20:00");
    expectWeek();

    pick("Certains jours");
    expect(screen.getByTestId("erreur-champ-weekdays").textContent).toBe(FR.noDayInRange);
    expect(previewText()).toBe(FR.fixAbove);
    expect(occurrencesOf(FR.noDayInRange)).toBe(1);
  });

  it("« Certains jours » → « Une seule fois » (jours encore cochés en mémoire) : l'aperçu du mardi (à partir de 18:00), aucune raison des jours", async () => {
    refuse({ weekdays: FR.noDayInRange });
    render(<CampaignForm espaceClientId={SPACE} initial={MONDAY_ONLY} choices={CHOICES} />);
    await submit();
    pick("Une seule fois");
    expect(screen.queryByTestId("erreur-champ-weekdays")).toBeNull();
    expectWeek();
    // Une seule fois du mardi 18:00 au jeudi 20:00 (le jour de fin reste le 3).
    expect(days()[1]).toBe("mar. 1er déc.\u00a0: à partir de 18:00");
    expect(occurrencesOf(FR.noDayInRange)).toBe(0);
  });

  it("« Sans date de fin » cochée après le refus : l'aperçu revient ; décochée → « Corrigez » de nouveau", async () => {
    refuse({ weekdays: FR.noDayInRange });
    render(<CampaignForm espaceClientId={SPACE} initial={MONDAY_ONLY} choices={CHOICES} />);
    await submit();
    expect(previewText()).toBe(FR.fixAbove);
    tick("Sans date de fin");
    expectWeek();
    tick("Sans date de fin");
    expect(previewText()).toBe(FR.fixAbove);
  });

  it("autre jour coché mais toujours hors période : même texte que sous les jours → « Corrigez » (limite écrite T183)", async () => {
    refuse({ weekdays: FR.noDayInRange });
    render(<CampaignForm espaceClientId={SPACE} initial={MONDAY_ONLY} choices={CHOICES} />);
    await submit();
    tick("dimanche");
    tick("lundi");
    expect(previewText()).toBe(FR.fixAbove);
    tick("samedi");
    expect(previewText()).toBe(FR.fixAbove);
    tick("jeudi");
    expectWeek();
    expect(days()[3]).toBe("jeu. 3 déc.\u00a0: 18:00 – 20:00");
  });
});

describe("QA T183 — « Toute la journée » et « Jusqu'à minuit » après un refus sur une heure", () => {
  it("refus sur l'heure de fin, puis « Toute la journée » : message de l'heure masqué, aucune répétition ; la raison des jours est montrée seule", async () => {
    refuse({ endTime: FR.endTimeNotAfterStart });
    render(<CampaignForm espaceClientId={SPACE} initial={{ ...MONDAY_ONLY, endTime: "18:00" }} choices={CHOICES} />);
    expectQuietPreview(FR.endTimeNotAfterStart);
    await submit();
    expect(previewText()).toBe(FR.fixAbove);

    tick("Toute la journée");
    expect(screen.queryByTestId("erreur-champ-endTime")).toBeNull();
    // Le lundi n'est toujours pas dans la période : la raison des jours, pas « Corrigez ».
    expect(previewText()).toBe(FR.noDayInRange);
    expect(occurrencesOf(FR.noDayInRange)).toBe(1);
    expectPreviewNotAnnounced();
    tick("mercredi");
    expectWeek();
    expect(days()[2]).toBe("mer. 2 déc.\u00a0: toute la journée");

    tick("mercredi");
    tick("Toute la journée");
    // L'heure de fin revient avec son message : la raison vivante est la même → « Corrigez ».
    expect(screen.getByTestId("erreur-champ-endTime").textContent).toBe(FR.endTimeNotAfterStart);
    expect(previewText()).toBe(FR.fixAbove);
  });

  it("refus « la plage doit finir le même jour », puis « Jusqu'à minuit » : la raison suivante (les jours) est montrée", async () => {
    refuse({ endTime: FR.crossesMidnight });
    render(<CampaignForm espaceClientId={SPACE} initial={{ ...MONDAY_ONLY, endTime: "17:00" }} choices={CHOICES} />);
    await submit();
    expect(previewText()).toBe(FR.fixAbove);
    tick("Jusqu'à minuit");
    expect(previewText()).toBe(FR.noDayInRange);
    tick("mardi");
    expectWeek();
    expect(days()[1]).toBe("mar. 1er déc.\u00a0: 18:00 – minuit");
  });
});

describe("QA T183 — « exactement » le message affiché", () => {
  it("message du serveur avec une espace ordinaire au lieu de l'espace insécable : la raison vivante est montrée en entier", async () => {
    const withPlainSpace = FR.crossesMidnight.replace("\u00a0", " ");
    expect(withPlainSpace).not.toBe(FR.crossesMidnight);
    refuse({ endTime: withPlainSpace });
    render(<CampaignForm espaceClientId={SPACE} initial={{ ...MONDAY_ONLY, endTime: "17:00" }} choices={CHOICES} />);
    await submit();
    expect(screen.getByTestId("erreur-champ-endTime").textContent).toBe(withPlainSpace);
    expect(previewText()).toBe(FR.crossesMidnight);
    expectPreviewNotAnnounced();
  });

  it("casse différente, point final manquant ou espace en trop : la raison des jours est montrée, pas « Corrigez »", async () => {
    for (const variant of [
      "aucun des jours choisis ne tombe entre ces deux dates.",
      "Aucun des jours choisis ne tombe entre ces deux dates",
      "Aucun des jours choisis ne tombe entre ces deux dates. ",
    ]) {
      refuse({ weekdays: variant });
      render(<CampaignForm espaceClientId={SPACE} initial={MONDAY_ONLY} choices={CHOICES} />);
      await submit();
      expect(screen.getByTestId("erreur-champ-weekdays").textContent).toBe(variant);
      expect(previewText()).toBe(FR.noDayInRange);
      cleanup();
    }
  });

  it("message du serveur en anglais alors que le formulaire est en français : pas le même texte → la raison française", async () => {
    refuse({ weekdays: EN.noDayInRange });
    render(<CampaignForm espaceClientId={SPACE} initial={MONDAY_ONLY} choices={CHOICES} />);
    await submit();
    expect(previewText()).toBe(FR.noDayInRange);
  });

  it("raison affichée sous un autre champ que le sien (texte identique) : « Corrigez » quand même (règle : un message affiché sous un champ)", async () => {
    refuse({ name: FR.noDayInRange });
    render(<CampaignForm espaceClientId={SPACE} initial={MONDAY_ONLY} choices={CHOICES} />);
    await submit();
    expect(screen.getByTestId("erreur-champ-name").textContent).toBe(FR.noDayInRange);
    expect(previewText()).toBe(FR.fixAbove);
  });

  it("refus sur les jours et le nom ensemble : « Corrigez » ; nom corrigé seul → toujours « Corrigez » ; jour dans la période → l'aperçu", async () => {
    refuse({ name: fr["campaignError.nameMissing"], weekdays: FR.noDayInRange });
    render(<CampaignForm espaceClientId={SPACE} initial={{ ...MONDAY_ONLY, name: "" }} choices={CHOICES} />);
    await submit();
    expect(previewText()).toBe(FR.fixAbove);
    change("Nom de la campagne", "Promo de Noël");
    expect(previewText()).toBe(FR.fixAbove);
    tick("mardi");
    expectWeek();
  });
});

describe("QA T183 — modification d'une campagne existante, campagne en pause", () => {
  it("modification (période passée : jamais « déjà terminée » en modification) : la raison des jours, puis « Corrigez » après « Enregistrer la campagne »", async () => {
    refuse({ weekdays: FR.noDayInRange });
    render(
      <CampaignForm
        espaceClientId={SPACE}
        campaignId="c-1"
        initial={{ ...MONDAY_ONLY, startDate: "2026-11-03", endDate: "2026-11-05" }}
        choices={CHOICES}
      />,
    );
    expectQuietPreview(FR.noDayInRange);
    await submit("Enregistrer la campagne");
    expect(screen.getByRole("alert")).toHaveTextContent(FORM_INVALID);
    expect(previewText()).toBe(FR.fixAbove);
    expectPreviewNotAnnounced();
    // Jeudi coché : la période passée s'affiche (pas de raison « déjà terminée » en modification).
    tick("jeudi");
    expectWeek();
    expect(occurrencesOf(FR.alreadyEndedPreview)).toBe(0);
  });

  it("création de la même période passée : la raison des jours d'abord (validée avant « déjà terminée ») ; jour dans la période → « déjà terminée »", () => {
    render(<CampaignForm espaceClientId={SPACE} initial={{ ...MONDAY_ONLY, startDate: "2026-11-03", endDate: "2026-11-05" }} choices={CHOICES} />);
    expectQuietPreview(FR.noDayInRange);
    tick("jeudi");
    expectQuietPreview(FR.alreadyEndedPreview);
  });

  it("campagne en pause, « Enregistrer et diffuser » refusé : encadré de pause intact, « Corrigez » hors de l'encadré annoncé", async () => {
    refuse({ weekdays: FR.noDayInRange });
    render(<CampaignForm espaceClientId={SPACE} campaignId="c-1" initial={MONDAY_ONLY} choices={CHOICES} paused />);
    expectQuietPreview(FR.noDayInRange);
    const note = screen.getByTestId("campagne-en-pause");
    expect(note).toHaveAttribute("role", "status");
    await submit("Enregistrer et diffuser");
    const sent = actions.enregistrerCampagne.mock.calls[0]![1] as FormData;
    expect(sent.get("diffuser")).toBe("1");
    expect(previewText()).toBe(FR.fixAbove);
    expect(screen.getByTestId("campagne-en-pause").contains(screen.getByTestId("apercu-vide"))).toBe(false);
    expect(screen.getByTestId("campagne-en-pause").textContent).toBe(fr["campaignForm.pausedNote"]);
    expectPreviewNotAnnounced();
  });
});

describe("QA T183 — dates : changement d'heure, période d'un seul jour, minuit", () => {
  it("28 mars 2027 : 02:30 refusée d'abord (champ du « quand »), puis la raison des jours ; le lundi 29 (après le changement d'heure) → l'aperçu", () => {
    render(
      <CampaignForm
        espaceClientId={SPACE}
        initial={{ ...MONDAY_ONLY, startDate: "2027-03-27", endDate: "2027-03-28", startTime: "02:30", endTime: "04:00" }}
        choices={CHOICES}
      />,
    );
    expectQuietPreview(FR.ambiguousHour);
    change("De (heure)", "03:00");
    expectQuietPreview(FR.noDayInRange);
    // Le seul lundi de la période tombe après le passage à l'heure d'été.
    change("Jusqu'au", "2027-03-29");
    expectWeek();
    expect(days()[0]).toBe("lun. 29 mars\u00a0: 03:00 – 04:00");
  });

  it("31 octobre 2027 : samedi-dimanche avec lundi coché → la raison ; jusqu'au lundi 1er novembre (heure d'hiver) → l'aperçu", () => {
    render(
      <CampaignForm
        espaceClientId={SPACE}
        initial={{ ...MONDAY_ONLY, startDate: "2027-10-30", endDate: "2027-10-31", startTime: "01:00", endTime: "03:00" }}
        choices={CHOICES}
      />,
    );
    expectQuietPreview(FR.noDayInRange);
    change("Jusqu'au", "2027-11-01");
    expectWeek();
    expect(days()[0]).toBe("lun. 1er nov.\u00a0: 01:00 – 03:00");
  });

  it("période d'un seul jour (mercredi 2 décembre) : lundi seul → la raison ; mercredi → l'aperçu ; fin la veille → la raison de la date d'abord", () => {
    render(<CampaignForm espaceClientId={SPACE} initial={{ ...MONDAY_ONLY, startDate: "2026-12-02", endDate: "2026-12-02" }} choices={CHOICES} />);
    expectQuietPreview(FR.noDayInRange);
    tick("mercredi");
    expectWeek();
    expect(days()[2]).toBe("mer. 2 déc.\u00a0: 18:00 – 20:00");
    tick("mercredi");
    change("Jusqu'au", "2026-12-01");
    expectQuietPreview(FR.endDateBeforeStart);
  });

  it("« Jusqu'à minuit » (24:00) n'est pas une raison : avec un jour hors période, la raison des jours", () => {
    render(<CampaignForm espaceClientId={SPACE} initial={{ ...MONDAY_ONLY, startTime: "23:30", endTime: "24:00" }} choices={CHOICES} />);
    expectQuietPreview(FR.noDayInRange);
    tick("jeudi");
    expectWeek();
    expect(days()[3]).toBe("jeu. 3 déc.\u00a0: 23:30 – minuit");
  });
});

describe("QA T183 — « Une seule fois »", () => {
  it("heure de fin = heure de début : la raison ; refusée par le serveur → « Corrigez » ; jour de fin le lendemain → l'aperçu", async () => {
    refuse({ endTime: FR.endTimeNotAfterStart });
    render(
      <CampaignForm
        espaceClientId={SPACE}
        initial={{ ...MONDAY_ONLY, frequency: "once", weekdays: [], startDate: "2026-12-02", endDate: "", endTime: "18:00" }}
        choices={CHOICES}
      />,
    );
    expectQuietPreview(FR.endTimeNotAfterStart);
    await submit();
    expect(previewText()).toBe(FR.fixAbove);
    change(/^Jour de fin/, "2026-12-03");
    expectWeek();
  });

  it("jour de fin avant le jour de début : la raison de la date, puis « Corrigez » après le refus", async () => {
    refuse({ endDate: FR.endDateBeforeStart });
    render(
      <CampaignForm
        espaceClientId={SPACE}
        initial={{ ...MONDAY_ONLY, frequency: "once", weekdays: [], startDate: "2026-12-02", endDate: "2026-12-01" }}
        choices={CHOICES}
      />,
    );
    expectQuietPreview(FR.endDateBeforeStart);
    await submit();
    expect(screen.getByTestId("erreur-champ-endDate").textContent).toBe(FR.endDateBeforeStart);
    expect(previewText()).toBe(FR.fixAbove);
    expect(occurrencesOf(FR.endDateBeforeStart)).toBe(1);
  });
});

describe("QA T183 — anglais", () => {
  it("« Some days » → « Every day » après le refus : no “Fix the issue…” ; back → “Fix the issue shown above to see the preview.”", async () => {
    refuse({ weekdays: EN.noDayInRange }, EN.formInvalid);
    render(<CampaignForm espaceClientId={SPACE} initial={MONDAY_ONLY} choices={CHOICES} locale="en" />);
    await submit("Create the campaign");
    expect(previewText()).toBe(EN.fixAbove);
    pick("Every day");
    expectWeek();
    expect(occurrencesOf(EN.fixAbove)).toBe(0);
    pick("Some days");
    expect(previewText()).toBe(EN.fixAbove);
    expectPreviewNotAnnounced();
  });

  it("modification en anglais, « All day » après un refus sur l'heure : la raison anglaise des jours, puis “Fix the issue…”", async () => {
    refuse({ endTime: EN.endTimeNotAfterStart }, EN.formInvalid);
    render(
      <CampaignForm espaceClientId={SPACE} campaignId="c-1" initial={{ ...MONDAY_ONLY, endTime: "18:00" }} choices={CHOICES} locale="en" />,
    );
    await submit("Save the campaign");
    expect(previewText()).toBe(EN.fixAbove);
    tick("All day");
    expect(previewText()).toBe(EN.noDayInRange);
    tick("All day");
    expect(previewText()).toBe(EN.fixAbove);
  });
});

describe("QA T183 — lecteur d'écran : l'aperçu vide n'est jamais une zone annoncée", () => {
  it("avant l'envoi, après le refus, après une nouvelle raison : jamais role, aria-live, ni lien avec un champ ; seul le message général est une alerte", async () => {
    refuse({ weekdays: FR.noDayInRange });
    render(<CampaignForm espaceClientId={SPACE} initial={MONDAY_ONLY} choices={CHOICES} />);
    expectQuietPreview(FR.noDayInRange);
    await submit();
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(screen.getByRole("alert").textContent).toBe(FORM_INVALID);
    expectPreviewNotAnnounced();
    // Ni l'alerte ni les zones annoncées (aria-live) ne contiennent les textes de l'aperçu.
    for (const live of document.querySelectorAll("[aria-live], [role='status'], [role='alert']")) {
      expect(live.textContent).not.toContain(FR.fixAbove);
    }
    change("À (heure)", "17:00");
    expect(previewText()).toBe(FR.crossesMidnight);
    expectPreviewNotAnnounced();
    for (const live of document.querySelectorAll("[aria-live], [role='status'], [role='alert']")) {
      expect(live.textContent).not.toContain(FR.crossesMidnight);
    }
  });
});
