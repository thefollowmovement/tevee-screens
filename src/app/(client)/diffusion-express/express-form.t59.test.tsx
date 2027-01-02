// @vitest-environment jsdom
// T59 : l'aide « Les écrans hors ligne ne sont pas cochés… » ne s'affiche que
// si un écran prêt est hors ligne et pas coché ; le refus ne dit plus que les
// champs sont « ci-dessous » (ils sont au-dessus ou à gauche du message).
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, getDefaultNormalizer, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { translate } from "@/i18n";
import { ExpressForm, type ExpressFormScreen } from "./express-form";

vi.mock("./actions", () => ({ lancerDiffusion: vi.fn(), annulerDiffusion: vi.fn() }));
afterEach(cleanup);

type State = ExpressFormScreen["state"];
/** Écran tel que la page le donne : coché à l'ouverture s'il est prêt et en ligne. */
const scr = (id: string, state: State, ready = true): ExpressFormScreen => ({
  id,
  name: id,
  restaurantId: "r",
  state,
  stateLabel: state,
  ready,
  notReadyReason: ready ? null : "Pas encore prêt",
  checkedByDefault: ready && (state === "online" || state === "downloading"),
});
const show = (screens: ExpressFormScreen[], locale: "fr" | "en" = "fr") =>
  render(
    <ExpressForm
      espaceClientId="espace-a"
      media={[]}
      screens={screens}
      restaurants={[{ id: "r", name: "Bastille" }]}
      multiRestaurant={false}
      replacements={[]}
      defaults={{ heureFin: "19:00", dateFin: "2026-11-26T19:00", dateMin: "2026-11-26T18:00", dateMax: "2026-12-03T18:00" }}
      nowIso="2026-11-26T17:00:00.000Z" // 18:00 à Paris
      locale={locale}
    />,
  );
/** Texte exact, espace insécable comprise (la normalisation par défaut la change en espace ordinaire). */
const EXACT = { normalizer: getDefaultNormalizer({ collapseWhitespace: false }) };
const help = (locale: "fr" | "en" = "fr") => screen.queryByText(translate(locale, "express.offlineHelp"), EXACT);

describe("T59 — aide « hors ligne »", () => {
  it.each<[string, ExpressFormScreen[]]>([
    ["aucun écran prêt", [scr("Vitrine", "offline", false), scr("Salle", "online", false)]],
    ["tous prêts et en ligne", [scr("Vitrine", "online"), scr("Salle", "downloading")]],
    ["écran hors ligne pas encore prêt, l'autre en ligne", [scr("Vitrine", "offline", false), scr("Salle", "online")]],
  ])("%s : absente", (_case, screens) => {
    show(screens);
    expect(help()).toBeNull();
  });

  it.each(["fr", "en"] as const)("un écran prêt et hors ligne : affichée (%s)", (locale) => {
    show([scr("Vitrine", "offline"), scr("Salle", "online"), scr("Bar", "offline", false)], locale);
    expect(help(locale)).not.toBeNull();
    expect(help(locale)).not.toHaveClass("invisible");
  });

  it("cachée, sans perdre sa place, quand la personne coche tous les écrans hors ligne ; revient sinon", () => {
    show([scr("Vitrine", "offline"), scr("Terrasse", "offline"), scr("Salle", "online")]);
    const box = (name: string) => screen.getByRole("checkbox", { name: new RegExp(`^${name}`) });
    fireEvent.click(box("Vitrine"));
    expect(help()).not.toHaveClass("invisible");
    fireEvent.click(box("Terrasse"));
    expect(help()).toHaveClass("invisible");
    fireEvent.click(box("Vitrine"));
    expect(help()).not.toHaveClass("invisible");
  });
});

it("T59 — formulaire refusé : aucune position fausse, en français et en anglais", () => {
  expect(translate("fr", "expressAction.formInvalid")).toBe("Vérifiez les champs signalés dans le formulaire.");
  expect(translate("en", "expressAction.formInvalid")).toBe("Check the fields marked in the form.");
  // Formulaire de campagne : son message est au-dessus des champs, il ne change pas.
  expect(translate("fr", "campaignActions.formInvalid")).toBe("Vérifiez les champs signalés ci-dessous.");
  expect(translate("en", "campaignActions.formInvalid")).toBe("Check the fields marked below.");
});
