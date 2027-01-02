// @vitest-environment jsdom
// T61 : aucun écran relié, la raison n'est écrite qu'une fois (sous « Écrans »),
// avant comme après un envoi refusé, et « Jusqu'à la fermeture » grisée y
// renvoie toujours. Dès qu'un écran est relié, tout redevient comme avant.
import "@testing-library/jest-dom/vitest";
import { cleanup, getDefaultNormalizer, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Locale } from "@/i18n";
import { ExpressForm, type ExpressFormProps } from "./express-form";

const lancerDiffusion = vi.hoisted(() => vi.fn());
vi.mock("./actions", () => ({ lancerDiffusion, annulerDiffusion: vi.fn() }));
beforeEach(() => lancerDiffusion.mockReset());
afterEach(cleanup);

const CHOOSE = "Choisissez au moins un écran.";
const RESTAURANTS = [
  { id: "b", name: "Bastille", closingTime: "23:30" },
  { id: "m", name: "Montmartre", closingTime: "01:30" },
];
const SCREEN: ExpressFormProps["screens"][number] = {
  id: "s-b",
  name: "Vitrine",
  restaurantId: "b",
  state: "online",
  stateLabel: "En ligne",
  ready: true,
  notReadyReason: null,
  checkedByDefault: false,
};
const form = (over: Partial<ExpressFormProps> = {}) => (
  <ExpressForm
    espaceClientId="espace-a"
    media={[]}
    screens={[]}
    restaurants={RESTAURANTS}
    multiRestaurant={(over.restaurants ?? RESTAURANTS).length > 1}
    replacements={[]}
    defaults={{ heureFin: "19:00", dateFin: "2026-11-26T19:00", dateMin: "2026-11-26T18:00", dateMax: "2026-12-03T18:00" }}
    nowIso="2026-11-26T17:00:00.000Z" // 18:00 à Paris
    {...over}
  />
);
const option = () => screen.getByRole("radio", { name: /^(Jusqu'à la fermeture|Until closing)/ });
/** Chaque id cité par `aria-describedby` existe une seule fois dans la page. */
function expectDescriptionsResolved() {
  for (const el of document.querySelectorAll("[aria-describedby]")) {
    for (const id of el.getAttribute("aria-describedby")!.split(" ")) {
      expect(document.querySelectorAll(`[id="${id}"]`), id).toHaveLength(1);
    }
  }
}

it.each<[string, Locale, ExpressFormProps["restaurants"], string, string]>([
  ["plusieurs restaurants", "fr", RESTAURANTS, "Aucun écran n'est encore relié à votre espace\u00a0: l'équipe Tevee s'en occupe.", "Diffuser maintenant"],
  ["aucun restaurant", "fr", [], "Aucun écran n'est encore relié à votre espace\u00a0: l'équipe Tevee s'en occupe.", "Diffuser maintenant"],
  ["anglais", "en", RESTAURANTS, "No screen is linked to your space yet: the Tevee team is taking care of it.", "Broadcast now"],
])("aucun écran relié, %s : la raison est écrite une seule fois, avant et après un refus", async (_case, locale, restaurants, text, submit) => {
  lancerDiffusion.mockResolvedValue({ status: "error", message: "À corriger", errors: { screenIds: CHOOSE } });
  const { rerender } = render(form({ locale, restaurants }));
  // `getByText` échoue si le texte est là plusieurs fois.
  expect(screen.getByRole("region", { name: /^2\. / })).toContainElement(screen.getByText(text, { normalizer: getDefaultNormalizer({ collapseWhitespace: false }) }));
  expect(option()).toBeDisabled();
  expect(option()).toHaveAccessibleDescription(text);
  expectDescriptionsResolved();

  await userEvent.click(screen.getByRole("button", { name: submit }));
  expect(await screen.findByTestId("erreur-champ-screenIds")).toBe(screen.getByText(text, { normalizer: getDefaultNormalizer({ collapseWhitespace: false }) }));
  expect(option()).toHaveAccessibleDescription(text);
  expect(document.body.textContent).not.toContain(CHOOSE);
  expectDescriptionsResolved();

  // L'équipe Tevee relie un écran, la page est rafraîchie : message du serveur, relié à la liste.
  rerender(form({ locale, restaurants, screens: [SCREEN] }));
  expect(screen.queryByText(text, { normalizer: getDefaultNormalizer({ collapseWhitespace: false }) })).toBeNull();
  const list = screen.getByTestId("erreur-champ-screenIds").closest("section")!.querySelector("fieldset")!;
  expect(list).toHaveAccessibleDescription(CHOOSE);
  expect(list).toHaveAttribute("aria-invalid", "true");
  expectDescriptionsResolved();
});

it("aucun écran relié, un seul restaurant sans heure de fermeture : sa propre raison reste sous l'option", () => {
  render(form({ restaurants: [{ id: "b", name: "Bastille", closingTime: null }] }));
  expect(option()).toHaveAccessibleDescription("Indiquez d'abord l'heure de fermeture de votre commerce.");
  expect(screen.getByTestId("raison-fermeture")).toBeVisible();
  expectDescriptionsResolved();
});
