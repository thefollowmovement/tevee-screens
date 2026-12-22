// @vitest-environment jsdom
// QA T10b2a : cas limites du formulaire « Diffusion express » dans un
// navigateur simulé. Tous les écrans hors ligne, remplacement d'un écran
// inconnu (jamais annoncé), récapitulatif au changement d'heure et à minuit
// (horloge du serveur au rendu), double clic sur « Diffuser maintenant »,
// restaurant dont aucun écran n'est prêt, refus du serveur sous le bon champ,
// zones cliquables ≥ 44 px. L'action serveur est simulée.
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExpressForm, type ExpressFormProps, type ExpressFormScreen } from "./express-form";
import { EXPRESS_FORM_INVALID, EXPRESS_LAUNCH_REQUESTED, EXPRESS_SCREEN_TWICE, type ExpressFormState } from "./express-state";

const actions = vi.hoisted(() => ({ lancerDiffusion: vi.fn(), annulerDiffusion: vi.fn() }));
vi.mock("./actions", () => actions);

const scr = (id: string, name: string, restaurantId: string, extra: Partial<ExpressFormScreen> = {}): ExpressFormScreen => ({
  id,
  name,
  restaurantId,
  state: "online",
  stateLabel: "En ligne",
  ready: true,
  notReadyReason: null,
  checkedByDefault: true,
  ...extra,
});
const OFFLINE: Partial<ExpressFormScreen> = { state: "offline", stateLabel: "Hors ligne", checkedByDefault: false };
const NOT_READY: Partial<ExpressFormScreen> = {
  ready: false,
  notReadyReason: "Pas encore prêt : l'équipe Tevee termine sa mise en service.",
  checkedByDefault: false,
};

function props(overrides: Partial<ExpressFormProps> = {}): ExpressFormProps {
  return {
    espaceClientId: "espace-a",
    media: [{ id: "m-promo", name: "Promo café", type: "image", thumbnailUrl: null }],
    screens: [scr("s-vitrine", "Vitrine", "r-1"), scr("s-terrasse", "Terrasse", "r-1")],
    restaurants: [{ id: "r-1", name: "Le Comptoir" }],
    multiRestaurant: false,
    replacements: [],
    defaults: { heureFin: "12:15", dateFin: "2026-11-26T12:15", dateMin: "2026-11-26T11:00", dateMax: "2026-12-03T11:00" },
    nowIso: "2026-11-26T10:00:00.000Z",
    ...overrides,
  };
}

const box = (name: string) => screen.getByRole("checkbox", { name: new RegExp(`^${name}`) });
const sent = (call = 0) => actions.lancerDiffusion.mock.calls[call]![1] as FormData;

beforeEach(() => {
  for (const fn of Object.values(actions)) fn.mockReset();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("QA T10b2a — formulaire : cas limites", () => {
  it("tous les écrans hors ligne : rien coché, « 0 écran », envoi sans écran ; le refus s'affiche sous les écrans, la saisie reste", async () => {
    const user = userEvent.setup();
    actions.lancerDiffusion.mockResolvedValue({
      status: "error",
      message: EXPRESS_FORM_INVALID,
      errors: { screenIds: "Cochez au moins un écran." },
    } satisfies ExpressFormState);
    render(
      <ExpressForm
        {...props({ screens: [scr("s-vitrine", "Vitrine", "r-1", OFFLINE), scr("s-terrasse", "Terrasse", "r-1", OFFLINE)] })}
      />,
    );
    expect(box("Vitrine")).not.toBeChecked();
    expect(box("Terrasse")).not.toBeChecked();
    expect(screen.getByTestId("compteur-ecrans")).toHaveTextContent("0 écran sélectionné");
    expect(screen.getByTestId("recap-ecrans")).toHaveTextContent("0 écran");
    await user.click(screen.getByRole("radio", { name: /Promo café/ }));
    await user.click(screen.getByRole("button", { name: "Diffuser maintenant" }));
    await waitFor(() => expect(actions.lancerDiffusion).toHaveBeenCalledTimes(1));
    expect(sent().getAll("screenIds")).toEqual([]);
    expect(await screen.findByTestId("erreur-champ-screenIds")).toHaveTextContent("Cochez au moins un écran.");
    expect(screen.getByRole("alert")).toHaveTextContent(EXPRESS_FORM_INVALID);
    expect(screen.getByRole("radio", { name: /Promo café/ })).toBeChecked();
    expect(box("Vitrine")).toHaveAttribute("aria-describedby", expect.stringContaining("champ-screenIds"));
  });

  it("écran envoyé deux fois (refus du serveur) : message sous les écrans", async () => {
    const user = userEvent.setup();
    actions.lancerDiffusion.mockResolvedValue({
      status: "error",
      message: EXPRESS_FORM_INVALID,
      errors: { screenIds: EXPRESS_SCREEN_TWICE },
    } satisfies ExpressFormState);
    render(<ExpressForm {...props()} />);
    await user.click(screen.getByRole("radio", { name: /Promo café/ }));
    await user.click(screen.getByRole("button", { name: "Diffuser maintenant" }));
    expect(await screen.findByTestId("erreur-champ-screenIds")).toHaveTextContent(EXPRESS_SCREEN_TWICE, { normalizeWhitespace: false });
    // Le navigateur, lui, n'envoie jamais un écran deux fois.
    expect(new Set(sent().getAll("screenIds")).size).toBe(sent().getAll("screenIds").length);
  });

  it("remplacement sur un écran inconnu de la page (autre client) : jamais annoncé", () => {
    render(
      <ExpressForm
        {...props({
          replacements: [
            { mediaName: "Croissants secrets", screenIds: ["s-autre-client"] },
            { mediaName: "Promo café", screenIds: ["s-vitrine"] },
          ],
        })}
      />,
    );
    expect(screen.getByTestId("recap-remplacement")).toHaveTextContent("Remplacera la diffusion en cours sur : Vitrine (« Promo café »)");
    expect(document.body.textContent).not.toContain("Croissants");
  });

  it("remplacement sur un écran pas prêt (grisé) : jamais annoncé, même si l'écran est dans la liste", () => {
    render(
      <ExpressForm
        {...props({
          screens: [scr("s-vitrine", "Vitrine", "r-1"), scr("s-cuisine", "Cuisine", "r-1", { ...NOT_READY, checkedByDefault: true })],
          replacements: [{ mediaName: "Ancienne", screenIds: ["s-cuisine"] }],
        })}
      />,
    );
    expect(box("Cuisine")).not.toBeChecked();
    expect(screen.queryByTestId("recap-remplacement")).toBeNull();
    expect(screen.getByTestId("recap-ecrans")).toHaveTextContent("1 écran");
  });

  it("double clic sur « Diffuser maintenant » : une seule demande envoyée", async () => {
    const user = userEvent.setup();
    let resolve!: (s: ExpressFormState) => void;
    actions.lancerDiffusion.mockImplementation(() => new Promise<ExpressFormState>((r) => (resolve = r)));
    render(<ExpressForm {...props()} />);
    await user.click(screen.getByRole("radio", { name: /Promo café/ }));
    const button = screen.getByRole("button", { name: "Diffuser maintenant" });
    await user.dblClick(button);
    await waitFor(() => expect(screen.getByRole("button", { name: "Envoi en cours…" })).toBeDisabled());
    await user.click(screen.getByRole("button", { name: "Envoi en cours…" }));
    expect(actions.lancerDiffusion).toHaveBeenCalledTimes(1);
    resolve({ status: "ok", message: EXPRESS_LAUNCH_REQUESTED, errors: {} });
    expect(await screen.findByRole("status")).toHaveTextContent(EXPRESS_LAUNCH_REQUESTED, { normalizeWhitespace: false });
    expect(document.body.textContent).not.toMatch(/est diffusée|c'est diffusé/i);
  });

  it("plusieurs restaurants, l'un sans écran prêt : sa case « Tout le restaurant » est désactivée, « Tous les restaurants » ne coche que les prêts", async () => {
    const user = userEvent.setup();
    render(
      <ExpressForm
        {...props({
          multiRestaurant: true,
          restaurants: [
            { id: "r-1", name: "Bastille" },
            { id: "r-2", name: "Montmartre" },
          ],
          screens: [scr("s-b1", "Bastille vitrine", "r-1", OFFLINE), scr("s-m1", "Montmartre salle", "r-2", NOT_READY)],
        })}
      />,
    );
    const groups = screen.getAllByTestId("tout-le-restaurant") as HTMLInputElement[];
    expect(groups).toHaveLength(2);
    expect(groups[1]).toBeDisabled();
    expect(screen.getByTestId("compteur-ecrans")).toHaveTextContent("0 écran sélectionné");
    await user.click(screen.getByTestId("tous-restaurants"));
    expect(box("Bastille vitrine")).toBeChecked();
    expect(box("Montmartre salle")).not.toBeChecked();
    expect(screen.getByTestId("compteur-ecrans")).toHaveTextContent("1 écran dans 1 restaurant sélectionné");
  });

  it("zones cliquables ≥ 44 px : chaque case, bouton radio, bouton et lien est dans une zone min-h-11 (44 px)", () => {
    render(<ExpressForm {...props({ media: [] })} />);
    for (const input of document.querySelectorAll('input[type="checkbox"], input[type="radio"]')) {
      expect(input.closest("label")?.className).toMatch(/\bmin-h-11\b/);
    }
    for (const el of document.querySelectorAll("button, a")) expect(el.className).toMatch(/\bmin-h-11\b/);
  });
});

describe("QA T10b2a — récapitulatif au changement d'heure et à minuit (horloge du serveur au rendu)", () => {
  async function recapFor(nowIso: string, mode: "Jusqu'à une heure" | "Dates personnalisées", value: string) {
    // Horloge du navigateur = horloge du serveur (pas de dérive) ; seul Date est figé.
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(nowIso) });
    const user = userEvent.setup();
    render(<ExpressForm {...props({ nowIso })} />);
    await user.click(screen.getByRole("radio", { name: mode }));
    const input = screen.getByLabelText(mode === "Jusqu'à une heure" ? "Heure de fin" : "Fin (date et heure)") as HTMLInputElement;
    fireEvent.change(input, { target: { value } });
    expect(input.value).toBe(value);
    return screen.getByTestId("recap-fin").textContent;
  }

  it("octobre, 02:20 heure d'été : « 02:50 » → heure d'été, « 02:10 » → heure d'hiver", async () => {
    expect(await recapFor("2026-10-25T00:20:00.000Z", "Jusqu'à une heure", "02:50")).toBe("jusqu'à 02:50 (heure d'été)");
    cleanup();
    expect(await recapFor("2026-10-25T00:20:00.000Z", "Jusqu'à une heure", "02:10")).toBe("jusqu'à 02:10 (heure d'hiver)");
  });

  it("mars, 01:30 : « 02:30 » n'existe pas → « à préciser » (le serveur dira pourquoi)", async () => {
    expect(await recapFor("2026-03-29T00:30:00.000Z", "Jusqu'à une heure", "02:30")).toBe("à préciser");
    cleanup();
    expect(await recapFor("2026-03-29T00:30:00.000Z", "Jusqu'à une heure", "03:30")).toBe("jusqu'à 03:30");
  });

  it("minuit : à 23:50, « 00:30 » → « jusqu'à demain 00:30 » ; « 23:40 » (passée) → demain 23:40", async () => {
    expect(await recapFor("2026-11-26T22:50:00.000Z", "Jusqu'à une heure", "00:30")).toBe("jusqu'à demain 00:30");
    cleanup();
    expect(await recapFor("2026-11-26T22:50:00.000Z", "Jusqu'à une heure", "23:40")).toBe("jusqu'à demain 23:40");
  });
});
