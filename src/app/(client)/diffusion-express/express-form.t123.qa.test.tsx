// @vitest-environment jsdom
// QA T123 : cas limites de l'aide « hors ligne » (cocher puis décocher, cases
// de groupe, écrans hors ligne pas prêts, plusieurs restaurants, bascule de
// langue) et de la raison « Aucun de vos écrans n'est encore prêt… » écrite une
// seule fois (erreur sur un autre champ seulement, restaurant 24 h/24, déjà
// fermé, sans heure de fermeture, écrans qui deviennent prêts ou ne le sont
// plus après le refus, deux refus de suite, aucun écran relié inchangé).
// Dans chaque cas : aucun id en double, chaque aria-describedby résolu.
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, getDefaultNormalizer, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { translate, type Locale } from "@/i18n";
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
const NO_SCREENS: Record<Locale, string> = {
  fr: "Aucun écran n'est encore relié à votre espace\u00a0: l'équipe Tevee s'en occupe.",
  en: "No screen is linked to your space yet: the Tevee team is taking care of it.",
};
const SUBMIT: Record<Locale, string> = { fr: "Diffuser maintenant", en: "Broadcast now" };
const CHOOSE = "Choisissez au moins un écran.";
const MEDIA_MISSING = "Choisissez un visuel.";
const BASTILLE: Restaurant = { id: "b", name: "Bastille", closingTime: "23:30" };
const MONTMARTRE: Restaurant = { id: "m", name: "Montmartre", closingTime: "01:30" };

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
      media={[{ id: "m1", name: "Promo", type: "image", thumbnailUrl: null }]}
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
const refuse = (errors: Record<string, string>) =>
  lancerDiffusion.mockResolvedValue({ status: "error", message: "À corriger", errors });
const submit = (locale: Locale = "fr") => userEvent.click(screen.getByRole("button", { name: SUBMIT[locale] }));

/** Aucun id en double dans la page, et chaque id cité par aria-describedby existe. */
function expectSaneIds() {
  const ids = [...document.querySelectorAll("[id]")].map((el) => el.id);
  expect(ids.filter((id, i) => ids.indexOf(id) !== i), "ids en double").toEqual([]);
  for (const el of document.querySelectorAll("[aria-describedby]")) {
    for (const id of el.getAttribute("aria-describedby")!.split(" ")) {
      expect(document.getElementById(id), id).not.toBeNull();
    }
  }
}

describe("QA T123 — aide « hors ligne »", () => {
  it("cocher puis décocher l'écran hors ligne : l'aide se cache puis réapparaît, même élément (place gardée)", async () => {
    render(form([scr("Vitrine", "offline"), scr("Salle", "online")], [BASTILLE], false));
    const help = screen.getByText(HELP.fr, EXACT);
    expect(help).not.toHaveClass("invisible");
    await userEvent.click(box("Vitrine"));
    expect(screen.getByText(HELP.fr, EXACT)).toBe(help);
    expect(help).toHaveClass("invisible");
    await userEvent.click(box("Vitrine"));
    expect(screen.getByText(HELP.fr, EXACT)).toBe(help);
    expect(help).not.toHaveClass("invisible");
    expectSaneIds();
  });

  it("case « Tous les écrans » : cocher tout cache l'aide, tout décocher la fait revenir", async () => {
    render(form([scr("Vitrine", "offline"), scr("Terrasse", "offline"), scr("Salle", "online")], [BASTILLE], false));
    const all = screen.getByTestId("tous-ecrans");
    await userEvent.click(all);
    expect(box("Vitrine")).toBeChecked();
    expect(box("Terrasse")).toBeChecked();
    expect(screen.getByText(HELP.fr, EXACT)).toHaveClass("invisible");
    await userEvent.click(all);
    expect(box("Salle")).not.toBeChecked();
    expect(screen.getByText(HELP.fr, EXACT)).not.toHaveClass("invisible");
  });

  it("un hors ligne prêt et un hors ligne pas prêt : cocher le prêt cache l'aide (le pas prêt ne compte pas)", async () => {
    render(form([scr("Vitrine", "offline"), scr("Cave", "offline", false), scr("Salle", "online")], [BASTILLE], false));
    expect(screen.getByText(HELP.fr, EXACT)).not.toHaveClass("invisible");
    await userEvent.click(box("Vitrine"));
    expect(box("Cave")).toBeDisabled();
    expect(screen.getByText(HELP.fr, EXACT)).toHaveClass("invisible");
  });

  it("plusieurs restaurants (anglais) : un restaurant entier coché ne suffit pas, les deux cachent l'aide", async () => {
    render(
      form(
        [scr("Vitrine", "offline", true, "b"), scr("Bar", "offline", true, "m"), scr("Salle", "online", true, "m")],
        [BASTILLE, MONTMARTRE],
        true,
        "en",
      ),
    );
    const [bastille, montmartre] = screen.getAllByTestId("tout-le-restaurant");
    await userEvent.click(bastille!);
    expect(box("Vitrine")).toBeChecked();
    expect(screen.getByText(HELP.en, EXACT)).not.toHaveClass("invisible");
    // Montmartre est partiellement coché (Salle) : la case de groupe coche le reste.
    await userEvent.click(montmartre!);
    expect(box("Bar")).toBeChecked();
    expect(screen.getByText(HELP.en, EXACT)).toHaveClass("invisible");
    expect(document.body.textContent).not.toContain("ne sont pas cochés");
    expectSaneIds();
  });

  it("bascule de langue (fr → en) : le texte change, les cases cochées et la règle d'affichage restent", () => {
    const screens = [scr("Vitrine", "offline"), scr("Terrasse", "offline")];
    const { rerender } = render(form(screens, [BASTILLE], false, "fr"));
    fireEvent.click(box("Vitrine"));
    rerender(form(screens, [BASTILLE], false, "en"));
    expect(box("Vitrine")).toBeChecked();
    expect(screen.queryByText(HELP.fr, EXACT)).toBeNull();
    expect(screen.getByText(HELP.en, EXACT)).not.toHaveClass("invisible");
    fireEvent.click(box("Terrasse"));
    expect(screen.getByText(HELP.en, EXACT)).toHaveClass("invisible");
  });

  it("après un refus sur « Écrans » (écrans prêts) : aide toujours là, une seule fois, ids sains", async () => {
    refuse({ screenIds: CHOOSE });
    render(form([scr("Vitrine", "offline"), scr("Terrasse", "offline")], [BASTILLE], false));
    await submit();
    expect((await screen.findByTestId("erreur-champ-screenIds")).textContent).toBe(CHOOSE);
    expect(occurrences(HELP.fr)).toBe(1);
    expect(screen.getByText(HELP.fr, EXACT)).not.toHaveClass("invisible");
    expectSaneIds();
  });
});

describe("QA T123 — écrans reliés mais aucun prêt", () => {
  it.each(["fr", "en"] as const)("erreur sur un AUTRE champ seulement (visuel) : la raison reste sous l'option (%s)", async (locale) => {
    refuse({ mediaId: MEDIA_MISSING });
    render(form([scr("Vitrine", "online", false, "b"), scr("Bar", "offline", false, "m")], [BASTILLE, MONTMARTRE], true, locale));
    await submit(locale);
    await screen.findByTestId("erreur-champ-mediaId");
    expect(screen.queryByTestId("erreur-champ-screenIds")).toBeNull();
    expect(screen.getByTestId("raison-fermeture").textContent).toBe(NONE_READY[locale]);
    expect(option()).not.toHaveAttribute("aria-describedby", "champ-screenIds");
    expect(option()).toHaveAccessibleDescription(NONE_READY[locale]);
    expect(occurrences(NONE_READY[locale])).toBe(1);
    expectSaneIds();
  });

  it("refus sans aucune erreur de champ (message général seulement) : la raison reste sous l'option", async () => {
    lancerDiffusion.mockResolvedValue({ status: "error", message: "Le formulaire est incomplet.", errors: {} });
    render(form([scr("Vitrine", "online", false)], [], false));
    await submit();
    await screen.findByTestId("erreur-formulaire");
    expect(screen.getByTestId("raison-fermeture").textContent).toBe(NONE_READY.fr);
    expect(occurrences(NONE_READY.fr)).toBe(1);
    expectSaneIds();
  });

  it.each<[string, Locale, Restaurant, string]>([
    ["24 h/24", "fr", { ...BASTILLE, closingTime: null, openAllDay: true }, "Ouvert 24 h/24"],
    ["24 h/24", "en", { ...BASTILLE, closingTime: null, openAllDay: true }, "Open 24/7"],
    ["sans heure de fermeture", "en", { ...BASTILLE, closingTime: null }, "First set your business's closing time."],
    ["déjà fermé", "en", { ...BASTILLE, closingTime: "17:00" }, "The business is already closed"],
  ])("un seul restaurant %s (%s) : sa raison reste sous l'option, « aucun prêt » une seule fois", async (_c, locale, restaurant, own) => {
    refuse({ screenIds: CHOOSE });
    render(form([scr("Vitrine", "online", false)], [restaurant], false, locale));
    await submit(locale);
    const error = await screen.findByTestId("erreur-champ-screenIds");
    expect(error.textContent).toBe(NONE_READY[locale]);
    expect(occurrences(NONE_READY[locale])).toBe(1);
    expect(option()).toBeDisabled();
    expect(screen.getByTestId("raison-fermeture").textContent).toBe(own);
    expect(option()).toHaveAccessibleDescription(own);
    expectSaneIds();
  });

  it("plusieurs restaurants aux fermetures variées (24 h/24, sans heure, déjà fermé) : renvoi vers « Écrans »", async () => {
    refuse({ screenIds: CHOOSE });
    const restaurants: Restaurant[] = [
      { id: "b", name: "Bastille", openAllDay: true },
      { id: "m", name: "Montmartre", closingTime: null },
      { id: "n", name: "Nation", closingTime: "17:00" },
    ];
    render(form([scr("Vitrine", "online", false, "b"), scr("Bar", "offline", false, "m"), scr("Cave", "online", false, "n")], restaurants, true));
    await submit();
    await screen.findByTestId("erreur-champ-screenIds");
    expect(occurrences(NONE_READY.fr)).toBe(1);
    expect(screen.queryByTestId("raison-fermeture")).toBeNull();
    expect(option()).toHaveAttribute("aria-describedby", "champ-screenIds");
    expect(option()).toHaveAccessibleDescription(NONE_READY.fr);
    expect(screen.queryByRole("link", { name: /heure de fermeture/ })).toBeNull();
    expectSaneIds();
  });

  it("deux refus de suite : toujours une seule fois", async () => {
    refuse({ screenIds: CHOOSE });
    render(form([scr("Vitrine", "online", false, "b"), scr("Bar", "offline", false, "m")], [BASTILLE, MONTMARTRE], true));
    await submit();
    await screen.findByTestId("erreur-champ-screenIds");
    await submit();
    await vi.waitFor(() => expect(lancerDiffusion).toHaveBeenCalledTimes(2));
    await screen.findByTestId("erreur-champ-screenIds");
    expect(occurrences(NONE_READY.fr)).toBe(1);
    expect(option()).toHaveAttribute("aria-describedby", "champ-screenIds");
    expectSaneIds();
  });

  it("bascule de langue après le refus (fr → en) : le texte anglais une seule fois, plus de français", async () => {
    refuse({ screenIds: CHOOSE });
    const screens = [scr("Vitrine", "online", false, "b"), scr("Bar", "offline", false, "m")];
    const { rerender } = render(form(screens, [BASTILLE, MONTMARTRE], true, "fr"));
    await submit();
    await screen.findByTestId("erreur-champ-screenIds");
    rerender(form(screens, [BASTILLE, MONTMARTRE], true, "en"));
    expect(screen.getByTestId("erreur-champ-screenIds").textContent).toBe(NONE_READY.en);
    expect(occurrences(NONE_READY.en)).toBe(1);
    expect(occurrences(NONE_READY.fr)).toBe(0);
    expect(option()).toHaveAttribute("aria-describedby", "champ-screenIds");
    expect(option()).toHaveAccessibleDescription(NONE_READY.en);
    expectSaneIds();
  });

  it("un écran devient prêt après le refus : l'erreur du serveur s'affiche, l'option retrouve sa raison sous elle", async () => {
    refuse({ screenIds: CHOOSE });
    const { rerender } = render(form([scr("Vitrine", "online", false, "b"), scr("Bar", "offline", false, "m")], [BASTILLE, MONTMARTRE], true));
    await submit();
    await screen.findByTestId("erreur-champ-screenIds");
    rerender(form([scr("Vitrine", "online", false, "b"), scr("Bar", "offline", true, "m")], [BASTILLE, MONTMARTRE], true));
    expect(screen.getByTestId("erreur-champ-screenIds").textContent).toBe(CHOOSE);
    expect(occurrences(NONE_READY.fr)).toBe(0);
    const own = translate("fr", "express.closingNeedsScreen");
    expect(screen.getByTestId("raison-fermeture").textContent).toBe(own);
    expect(option()).toHaveAccessibleDescription(own);
    expectSaneIds();
  });

  it("plus aucun écran prêt après le refus : la raison passe sous « Écrans », une seule fois", async () => {
    refuse({ screenIds: CHOOSE });
    const { rerender } = render(form([scr("Vitrine", "online", false, "b"), scr("Bar", "offline", true, "m")], [BASTILLE, MONTMARTRE], true));
    await submit();
    await screen.findByTestId("erreur-champ-screenIds");
    expect(screen.getByTestId("raison-fermeture")).toHaveTextContent(translate("fr", "express.closingNeedsScreen"));
    rerender(form([scr("Vitrine", "online", false, "b"), scr("Bar", "offline", false, "m")], [BASTILLE, MONTMARTRE], true));
    expect(screen.getByTestId("erreur-champ-screenIds").textContent).toBe(NONE_READY.fr);
    expect(occurrences(NONE_READY.fr)).toBe(1);
    expect(screen.queryByTestId("raison-fermeture")).toBeNull();
    expect(option()).toHaveAccessibleDescription(NONE_READY.fr);
    expectSaneIds();
  });

  it("écrans prêts et pas prêts mélangés, un restaurant, refus sur « Écrans » : option proposée, aucun « aucun prêt »", async () => {
    refuse({ screenIds: CHOOSE });
    render(form([scr("Vitrine", "offline"), scr("Cave", "online", false)], [BASTILLE], false));
    await submit();
    expect((await screen.findByTestId("erreur-champ-screenIds")).textContent).toBe(CHOOSE);
    expect(option()).toBeEnabled();
    expect(option()).not.toHaveAttribute("aria-describedby");
    expect(screen.queryByTestId("raison-fermeture")).toBeNull();
    expect(occurrences(NONE_READY.fr)).toBe(0);
    expect(screen.getByText(HELP.fr, EXACT)).not.toHaveClass("invisible");
    expectSaneIds();
  });
});

describe("QA T123 — aucun écran relié (T61) inchangé", () => {
  it.each(["fr", "en"] as const)("%s : une seule fois avant et après refus, l'option y renvoie toujours, même sur une erreur d'un autre champ", async (locale) => {
    render(form([], [BASTILLE, MONTMARTRE], true, locale));
    expect(occurrences(NO_SCREENS[locale])).toBe(1);
    expect(screen.getByTestId("ecrans-vide")).toHaveAttribute("id", "champ-screenIds");
    expect(option()).toHaveAttribute("aria-describedby", "champ-screenIds");
    expect(screen.queryByTestId("raison-fermeture")).toBeNull();
    expectSaneIds();

    refuse({ mediaId: MEDIA_MISSING });
    await submit(locale);
    await screen.findByTestId("erreur-champ-mediaId");
    expect(occurrences(NO_SCREENS[locale])).toBe(1);
    expect(option()).toHaveAttribute("aria-describedby", "champ-screenIds");
    expectSaneIds();

    refuse({ screenIds: CHOOSE });
    await submit(locale);
    const error = await screen.findByTestId("erreur-champ-screenIds");
    expect(error.textContent).toBe(NO_SCREENS[locale]);
    expect(occurrences(NO_SCREENS[locale])).toBe(1);
    expect(document.body.textContent).not.toContain(CHOOSE);
    expect(option()).toHaveAccessibleDescription(NO_SCREENS[locale]);
    expectSaneIds();
  });
});
