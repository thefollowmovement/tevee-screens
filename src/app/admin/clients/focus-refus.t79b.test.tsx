// @vitest-environment jsdom
// T79b, fiche d'un client : focus clavier après « Oui, désactiver ».
// (1) Refus : la fenêtre de confirmation est encore ouverte quand le message
//     d'erreur arrive. Un vrai navigateur refuse alors le focus derrière elle
//     (le reste de la page est inerte) : le message doit le prendre à la
//     fermeture, pas le laisser sur un bouton caché avec la fenêtre.
// (2) L'action lève une erreur imprévue : le drapeau est remis à faux, un
//     message affiché plus tard ne prend pas le focus ; une redirection de
//     Next (réussite ou refus), elle, le garde.
// Client et utilisateur : même bouton, même mécanisme. Actions simulées.
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { redirect } from "next/navigation";
import { Component, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DeactivateButton } from "./desactivation";
import { forgetNextResult, ResultMessage } from "./resultat";

type Restore = "rend le focus au bouton d'ouverture" | "le laisse dans la fenêtre fermée";

/**
 * Fenêtre modale comme dans un vrai navigateur : hors d'elle, rien ne prend le
 * focus ; à l'ouverture, « Annuler » l'a ; à la fermeture, l'événement `close`
 * arrive un peu après. `restore` : ce que fait le navigateur du focus à la fermeture.
 */
function simulateBrowserDialog(restore: Restore) {
  const proto = HTMLDialogElement.prototype;
  const saved = { showModal: proto.showModal, close: proto.close, focus: HTMLElement.prototype.focus };
  const opener = new WeakMap<HTMLDialogElement, Element | null>();
  HTMLElement.prototype.focus = function focus(this: HTMLElement, options?: FocusOptions) {
    const modal = document.querySelector("dialog[data-modal]");
    if (modal && !modal.contains(this)) return;
    saved.focus.call(this, options);
  };
  proto.showModal = function showModal(this: HTMLDialogElement) {
    opener.set(this, document.activeElement);
    this.setAttribute("open", "");
    this.setAttribute("data-modal", "");
    this.querySelector("button")?.focus();
  };
  proto.close = function close(this: HTMLDialogElement) {
    if (!this.hasAttribute("open")) return;
    this.removeAttribute("open");
    this.removeAttribute("data-modal");
    const previous = opener.get(this);
    if (restore === "rend le focus au bouton d'ouverture" && previous instanceof HTMLElement) previous.focus();
    setTimeout(() => this.dispatchEvent(new Event("close")), 0);
  };
  return () => {
    proto.showModal = saved.showModal;
    proto.close = saved.close;
    HTMLElement.prototype.focus = saved.focus;
  };
}

/** Comme la limite d'erreur de Next autour de la page : affiche un texte à la place. */
class Boundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? <p>Erreur de la page</p> : this.props.children;
  }
}

let undo: (() => void) | undefined;
beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  cleanup();
  undo?.();
  undo = undefined;
  forgetNextResult();
  vi.restoreAllMocks();
});

const WHO = [
  ["un utilisateur", { userId: "u-lea" }],
  ["un client", { clientId: "c-comptoir" }],
] as const;
const RESTORE: Restore[] = ["rend le focus au bouton d'ouverture", "le laisse dans la fenêtre fermée"];

describe.each(WHO)("T79b — désactiver %s, refusé : le message d'erreur prend le focus à la fermeture de la fenêtre", (_who, fields) => {
  it.each(RESTORE)("le navigateur %s", async (restore) => {
    undo = simulateBrowserDialog(restore);
    const user = userEvent.setup();
    let answer!: () => void;
    const action = vi.fn(() => new Promise<void>((resolve) => (answer = resolve)));
    const page = (message: ReactNode) => (
      <div>
        <a href="#retour">Tous les clients</a>
        {message}
        <DeactivateButton action={action} fields={fields} label="Désactiver" title="Désactiver ?" text="Effet." />
      </div>
    );
    const { rerender } = render(page(null));
    screen.getByRole("button", { name: "Désactiver" }).focus();
    await user.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "Annuler" })).toHaveFocus();
    await user.tab();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1));
    // La page refusée arrive alors que la fenêtre est encore ouverte : focus refusé.
    rerender(
      page(
        <ResultMessage role="alert" className="">
          Utilisateur introuvable.
        </ResultMessage>,
      ),
    );
    expect(screen.getByRole("alert", { hidden: true })).not.toHaveFocus();
    await act(async () => answer());
    await waitFor(() => expect(screen.getByRole("alert")).toHaveFocus());
    expect(document.querySelector("dialog[open]")).toBeNull();
    // Premier geste : plus rien ne bouge, même si la page est recréée.
    await user.tab({ shift: true });
    expect(screen.getByRole("link", { name: "Tous les clients" })).toHaveFocus();
    rerender(
      page(
        <ResultMessage key="nouveau" role="alert" className="">
          Utilisateur introuvable.
        </ResultMessage>,
      ),
    );
    expect(screen.getByRole("link", { name: "Tous les clients" })).toHaveFocus();
  });
});

describe("T79b — l'action échoue sans réponse de la page", () => {
  async function confirmWith(action: () => Promise<void>, message: ReactNode = null) {
    undo = simulateBrowserDialog("rend le focus au bouton d'ouverture");
    const user = userEvent.setup();
    const page = (shown: ReactNode) => (
      <div>
        {shown}
        <Boundary>
          <DeactivateButton action={action} fields={{ userId: "u-lea" }} label="Désactiver" title="Désactiver ?" text="Effet." />
        </Boundary>
      </div>
    );
    const view = render(page(message));
    await user.click(screen.getByRole("button", { name: "Désactiver" }));
    await user.click(screen.getByRole("button", { name: "Oui, désactiver" }));
    return { rerender: (shown: ReactNode) => view.rerender(page(shown)) };
  }

  it("erreur imprévue : un message affiché ensuite ne prend pas le focus", async () => {
    const { rerender } = await confirmWith(() => Promise.reject(new Error("réseau coupé")));
    expect(await screen.findByText("Erreur de la page")).toBeInTheDocument();
    rerender(
      <ResultMessage role="status" className="">
        Client réactivé.
      </ResultMessage>,
    );
    expect(screen.getByRole("status")).not.toHaveFocus();
  });

  it("redirection vers la fiche (comme Next la signale à l'action) : le message qui arrive prend bien le focus", async () => {
    const { rerender } = await confirmWith(async () => {
      redirect("/admin/clients/c-comptoir?ok=utilisateur-desactive");
    });
    expect(await screen.findByText("Erreur de la page")).toBeInTheDocument();
    rerender(
      <ResultMessage role="status" className="">
        Utilisateur désactivé.
      </ResultMessage>,
    );
    expect(screen.getByRole("status")).toHaveFocus();
  });
});
