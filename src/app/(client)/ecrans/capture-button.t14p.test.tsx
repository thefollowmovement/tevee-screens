// @vitest-environment jsdom
// T14p (reprise T14l/T14n) : un échec qui apparaît PENDANT l'envoi d'une
// demande de capture ne devient plus la référence : « Capture demandée » n'est
// jamais affiché à côté de cet échec. Règle : réponse « demandée » + échec
// affiché à son arrivée différent de celui du clic → message effacé jusqu'au
// prochain clic.
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { translate, type Locale, type MessageKey } from "@/i18n";
import { CaptureButton } from "./capture-button";
import type { CaptureState } from "./capture-messages";

const actions = vi.hoisted(() => ({ rafraichirCapture: vi.fn(), actualiserEcrans: vi.fn() }));
vi.mock("./actions", () => actions);

const plain = translate as (locale: Locale, key: MessageKey) => string;

let locale: Locale = "fr";
/** Réponse lente : résolue à la main par le test. */
let resolve!: (s: CaptureState) => void;

afterEach(cleanup);
beforeEach(() => {
  actions.rafraichirCapture.mockReset();
  actions.rafraichirCapture.mockImplementation(() => new Promise<CaptureState>((r) => (resolve = r)));
});

function button(failureId: string | null): ReactElement {
  return (
    <CaptureButton
      key="sans-capture"
      screenId="ecran-1"
      screenName="Vitrine"
      espaceClientId="client-a"
      failureId={failureId}
      locale={locale}
    />
  );
}

const status = () => screen.getByRole("status");
const click = () =>
  userEvent.click(screen.getByRole("button", { name: translate(locale, "capture.buttonLabel", { name: "Vitrine" }) }));
const answer = (key: MessageKey, s: CaptureState["status"] = "requested") =>
  act(async () => resolve({ status: s, message: plain(locale, key) }));

describe.each(["fr", "en"] as const)("T14p — échec apparu pendant l'envoi (%s)", (l) => {
  beforeEach(() => {
    locale = l;
  });

  it("aucun échec au clic, un échec apparaît pendant l'envoi : « Capture demandée » n'est pas affiché à côté", async () => {
    const view = render(button(null));
    await click();
    expect(actions.rafraichirCapture).toHaveBeenCalledTimes(1);
    // Une demande précédente échoue pendant l'envoi : la carte affiche son échec.
    view.rerender(button("echec-precedent"));
    await answer("capture.requested");
    expect(status()).toBeEmptyDOMElement();
    expect(screen.queryByText(plain(locale, "capture.requested"))).not.toBeInTheDocument();
    view.rerender(button("echec-precedent"));
    expect(status()).toBeEmptyDOMElement();
    // Effacement mémorisé jusqu'au prochain clic (comme en T14l) : la page se
    // rafraîchit (demande en cours, plus d'échec), le message ne revient pas.
    view.rerender(button(null));
    expect(status()).toBeEmptyDOMElement();
  });

  it("échec A au clic, remplacé par un échec B pendant l'envoi : message effacé", async () => {
    const view = render(button("echec-a"));
    await click();
    view.rerender(button("echec-b"));
    await answer("capture.requestedOffline");
    expect(status()).toBeEmptyDOMElement();
  });

  it("un nouveau clic après cet effacement réaffiche le message, qui suit de nouveau les échecs", async () => {
    const view = render(button(null));
    await click();
    view.rerender(button("echec-precedent"));
    await answer("capture.requested");
    expect(status()).toBeEmptyDOMElement();

    // Nouveau clic avec ce même échec affiché : il est connu au moment du clic.
    await click();
    await answer("capture.requested");
    expect(status()).toHaveTextContent(plain(locale, "capture.requested"));
    view.rerender(button(null));
    expect(status()).toHaveTextContent(plain(locale, "capture.requested"));
    view.rerender(button("echec-nouveau"));
    expect(status()).toBeEmptyDOMElement();
  });

  it("échec apparu puis disparu pendant l'envoi : aucun échec affiché à l'arrivée, le message s'affiche", async () => {
    const view = render(button(null));
    await click();
    view.rerender(button("echec-precedent"));
    view.rerender(button(null));
    await answer("capture.requested");
    expect(status()).toHaveTextContent(plain(locale, "capture.requested"));
  });

  it("erreur de l'action pendant qu'un échec apparaît : l'erreur reste montrée", async () => {
    const view = render(button(null));
    await click();
    view.rerender(button("echec-precedent"));
    await answer("capture.error", "error");
    expect(status()).toHaveTextContent(plain(locale, "capture.error"));
  });
});
