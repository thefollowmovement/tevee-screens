// @vitest-environment jsdom
// T14l (reprise T14k) : une fois le message du bouton de capture effacé par un
// échec affiché sur la carte, il ne revient pas sans nouveau clic, même si
// l'échec cesse d'être affiché. Un nouveau clic le réaffiche.
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { translate, type Locale } from "@/i18n";
import { CaptureButton } from "./capture-button";
import type { CaptureState } from "./capture-messages";

const actions = vi.hoisted(() => ({ rafraichirCapture: vi.fn(), actualiserEcrans: vi.fn() }));
vi.mock("./actions", () => actions);

let locale: Locale = "fr";

afterEach(cleanup);
beforeEach(() => {
  actions.rafraichirCapture.mockReset();
  // Comme une vraie action serveur : un nouvel objet à chaque réponse.
  actions.rafraichirCapture.mockImplementation(
    async (): Promise<CaptureState> => ({ status: "requested", message: translate(locale, "capture.requested") }),
  );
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

describe.each(["fr", "en"] as const)("T14l — effacement mémorisé jusqu'au prochain clic (%s)", (l) => {
  beforeEach(() => {
    locale = l;
  });

  it("effacé par un échec, l'échec disparaît puis revient : le message reste effacé", async () => {
    const view = render(button(null));
    await click();
    expect(await screen.findByText(translate(locale, "capture.requested"))).toBeInTheDocument();
    view.rerender(button("job-2"));
    expect(status()).toBeEmptyDOMElement();
    // Quelqu'un d'autre redemande une capture : la carte n'affiche plus d'échec.
    view.rerender(button(null));
    expect(status()).toBeEmptyDOMElement();
    // L'échec est purgé puis un autre échec apparaît : toujours rien.
    view.rerender(button("job-3"));
    expect(status()).toBeEmptyDOMElement();
    view.rerender(button(null));
    expect(status()).toBeEmptyDOMElement();
  });

  it("un nouveau clic après l'effacement réaffiche le message, qui suit de nouveau les échecs", async () => {
    const view = render(button(null));
    await click();
    expect(await screen.findByText(translate(locale, "capture.requested"))).toBeInTheDocument();
    view.rerender(button("job-2"));
    view.rerender(button(null));
    expect(status()).toBeEmptyDOMElement();

    await click();
    expect(await screen.findByText(translate(locale, "capture.requested"))).toBeInTheDocument();
    view.rerender(button(null));
    expect(status()).toHaveTextContent(translate(locale, "capture.requested"));
    view.rerender(button("job-4"));
    expect(status()).toBeEmptyDOMElement();
    view.rerender(button(null));
    expect(status()).toBeEmptyDOMElement();
  });
});
