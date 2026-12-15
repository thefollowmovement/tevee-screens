// @vitest-environment jsdom
// T16b2 : formulaire des campagnes et choix des écrans par restaurant en
// anglais, dans un navigateur simulé (action simulée). Phrase « In plain
// words », aperçu de la semaine, compteurs par pluriel, erreurs renvoyées par
// le serveur dans la langue de la personne. Les noms saisis ne sont jamais traduits.
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ScreenPicker, screensCountText, selectedScreensText, type PickerScreen } from "@/components/screen-picker";
import { en } from "@/i18n/en";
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

beforeEach(() => {
  for (const fn of Object.values(actions)) fn.mockReset();
  actions.enregistrerCampagne.mockResolvedValue({ status: "idle", message: null, errors: {} } satisfies CampaignFormState);
});
afterEach(cleanup);

const CHOICES: FormChoices = {
  media: [
    { id: "m-menu", name: "Menu du midi", type: "image", thumbnailUrl: null, ready: true },
    { id: "m-happy", name: "Happy hour", type: "video", thumbnailUrl: null, ready: true },
    { id: "m-brouillon", name: "Brouillon", type: "image", thumbnailUrl: null, ready: false },
  ],
  screens: [
    { id: "s-bar", name: "Bar", restaurantId: "r-bastille" },
    { id: "s-vitrine", name: "Vitrine", restaurantId: "r-bastille" },
    { id: "s-salle", name: "Salle", restaurantId: "r-nation" },
  ],
  restaurants: [
    { id: "r-bastille", name: "Bastille" },
    { id: "r-nation", name: "Nation" },
  ],
  multiRestaurant: true,
};

const EMPTY: FormValues = {
  name: "",
  mediaIds: [],
  screenIds: [],
  frequency: "daily",
  weekdays: [],
  allDay: false,
  startTime: "",
  endTime: "",
  startDate: "2037-01-01",
  endDate: "",
  mode: "replace",
};

/** Noms saisis, retirés avant de chercher des lettres françaises. */
const NAMES = ["Menu du midi", "Happy hour", "Brouillon", "Bastille", "Nation", "Vitrine", "Salle", "Bar"];
function frenchLetters(text: string): string[] {
  let rest = text;
  for (const name of NAMES) rest = rest.split(name).join("");
  return rest.match(/[àâçéèêëîïôûùüÿœ«»]/gi) ?? [];
}
const plain = (text: string | null | undefined) => (text ?? "").replace(/ /g, " ");

describe("T16b2 : formulaire de campagne en anglais", () => {
  it("étapes, médiathèque, écrans par restaurant, jours, « In plain words » et aperçu : tout en anglais", async () => {
    const user = userEvent.setup();
    const { container } = render(<CampaignForm espaceClientId="espace-a" initial={EMPTY} choices={CHOICES} locale="en" />);
    expect(screen.getByRole("heading", { name: "1. Name" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "In plain words" })).toBeInTheDocument();
    expect(screen.getByTestId("en-clair")).toHaveTextContent("Fill in the form: a summary of your campaign will show up here.");
    expect(screen.getByTestId("apercu-vide")).toHaveTextContent("The preview will show up once the dates and times are complete.");

    await user.type(screen.getByLabelText("Campaign name"), "Happy hour du vendredi");
    expect(screen.queryByRole("button", { name: "Add “Brouillon” to the campaign" })).toBeNull();
    expect(screen.getByText(/not ready yet/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Add “Happy hour” to the campaign" }));
    await user.click(screen.getByRole("button", { name: "Add “Menu du midi” to the campaign" }));
    expect(screen.getByText("“Menu du midi” has been added in position 2.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Move “Menu du midi” up one place" }));
    expect(screen.getByText("“Menu du midi” is now in position 1 of 2.")).toBeInTheDocument();

    // Écrans : « All restaurants », « The whole restaurant », compteurs par pluriel.
    expect(screen.getByTestId("compteur-ecrans")).toHaveTextContent("0 screens selected");
    const bastille = screen.getAllByTestId("restaurant")[0]!;
    expect(within(bastille).getByText("The whole restaurant")).toBeInTheDocument();
    expect(within(bastille).getByText("0 of 2")).toBeInTheDocument();
    expect(screen.getByRole("list", { name: "Screens at Bastille" })).toBeInTheDocument();
    await user.click(screen.getAllByTestId("tout-le-restaurant")[0]!);
    expect(screen.getByTestId("compteur-ecrans")).toHaveTextContent("2 screens in 1 restaurant selected");
    expect(screen.getByTestId("en-clair-ecrans")).toHaveTextContent("Screens: 2 screens in 1 restaurant (all of Bastille)");
    await user.click(screen.getByRole("checkbox", { name: "Salle" }));
    expect(screen.getByTestId("compteur-ecrans")).toHaveTextContent("3 screens in 2 restaurants selected");
    expect(screen.getByTestId("en-clair-ecrans")).toHaveTextContent(
      "Screens: 3 screens in 2 restaurants (all of Bastille and all of Nation)",
    );

    // Quand : certains jours (noms anglais lus par les lecteurs d'écran), heures, jusqu'à minuit.
    await user.click(screen.getByRole("radio", { name: "Some days" }));
    await user.click(screen.getByRole("checkbox", { name: "Friday" }));
    await user.click(screen.getByRole("checkbox", { name: "Saturday" }));
    await user.type(screen.getByLabelText("From (time)"), "22:00");
    await user.click(screen.getByRole("checkbox", { name: "Until midnight" }));
    await user.click(screen.getByRole("radio", { name: /Add to the rotation/ }));
    expect(plain(screen.getByTestId("en-clair").textContent)).toBe(
      "Every Friday and Saturday from 10:00 PM to midnight, starting Thursday, January 1, 2037, with no end date, 2 designs on Bar, Vitrine, and Salle, along with the rest of your content.",
    );
    expect(screen.getByTestId("apercu-titre")).toHaveTextContent("Week of December 29, 2036");
    const days = screen.getAllByTestId("apercu-jour").map((li) => plain(li.textContent));
    expect(days[4]).toBe("Fri, Jan 2: 10:00 PM – midnight");
    expect(days[0]).toBe("Mon, Dec 29: nothing");
    expect(screen.getByRole("button", { name: "Next week" })).toBeInTheDocument();

    expect(frenchLetters(container.textContent ?? "")).toEqual([]);
    for (const el of container.querySelectorAll("[aria-label]")) {
      expect(frenchLetters(el.getAttribute("aria-label")!), el.getAttribute("aria-label")!).toEqual([]);
    }

    await user.click(screen.getByRole("button", { name: "Create the campaign" }));
    await waitFor(() => expect(actions.enregistrerCampagne).toHaveBeenCalledTimes(1));
    const fd = actions.enregistrerCampagne.mock.calls[0]![1] as FormData;
    expect(fd.getAll("weekdays")).toEqual(["5", "6"]);
    expect(fd.get("endTime")).toBe("24:00");
  });

  it("refus du serveur affiché tel quel (déjà dans la langue de la personne), « already over » sous « When? »", async () => {
    const user = userEvent.setup();
    actions.enregistrerCampagne.mockResolvedValue({
      status: "error",
      message: en["campaignActions.formInvalid"],
      errors: { name: en["campaignError.nameMissing"], endDate: en["campaignError.alreadyEnded"] },
    } satisfies CampaignFormState);
    render(<CampaignForm espaceClientId="espace-a" initial={EMPTY} choices={CHOICES} locale="en" />);
    await user.click(screen.getByRole("button", { name: "Create the campaign" }));
    expect(await screen.findByTestId("erreur-formulaire")).toHaveTextContent("Check the fields marked below.");
    expect(screen.getByTestId("erreur-champ-name")).toHaveTextContent("Give the campaign a name.");
    // « Déjà terminée » reconnu en anglais : sous la section « When? », pas sous la date de fin.
    expect(screen.getByTestId("erreur-champ-quand")).toHaveTextContent("This campaign would already be over: choose a later date or time.");
    expect(screen.queryByTestId("erreur-champ-endDate")).toBeNull();
  });

  it("campagne déjà terminée saisie : message d'aperçu anglais ; une seule fois : libellés « Start day »…", async () => {
    const user = userEvent.setup();
    render(
      <CampaignForm
        espaceClientId="espace-a"
        initial={{ ...EMPTY, frequency: "once", startDate: "2001-01-01", startTime: "10:00", endTime: "12:00" }}
        choices={CHOICES}
        locale="en"
      />,
    );
    expect(screen.getByTestId("apercu-vide")).toHaveTextContent(
      "This campaign would already be over: choose upcoming dates to see the preview.",
    );
    expect(screen.getByLabelText("Start day")).toBeInTheDocument();
    expect(screen.getByLabelText("End day (empty: same day)")).toBeInTheDocument();
    expect(screen.getByLabelText("Start time")).toBeInTheDocument();
    await user.click(screen.getByRole("radio", { name: "Every day" }));
    expect(screen.getByRole("checkbox", { name: "No end date" })).toBeInTheDocument();
  });
});

function Host({ screens, multi }: { screens: PickerScreen[]; multi: boolean }) {
  const [selected, setSelected] = useState<string[]>([]);
  return (
    <ScreenPicker
      screens={screens}
      restaurants={[{ id: "r1", name: "Bastille" }]}
      multiRestaurant={multi}
      selected={new Set(selected)}
      onToggle={(ids, on) => setSelected((s) => (on ? [...s, ...ids.filter((id) => !s.includes(id))] : s.filter((id) => !ids.includes(id))))}
      locale="en"
    />
  );
}

describe("T16b2 : choix des écrans (composant partagé) en anglais", () => {
  it("un seul restaurant : « All screens », jamais le mot « restaurant » ; pluriels anglais (0 et 1)", async () => {
    const user = userEvent.setup();
    const screens: PickerScreen[] = [
      { id: "a", name: "Bar", restaurantId: "r1" },
      { id: "b", name: "Salle", restaurantId: "r1" },
    ];
    render(<Host screens={screens} multi={false} />);
    expect(screen.getByRole("list", { name: "Screens" })).toBeInTheDocument();
    expect(screen.getByTestId("tous-ecrans").closest("label")).toHaveTextContent("All screens0 of 2");
    expect(screen.getByTestId("compteur-ecrans")).toHaveTextContent("0 screens selected");
    await user.click(screen.getByRole("checkbox", { name: "Bar" }));
    expect(screen.getByTestId("compteur-ecrans")).toHaveTextContent("1 screen selected");
    expect(document.body.textContent).not.toMatch(/restaurant/i);
  });

  it("écrans sans restaurant : « Other screens » ; compteurs anglais et français", () => {
    render(
      <Host
        screens={[
          { id: "a", name: "Bar", restaurantId: "r1" },
          { id: "z", name: "Cave", restaurantId: null },
        ]}
        multi
      />,
    );
    expect(screen.getByRole("list", { name: "Other screens" })).toBeInTheDocument();
    expect(screen.getByTestId("tous-restaurants").closest("label")).toHaveTextContent("All restaurants");
    expect(selectedScreensText(1, 1, true, "en")).toBe("1 screen in 1 restaurant selected");
    expect(selectedScreensText(1234, 2, true, "en")).toBe("1,234 screens in 2 restaurants selected");
    expect(screensCountText(2, 1, true, "en")).toBe("2 screens in 1 restaurant");
    expect(screensCountText(0, 0, true, "en")).toBe("0 screens");
    // Français : même texte qu'avant T16b2.
    expect(selectedScreensText(2, 1, true)).toBe("2 écrans dans 1 restaurant sélectionnés");
    expect(selectedScreensText(0, 0, true)).toBe("0 écran sélectionné");
    expect(screensCountText(3, 2, true)).toBe("3 écrans dans 2 restaurants");
  });
});
