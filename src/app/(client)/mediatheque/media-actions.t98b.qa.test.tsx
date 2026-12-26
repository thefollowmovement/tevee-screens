// @vitest-environment jsdom
// QA T98b (4) : après une ou plusieurs suppressions refusées, un nouvel envoi
// (« Réessayer » ou « Envoyer vers les écrans ») ne laisse jamais le refus de
// suppression à l'écran. Cas voisins : deux refus puis un envoi raté, envoi
// refusé puis suppression refusée puis envoi accepté, carte qui change d'état
// pendant l'envoi, anglais.
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MediaActions } from "./media-actions";

const actions = vi.hoisted(() => ({ supprimerMedia: vi.fn(), reessayerEnvoi: vi.fn() }));
vi.mock("./actions", () => actions);

const error = (message: string, places?: string[]) => ({ status: "error", message, places });
const ok = (message: string) => ({ status: "ok", message });

/** Réponse du serveur retenue : rend la fonction qui la donne. */
function hold(fn: ReturnType<typeof vi.fn>) {
  let resolve: (value: unknown) => void = () => undefined;
  fn.mockReturnValueOnce(new Promise((r) => (resolve = r)));
  return (value: unknown) => act(async () => resolve(value));
}

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
});
beforeEach(() => {
  for (const fn of Object.values(actions)) fn.mockReset();
});
afterEach(cleanup);

type Props = Partial<Parameters<typeof MediaActions>[0]>;
const cafe = (props: Props = {}) => (
  <div data-testid="cafe">
    <MediaActions mediaId="cafe" name="Café" clientId="espace-a" canDelete retryUpload="Réessayer" retryDelete={false} {...props} />
  </div>
);
const messages = () =>
  ["alert", "status"].flatMap((role) => within(screen.getByTestId("cafe")).queryAllByRole(role).map((m) => [role, m.textContent]));
const click = (name: RegExp) => act(async () => within(screen.getByTestId("cafe")).getByRole("button", { name }).click());
async function remove() {
  await click(/^(Supprimer|Delete)/);
  await click(/^(Oui, supprimer|Yes, delete)/);
}
/** Tout ce qui passe dans la carte, même un instant. */
function record(): () => string[] {
  const seen: string[] = [];
  const observer = new MutationObserver(() => {
    for (const m of screen.getByTestId("cafe").querySelectorAll('[role="alert"], [role="status"]')) seen.push(m.textContent ?? "");
  });
  observer.observe(screen.getByTestId("cafe"), { childList: true, subtree: true, characterData: true });
  return () => seen;
}

describe("QA T98b (4) — refus de suppression puis nouvel envoi", () => {
  it("deux suppressions refusées puis un envoi raté : seul l'échec de l'envoi est affiché, aucun refus de suppression ne repasse", async () => {
    render(cafe());
    actions.supprimerMedia.mockResolvedValueOnce(error("Refus 1", ["Écran « Vitrine »"]));
    await remove();
    actions.supprimerMedia.mockResolvedValueOnce(error("Refus 2", ["Écran « Bar »"]));
    await remove();
    expect(messages()).toEqual([["alert", "Refus 2Écran « Bar »"]]);
    const give = hold(actions.reessayerEnvoi);
    const seen = record();
    await click(/^Réessayer/);
    expect(messages()).toEqual([]);
    await give(error("Envoi impossible pour le moment."));
    expect(messages()).toEqual([["alert", "Envoi impossible pour le moment."]]);
    for (const text of seen()) expect(text).not.toMatch(/Refus/);
  });

  it("« Envoyer vers les écrans » (visuel pas encore envoyé) après un refus : le message de l'envoi remplace celui de la suppression", async () => {
    render(cafe({ retryUpload: "Envoyer vers les écrans" }));
    actions.supprimerMedia.mockResolvedValueOnce(error("Utilisé", ["Campagne « Noël »"]));
    await remove();
    const give = hold(actions.reessayerEnvoi);
    await click(/^Envoyer vers les écrans/);
    expect(messages()).toEqual([]);
    await give(ok("Envoi demandé."));
    expect(messages()).toEqual([["status", "Envoi demandé."]]);
  });

  it("la carte passe « en cours d'envoi » pendant l'envoi (boutons retirés) : le refus de suppression ne revient pas", async () => {
    const { rerender } = render(cafe());
    actions.supprimerMedia.mockResolvedValueOnce(error("Utilisé"));
    await remove();
    const give = hold(actions.reessayerEnvoi);
    await click(/^Réessayer/);
    // Page rafraîchie : le visuel est en cours d'envoi, plus aucun bouton.
    await act(async () => rerender(cafe({ canDelete: false, retryUpload: null })));
    expect(messages()).toEqual([]);
    await give(ok("Envoi demandé."));
    expect(messages()).toEqual([["status", "Envoi demandé."]]);
    rerender(cafe({ canDelete: false, retryUpload: null }));
    expect(messages()).toEqual([["status", "Envoi demandé."]]);
  });

  it("envoi refusé, suppression refusée, envoi accepté : à chaque fois le message de la dernière action", async () => {
    render(cafe());
    actions.reessayerEnvoi.mockResolvedValueOnce(error("Envoi refusé"));
    await click(/^Réessayer/);
    expect(messages()).toEqual([["alert", "Envoi refusé"]]);
    actions.supprimerMedia.mockResolvedValueOnce(error("Suppression refusée"));
    await remove();
    expect(messages()).toEqual([["alert", "Suppression refusée"]]);
    actions.reessayerEnvoi.mockResolvedValueOnce(ok("Envoi demandé."));
    await click(/^Réessayer/);
    expect(messages()).toEqual([["status", "Envoi demandé."]]);
  });

  it("anglais, « Send to screens » après deux refus : seul le message de l'envoi", async () => {
    render(cafe({ locale: "en", retryUpload: "Send to screens" }));
    actions.supprimerMedia.mockResolvedValueOnce(error("In use.")).mockResolvedValueOnce(error("Still in use."));
    await remove();
    await remove();
    expect(messages()).toEqual([["alert", "Still in use."]]);
    actions.reessayerEnvoi.mockResolvedValueOnce(error("Upload refused."));
    await click(/^Send to screens/);
    expect(messages()).toEqual([["alert", "Upload refused."]]);
  });
});
