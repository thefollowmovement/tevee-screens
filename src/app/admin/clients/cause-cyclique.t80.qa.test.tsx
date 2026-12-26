// @vitest-environment jsdom
// QA T80 — `isNavigation` (bouton « Désactiver ») : causes en chaîne longue,
// boucles à plusieurs maillons (jusqu'à plusieurs centaines), navigations de
// Next enveloppées (redirection, redirection permanente, page introuvable),
// objets qui ressemblent à des erreurs, et le bouton lui-même avec une erreur
// en boucle (la page affiche l'erreur, elle ne gèle pas). Aucune date fixe.
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { notFound, permanentRedirect, redirect } from "next/navigation";
import { Component, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isNavigation } from "../../navigation-error";
import { DeactivateButton } from "./desactivation";
import { forgetNextResult, ResultMessage } from "./resultat";

function caught(fn: () => void): Error {
  try {
    fn();
  } catch (error) {
    return error as Error;
  }
  throw new Error("aurait dû lever une erreur");
}
const redirection = () => caught(() => redirect("/admin/clients/c-comptoir?ok=utilisateur-desactive"));
const permanent = () => caught(() => permanentRedirect("/admin/clients"));
const introuvable = () => caught(() => notFound());

/** Chaîne de `n` erreurs ordinaires, la première en tête ; `last` en dernière cause. */
function chain(n: number, last?: unknown): Error {
  let e: unknown = last;
  for (let i = n - 1; i >= 0; i--) e = new Error(`maillon ${i}`, e === undefined ? undefined : { cause: e });
  return e as Error;
}
/** Boucle de `n` erreurs ordinaires ; `inside` (facultatif) est inséré dans la boucle. */
function loop(n: number, inside?: Error): Error {
  const errors = Array.from({ length: n }, (_, i) => new Error(`boucle ${i}`));
  const ring: Error[] = inside ? [...errors.slice(0, Math.floor(n / 2)), inside, ...errors.slice(Math.floor(n / 2))] : errors;
  ring.forEach((e, i) => Object.defineProperty(e, "cause", { value: ring[(i + 1) % ring.length], configurable: true }));
  return ring[0]!;
}

describe("QA T80 — isNavigation, cas limites", () => {
  it.each([
    ["redirection", redirection],
    ["redirection permanente", permanent],
    ["page introuvable", introuvable],
  ])("%s seule, enveloppée une fois, enveloppée 50 fois : navigation", (_what, make) => {
    expect(isNavigation(make())).toBe(true);
    expect(isNavigation(new Error("enveloppe", { cause: make() }))).toBe(true);
    expect(isNavigation(chain(50, make()))).toBe(true);
  });

  it("redirection en 99e cause (100 erreurs dans la chaîne) : navigation", () => {
    const e = chain(99, redirection());
    expect(isNavigation(e)).toBe(true);
  });

  it("chaîne très longue (10 000 erreurs ordinaires) : pas une navigation, réponse rapide", () => {
    const e = chain(10_000);
    const start = performance.now();
    expect(isNavigation(e)).toBe(false);
    expect(performance.now() - start).toBeLessThan(2_000);
  });

  it.each([2, 3, 7, 150, 500])("boucle de %i erreurs ordinaires : pas une navigation, réponse rapide", (n) => {
    const start = performance.now();
    expect(isNavigation(loop(n))).toBe(false);
    expect(performance.now() - start).toBeLessThan(2_000);
  });

  it("boucle qui contient une redirection (au milieu de 20 erreurs) : navigation", () => {
    expect(isNavigation(loop(20, redirection()))).toBe(true);
  });

  it("boucle qui contient « page introuvable » (au milieu de 6 erreurs) : navigation", () => {
    expect(isNavigation(loop(6, introuvable()))).toBe(true);
  });

  it("chaîne qui mène à une boucle sans navigation (queue + boucle) : pas une navigation", () => {
    const ring = loop(4);
    expect(isNavigation(new Error("tête", { cause: new Error("milieu", { cause: ring }) }))).toBe(false);
  });

  it("objet ordinaire qui porte une redirection en « cause » (pas une Error) : pas une navigation, comme avant", () => {
    const fake = { message: "faux", cause: redirection() };
    expect(isNavigation(fake)).toBe(false);
    expect(isNavigation(new Error("enveloppe", { cause: fake }))).toBe(false);
  });

  it("erreur dont le code ressemble à une redirection mais est incomplet ou faux : pas une navigation", () => {
    // Next reconnaît une redirection à son code (« digest ») : type, adresse et statut valables.
    for (const digest of ["NEXT_REDIRECT", "NEXT_REDIRECT;ailleurs;/admin;307;", "NEXT_REDIRECT;replace;/admin;999;"]) {
      const copy = Object.assign(new Error("copie"), { digest });
      expect(isNavigation(copy), digest).toBe(false);
      expect(isNavigation(new Error("enveloppe", { cause: copy })), digest).toBe(false);
    }
  });

  it("la même redirection en cause de deux enveloppes différentes : chacune est une navigation", () => {
    const nav = redirection();
    expect(isNavigation(new Error("a", { cause: nav }))).toBe(true);
    expect(isNavigation(new Error("b", { cause: nav }))).toBe(true);
  });
});

// --- Le bouton, avec une erreur en boucle ---------------------------------------

class Boundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? <p>Erreur de la page</p> : this.props.children;
  }
}

describe("QA T80 — « Oui, désactiver » qui échoue avec des causes en boucle", () => {
  const proto = HTMLDialogElement.prototype;
  const saved = { showModal: proto.showModal, close: proto.close };
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    proto.showModal = function showModal(this: HTMLDialogElement) {
      this.setAttribute("open", "");
    };
    proto.close = function close(this: HTMLDialogElement) {
      this.removeAttribute("open");
      this.dispatchEvent(new Event("close"));
    };
  });
  afterEach(() => {
    cleanup();
    proto.showModal = saved.showModal;
    proto.close = saved.close;
    forgetNextResult();
    vi.restoreAllMocks();
  });

  it.each([
    ["erreur qui est sa propre cause", () => loop(1)],
    ["boucle de 5 erreurs", () => loop(5)],
  ])("%s : la page affiche l'erreur (pas de gel) et un message affiché ensuite ne prend pas le focus", async (_what, make) => {
    const user = userEvent.setup();
    const action = () => Promise.reject(make());
    const page = (shown: ReactNode) => (
      <div>
        {shown}
        <Boundary>
          <DeactivateButton action={action} fields={{ userId: "u-lea" }} label="Désactiver" title="Désactiver ?" text="Effet." />
        </Boundary>
      </div>
    );
    const view = render(page(null));
    await user.click(screen.getByRole("button", { name: "Désactiver" }));
    await user.click(screen.getByRole("button", { name: "Oui, désactiver" }));
    expect(await screen.findByText("Erreur de la page")).toBeInTheDocument();
    view.rerender(
      page(
        <ResultMessage role="status" className="">
          Client réactivé.
        </ResultMessage>,
      ),
    );
    await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
    expect(screen.getByRole("status")).not.toHaveFocus();
  });
});
