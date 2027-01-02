// @vitest-environment jsdom
// T14k (reprise T05b) : le message sous « Rafraîchir la capture » (« Capture
// demandée… ») s'efface aussi quand la carte affiche un NOUVEL échec de
// capture, comme il s'efface quand une nouvelle capture s'affiche (`key`).
// L'action serveur est simulée ; la page fournit `failureId`.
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

afterEach(cleanup);
beforeEach(() => {
  actions.rafraichirCapture.mockReset();
});

const answer = (locale: Locale, status: CaptureState["status"] = "requested"): CaptureState => ({
  status,
  message: translate(
    locale,
    status === "requested" ? "capture.requested" : status === "already" ? "capture.already" : "capture.error",
  ),
});

function button(props: { failureId?: string | null; locale?: Locale; captureKey?: string }): ReactElement {
  return (
    <CaptureButton
      key={props.captureKey ?? "sans-capture"}
      screenId="ecran-1"
      screenName="Vitrine"
      espaceClientId="client-a"
      failureId={props.failureId ?? null}
      locale={props.locale ?? "fr"}
    />
  );
}

const status = () => screen.getByRole("status");

async function click(locale: Locale = "fr") {
  await userEvent.click(screen.getByRole("button", { name: translate(locale, "capture.buttonLabel", { name: "Vitrine" }) }));
}

describe.each(["fr", "en"] as const)("message du bouton de capture (%s)", (locale) => {
  it("demande puis échec affiché par la carte : le message « demandée » disparaît", async () => {
    actions.rafraichirCapture.mockResolvedValue(answer(locale));
    const view = render(button({ locale }));
    await click(locale);
    expect(await screen.findByText(translate(locale, "capture.requested"))).toBeInTheDocument();
    // La page se rafraîchit : capture en cours (pas d'échec), le message reste.
    view.rerender(button({ locale, failureId: null }));
    expect(status()).toHaveTextContent(translate(locale, "capture.requested"));
    // La demande échoue : la carte affiche l'échec, le message s'efface.
    view.rerender(button({ locale, failureId: "job-2" }));
    expect(status()).toBeEmptyDOMElement();
    expect(screen.queryByText(translate(locale, "capture.requested"))).not.toBeInTheDocument();
  });

  it("nouvel essai depuis un échec affiché : message visible, puis effacé au nouvel échec ; un nouveau clic le réaffiche", async () => {
    actions.rafraichirCapture.mockResolvedValue(answer(locale));
    const view = render(button({ locale, failureId: "job-1" }));
    await click(locale);
    // L'ancien échec est encore affiché au moment de la réponse : le message est visible.
    expect(await screen.findByText(translate(locale, "capture.requested"))).toBeInTheDocument();
    view.rerender(button({ locale, failureId: null }));
    expect(status()).toHaveTextContent(translate(locale, "capture.requested"));
    view.rerender(button({ locale, failureId: "job-2" }));
    expect(status()).toBeEmptyDOMElement();

    actions.rafraichirCapture.mockResolvedValue(answer(locale, "already"));
    await click(locale);
    expect(await screen.findByText(translate(locale, "capture.already"))).toBeInTheDocument();
    // Même échec toujours affiché : rien à effacer.
    view.rerender(button({ locale, failureId: "job-2" }));
    expect(status()).toHaveTextContent(translate(locale, "capture.already"));
  });

  it("échec très rapide (l'ancien échec est remplacé directement par le nouveau) : message effacé", async () => {
    actions.rafraichirCapture.mockResolvedValue(answer(locale));
    const view = render(button({ locale, failureId: "job-1" }));
    await click(locale);
    expect(await screen.findByText(translate(locale, "capture.requested"))).toBeInTheDocument();
    view.rerender(button({ locale, failureId: "job-2" }));
    expect(status()).toBeEmptyDOMElement();
  });

  it("nouvelle capture affichée (clé du bouton changée) : message effacé (comportement T05b inchangé)", async () => {
    actions.rafraichirCapture.mockResolvedValue(answer(locale));
    const view = render(button({ locale, captureKey: "/ecrans/ecran-1/capture?v=1" }));
    await click(locale);
    expect(await screen.findByText(translate(locale, "capture.requested"))).toBeInTheDocument();
    view.rerender(button({ locale, captureKey: "/ecrans/ecran-1/capture?v=2" }));
    expect(status()).toBeEmptyDOMElement();
  });

  it("message d'erreur de la demande : effacé aussi quand un nouvel échec s'affiche", async () => {
    actions.rafraichirCapture.mockResolvedValue(answer(locale, "error"));
    const view = render(button({ locale }));
    await click(locale);
    expect(await screen.findByText(translate(locale, "capture.error"))).toBeInTheDocument();
    view.rerender(button({ locale, failureId: "job-9" }));
    expect(status()).toBeEmptyDOMElement();
  });
});
