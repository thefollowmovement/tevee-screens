// @vitest-environment jsdom
// T10b2a : formulaire « Diffusion express » dans un navigateur simulé
// (Testing Library) — défauts (en ligne coché, hors ligne décoché, pas prêt
// grisé, 1 heure), cases « Tous les restaurants » / « Tout le restaurant » avec
// l'état partiel, compteur, récapitulatif et « Remplacera … », ce qui est
// envoyé, erreurs sous chaque champ et saisie conservée après un refus.
// L'action serveur est simulée.
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fr } from "@/i18n/fr";
import { ExpressForm, type ExpressFormProps, type ExpressFormScreen } from "./express-form";
import { EXPRESS_FORM_INVALID, EXPRESS_LAUNCH_REQUESTED, type ExpressFormState } from "./express-state";

const actions = vi.hoisted(() => ({ lancerDiffusion: vi.fn(), annulerDiffusion: vi.fn() }));
vi.mock("./actions", () => actions);

const NOW = "2026-11-26T10:00:00.000Z"; // 11:00 à Paris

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
/** Raison « pas prêt » donnée par la page (espace insécable avant « : », prise dans le dictionnaire), affichée telle quelle. */
const NOT_READY_REASON = fr["express.screenNotReadyNote"];

function props(overrides: Partial<ExpressFormProps> = {}): ExpressFormProps {
  return {
    espaceClientId: "espace-a",
    media: [
      { id: "m-promo", name: "Promo café", type: "image", thumbnailUrl: null },
      { id: "m-film", name: "Film de Noël", type: "video", thumbnailUrl: null },
    ],
    screens: [
      scr("s-vitrine", "Vitrine", "r-1"),
      scr("s-terrasse", "Terrasse", "r-1", OFFLINE),
      scr("s-cuisine", "Cuisine", "r-1", { ready: false, notReadyReason: NOT_READY_REASON, checkedByDefault: false }),
    ],
    restaurants: [{ id: "r-1", name: "Le Comptoir" }],
    multiRestaurant: false,
    replacements: [],
    defaults: { heureFin: "12:15", dateFin: "2026-11-26T12:15", dateMin: "2026-11-26T11:00", dateMax: "2026-12-03T11:00" },
    nowIso: NOW,
    ...overrides,
  };
}

const MULTI: Partial<ExpressFormProps> = {
  multiRestaurant: true,
  restaurants: [
    { id: "r-bastille", name: "Bastille" },
    { id: "r-montmartre", name: "Montmartre" },
  ],
  screens: [
    scr("s-b1", "Bastille vitrine", "r-bastille"),
    scr("s-b2", "Bastille comptoir", "r-bastille", OFFLINE),
    scr("s-m1", "Montmartre salle", "r-montmartre"),
    scr("s-m2", "Montmartre bar", "r-montmartre"),
  ],
};

function sent(call = 0): FormData {
  return actions.lancerDiffusion.mock.calls[call]![1] as FormData;
}
const box = (name: string) => screen.getByRole("checkbox", { name: new RegExp(`^${name}`) });

beforeEach(() => {
  for (const fn of Object.values(actions)) fn.mockReset();
});
afterEach(cleanup);

describe("formulaire « Diffusion express »", () => {
  it("raison « pas prêt » prise dans le dictionnaire : insécable avant « : » (la vérification « telle quelle » la garde)", () => {
    expect(NOT_READY_REASON).toContain("\u00a0: ");
  });

  it("défauts : en ligne coché, hors ligne décoché, pas prêt grisé avec la raison, 1 heure ; un seul restaurant sans le mot", () => {
    render(<ExpressForm {...props()} />);
    expect(box("Vitrine")).toBeChecked();
    expect(box("Terrasse")).not.toBeChecked();
    expect(box("Terrasse")).toBeEnabled();
    expect(box("Cuisine")).toBeDisabled();
    expect(box("Cuisine")).toHaveAccessibleDescription(/Pas encore prêt/);
    // Texte exact de la raison (insécable comprise) : `toHaveAccessibleDescription` normalise les espaces.
    const noteId = box("Cuisine").getAttribute("aria-describedby")!.split(" ")[0]!;
    expect(document.getElementById(noteId)?.textContent).toBe(NOT_READY_REASON);
    expect(screen.getByRole("radio", { name: "1 heure" })).toBeChecked();
    // T10b2b : « Jusqu'à la fermeture » existe, mais n'est pas choisie par défaut.
    expect(screen.getByRole("radio", { name: /^Jusqu'à la fermeture/ })).not.toBeChecked();
    expect(document.body.textContent).not.toMatch(/restaurant/i);
    const all = screen.getByRole("checkbox", { name: /Tous les écrans/ });
    expect((all as HTMLInputElement).indeterminate).toBe(true);
    expect(screen.getByTestId("compteur-ecrans")).toHaveTextContent("1 écran sélectionné");
    expect(screen.getByRole("button", { name: "Diffuser maintenant" })).toBeInTheDocument();
  });

  it("parcours court : un visuel + « Diffuser maintenant » envoie le visuel, les écrans en ligne et 1 heure", async () => {
    const user = userEvent.setup();
    actions.lancerDiffusion.mockResolvedValue({ status: "ok", message: EXPRESS_LAUNCH_REQUESTED, errors: {} } satisfies ExpressFormState);
    render(<ExpressForm {...props()} />);
    await user.click(screen.getByRole("radio", { name: /Promo café/ }));
    expect(screen.getByTestId("recap-visuel")).toHaveTextContent("Promo café");
    await user.click(screen.getByRole("button", { name: "Diffuser maintenant" }));
    await waitFor(() => expect(actions.lancerDiffusion).toHaveBeenCalledTimes(1));
    const data = sent();
    expect(data.get("espaceClientId")).toBe("espace-a");
    expect(data.get("mediaId")).toBe("m-promo");
    expect(data.getAll("screenIds")).toEqual(["s-vitrine"]);
    expect(data.get("fin")).toBe("duree");
    expect(data.get("dureeMinutes")).toBe("60");
    expect(data.has("heureFin")).toBe(false);
    expect((await screen.findByRole("status")).textContent).toContain(EXPRESS_LAUNCH_REQUESTED);
  });

  it("« Tous les écrans » coche puis décoche les écrans prêts seulement", async () => {
    const user = userEvent.setup();
    render(<ExpressForm {...props()} />);
    const all = screen.getByRole("checkbox", { name: /Tous les écrans/ }) as HTMLInputElement;
    await user.click(all);
    expect(box("Vitrine")).toBeChecked();
    expect(box("Terrasse")).toBeChecked();
    expect(box("Cuisine")).not.toBeChecked();
    expect(all.checked).toBe(true);
    expect(all.indeterminate).toBe(false);
    expect(screen.getByTestId("recap-ecrans")).toHaveTextContent("2 écrans");
    await user.click(all);
    expect(box("Vitrine")).not.toBeChecked();
    expect(screen.getByTestId("recap-ecrans")).toHaveTextContent("0 écran");
  });

  it("plusieurs restaurants : « Tous les restaurants », « Tout le restaurant » avec état partiel, compteur N écrans dans M restaurants", async () => {
    const user = userEvent.setup();
    render(<ExpressForm {...props(MULTI)} />);
    const everything = screen.getByRole("checkbox", { name: /Tous les restaurants/ }) as HTMLInputElement;
    const bastille = screen.getByRole("checkbox", { name: /^Bastille ?Tout le restaurant/ }) as HTMLInputElement;
    const montmartre = screen.getByRole("checkbox", { name: /^Montmartre ?Tout le restaurant/ }) as HTMLInputElement;
    expect(bastille.indeterminate).toBe(true);
    expect(bastille.checked).toBe(false);
    expect(montmartre.checked).toBe(true);
    expect(montmartre.indeterminate).toBe(false);
    expect(everything.indeterminate).toBe(true);
    expect(screen.getByTestId("compteur-ecrans")).toHaveTextContent("3 écrans dans 2 restaurants sélectionnés");

    await user.click(montmartre);
    expect(box("Montmartre salle")).not.toBeChecked();
    expect(box("Montmartre bar")).not.toBeChecked();
    expect(screen.getByTestId("recap-ecrans")).toHaveTextContent("1 écran dans 1 restaurant");

    await user.click(everything);
    expect(everything.checked).toBe(true);
    expect(everything.indeterminate).toBe(false);
    expect(bastille.checked).toBe(true);
    expect(screen.getByTestId("recap-ecrans")).toHaveTextContent("4 écrans dans 2 restaurants");
    // Écrans rangés sous leur restaurant.
    const group = screen.getByRole("list", { name: "Écrans de Montmartre" });
    expect(within(group).getAllByRole("checkbox").map((c) => c.getAttribute("value"))).toEqual(["s-m1", "s-m2"]);
  });

  it("compteur de restaurants : un écran sans restaurant n'ajoute pas de restaurant", () => {
    const screens = [...MULTI.screens!, scr("s-x", "Écran sans restaurant", null as unknown as string)];
    render(<ExpressForm {...props({ ...MULTI, screens })} />);
    expect(screen.getByTestId("compteur-ecrans")).toHaveTextContent("4 écrans dans 2 restaurants sélectionnés");
  });

  it("récapitulatif : « Remplacera la diffusion en cours sur : … » seulement pour les écrans cochés", async () => {
    const user = userEvent.setup();
    render(
      <ExpressForm
        {...props({ replacements: [{ mediaName: "Ancienne promo", screenIds: ["s-terrasse", "s-vitrine"] }] })}
      />,
    );
    expect(screen.getByTestId("recap-remplacement").textContent).toContain("Remplacera la diffusion en cours sur\u00a0: Vitrine (« Ancienne promo »)");
    await user.click(box("Terrasse"));
    expect(screen.getByTestId("recap-remplacement").textContent).toContain(
      "Remplacera la diffusion en cours sur\u00a0: Terrasse, Vitrine (« Ancienne promo »)",
    );
    await user.click(box("Terrasse"));
    await user.click(box("Vitrine"));
    expect(screen.queryByTestId("recap-remplacement")).toBeNull();
  });

  it("« Jusqu'à une heure » et « Dates personnalisées » : champs natifs, fin en clair, envoi des bons champs", async () => {
    const user = userEvent.setup();
    actions.lancerDiffusion.mockResolvedValue({ status: "ok", message: EXPRESS_LAUNCH_REQUESTED, errors: {} });
    render(<ExpressForm {...props()} />);
    await user.click(screen.getByRole("radio", { name: "Jusqu'à une heure" }));
    const time = screen.getByLabelText("Heure de fin");
    expect(time).toHaveAttribute("type", "time");
    expect(screen.getByTestId("recap-fin")).toHaveTextContent(/^jusqu'à (demain )?\d\d:\d\d$/);
    await user.click(screen.getByRole("radio", { name: "Dates personnalisées" }));
    const date = screen.getByLabelText("Fin (date et heure)");
    expect(date).toHaveAttribute("type", "datetime-local");
    expect(date).toHaveAttribute("step", "60");
    expect(date).toHaveAttribute("max", "2026-12-03T11:00");
    await user.click(screen.getByRole("radio", { name: /Promo café/ }));
    await user.click(screen.getByRole("button", { name: "Diffuser maintenant" }));
    await waitFor(() => expect(actions.lancerDiffusion).toHaveBeenCalledTimes(1));
    expect(sent().get("fin")).toBe("date");
    expect(sent().get("dateFin")).toBe("2026-11-26T12:15");
    expect(sent().has("dureeMinutes")).toBe(false);
  });

  it("refus : messages sous chaque champ, saisie conservée", async () => {
    const user = userEvent.setup();
    actions.lancerDiffusion.mockResolvedValue({
      status: "error",
      message: EXPRESS_FORM_INVALID,
      errors: { mediaId: "Choisissez le visuel à diffuser.", screenIds: "Le même écran est coché deux fois.", heureFin: "Heure invalide." },
    } satisfies ExpressFormState);
    render(<ExpressForm {...props()} />);
    await user.click(box("Terrasse"));
    await user.click(screen.getByRole("radio", { name: "Jusqu'à une heure" }));
    await user.click(screen.getByRole("button", { name: "Diffuser maintenant" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(EXPRESS_FORM_INVALID);
    expect(screen.getByTestId("erreur-champ-mediaId")).toHaveTextContent("Choisissez le visuel à diffuser.");
    expect(screen.getByTestId("erreur-champ-screenIds")).toHaveTextContent("Le même écran est coché deux fois.");
    expect(screen.getByLabelText("Heure de fin")).toHaveAccessibleDescription("Heure invalide.");
    expect(box("Terrasse")).toBeChecked();
    expect(box("Vitrine")).toBeChecked();
    expect(screen.getByRole("radio", { name: "Jusqu'à une heure" })).toBeChecked();
    expect(screen.getByLabelText("Heure de fin")).toHaveValue("12:15");
  });

  it("médiathèque vide : message clair et lien pour importer", () => {
    render(<ExpressForm {...props({ media: [] })} />);
    expect(screen.getByTestId("visuels-vide")).toHaveTextContent("pas encore de visuel prêt");
    expect(screen.getByRole("link", { name: "Importer un visuel dans la médiathèque" })).toHaveAttribute("href", "/mediatheque");
  });
});
