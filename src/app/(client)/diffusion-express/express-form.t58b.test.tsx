// @vitest-environment jsdom
// T58b : quand aucun écran n'est encore prêt, il n'y a rien à cocher : le
// formulaire le dit (« Jusqu'à la fermeture » et refus sous les écrans), au
// lieu de demander de cocher un écran. Dès qu'un écran est cochable, les
// textes d'avant restent. Un seul restaurant : « Jusqu'à la fermeture » dépend de
// son heure de fermeture, comme avant, même si aucun écran n'est prêt.
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EXPRESS_FORM_INVALID } from "./express-state";
import { ExpressForm, type ExpressFormProps } from "./express-form";

const lancerDiffusion = vi.hoisted(() => vi.fn());
vi.mock("./actions", () => ({ lancerDiffusion, annulerDiffusion: vi.fn() }));
afterEach(cleanup);

type Restaurant = ExpressFormProps["restaurants"][number];
const NONE_READY = "Aucun de vos écrans n'est encore prêt\u00a0: l'équipe Tevee termine leur mise en service.";
const CHOOSE = "Choisissez au moins un écran.";
const LINK = "Indiquer l'heure de fermeture";

const bastille = (over: Partial<Restaurant> = {}): Restaurant => ({ id: "b", name: "Bastille", closingTime: "23:30", ...over });
const montmartre: Restaurant = { id: "m", name: "Montmartre", closingTime: "01:30" };

/** Un écran par restaurant, aucun coché ; `ready` : restaurants dont l'écran est prêt. */
function form(restaurants: Restaurant[], ready: string[], overrides: Partial<ExpressFormProps> = {}) {
  return (
    <ExpressForm
      espaceClientId="espace-a"
      media={[]}
      screens={restaurants.map((r) => ({
        id: `s-${r.id}`,
        name: `Écran ${r.name}`,
        restaurantId: r.id,
        state: "online",
        stateLabel: "En ligne",
        ready: ready.includes(r.id),
        notReadyReason: ready.includes(r.id) ? null : "Pas encore prêt",
        checkedByDefault: false,
      }))}
      restaurants={restaurants}
      multiRestaurant={restaurants.length > 1}
      replacements={[]}
      defaults={{ heureFin: "19:00", dateFin: "2026-11-26T19:00", dateMin: "2026-11-26T18:00", dateMax: "2026-12-03T18:00" }}
      nowIso="2026-11-26T17:00:00.000Z" // 18:00 à Paris
      {...overrides}
    />
  );
}
const option = () => screen.getByRole("radio", { name: /^(Jusqu'à la fermeture|Until closing)/ });

describe("T58b — aucun écran prêt", () => {
  it.each<[string, Restaurant[]]>([
    ["heures indiquées", [bastille(), montmartre]],
    ["sans heure", [bastille({ closingTime: null }), { ...montmartre, closingTime: null }]],
  ])("plusieurs restaurants, %s : la raison dit qu'aucun écran n'est prêt", (_case, restaurants) => {
    render(form(restaurants, []));
    for (const box of screen.getAllByRole("checkbox")) expect(box).toBeDisabled();
    expect(option()).toBeDisabled();
    expect(option()).toHaveAccessibleDescription(NONE_READY);
    expect(document.body.textContent).not.toMatch(/Cochez/);
    expect(screen.queryByRole("link", { name: LINK })).toBeNull();
  });

  // Même résultat, que l'écran soit prêt ou non.
  it.each<[string, Partial<Restaurant>, string | null, boolean]>([
    ["heure indiquée", {}, null, false],
    ["sans heure", { closingTime: null }, "Indiquez d'abord l'heure de fermeture de votre commerce.", true],
    ["déjà fermé", { closingTime: "17:00" }, "Le commerce est déjà fermé", false],
    ["24 h/24", { openAllDay: true }, "Ouvert 24 h/24", false],
  ])("un seul restaurant, %s : « Jusqu'à la fermeture » comme avant", (_case, over, reason, link) => {
    for (const ready of [[], ["b"]]) {
      render(form([bastille(over)], ready));
      if (reason === null) {
        expect(option()).toBeEnabled();
        expect(screen.queryByTestId("raison-fermeture")).toBeNull();
      } else {
        expect(option()).toBeDisabled();
        expect(option()).toHaveAccessibleDescription(reason);
      }
      if (link) expect(screen.getByRole("link", { name: LINK })).toHaveAttribute("href", "/reglages");
      else expect(screen.queryByRole("link", { name: LINK })).toBeNull();
      expect(document.body.textContent).not.toMatch(/Cochez|restaurant/i);
      cleanup();
    }
  });

  it("plusieurs restaurants, un seul écran prêt et décoché : « Cochez d'abord… » reste", () => {
    render(form([bastille(), montmartre], ["m"]));
    expect(option()).toHaveAccessibleDescription("Cochez d'abord au moins un écran.");
    expect(document.body.textContent).not.toContain(NONE_READY);
  });

  it("un seul commerce, écran prêt et décoché : l'option reste proposée, comme avant", () => {
    render(form([bastille()], ["b"]));
    expect(option()).toBeEnabled();
    expect(screen.queryByTestId("raison-fermeture")).toBeNull();
  });

  it("anglais", () => {
    render(form([bastille(), montmartre], [], { locale: "en" }));
    expect(option()).toHaveAccessibleDescription("None of your screens is ready yet: the Tevee team is finishing the setup.");
  });
});

describe("T58b — « Diffuser maintenant » refusé sans écran", () => {
  it.each<[string, string[], Partial<ExpressFormProps>, string]>([
    ["aucun écran prêt", [], {}, NONE_READY],
    ["aucun écran prêt, un seul restaurant", [], { restaurants: [bastille()], multiRestaurant: false }, NONE_READY],
    ["aucun écran relié", [], { screens: [] }, "Aucun écran n'est encore relié à votre espace\u00a0: l'équipe Tevee s'en occupe."],
    ["un écran prêt", ["m"], {}, CHOOSE],
  ])("%s : la vraie raison sous les écrans", async (_case, ready, overrides, expected) => {
    lancerDiffusion.mockResolvedValue({ status: "error", message: EXPRESS_FORM_INVALID, errors: { screenIds: CHOOSE } });
    render(form([bastille(), montmartre], ready, overrides));
    expect(screen.queryByTestId("erreur-champ-screenIds")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Diffuser maintenant" }));
    expect(await screen.findByTestId("erreur-champ-screenIds")).toHaveTextContent(expected, { normalizeWhitespace: false });
    if (expected !== CHOOSE) expect(document.body.textContent).not.toContain(CHOOSE);
  });
});
