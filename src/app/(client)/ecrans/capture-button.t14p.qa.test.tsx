// @vitest-environment jsdom
// QA T14p — bouton « Rafraîchir la capture » : échec apparu PENDANT l'envoi.
// Cas limites : double clic, envoi au clavier, échecs qui changent plusieurs
// fois pendant l'envoi (null → A → B, A → null → B, A → B → A), réponse
// « hors ligne », réponse « déjà demandée » (laissée affichée, règle écrite),
// enchaînement de clics, message précédent encore affiché pendant le 2e envoi,
// deux cartes indépendantes ; en français et en anglais.
// Les props changent par un état du parent (comme un rafraîchissement de la
// page), pas par `rerender` de Testing Library : sous jsdom, un `rerender`
// pendant une 2e action bloque `useActionState` (réponse jamais appliquée,
// bouton resté désactivé), même avec un composant minimal sans notre code.
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState, type ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { translate, type Locale, type MessageKey } from "@/i18n";
import { CaptureButton } from "./capture-button";
import type { CaptureState } from "./capture-messages";

const actions = vi.hoisted(() => ({ rafraichirCapture: vi.fn(), actualiserEcrans: vi.fn() }));
vi.mock("./actions", () => actions);

const plain = translate as (locale: Locale, key: MessageKey) => string;

let locale: Locale = "fr";
/** Réponses en attente, dans l'ordre des appels (résolues à la main). */
let pending: ((s: CaptureState) => void)[] = [];

afterEach(async () => {
  // Aucune action laissée en suspens (React les regroupe : une action jamais
  // terminée bloquerait les tests suivants).
  await act(async () => {
    for (const resolve of pending.splice(0)) resolve({ status: "idle", message: null });
  });
  cleanup();
});
beforeEach(() => {
  pending = [];
  actions.rafraichirCapture.mockReset();
  actions.rafraichirCapture.mockImplementation(() => new Promise<CaptureState>((r) => pending.push(r)));
});

function card(failureId: string | null, screenName = "Vitrine"): ReactElement {
  return (
    <CaptureButton
      key={`carte-${screenName}`}
      screenId={`ecran-${screenName}`}
      screenName={screenName}
      espaceClientId="client-a"
      failureId={failureId}
      locale={locale}
    />
  );
}

/** Carte dont la page change l'échec affiché (`set`), comme un rafraîchissement. */
function mount(initial: string | null) {
  let setFailure!: (f: string | null) => void;
  function Page() {
    const [failure, set] = useState(initial);
    setFailure = set;
    return card(failure);
  }
  render(<Page />);
  return { set: (f: string | null) => act(async () => setFailure(f)) };
}

/** Deux cartes côte à côte (deux écrans du même commerce). */
function mountTwo() {
  let setFailures!: (f: [string | null, string | null]) => void;
  function Page() {
    const [[f1, f2], set] = useState<[string | null, string | null]>([null, null]);
    setFailures = set;
    return (
      <div>
        <div data-testid="carte-1">{card(f1, "Vitrine")}</div>
        <div data-testid="carte-2">{card(f2, "Comptoir")}</div>
      </div>
    );
  }
  render(<Page />);
  return { set: (f1: string | null, f2: string | null) => act(async () => setFailures([f1, f2])) };
}

const label = (name = "Vitrine") => translate(locale, "capture.buttonLabel", { name });
const theButton = (name = "Vitrine") => screen.getByRole("button", { name: label(name) });
const click = (name = "Vitrine") => userEvent.click(theButton(name));
const status = () => screen.getByRole("status");
const statusIn = (testId: string) => within(screen.getByTestId(testId)).getByRole("status");

const KIND: Record<string, CaptureState["status"]> = {
  "capture.requested": "requested",
  "capture.requestedOffline": "requested",
  "capture.already": "already",
  "capture.alreadyOffline": "already",
  "capture.error": "error",
  "capture.notFound": "error",
};
/** Répond à la plus ancienne demande en attente. */
const answer = async (key: MessageKey, name: string | null = "Vitrine") => {
  await act(async () => {
    const resolve = pending.shift();
    expect(resolve).toBeDefined();
    resolve!({ status: KIND[key]!, message: plain(locale, key) });
  });
  // Réponse bien prise en compte (sinon un « message absent » ne prouverait rien).
  // React regroupe les actions en cours : avec deux envois simultanés, attendre après la 2e réponse.
  if (name) await waitFor(() => expect(theButton(name)).toBeEnabled());
};

describe.each(["fr", "en"] as const)("QA T14p — échec apparu pendant l'envoi (%s)", (l) => {
  beforeEach(() => {
    locale = l;
  });

  it("double clic : une seule demande envoyée (bouton désactivé pendant l'envoi) ; l'échec apparu entre-temps reste seul", async () => {
    const view = mount(null);
    const user = userEvent.setup();
    await user.dblClick(theButton());
    expect(actions.rafraichirCapture).toHaveBeenCalledTimes(1);
    expect(theButton()).toBeDisabled();
    await click();
    expect(actions.rafraichirCapture).toHaveBeenCalledTimes(1);
    await view.set("echec-precedent");
    await answer("capture.requested");
    expect(status()).toBeEmptyDOMElement();
    expect(theButton()).toBeEnabled();
  });

  it("envoi au clavier (Entrée) : l'échec du moment est bien retenu", async () => {
    const view = mount("echec-a");
    theButton().focus();
    await userEvent.keyboard("{Enter}");
    expect(actions.rafraichirCapture).toHaveBeenCalledTimes(1);
    await view.set("echec-b");
    await answer("capture.requested");
    expect(status()).toBeEmptyDOMElement();
  });

  it("envoi au clavier (Espace), échec inchangé : le message s'affiche (limite admise)", async () => {
    mount("echec-a");
    theButton().focus();
    await userEvent.keyboard(" ");
    expect(actions.rafraichirCapture).toHaveBeenCalledTimes(1);
    await answer("capture.requested");
    expect(status()).toHaveTextContent(plain(locale, "capture.requested"));
  });

  it("aucun échec → A → B pendant l'envoi : message effacé, et il ne revient pas quand l'échec disparaît", async () => {
    const view = mount(null);
    await click();
    await view.set("echec-a");
    await view.set("echec-b");
    await answer("capture.requested");
    expect(status()).toBeEmptyDOMElement();
    await view.set(null);
    expect(status()).toBeEmptyDOMElement();
    await view.set("echec-c");
    expect(status()).toBeEmptyDOMElement();
  });

  it("A au clic → aucun → B à l'arrivée : message effacé", async () => {
    const view = mount("echec-a");
    await click();
    await view.set(null);
    await view.set("echec-b");
    await answer("capture.requested");
    expect(status()).toBeEmptyDOMElement();
  });

  it("A au clic → aucun à l'arrivée (l'échec a disparu) : message affiché, puis effacé au prochain échec", async () => {
    const view = mount("echec-a");
    await click();
    await view.set(null);
    await answer("capture.requested");
    expect(status()).toHaveTextContent(plain(locale, "capture.requested"));
    await view.set("echec-b");
    expect(status()).toBeEmptyDOMElement();
  });

  it("A au clic → B → de nouveau A à l'arrivée : message affiché (même échec qu'au clic : limite admise)", async () => {
    const view = mount("echec-a");
    await click();
    await view.set("echec-b");
    await view.set("echec-a");
    await answer("capture.requested");
    expect(status()).toHaveTextContent(plain(locale, "capture.requested"));
  });

  it("réponse « demandée, écran hors ligne » avec un échec apparu pendant l'envoi : effacée aussi", async () => {
    const view = mount(null);
    await click();
    await view.set("echec-a");
    await answer("capture.requestedOffline");
    expect(status()).toBeEmptyDOMElement();
  });

  it.each(["capture.already", "capture.alreadyOffline", "capture.error", "capture.notFound"] as const)(
    "réponse « %s » avec un échec apparu pendant l'envoi : affichée (règle écrite dans docs/decisions.md)",
    async (key) => {
      const view = mount(null);
      await click();
      await view.set("echec-a");
      await answer(key);
      expect(status()).toHaveTextContent(plain(locale, key));
      // Puis un nouvel échec : effacée comme avant (T14k).
      await view.set("echec-b");
      expect(status()).toBeEmptyDOMElement();
    },
  );

  it("message d'un 1er clic encore affiché, 2e clic, un échec apparaît pendant ce 2e envoi : ni l'ancien ni le nouveau message", async () => {
    const view = mount(null);
    await click();
    await answer("capture.requested");
    expect(status()).toHaveTextContent(plain(locale, "capture.requested"));
    await click();
    expect(actions.rafraichirCapture).toHaveBeenCalledTimes(2);
    await view.set("echec-1");
    expect(status()).toBeEmptyDOMElement();
    await answer("capture.requested");
    expect(status()).toBeEmptyDOMElement();
    await view.set(null);
    expect(status()).toBeEmptyDOMElement();
  });

  it("trois clics de suite, un échec nouveau pendant chaque envoi : jamais le message à côté d'un échec", async () => {
    const view = mount(null);
    for (let i = 1; i <= 3; i++) {
      await click();
      await view.set(`echec-${i}`);
      await answer("capture.requested");
      expect(status()).toBeEmptyDOMElement();
    }
    // 4e clic sans changement : l'échec 3 était connu au clic → message affiché (limite admise).
    await click();
    await answer("capture.requested");
    expect(status()).toHaveTextContent(plain(locale, "capture.requested"));
    expect(actions.rafraichirCapture).toHaveBeenCalledTimes(4);
  });

  it("deux cartes : un échec sur l'autre carte pendant l'envoi n'efface pas le message de celle-ci", async () => {
    const view = mountTwo();
    await click("Vitrine");
    await view.set(null, "echec-comptoir");
    await answer("capture.requested");
    expect(statusIn("carte-1")).toHaveTextContent(plain(locale, "capture.requested"));
    expect(statusIn("carte-2")).toBeEmptyDOMElement();
  });

  it("deux cartes envoyées en même temps, un échec apparaît sur la 2e seulement : seule la 2e est effacée", async () => {
    const view = mountTwo();
    await click("Vitrine");
    await click("Comptoir");
    expect(actions.rafraichirCapture).toHaveBeenCalledTimes(2);
    await view.set(null, "echec-comptoir");
    await answer("capture.requested", null);
    await answer("capture.requested", null);
    await waitFor(() => expect(theButton("Vitrine")).toBeEnabled());
    await waitFor(() => expect(theButton("Comptoir")).toBeEnabled());
    expect(statusIn("carte-1")).toHaveTextContent(plain(locale, "capture.requested"));
    expect(statusIn("carte-2")).toBeEmptyDOMElement();
  });
});
