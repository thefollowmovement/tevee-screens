// @vitest-environment jsdom
// QA T59 : l'aide « Les écrans hors ligne ne sont pas cochés… » dans tous les
// mélanges de deux écrans, avec plusieurs restaurants, quand l'état des écrans
// change sous les yeux de la personne, et après un refus. Action simulée.
import "@testing-library/jest-dom/vitest";
import { cleanup, getDefaultNormalizer, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { translate } from "@/i18n";
import { ExpressForm, type ExpressFormScreen } from "./express-form";

const lancerDiffusion = vi.hoisted(() => vi.fn());
vi.mock("./actions", () => ({ lancerDiffusion, annulerDiffusion: vi.fn() }));
beforeEach(() => lancerDiffusion.mockReset());
afterEach(cleanup);

type State = ExpressFormScreen["state"];
const RESTAURANTS = [
  { id: "b", name: "Bastille" },
  { id: "m", name: "Montmartre" },
];
/** Écran tel que la page le donne : coché à l'ouverture s'il est prêt et en ligne. */
const scr = (name: string, state: State, ready = true, restaurantId = "b"): ExpressFormScreen => ({
  id: name,
  name,
  restaurantId,
  state,
  stateLabel: state,
  ready,
  notReadyReason: ready ? null : "Pas encore prêt",
  checkedByDefault: ready && (state === "online" || state === "downloading"),
});
const form = (screens: ExpressFormScreen[], multi = false) => (
  <ExpressForm
    espaceClientId="espace-a"
    media={[]}
    screens={screens}
    restaurants={multi ? RESTAURANTS : RESTAURANTS.slice(0, 1)}
    multiRestaurant={multi}
    replacements={[]}
    defaults={{ heureFin: "19:00", dateFin: "2026-11-26T19:00", dateMin: "2026-11-26T18:00", dateMax: "2026-12-03T18:00" }}
    nowIso="2026-11-26T17:00:00.000Z" // 18:00 à Paris
  />
);
/** Texte exact, espace insécable comprise (la normalisation par défaut la change en espace ordinaire). */
const EXACT = { normalizer: getDefaultNormalizer({ collapseWhitespace: false }) };
const HELP = translate("fr", "express.offlineHelp");
/** Lue par la personne : présente, et pas seulement sa place réservée. */
const helpShown = () => {
  const help = screen.queryByText(HELP, EXACT);
  return help !== null && !help.classList.contains("invisible");
};
const box = (name: string) => screen.getByRole("checkbox", { name: new RegExp(`^${name}`) });
const submit = () => userEvent.click(screen.getByRole("button", { name: "Diffuser maintenant" }));

describe("QA T59 : aide « hors ligne »", () => {
  it("tous les mélanges de deux écrans, et chaque façon de les cocher : affichée si et seulement si un écran prêt hors ligne n'est pas coché", async () => {
    const kinds = (["online", "downloading", "offline", "missing"] as const).flatMap((state) => [true, false].map((ready) => ({ state, ready })));
    for (const one of kinds) {
      for (const two of kinds) {
        const screens = [scr("Vitrine", one.state, one.ready), scr("Salle", two.state, two.ready)];
        render(form(screens));
        const check = () => {
          const unchecked = screens.filter((s) => s.ready && s.state === "offline" && !(box(s.name) as HTMLInputElement).checked);
          expect(helpShown(), JSON.stringify({ one, two })).toBe(unchecked.length > 0);
        };
        check();
        for (const s of screens.filter((x) => x.ready)) {
          await userEvent.click(box(s.name));
          check();
        }
        cleanup();
      }
    }
  });

  it("plusieurs restaurants : « Tout le restaurant » coche l'écran hors ligne, l'aide s'en va ; celui de l'autre restaurant la ramène", async () => {
    const list = [scr("Vitrine", "offline"), scr("Bar", "online"), scr("Salle", "offline", false, "m"), scr("Cave", "online", true, "m")];
    const { rerender } = render(form(list, true));
    expect(helpShown()).toBe(true);
    await userEvent.click(screen.getByRole("checkbox", { name: /Tout le restaurant.*Bastille|Bastille.*Tout le restaurant/ }));
    expect(box("Vitrine")).toBeChecked();
    expect(helpShown()).toBe(false);
    // « Salle » devient prêt, toujours hors ligne : pas coché à la place de la personne, donc l'aide redevient vraie.
    rerender(form([...list.slice(0, 2), scr("Salle", "offline", true, "m"), list[3]!], true));
    expect(box("Salle")).not.toBeChecked();
    expect(helpShown()).toBe(true);
  });

  it("un écran coché s'éteint pendant que la page est ouverte : il reste coché, l'aide ne dit pas le contraire ; il revient, elle disparaît", () => {
    const { rerender } = render(form([scr("Vitrine", "online"), scr("Salle", "online")]));
    expect(helpShown()).toBe(false);
    rerender(form([scr("Vitrine", "offline"), scr("Salle", "online")]));
    expect(box("Vitrine")).toBeChecked();
    expect(helpShown()).toBe(false);
    rerender(form([scr("Vitrine", "offline"), scr("Salle", "offline", false)]));
    expect(helpShown()).toBe(false);
    rerender(form([scr("Vitrine", "online"), scr("Salle", "online")]));
    expect(screen.queryByText(HELP, EXACT)).toBeNull();
  });

  it("après un refus : les cases et l'aide restent comme avant l'envoi, et elle suit encore les cases", async () => {
    const message = translate("fr", "expressAction.formInvalid");
    lancerDiffusion.mockResolvedValue({ status: "error", message, errors: { mediaId: "Choisissez le visuel à diffuser." } });
    render(form([scr("Vitrine", "offline"), scr("Salle", "online")]));
    await userEvent.click(box("Vitrine"));
    await submit();
    expect(await screen.findByTestId("erreur-formulaire")).toHaveTextContent(message);
    expect(message).not.toMatch(/ci-dessous|ci-dessus/);
    expect(box("Vitrine")).toBeChecked();
    expect(helpShown()).toBe(false);
    await userEvent.click(box("Vitrine"));
    expect(helpShown()).toBe(true);
    await submit();
    expect(helpShown()).toBe(true);
    expect(box("Vitrine")).not.toBeChecked();
  });

  it("aucun écran prêt, puis refus : la raison est dite une fois, jamais l'aide « hors ligne »", async () => {
    lancerDiffusion.mockResolvedValue({ status: "error", message: "À corriger", errors: { screenIds: "Choisissez au moins un écran." } });
    render(form([scr("Vitrine", "offline", false), scr("Salle", "offline", false, "m")], true));
    expect(screen.queryByText(HELP, EXACT)).toBeNull();
    await submit();
    expect((await screen.findByTestId("erreur-champ-screenIds")).textContent).toContain(translate("fr", "express.noScreenReady"));
    expect(screen.queryByText(HELP, EXACT)).toBeNull();
  });
});
