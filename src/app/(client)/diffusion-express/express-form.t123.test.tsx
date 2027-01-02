// @vitest-environment jsdom
// T123 : (1) l'aide « hors ligne » dit « pas cochés d'office », vraie quelles que
// soient les cases cochées ensuite, mêmes règles d'affichage qu'en T59 ;
// (2) écrans reliés mais aucun prêt : après un envoi refusé, « Aucun de vos
// écrans n'est encore prêt… » n'est écrit qu'une fois (sous « Écrans ») et
// « Jusqu'à la fermeture » grisée y renvoie ; avant tout envoi, rien ne change.
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, getDefaultNormalizer, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { translate, type Locale } from "@/i18n";
import { openAllDayLabel } from "@/server/express/closing-end";
import { ExpressForm, type ExpressFormProps, type ExpressFormScreen } from "./express-form";

const lancerDiffusion = vi.hoisted(() => vi.fn());
vi.mock("./actions", () => ({ lancerDiffusion, annulerDiffusion: vi.fn() }));
beforeEach(() => lancerDiffusion.mockReset());
afterEach(cleanup);

type Restaurant = ExpressFormProps["restaurants"][number];
const EXACT = { normalizer: getDefaultNormalizer({ collapseWhitespace: false }) };
const HELP: Record<Locale, string> = {
  fr: "Les écrans hors ligne ne sont pas cochés d'office\u00a0: ils n'afficheraient rien tant qu'ils sont éteints.",
  en: "Offline screens aren't checked by default: they wouldn't show anything while they're switched off.",
};
const NONE_READY: Record<Locale, string> = {
  fr: "Aucun de vos écrans n'est encore prêt\u00a0: l'équipe Tevee termine leur mise en service.",
  en: "None of your screens is ready yet: the Tevee team is finishing the setup.",
};
const SUBMIT: Record<Locale, string> = { fr: "Diffuser maintenant", en: "Broadcast now" };
const CHOOSE = "Choisissez au moins un écran.";
const BASTILLE: Restaurant = { id: "b", name: "Bastille", closingTime: "23:30" };
const MONTMARTRE: Restaurant = { id: "m", name: "Montmartre", closingTime: "01:30" };

/** Écran tel que la page le donne : coché à l'ouverture seulement s'il est prêt et en ligne. */
const scr = (id: string, state: ExpressFormScreen["state"], ready = true, restaurantId = "b"): ExpressFormScreen => ({
  id,
  name: id,
  restaurantId,
  state,
  stateLabel: state,
  ready,
  notReadyReason: ready ? null : "Pas encore prêt",
  checkedByDefault: ready && (state === "online" || state === "downloading"),
});

function form(screens: ExpressFormScreen[], restaurants: Restaurant[], multiRestaurant: boolean, locale: Locale = "fr") {
  return (
    <ExpressForm
      espaceClientId="espace-a"
      media={[]}
      screens={screens}
      restaurants={restaurants}
      multiRestaurant={multiRestaurant}
      replacements={[]}
      defaults={{ heureFin: "19:00", dateFin: "2026-11-26T19:00", dateMin: "2026-11-26T18:00", dateMax: "2026-12-03T18:00" }}
      nowIso="2026-11-26T17:00:00.000Z" // 18:00 à Paris
      locale={locale}
    />
  );
}
const option = () => screen.getByRole("radio", { name: /^(Jusqu'à la fermeture|Until closing)/ });
const box = (name: string) => screen.getByRole("checkbox", { name: new RegExp(`^${name}`) });
const occurrences = (text: string) => document.body.textContent!.split(text).length - 1;
/** Chaque id cité par `aria-describedby` existe une seule fois dans la page. */
function expectDescriptionsResolved() {
  for (const el of document.querySelectorAll("[aria-describedby]")) {
    for (const id of el.getAttribute("aria-describedby")!.split(" ")) {
      expect(document.querySelectorAll(`[id="${id}"]`), id).toHaveLength(1);
    }
  }
}

describe("T123 — aide « hors ligne » : texte vrai quel que soit l'état des cases", () => {
  it("les textes FR et EN disent « d'office » / « by default »", () => {
    expect(translate("fr", "express.offlineHelp")).toBe(HELP.fr);
    expect(translate("en", "express.offlineHelp")).toBe(HELP.en);
  });

  it.each(["fr", "en"] as const)("deux écrans prêts hors ligne, un seul coché : aide visible avec le nouveau texte (%s)", (locale) => {
    render(form([scr("Vitrine", "offline"), scr("Terrasse", "offline"), scr("Salle", "online")], [BASTILLE], false, locale));
    fireEvent.click(box("Vitrine"));
    expect(box("Vitrine")).toBeChecked();
    expect(box("Terrasse")).not.toBeChecked();
    const help = screen.getByText(HELP[locale], EXACT);
    expect(help).not.toHaveClass("invisible");
  });

  it("deux écrans prêts hors ligne, aucun coché : aide visible", () => {
    render(form([scr("Vitrine", "offline"), scr("Terrasse", "offline")], [BASTILLE], false));
    expect(box("Vitrine")).not.toBeChecked();
    expect(box("Terrasse")).not.toBeChecked();
    expect(screen.getByText(HELP.fr, EXACT)).not.toHaveClass("invisible");
  });

  it("tous les écrans hors ligne cochés : aide cachée, sa place gardée", () => {
    render(form([scr("Vitrine", "offline"), scr("Terrasse", "offline")], [BASTILLE], false));
    fireEvent.click(box("Vitrine"));
    fireEvent.click(box("Terrasse"));
    expect(screen.getByText(HELP.fr, EXACT)).toHaveClass("invisible");
  });

  it.each<[string, ExpressFormScreen[]]>([
    ["tous en ligne", [scr("Vitrine", "online"), scr("Salle", "downloading")]],
    ["hors ligne mais pas prêt", [scr("Vitrine", "offline", false), scr("Salle", "online")]],
  ])("aucun écran prêt hors ligne (%s) : aide absente", (_case, screens) => {
    render(form(screens, [BASTILLE], false));
    expect(screen.queryByText(HELP.fr, EXACT)).toBeNull();
    expect(document.body.textContent).not.toContain("hors ligne ne sont pas cochés");
  });
});

describe("T123 — écrans reliés mais aucun prêt : la raison n'est écrite qu'une fois", () => {
  it.each<[string, Locale, ExpressFormScreen[], Restaurant[], boolean]>([
    ["plusieurs restaurants", "fr", [scr("Vitrine", "online", false, "b"), scr("Bar", "offline", false, "m")], [BASTILLE, MONTMARTRE], true],
    ["plusieurs restaurants, anglais", "en", [scr("Vitrine", "online", false, "b"), scr("Bar", "offline", false, "m")], [BASTILLE, MONTMARTRE], true],
    // « Sans restaurant transmis » : ne peut pas venir de vraies données (T172,
    // un-seul-restaurant.t172.test.tsx : un écran attribué a toujours le
    // restaurant de son client, et `loadExpressPage` le transmet). Gardé par prudence.
    ["un seul restaurant, sans restaurant transmis", "fr", [scr("Vitrine", "online", false)], [], false],
    ["un seul restaurant, sans restaurant transmis, anglais", "en", [scr("Vitrine", "offline", false)], [], false],
  ])("%s : sous l'option avant l'envoi, sous « Écrans » seulement après un refus", async (_case, locale, screens, restaurants, multi) => {
    lancerDiffusion.mockResolvedValue({ status: "error", message: "À corriger", errors: { screenIds: CHOOSE } });
    const text = NONE_READY[locale];
    render(form(screens, restaurants, multi, locale));

    // Avant tout envoi : comme avant (T51/T58b), la raison sous l'option, une seule fois.
    expect(option()).toBeDisabled();
    expect(screen.getByTestId("raison-fermeture").textContent).toBe(text);
    expect(option()).toHaveAccessibleDescription(text);
    expect(screen.queryByTestId("erreur-champ-screenIds")).toBeNull();
    expect(occurrences(text)).toBe(1);
    expectDescriptionsResolved();

    await userEvent.click(screen.getByRole("button", { name: SUBMIT[locale] }));
    const error = await screen.findByTestId("erreur-champ-screenIds");
    // Une seule fois dans la page, en rouge sous « Écrans ».
    expect(occurrences(text)).toBe(1);
    expect(screen.getByText(text, EXACT)).toBe(error);
    expect(screen.getByRole("region", { name: /^2\. / })).toContainElement(error);
    expect(screen.queryByTestId("raison-fermeture")).toBeNull();
    // L'option reste grisée et décrite, par renvoi à ce texte.
    expect(option()).toBeDisabled();
    expect(option()).toHaveAttribute("aria-describedby", "champ-screenIds");
    expect(option()).toHaveAccessibleDescription(text);
    expect(document.body.textContent).not.toContain(CHOOSE);
    expectDescriptionsResolved();
  });

  it.each<[string, Restaurant, string]>([
    ["sans heure de fermeture", { ...BASTILLE, closingTime: null }, "Indiquez d'abord l'heure de fermeture de votre commerce."],
    ["déjà fermé", { ...BASTILLE, closingTime: "17:00" }, translate("fr", "express.alreadyClosed")],
    ["ouvert 24 h/24", { ...BASTILLE, openAllDay: true }, openAllDayLabel("fr")],
  ])("un seul restaurant %s : sa propre raison reste sous l'option après un refus", async (_case, restaurant, own) => {
    lancerDiffusion.mockResolvedValue({ status: "error", message: "À corriger", errors: { screenIds: CHOOSE } });
    render(form([scr("Vitrine", "online", false)], [restaurant], false));
    await userEvent.click(screen.getByRole("button", { name: "Diffuser maintenant" }));
    await screen.findByTestId("erreur-champ-screenIds");
    expect(occurrences(NONE_READY.fr)).toBe(1);
    expect(screen.getByTestId("raison-fermeture")).toHaveTextContent(own);
    expect(option()).toHaveAccessibleDescription(own);
    expectDescriptionsResolved();
  });

  it("un seul restaurant ouvert : l'option reste proposée, la raison du refus une seule fois", async () => {
    lancerDiffusion.mockResolvedValue({ status: "error", message: "À corriger", errors: { screenIds: CHOOSE } });
    render(form([scr("Vitrine", "online", false)], [BASTILLE], false));
    await userEvent.click(screen.getByRole("button", { name: "Diffuser maintenant" }));
    await screen.findByTestId("erreur-champ-screenIds");
    expect(occurrences(NONE_READY.fr)).toBe(1);
    expect(option()).toBeEnabled();
    expect(option()).not.toHaveAttribute("aria-describedby");
    expectDescriptionsResolved();
  });

  it("un écran prêt (plusieurs restaurants), refus : « Cochez d'abord… » reste sous l'option, comme avant", async () => {
    lancerDiffusion.mockResolvedValue({ status: "error", message: "À corriger", errors: { screenIds: CHOOSE } });
    render(form([scr("Vitrine", "offline", true, "b"), scr("Bar", "online", false, "m")], [BASTILLE, MONTMARTRE], true));
    await userEvent.click(screen.getByRole("button", { name: "Diffuser maintenant" }));
    expect((await screen.findByTestId("erreur-champ-screenIds")).textContent).toBe(CHOOSE);
    const reason = translate("fr", "express.closingNeedsScreen");
    expect(screen.getByTestId("raison-fermeture")).toHaveTextContent(reason);
    expect(option()).toHaveAccessibleDescription(reason);
    expect(occurrences(NONE_READY.fr)).toBe(0);
    expectDescriptionsResolved();
  });
});
