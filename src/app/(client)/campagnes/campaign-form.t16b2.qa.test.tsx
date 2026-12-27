// @vitest-environment jsdom
// QA T16b2 : formulaire des campagnes en anglais (navigateur simulé, action simulée),
// cas limites : nuits des changements d'heure, heure sautée saisie, noms piégés,
// navigation dans l'aperçu, aucun reste de français dans les textes et attributs.
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const TRICKY_SCREEN = `L'apéro "Bar" « 1 »`;
const CHOICES: FormChoices = {
  media: [{ id: "m-1", name: `Menu d'été "spécial"`, type: "image", thumbnailUrl: null, ready: true }],
  screens: [
    { id: "s-1", name: TRICKY_SCREEN, restaurantId: "r-1" },
    { id: "s-2", name: "Vitrine", restaurantId: "r-2" },
  ],
  restaurants: [
    { id: "r-1", name: "Côté Cour" },
    { id: "r-2", name: "Nation" },
  ],
  multiRestaurant: true,
};
const NAMES = [TRICKY_SCREEN, `Menu d'été "spécial"`, "Côté Cour", "Nation", "Vitrine"];

const BASE: FormValues = {
  name: "Nuit",
  mediaIds: ["m-1"],
  screenIds: ["s-1"],
  frequency: "once",
  weekdays: [],
  allDay: false,
  startTime: "22:00",
  endTime: "04:00",
  startDate: "2026-10-24",
  endDate: "2026-10-25",
  mode: "replace",
};

const plain = (text: string | null | undefined) => (text ?? "").replace(/[  ]/g, " ");
function frenchLeftovers(text: string): string[] {
  let rest = text;
  for (const name of NAMES) rest = rest.split(name).join("");
  return rest.match(/[àâçéèêëîïôûùüÿœ«»]|\b(lun|mar|mer|jeu|ven|sam|dim)\.|\b(rien|jusqu'à|à partir de|Semaine du)\b/gi) ?? [];
}

describe("QA T16b2 : formulaire anglais, changements d'heure", () => {
  it("nuit du 24 au 25 octobre 2026 (modifier, campagne passée) : phrase et aperçu en heures de Paris, au format anglais", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-10-20T10:00:00Z") });
    const { container } = render(
      <CampaignForm espaceClientId="espace-a" campaignId="c-1" initial={BASE} choices={CHOICES} locale="en" />,
    );
    expect(plain(screen.getByTestId("en-clair").textContent)).toBe(
      `Just once, from Saturday, October 24, 2026 at 10:00 PM to Sunday, October 25, 2026 at 4:00 AM, 1 design on ${TRICKY_SCREEN}, instead of your usual content.`,
    );
    expect(screen.getByTestId("apercu-titre")).toHaveTextContent("Week of October 19, 2026 (this week)");
    const days = screen.getAllByTestId("apercu-jour").map((li) => plain(li.textContent));
    expect(days[5]).toBe("Sat, Oct 24: from 10:00 PM");
    expect(days[6]).toBe("Sun, Oct 25: until 4:00 AM");
    expect(frenchLeftovers(container.textContent ?? "")).toEqual([]);
    for (const el of container.querySelectorAll("[aria-label]")) {
      expect(frenchLeftovers(el.getAttribute("aria-label")!), el.getAttribute("aria-label")!).toEqual([]);
    }
  });

  it("heure sautée du 29 mars saisie : pas de phrase ni d'aperçu, message de la raison anglais (T134) ; corrigée → phrase anglaise", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-03-01T10:00:00Z") });
    const user = userEvent.setup();
    render(
      <CampaignForm
        espaceClientId="espace-a"
        initial={{ ...BASE, startDate: "2026-03-29", endDate: "2026-03-29", startTime: "02:30", endTime: "05:00" }}
        choices={CHOICES}
        locale="en"
      />,
    );
    expect(screen.getByTestId("en-clair")).toHaveTextContent("Fill in the form: a summary of your campaign will show up here.");
    expect(screen.getByTestId("apercu-vide").textContent).toBe(
      "Sunday, March 29, 2026 at 2:30\u00a0AM doesn't exist in Paris (the clocks go forward from 2:00 AM to 3:00 AM that night): choose 3:00 AM or later.",
    );
    const start = screen.getByLabelText("Start time");
    await user.clear(start);
    await user.type(start, "03:00");
    expect(plain(screen.getByTestId("en-clair").textContent)).toMatch(/^Just once, on Sunday, March 29, 2026 from 3:00 AM to 5:00 AM,/);
    const days = screen.getAllByTestId("apercu-jour").map((li) => plain(li.textContent));
    expect(days[6]).toBe("Sun, Mar 29: 3:00 AM – 5:00 AM");
  });

  it("navigation dans l'aperçu : semaine suivante en anglais, titre sans « (this week) »", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-10-20T10:00:00Z") });
    const user = userEvent.setup();
    render(
      <CampaignForm
        espaceClientId="espace-a"
        initial={{ ...BASE, frequency: "daily", startDate: "2026-10-19", endDate: "", startTime: "22:00", endTime: "24:00" }}
        choices={CHOICES}
        locale="en"
      />,
    );
    await user.click(screen.getByRole("button", { name: "Next week" }));
    expect(screen.getByTestId("apercu-titre")).toHaveTextContent(/^Week of October 26, 2026$/);
    const days = screen.getAllByTestId("apercu-jour").map((li) => plain(li.textContent));
    expect(days[0]).toBe("Mon, Oct 26: 10:00 PM – midnight");
    await user.click(screen.getByRole("button", { name: "Previous week" }));
    expect(plain(screen.getAllByTestId("apercu-jour")[6]!.textContent)).toBe("Sun, Oct 25: 10:00 PM – midnight");
  });
});
