// @vitest-environment jsdom
// QA T58b : le formulaire « Diffusion express » quand l'état des écrans change
// sous les yeux de la personne (page rafraîchie), un seul restaurant sur deux
// prêt, envoi sans écran, refus venu du serveur, anglais.
import "@testing-library/jest-dom/vitest";
import { cleanup, getDefaultNormalizer, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExpressForm, type ExpressFormProps } from "./express-form";

const lancerDiffusion = vi.hoisted(() => vi.fn());
vi.mock("./actions", () => ({ lancerDiffusion, annulerDiffusion: vi.fn() }));
beforeEach(() => lancerDiffusion.mockReset());
afterEach(cleanup);

type Restaurant = ExpressFormProps["restaurants"][number];
const NONE_READY = "Aucun de vos écrans n'est encore prêt\u00a0: l'équipe Tevee termine leur mise en service.";
const CHECK = "Cochez d'abord au moins un écran.";
const CHOOSE = "Choisissez au moins un écran.";
const bastille = (over: Partial<Restaurant> = {}): Restaurant => ({ id: "b", name: "Bastille", closingTime: "23:30", ...over });
const montmartre = (over: Partial<Restaurant> = {}): Restaurant => ({ id: "m", name: "Montmartre", closingTime: "01:30", ...over });

function form(restaurants: Restaurant[], ready: string[], over: Partial<ExpressFormProps> & { on?: boolean } = {}) {
  const { on = false, ...props } = over;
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
        checkedByDefault: on && ready.includes(r.id),
      }))}
      restaurants={restaurants}
      multiRestaurant={restaurants.length > 1}
      replacements={[]}
      defaults={{ heureFin: "19:00", dateFin: "2026-11-26T19:00", dateMin: "2026-11-26T18:00", dateMax: "2026-12-03T18:00" }}
      nowIso="2026-11-26T17:00:00.000Z" // 18:00 à Paris
      {...props}
    />
  );
}
const option = () => screen.getByRole("radio", { name: /^(Jusqu'à la fermeture|Until closing)/ });
const box = (name: RegExp) => screen.getByRole("checkbox", { name });
const submit = (name = "Diffuser maintenant") => userEvent.click(screen.getByRole("button", { name }));
const refused = (errors: Record<string, string>) => ({ status: "error", message: "À corriger", errors });

describe("QA T58b : un écran devient prêt (ou ne l'est plus) après un rafraîchissement", () => {
  it("plusieurs restaurants : de « aucun prêt » à « Cochez d'abord… », puis l'option est proposée", async () => {
    const list = [bastille(), montmartre()];
    lancerDiffusion.mockResolvedValue(refused({ screenIds: CHOOSE }));
    const { rerender } = render(form(list, []));
    await submit();
    expect(await screen.findByTestId("erreur-champ-screenIds")).toHaveTextContent(NONE_READY, { normalizeWhitespace: false });
    expect(screen.getByRole("group", { name: "Écrans de la diffusion" })).toHaveAccessibleDescription(NONE_READY);
    expect(screen.queryByText(CHOOSE)).toBeNull();

    rerender(form(list, ["m"]));
    expect(screen.queryByText(NONE_READY, { normalizer: getDefaultNormalizer({ collapseWhitespace: false }) })).toBeNull();
    expect(option()).toHaveAccessibleDescription(CHECK);
    expect(screen.getByTestId("erreur-champ-screenIds")).toHaveTextContent(CHOOSE);
    expect(box(/Écran Bastille/)).toBeDisabled();
    await userEvent.click(box(/Écran Montmartre/));
    expect(option()).toBeEnabled();
    expect(screen.queryByTestId("raison-fermeture")).toBeNull();
  });

  it("un seul commerce : le choix « Jusqu'à la fermeture » et son heure ne bougent pas quand l'écran n'est plus prêt", async () => {
    const list = [bastille()];
    const { rerender } = render(form(list, ["b"], { on: true }));
    await userEvent.click(option());
    expect(screen.getByTestId("recap-fin")).toHaveTextContent("23:30");

    rerender(form(list, []));
    expect(option()).toBeEnabled();
    expect(option()).toBeChecked();
    expect(screen.queryByTestId("raison-fermeture")).toBeNull();
    expect(screen.getByTestId("recap-fin")).toHaveTextContent("23:30");
    expect(screen.getByTestId("recap-ecrans")).toHaveTextContent("0 écran");
    // Les autres fins restent utilisables.
    for (const name of ["1 heure", "Jusqu'à une heure"]) expect(screen.getByRole("radio", { name })).toBeEnabled();

    rerender(form(list, ["b"]));
    expect(option()).toBeEnabled();
    expect(option()).toBeChecked();
    expect(screen.getByTestId("recap-fin")).toHaveTextContent("23:30");
  });

  it.each([
    ["prêt", ["b"]],
    ["pas prêt", []],
  ])("un seul commerce, écran %s, sans heure de fermeture : raison et lien vers les réglages, comme avant", (_case, ready) => {
    render(form([bastille({ closingTime: null })], ready));
    expect(option()).toHaveAccessibleDescription("Indiquez d'abord l'heure de fermeture de votre commerce.");
    expect(screen.getByRole("link", { name: "Indiquer l'heure de fermeture" })).toHaveAttribute("href", "/reglages");
  });
});

describe("QA T58b : envoi", () => {
  it("aucun écran prêt : aucun écran envoyé, les erreurs des autres champs restent telles quelles", async () => {
    lancerDiffusion.mockResolvedValue(refused({ screenIds: CHOOSE, mediaId: "Choisissez un visuel." }));
    render(form([bastille()], []));
    await submit();
    expect(await screen.findByTestId("erreur-champ-screenIds")).toHaveTextContent(NONE_READY, { normalizeWhitespace: false });
    expect(screen.getByTestId("erreur-champ-mediaId")).toHaveTextContent("Choisissez un visuel.");
    expect((lancerDiffusion.mock.calls[0]![1] as FormData).getAll("screenIds")).toEqual([]);
  });

  it("autre refus sur les écrans alors qu'un est prêt : le texte du serveur n'est pas remplacé", async () => {
    const text = "« Écran Bastille » n'est pas encore prêt : réessayez un peu plus tard.";
    lancerDiffusion.mockResolvedValue(refused({ screenIds: text }));
    render(form([bastille(), montmartre()], ["b"], { on: true }));
    await submit();
    expect(await screen.findByTestId("erreur-champ-screenIds")).toHaveTextContent(text);
  });

  it("refus sans rapport avec les écrans : aucun message ajouté sous les écrans", async () => {
    lancerDiffusion.mockResolvedValue({ status: "error", message: "Autre onglet", errors: {} });
    render(form([bastille()], []));
    await submit();
    expect(await screen.findByRole("alert")).toHaveTextContent("Autre onglet");
    expect(screen.queryByTestId("erreur-champ-screenIds")).toBeNull();
  });

  it("anglais : aucun mot français ni demande de cocher", async () => {
    lancerDiffusion.mockResolvedValue(refused({ screenIds: "Choose at least one screen." }));
    render(form([bastille(), montmartre()], [], { locale: "en" }));
    await submit("Broadcast now");
    const text = "None of your screens is ready yet: the Tevee team is finishing the setup.";
    expect(await screen.findByTestId("erreur-champ-screenIds")).toHaveTextContent(text);
    expect(option()).toHaveAccessibleDescription(text);
    expect(document.body.textContent).not.toMatch(/Choose at least one screen|Aucun|Cochez/);
  });
});
