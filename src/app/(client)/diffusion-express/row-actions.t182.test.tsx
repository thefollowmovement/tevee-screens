// @vitest-environment jsdom
// T182 : diffusion remplacée qui attend le démarrage de la nouvelle (le serveur
// le dit par `waitingReplacement`) : « Arrêter maintenant » + courte aide, même
// formulaire que « Réessayer l'arrêt » (pas de nouvelle confirmation, mêmes
// refus). Les autres cas gardent leur bouton. Action serveur simulée.
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ExpressRowActions } from "./row-actions";

const annulerDiffusion = vi.hoisted(() => vi.fn());
vi.mock("./actions", () => ({ lancerDiffusion: vi.fn(), annulerDiffusion }));

beforeAll(() => {
  // jsdom ne gère pas toujours la boîte de dialogue modale.
  if (!HTMLDialogElement.prototype.showModal) {
    HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
      this.setAttribute("open", "");
    };
    HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
      this.removeAttribute("open");
    };
  }
});
beforeEach(() => annulerDiffusion.mockReset());
afterEach(cleanup);

const HELP_FR = "L'écran reviendra au contenu habituel jusqu'au démarrage de la nouvelle diffusion.";
const HELP_EN = "The screen will go back to its usual content until the new broadcast starts.";

type Props = Partial<Parameters<typeof ExpressRowActions>[0]>;
const row = (props: Props = {}) =>
  render(<ExpressRowActions broadcastId="d-1" mediaName="Promo café" espaceClientId="espace-a" stopping={false} {...props} />);
const click = (name: string | RegExp) => act(async () => screen.getByRole("button", { name }).click());
/** Champs envoyés à l'action serveur (un seul appel attendu). */
function sentFields(): [string, FormDataEntryValue][] {
  expect(annulerDiffusion).toHaveBeenCalledTimes(1);
  return [...(annulerDiffusion.mock.calls[0]![1] as FormData).entries()];
}
const SAME_FIELDS = [
  ["id", "d-1"],
  ["espaceClientId", "espace-a"],
];

describe("T182 — « Arrêter maintenant » pendant l'attente du remplacement", () => {
  it("bouton, étiquette accessible, aide reliée au bouton ; jamais « Réessayer l'arrêt »", () => {
    row({ stopping: true, waitingReplacement: true });
    const button = screen.getByRole("button", { name: "Arrêter maintenant « Promo café »" });
    expect(button).toHaveTextContent(/^Arrêter maintenant$/);
    expect(button).toHaveAttribute("type", "submit");
    expect(button).toHaveAccessibleDescription(HELP_FR);
    expect(screen.getByText(HELP_FR)).toBeVisible();
    expect(screen.getAllByRole("button")).toHaveLength(1);
    expect(screen.queryByText(/Réessayer/)).toBeNull();
    expect(document.querySelector("dialog")).toBeNull();
  });

  it("appui : même action, mêmes champs, sans confirmation ; réponse affichée comme avant", async () => {
    annulerDiffusion.mockResolvedValueOnce({ status: "ok", message: "Arrêt demandé." });
    row({ stopping: true, waitingReplacement: true });
    await click("Arrêter maintenant « Promo café »");
    expect(sentFields()).toEqual(SAME_FIELDS);
    expect(screen.getByRole("status")).toHaveTextContent("Arrêt demandé.");
  });

  it("refus : même message d'erreur que « Réessayer l'arrêt »", async () => {
    for (const waitingReplacement of [true, false]) {
      annulerDiffusion.mockReset();
      annulerDiffusion.mockResolvedValueOnce({ status: "error", message: "Refusé." });
      const { unmount } = row({ stopping: true, waitingReplacement });
      await click(waitingReplacement ? /^Arrêter maintenant/ : /^Réessayer l'arrêt/);
      expect(sentFields()).toEqual(SAME_FIELDS);
      expect(screen.getByRole("alert")).toHaveTextContent("Refusé.");
      unmount();
    }
  });

  it("anglais : « Stop now », étiquette et aide en anglais", async () => {
    annulerDiffusion.mockResolvedValueOnce({ status: "ok", message: "Requested." });
    row({ stopping: true, waitingReplacement: true, locale: "en" });
    const button = screen.getByRole("button", { name: "Stop “Promo café” now" });
    expect(button).toHaveTextContent(/^Stop now$/);
    expect(button).toHaveAccessibleDescription(HELP_EN);
    expect(screen.queryByText(/Arrêter|Try stopping/)).toBeNull();
    await click("Stop “Promo café” now");
    expect(sentFields()).toEqual(SAME_FIELDS);
  });
});

describe("T182 — les autres cas sont inchangés", () => {
  it("retrait en cours ou en échec : « Réessayer l'arrêt », sans aide", async () => {
    annulerDiffusion.mockResolvedValueOnce({ status: "ok", message: "Arrêt demandé." });
    row({ stopping: true });
    const button = screen.getByRole("button", { name: "Réessayer l'arrêt de « Promo café »" });
    expect(button).toHaveTextContent(/^Réessayer l'arrêt$/);
    expect(button).not.toHaveAttribute("aria-describedby");
    expect(screen.queryByText(HELP_FR)).toBeNull();
    expect(screen.queryByText(/maintenant/)).toBeNull();
    await click("Réessayer l'arrêt de « Promo café »");
    expect(sentFields()).toEqual(SAME_FIELDS);
  });

  it("retrait en cours, anglais : « Try stopping again »", () => {
    row({ stopping: true, waitingReplacement: false, locale: "en" });
    expect(screen.getByRole("button", { name: "Try stopping “Promo café” again" })).toHaveTextContent(/^Try stopping again$/);
    expect(screen.queryByText(HELP_EN)).toBeNull();
  });

  it.each([false, true])("diffusion en cours (waitingReplacement=%s) : « Arrêter » avec confirmation", async (waitingReplacement) => {
    annulerDiffusion.mockResolvedValueOnce({ status: "ok", message: "Arrêt demandé." });
    row({ stopping: false, waitingReplacement });
    expect(screen.queryByText(/maintenant/)).toBeNull();
    expect(screen.queryByText(HELP_FR)).toBeNull();
    await click("Arrêter « Promo café »");
    expect(annulerDiffusion).not.toHaveBeenCalled();
    expect(document.querySelector("dialog")).toHaveAttribute("open");
    await click(/^Oui, arrêter/);
    expect(sentFields()).toEqual(SAME_FIELDS);
  });
});
