// @vitest-environment jsdom
// T55 : les trois fenêtres de confirmation du commerçant (supprimer une
// campagne, arrêter une diffusion express, supprimer un visuel) restent
// ouvertes et inactives jusqu'à la réponse du serveur ; un double clic n'envoie
// qu'une demande, n'atteint pas le bouton placé derrière, et ne confirme rien
// quand il ouvre la fenêtre. Actions serveur simulées.
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Component, type ReactNode } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CampaignRowActions } from "./campagnes/row-actions";
import { ExpressRowActions } from "./diffusion-express/row-actions";
import { MediaActions } from "./mediatheque/media-actions";

const action = vi.hoisted(() => vi.fn());
const pause = vi.hoisted(() => vi.fn());
vi.mock("./campagnes/actions", () => ({
  enregistrerCampagne: vi.fn(),
  mettreEnPause: pause,
  reprendre: vi.fn(),
  dupliquer: vi.fn(),
  supprimer: action,
}));
vi.mock("./diffusion-express/actions", () => ({ lancerDiffusion: vi.fn(), annulerDiffusion: action }));
vi.mock("./mediatheque/actions", () => ({ supprimerMedia: action, reessayerEnvoi: vi.fn() }));

const behind = vi.fn();
let answer: (result: unknown) => void;
let fail: (cause: Error) => void;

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
beforeEach(() => {
  behind.mockReset();
  pause.mockReset();
  action.mockReset();
  action.mockImplementation(
    () =>
      new Promise((resolve, reject) => {
        answer = resolve;
        fail = reject;
      }),
  );
});
afterEach(cleanup);

const REFUSED = { status: "error", message: "Refusé." };
const DONE = { status: "ok", message: "C'est demandé." };

const CASES = [
  {
    what: "supprimer une campagne",
    element: <CampaignRowActions campaignId="x-1" name="Promo" espaceClientId="espace-a" paused={false} retry={false} />,
    opener: "Supprimer « Promo »",
    title: "Supprimer la campagne « Promo »\u00a0?",
    confirm: "Oui, supprimer",
    id: "campaignId",
  },
  {
    what: "arrêter une diffusion express",
    element: <ExpressRowActions broadcastId="x-1" mediaName="Promo" espaceClientId="espace-a" stopping={false} />,
    opener: "Arrêter « Promo »",
    title: "Arrêter la diffusion « Promo »\u00a0?",
    confirm: "Oui, arrêter",
    id: "id",
  },
  {
    what: "supprimer un visuel",
    element: <MediaActions mediaId="x-1" name="Promo" clientId="espace-a" canDelete retryUpload={null} retryDelete={false} />,
    opener: /^Supprimer\s*« Promo »$/,
    title: "Supprimer « Promo »\u00a0?",
    confirm: "Oui, supprimer",
    id: "mediaId",
  },
] as const;

const show = (element: ReactNode) =>
  render(
    <>
      {element}
      <button type="button" onClick={behind}>
        Derrière
      </button>
    </>,
  );

/** Appui complet, au rang donné dans la série (2 = second clic d'un double clic). */
const press = (target: HTMLElement, detail: number) => {
  fireEvent.mouseDown(target, { detail });
  fireEvent.mouseUp(target, { detail });
  fireEvent.click(target, { detail });
};

describe.each(CASES)("T55 — fenêtre de confirmation : $what", ({ element, opener, title, confirm, id }) => {
  const openButton = () => screen.getByRole("button", { name: opener });
  const inside = (name: string) => within(screen.getByRole("dialog")).getByRole("button", { name });

  it("double clic sur « Oui » : une seule demande ; fenêtre ouverte et inactive, même libellé, fermée à la réponse", async () => {
    show(element);
    press(openButton(), 1);
    const dialog = screen.getByRole("dialog", { name: title });
    const yes = inside(confirm);
    press(yes, 1);
    press(yes, 2);
    await waitFor(() => expect(yes).toBeDisabled());
    expect(dialog).toHaveAttribute("open");
    expect(yes).toHaveTextContent(new RegExp(`^${confirm}$`));
    expect(inside("Annuler")).toBeDisabled();
    expect(openButton()).toBeDisabled();
    answer(DONE);
    await waitFor(() => expect(dialog).not.toHaveAttribute("open"));
    expect(await screen.findByRole("status")).toHaveTextContent(DONE.message);
    expect(action).toHaveBeenCalledTimes(1);
    const sent = action.mock.calls[0]![1] as FormData;
    expect([sent.get(id), sent.get("espaceClientId")]).toEqual(["x-1", "espace-a"]);
  });

  it.each(["Oui", "Annuler"])("fenêtre fermée entre les deux clics sur « %s » : le bouton placé derrière ne reçoit rien, un vrai clic marche", async (which) => {
    show(element);
    press(openButton(), 1);
    const dialog = screen.getByRole("dialog");
    press(inside(which === "Oui" ? confirm : "Annuler"), 1);
    if (which === "Oui") {
      await waitFor(() => expect(openButton()).toBeDisabled());
      answer(DONE);
    }
    await waitFor(() => expect(dialog).not.toHaveAttribute("open"));
    const other = screen.getByRole("button", { name: "Derrière" });
    press(other, 2);
    press(other, 3);
    expect(behind).not.toHaveBeenCalled();
    press(other, 1);
    expect(behind).toHaveBeenCalledTimes(1);
    expect(action).toHaveBeenCalledTimes(which === "Oui" ? 1 : 0);
  });

  it("ligne disparue avec la réponse : le second clic n'atteint pas ce qui a pris sa place", async () => {
    const { rerender } = show(element);
    press(openButton(), 1);
    press(inside(confirm), 1);
    await waitFor(() => expect(openButton()).toBeDisabled());
    answer(DONE);
    rerender(
      <button type="button" onClick={behind}>
        Ligne suivante
      </button>,
    );
    press(screen.getByRole("button", { name: "Ligne suivante" }), 2);
    expect(behind).not.toHaveBeenCalled();
    press(screen.getByRole("button", { name: "Ligne suivante" }), 1);
    expect(behind).toHaveBeenCalledTimes(1);
  });

  it("double clic à l'ouverture : rien d'envoyé, la fenêtre reste ouverte ; un vrai clic confirme ensuite", async () => {
    show(element);
    press(openButton(), 1);
    press(inside(confirm), 2);
    press(inside("Annuler"), 3);
    expect(screen.getByRole("dialog")).toHaveAttribute("open");
    expect(inside(confirm)).toBeEnabled();
    expect(action).not.toHaveBeenCalled();
    press(inside(confirm), 1);
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1));
    answer(DONE);
    expect(await screen.findByRole("status")).toBeInTheDocument();
  });

  it("clavier : « Annuler » est le premier bouton ; ouvrir puis confirmer marche du premier coup", async () => {
    const user = userEvent.setup();
    show(element);
    openButton().focus();
    await user.keyboard("{Enter}");
    expect(within(screen.getByRole("dialog")).getAllByRole("button").map((b) => b.textContent)).toEqual(["Annuler", confirm]);
    inside(confirm).focus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1));
    answer(DONE);
    expect(await screen.findByRole("status")).toBeInTheDocument();
  });

  it("refus : fenêtre fermée, message affiché ; fermée par Échap pendant l'envoi, rien ne repart avant la réponse", async () => {
    show(element);
    press(openButton(), 1);
    const dialog = screen.getByRole<HTMLDialogElement>("dialog");
    press(inside(confirm), 1);
    await waitFor(() => expect(openButton()).toBeDisabled());
    dialog.close(); // ce que fait le navigateur sur Échap
    press(openButton(), 1);
    expect(dialog).not.toHaveAttribute("open");
    answer(REFUSED);
    expect(await screen.findByRole("alert")).toHaveTextContent(REFUSED.message);
    expect(openButton()).toBeEnabled();
    expect(action).toHaveBeenCalledTimes(1);
    // Elle resservira.
    press(openButton(), 1);
    expect(dialog).toHaveAttribute("open");
    expect(inside(confirm)).toBeEnabled();
  });

  it("coupure du réseau : page d'erreur, aucune fenêtre ne reste ouverte", async () => {
    class Boundary extends Component<{ children: ReactNode }, { failed: boolean }> {
      state = { failed: false };
      static getDerivedStateFromError = () => ({ failed: true });
      render = () => (this.state.failed ? <p>Page d&apos;erreur</p> : this.props.children);
    }
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    show(<Boundary>{element}</Boundary>);
    press(openButton(), 1);
    press(inside(confirm), 1);
    await waitFor(() => expect(openButton()).toBeDisabled());
    fail(new Error("Failed to fetch"));
    expect(await screen.findByText("Page d'erreur")).toBeVisible();
    expect(screen.queryByRole("dialog")).toBeNull();
    quiet.mockRestore();
  });
});

describe("T55 — ce qui ne change pas", () => {
  it("campagne : après une pause réussie, le refus de la suppression est le message affiché", async () => {
    pause.mockResolvedValue({ status: "ok", message: "En pause." });
    show(CASES[0].element);
    press(screen.getByRole("button", { name: "Pause « Promo »" }), 1);
    expect(await screen.findByRole("status")).toHaveTextContent("En pause.");
    press(screen.getByRole("button", { name: "Supprimer « Promo »" }), 1);
    press(screen.getByRole("button", { name: "Oui, supprimer" }), 1);
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1));
    answer(REFUSED);
    expect(await screen.findByRole("alert")).toHaveTextContent(REFUSED.message);
    expect(screen.queryByText("En pause.")).toBeNull();
  });

  it.each(CASES)("$what : largeur de la fenêtre et styles des boutons de la page du commerçant", ({ element, opener, confirm }) => {
    show(element);
    press(screen.getByRole("button", { name: opener }), 1);
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveClass("w-[min(28rem,calc(100vw-2rem))]", "rounded-2xl", "p-6");
    expect(within(dialog).getByRole("button", { name: confirm })).toHaveClass("min-h-11", "rounded-lg", "px-4", "font-semibold", "bg-rose");
    expect(within(dialog).getByRole("button", { name: "Annuler" })).toHaveClass("min-h-11", "rounded-lg", "px-4", "border", "bg-white");
  });
});
