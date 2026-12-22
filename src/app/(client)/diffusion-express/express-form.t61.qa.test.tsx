// @vitest-environment jsdom
// QA T61 : récapitulatif qui suit les cases (deux écrans du même nom), et
// « aucun écran relié » pendant et après plusieurs envois, puis quand les
// écrans arrivent, pas encore prêts, et repartent. Action serveur simulée.
import "@testing-library/jest-dom/vitest";
import { act, cleanup, getDefaultNormalizer, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { translate, type Locale } from "@/i18n";
import { ExpressForm, type ExpressFormProps, type ExpressFormScreen } from "./express-form";

const lancerDiffusion = vi.hoisted(() => vi.fn());
vi.mock("./actions", () => ({ lancerDiffusion, annulerDiffusion: vi.fn() }));
beforeEach(() => lancerDiffusion.mockReset());
afterEach(cleanup);

const scr = (id: string, name: string, restaurantId: string, ready = true): ExpressFormScreen => ({
  id,
  name,
  restaurantId,
  state: "online",
  stateLabel: "En ligne",
  ready,
  notReadyReason: ready ? null : "Pas encore prêt",
  checkedByDefault: ready,
});
const form = (over: Partial<ExpressFormProps> = {}) => (
  <ExpressForm
    espaceClientId="espace-a"
    media={[]}
    screens={[]}
    restaurants={[
      { id: "b", name: "Bastille", closingTime: "23:30" },
      { id: "m", name: "Montmartre", closingTime: "23:30" },
    ]}
    multiRestaurant
    replacements={[]}
    defaults={{ heureFin: "19:00", dateFin: "2026-11-26T19:00", dateMin: "2026-11-26T18:00", dateMax: "2026-12-03T18:00" }}
    nowIso="2026-11-26T17:00:00.000Z" // 18:00 à Paris
    {...over}
  />
);
const option = () => screen.getByRole("radio", { name: /^(Jusqu'à la fermeture|Until closing)/ });
const submit = (locale: Locale = "fr") => userEvent.click(screen.getByRole("button", { name: translate(locale, "express.submit") }));

describe("QA T61 : récapitulatif", () => {
  it.each<[Locale, string[]]>([
    [
      "fr",
      [
        "Remplacera la diffusion en cours sur\u00a0: Comptoir (« Café », « Cidre ») ; Comptoir (« Café »)",
        "Remplacera la diffusion en cours sur\u00a0: Comptoir (« Café »)",
      ],
    ],
    [
      "en",
      [
        "Will replace the current broadcast on: Comptoir (“Café”, “Cidre”); Comptoir (“Café”)",
        "Will replace the current broadcast on: Comptoir (“Café”)",
      ],
    ],
  ])("%s : décocher un des deux « Comptoir » n'enlève que lui, puis la phrase s'en va et revient", async (locale, [both, one]) => {
    render(
      form({
        locale,
        screens: [scr("c1", "Comptoir", "b"), scr("c2", "Comptoir", "m")],
        replacements: [
          { mediaName: "Café", screenIds: ["c1", "c2"] },
          { mediaName: "Cidre", screenIds: ["c1"] },
        ],
      }),
    );
    const recap = () => screen.queryByTestId("recap-remplacement")?.textContent ?? null;
    const [first, second] = screen.getAllByRole("checkbox", { name: /^Comptoir/ });
    expect(recap()).toBe(both);
    await userEvent.click(first!);
    expect(recap()).toBe(one);
    await userEvent.click(second!);
    expect(recap()).toBeNull();
    await userEvent.click(second!);
    await userEvent.click(first!);
    expect(recap()).toBe(both);
  });
});

describe("QA T61 : aucun écran relié", () => {
  const refusal = (errors: Record<string, string>) => ({ status: "error", message: "À corriger", errors });

  it.each<Locale>(["fr", "en"])("%s : une seule fois avant, pendant et après deux envois refusés", async (locale) => {
    const text = translate(locale, "express.noScreens");
    render(form({ locale }));
    for (let i = 0; i < 2; i++) {
      let answer: (value: unknown) => void = () => undefined;
      lancerDiffusion.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
      await submit(locale);
      expect(screen.getByRole("button", { name: translate(locale, "express.submitting") })).toBeDisabled();
      expect(screen.getByText(text, { normalizer: getDefaultNormalizer({ collapseWhitespace: false }) })).toBeVisible();
      expect(option()).toHaveAccessibleDescription(text);
      await act(async () => answer(refusal({ screenIds: "Choisissez.", mediaId: "Visuel." })));
      expect(screen.getByText(text, { normalizer: getDefaultNormalizer({ collapseWhitespace: false }) })).toBeVisible();
      expect(screen.getByRole("alert")).toHaveTextContent("À corriger");
      expect(option()).toHaveAccessibleDescription(text);
    }
    expect(lancerDiffusion).toHaveBeenCalledTimes(2);
  });

  it("refus d'un autre champ seulement : le texte ne devient pas une erreur", async () => {
    lancerDiffusion.mockResolvedValue(refusal({ mediaId: "Choisissez un visuel." }));
    render(form());
    await submit();
    expect(await screen.findByText("Choisissez un visuel.")).toBeVisible();
    expect(screen.getByTestId("ecrans-vide")).toHaveTextContent(translate("fr", "express.noScreens"), { normalizeWhitespace: false });
    expect(screen.queryByTestId("erreur-champ-screenIds")).toBeNull();
  });

  it("après un refus, un écran arrive pas encore prêt, devient prêt, puis est retiré : toujours la bonne raison", async () => {
    const none = translate("fr", "express.noScreens");
    const notReady = translate("fr", "express.noScreenReady");
    lancerDiffusion.mockResolvedValue(refusal({ screenIds: "Choisissez au moins un écran." }));
    const { rerender } = render(form());
    await submit();
    await screen.findByTestId("erreur-champ-screenIds");

    rerender(form({ screens: [scr("c1", "Comptoir", "b", false)] }));
    expect(screen.queryByText(none, { normalizer: getDefaultNormalizer({ collapseWhitespace: false }) })).toBeNull();
    expect(screen.getByTestId("erreur-champ-screenIds")).toHaveTextContent(notReady, { normalizeWhitespace: false });
    expect(option()).toBeDisabled();
    expect(option()).toHaveAccessibleDescription(notReady);

    rerender(form({ screens: [scr("c1", "Comptoir", "b")] }));
    expect(screen.queryByText(notReady, { normalizer: getDefaultNormalizer({ collapseWhitespace: false }) })).toBeNull();
    await userEvent.click(screen.getByRole("checkbox", { name: /^Comptoir/ }));
    expect(option()).toBeEnabled();
    expect(option()).not.toHaveAttribute("aria-describedby");

    rerender(form());
    expect(screen.getByText(none, { normalizer: getDefaultNormalizer({ collapseWhitespace: false }) })).toBeVisible();
    expect(option()).toBeDisabled();
    expect(option()).toHaveAccessibleDescription(none);
    expect(document.querySelectorAll('[id="champ-screenIds"]')).toHaveLength(1);
  });
});
