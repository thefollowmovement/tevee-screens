// @vitest-environment jsdom
// QA T172 : aide « hors ligne » avec la forme des données e2e de T172 (un seul
// restaurant, écrans prêts) étendue à DEUX écrans hors ligne et un en ligne,
// cas que les tests T59 (mélanges de deux écrans) ne couvrent pas : un écran
// hors ligne sur deux coché → l'aide reste lisible ; les deux → cachée mais
// toujours là (place gardée, même nœud, rien ne bouge avant les cases) ;
// en décocher un → revient. Français et anglais. Action simulée.
import "@testing-library/jest-dom/vitest";
import { cleanup, getDefaultNormalizer, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { translate, type Locale } from "@/i18n";
import { ExpressForm, type ExpressFormScreen } from "./express-form";

vi.mock("./actions", () => ({ lancerDiffusion: vi.fn(), annulerDiffusion: vi.fn() }));
afterEach(cleanup);

const RELAIS = { id: "r", name: "Le Relais", closingTime: "23:00", openAllDay: false };
const scr = (name: string, state: ExpressFormScreen["state"], ready = true): ExpressFormScreen => ({
  id: name,
  name,
  restaurantId: RELAIS.id,
  state,
  stateLabel: state,
  ready,
  notReadyReason: ready ? null : "Pas encore prêt",
  checkedByDefault: ready && state !== "offline" && state !== "missing",
});
const EXACT = { normalizer: getDefaultNormalizer({ collapseWhitespace: false }) };

function setup(locale: Locale, screens: ExpressFormScreen[]) {
  const { container } = render(
    <ExpressForm
      espaceClientId="espace-relais"
      media={[]}
      screens={screens}
      restaurants={[RELAIS]}
      multiRestaurant={false}
      replacements={[]}
      defaults={{ heureFin: "19:00", dateFin: "2026-12-30T19:00", dateMin: "2026-12-30T15:00", dateMax: "2027-01-06T15:00" }}
      nowIso="2026-12-30T14:00:00.000Z"
      locale={locale}
    />,
  );
  const help = screen.queryAllByText(translate(locale, "express.offlineHelp"), EXACT);
  const box = (name: string) => screen.getByRole("checkbox", { name: new RegExp(`^${name}`) }) as HTMLInputElement;
  return { container, help, box };
}

describe.each<Locale>(["fr", "en"])("QA T172 — aide « hors ligne », deux écrans hors ligne (%s)", (locale) => {
  it("aucun coché, un coché, les deux cochés, un décoché : lisible / lisible / cachée en gardant sa place / lisible", async () => {
    const { help, box } = setup(locale, [scr("Vitrine", "online"), scr("Salle", "offline"), scr("Cave", "offline")]);
    expect(help).toHaveLength(1);
    const node = help[0]!;
    const shown = () => !node.classList.contains("invisible") && !node.classList.contains("hidden");
    expect(box("Vitrine").checked).toBe(true);
    expect(box("Salle").checked).toBe(false);
    expect(box("Cave").checked).toBe(false);
    expect(shown()).toBe(true);

    await userEvent.click(box("Salle"));
    expect(shown()).toBe(true);

    await userEvent.click(box("Cave"));
    expect(shown()).toBe(false);
    // Place gardée : le même paragraphe reste dans la page, avant les cases (pas retiré, pas `hidden`).
    expect(node).toBeInTheDocument();
    expect(node.classList.contains("invisible")).toBe(true);
    expect(node.compareDocumentPosition(box("Salle")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    await userEvent.click(box("Salle"));
    expect(shown()).toBe(true);
    expect(screen.queryAllByText(translate(locale, "express.offlineHelp"), EXACT)).toEqual([node]);
  });

  it("décocher l'écran EN LIGNE ne fait jamais apparaître l'aide quand tous les hors ligne sont cochés", async () => {
    const { help, box } = setup(locale, [scr("Vitrine", "online"), scr("Salle", "offline")]);
    await userEvent.click(box("Salle"));
    expect(help[0]!.classList.contains("invisible")).toBe(true);
    await userEvent.click(box("Vitrine"));
    expect(help[0]!.classList.contains("invisible")).toBe(true);
  });

  it("écran hors ligne pas prêt (grisé) : il ne compte pas, aucune aide ; un seul écran prêt hors ligne : aide une fois", () => {
    let r = setup(locale, [scr("Vitrine", "online"), scr("Salle", "offline", false)]);
    expect(r.help).toHaveLength(0);
    cleanup();
    r = setup(locale, [scr("Salle", "offline")]);
    expect(r.help).toHaveLength(1);
    expect(r.box("Salle").checked).toBe(false);
  });
});
