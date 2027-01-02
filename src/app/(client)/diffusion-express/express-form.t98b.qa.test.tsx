// @vitest-environment jsdom
// QA T98b (2) : « Cochez d'abord au moins un écran » ne doit apparaître que
// s'il y a vraiment un écran à cocher. Cas voisins de T58b : un seul
// restaurant, écrans tous hors ligne (prêts ou non), client à deux
// restaurants dont un sans écran, plusieurs écrans par restaurant, anglais.
import "@testing-library/jest-dom/vitest";
import { cleanup, getDefaultNormalizer, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { translate, type Locale } from "@/i18n";
import { ExpressForm, type ExpressFormProps, type ExpressFormScreen } from "./express-form";

const lancerDiffusion = vi.hoisted(() => vi.fn());
vi.mock("./actions", () => ({ lancerDiffusion, annulerDiffusion: vi.fn() }));
beforeEach(() => lancerDiffusion.mockReset());
afterEach(cleanup);

type Restaurant = ExpressFormProps["restaurants"][number];
/** Texte exact, espace insécable comprise (la normalisation par défaut la change en espace ordinaire). */
const EXACT = { normalizer: getDefaultNormalizer({ collapseWhitespace: false }) };
const NONE_READY = translate("fr", "express.noScreenReady");
const CHECK = translate("fr", "express.closingNeedsScreen");
const bastille: Restaurant = { id: "b", name: "Bastille", closingTime: "23:30" };
const montmartre: Restaurant = { id: "m", name: "Montmartre", closingTime: "01:30" };

const scr = (id: string, restaurantId: string, over: Partial<ExpressFormScreen> = {}): ExpressFormScreen => ({
  id,
  name: `Écran ${id}`,
  restaurantId,
  state: "online",
  stateLabel: "En ligne",
  ready: true,
  notReadyReason: null,
  checkedByDefault: false,
  ...over,
});
const notReady = (id: string, restaurantId: string, over: Partial<ExpressFormScreen> = {}) =>
  scr(id, restaurantId, { ready: false, notReadyReason: "Pas encore prêt", ...over });
const offline = { state: "offline", stateLabel: "Hors ligne" } as const;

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
const refused = (errors: Record<string, string>) => ({ status: "error", message: "À corriger", errors });

describe("QA T98b (2) — aucun écran prêt : jamais « Cochez d'abord… »", () => {
  it.each<[string, ExpressFormScreen[], Restaurant[]]>([
    ["deux restaurants, écrans tous hors ligne et pas prêts", [notReady("1", "b", offline), notReady("2", "m", offline)], [bastille, montmartre]],
    ["deux restaurants, plusieurs écrans par restaurant, aucun prêt", [notReady("1", "b"), notReady("2", "b"), notReady("3", "m"), notReady("4", "m", offline)], [bastille, montmartre]],
    // Le compte a deux restaurants mais un seul a des écrans (la page ne transmet que celui-là).
    ["deux restaurants dont un sans écran, aucun prêt", [notReady("1", "b"), notReady("2", "b", offline)], [bastille]],
  ])("%s : la raison dit qu'aucun écran n'est prêt, refus d'envoi idem", async (_case, screens, restaurants) => {
    lancerDiffusion.mockResolvedValue(refused({ screenIds: "Choisissez au moins un écran." }));
    render(form(screens, restaurants, true));
    for (const box of screen.getAllByRole("checkbox")) expect(box).toBeDisabled();
    expect(option()).toBeDisabled();
    expect(option()).toHaveAccessibleDescription(NONE_READY);
    expect(document.body.textContent).not.toContain(CHECK);
    await userEvent.click(screen.getByRole("button", { name: "Diffuser maintenant" }));
    expect((await screen.findByTestId("erreur-champ-screenIds")).textContent).toContain(NONE_READY);
    expect(document.body.textContent).not.toContain(CHECK);
    expect(document.body.textContent).not.toContain("Choisissez au moins un écran.");
  });

  it("anglais, deux restaurants dont un sans écran, aucun prêt : aucune demande de cocher", () => {
    render(form([notReady("1", "b")], [bastille], true, "en"));
    const text = translate("en", "express.noScreenReady");
    expect(option()).toHaveAccessibleDescription(text);
    expect(document.body.textContent).not.toContain(translate("en", "express.closingNeedsScreen"));
  });
});

describe("QA T98b (2) — un écran cochable existe : « Cochez d'abord… » reste juste", () => {
  it("deux restaurants, seuls des écrans hors ligne mais prêts (non cochés par défaut) : on peut les cocher, donc « Cochez d'abord… »", async () => {
    render(form([scr("1", "b", offline), notReady("2", "m")], [bastille, montmartre], true));
    expect(option()).toHaveAccessibleDescription(CHECK);
    expect(screen.queryByText(NONE_READY, EXACT)).toBeNull();
    const box = screen.getByRole("checkbox", { name: /Écran 1/ });
    expect(box).toBeEnabled();
    await userEvent.click(box);
    expect(option()).toBeEnabled();
    expect(document.body.textContent).not.toContain(CHECK);
  });

  it("deux restaurants, l'écran prêt décoché puis recoché : la raison suit, sans jamais dire « aucun prêt »", async () => {
    render(form([{ ...scr("1", "b"), checkedByDefault: true }, notReady("2", "m")], [bastille, montmartre], true));
    expect(option()).toBeEnabled();
    const box = screen.getByRole("checkbox", { name: /Écran 1/ });
    await userEvent.click(box);
    expect(option()).toHaveAccessibleDescription(CHECK);
    await userEvent.click(box);
    expect(option()).toBeEnabled();
    expect(screen.queryByText(NONE_READY, EXACT)).toBeNull();
  });
});

describe("QA T98b (2) — un seul restaurant", () => {
  it("aucun écran prêt, heure de fermeture indiquée : l'option dépend de l'heure (comme T58b), jamais « Cochez d'abord… »", () => {
    render(form([notReady("1", "b"), notReady("2", "b", offline)], [bastille], false));
    expect(option()).toBeEnabled();
    expect(document.body.textContent).not.toContain(CHECK);
  });

  it("écrans tous hors ligne et pas prêts, envoi : le refus dit qu'aucun écran n'est prêt", async () => {
    lancerDiffusion.mockResolvedValue(refused({ screenIds: "Choisissez au moins un écran." }));
    render(form([notReady("1", "b", offline)], [bastille], false));
    await userEvent.click(screen.getByRole("button", { name: "Diffuser maintenant" }));
    expect((await screen.findByTestId("erreur-champ-screenIds")).textContent).toContain(NONE_READY);
    expect(document.body.textContent).not.toContain(CHECK);
  });
});
