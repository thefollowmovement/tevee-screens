// @vitest-environment jsdom
// QA T14l — message sous « Rafraîchir la capture » : effacement mémorisé
// jusqu'au prochain clic. Cas limites non couverts par le développeur :
// plusieurs cycles clic → échec → échec retiré → nouvel échec → clic ; échec
// déjà affiché au moment du clic ; effacement avant tout clic ; changement de
// `key` (nouvelle capture) ; message d'erreur de l'action ; réponse lente
// pendant laquelle un échec apparaît ; deux cartes indépendantes.
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { translate, type Locale, type MessageKey } from "@/i18n";
import { CaptureButton } from "./capture-button";
import type { CaptureState } from "./capture-messages";

const actions = vi.hoisted(() => ({ rafraichirCapture: vi.fn(), actualiserEcrans: vi.fn() }));
vi.mock("./actions", () => actions);

/** Messages sans paramètre seulement. */
const plain = translate as (locale: Locale, key: MessageKey) => string;

let locale: Locale = "fr";
/** Réponse de l'action : un nouvel objet à chaque fois, comme une vraie action serveur. */
let answerKey: MessageKey = "capture.requested";

afterEach(cleanup);
beforeEach(() => {
  locale = "fr";
  answerKey = "capture.requested";
  actions.rafraichirCapture.mockReset();
  actions.rafraichirCapture.mockImplementation(
    async (): Promise<CaptureState> => ({
      status: answerKey === "capture.error" || answerKey === "capture.notFound" ? "error" : "requested",
      message: plain(locale, answerKey),
    }),
  );
});

function button(failureId: string | null, key = "sans-capture", screenName = "Vitrine"): ReactElement {
  return (
    <CaptureButton
      key={key}
      screenId={`ecran-${screenName}`}
      screenName={screenName}
      espaceClientId="client-a"
      failureId={failureId}
      locale={locale}
    />
  );
}

const status = () => screen.getByRole("status");
const label = (name = "Vitrine") => translate(locale, "capture.buttonLabel", { name });
const click = (name = "Vitrine") => userEvent.click(screen.getByRole("button", { name: label(name) }));
const shown = async (key: MessageKey = "capture.requested") =>
  expect(await screen.findByText(plain(locale, key))).toBeInTheDocument();

describe.each(["fr", "en"] as const)("QA T14l — effacement mémorisé (%s)", (l) => {
  beforeEach(() => {
    locale = l;
  });

  it("plusieurs cycles clic → échec → échec retiré → nouvel échec → clic", async () => {
    const view = render(button(null));
    for (let cycle = 1; cycle <= 3; cycle++) {
      await click();
      await shown();
      // La page se rafraîchit : capture en cours, pas d'échec affiché.
      view.rerender(button(null));
      expect(status()).toHaveTextContent(plain(locale, "capture.requested"));
      // La demande échoue : message effacé.
      view.rerender(button(`echec-${cycle}-a`));
      expect(status()).toBeEmptyDOMElement();
      // Un collègue redemande : l'échec disparaît ; le message ne revient pas.
      view.rerender(button(null));
      expect(status()).toBeEmptyDOMElement();
      // Sa demande échoue à son tour : toujours rien.
      view.rerender(button(`echec-${cycle}-b`));
      expect(status()).toBeEmptyDOMElement();
      view.rerender(button(`echec-${cycle}-b`));
      expect(status()).toBeEmptyDOMElement();
      // Échec purgé (7 jours) : toujours rien.
      view.rerender(button(null));
      expect(status()).toBeEmptyDOMElement();
    }
    expect(actions.rafraichirCapture).toHaveBeenCalledTimes(3);
  });

  it("échec déjà affiché au moment du clic : le message reste tant que cet échec ou la capture en cours est affiché", async () => {
    const view = render(button("echec-ancien"));
    await click();
    await shown();
    view.rerender(button("echec-ancien"));
    expect(status()).toHaveTextContent(plain(locale, "capture.requested"));
    // La page se rafraîchit : la nouvelle demande est en cours (plus d'échec affiché).
    view.rerender(button(null));
    expect(status()).toHaveTextContent(plain(locale, "capture.requested"));
    // La nouvelle demande échoue : effacé, et ne revient pas.
    view.rerender(button("echec-nouveau"));
    expect(status()).toBeEmptyDOMElement();
    view.rerender(button(null));
    expect(status()).toBeEmptyDOMElement();
  });

  it("échecs qui changent avant tout clic : le premier clic affiche bien son message", async () => {
    const view = render(button(null));
    view.rerender(button("echec-1"));
    view.rerender(button(null));
    view.rerender(button("echec-2"));
    expect(status()).toBeEmptyDOMElement();
    await click();
    await shown();
    view.rerender(button("echec-2"));
    expect(status()).toHaveTextContent(plain(locale, "capture.requested"));
    view.rerender(button("echec-3"));
    expect(status()).toBeEmptyDOMElement();
  });

  it("nouvelle capture affichée (changement de `key`) après effacement : rien ne revient, et le clic suivant s'affiche", async () => {
    const view = render(button(null));
    await click();
    await shown();
    view.rerender(button("echec-1"));
    expect(status()).toBeEmptyDOMElement();
    // Une capture arrive (autre demande) : le bouton repart de zéro.
    view.rerender(button(null, "https://example.com/capture-1.png"));
    expect(status()).toBeEmptyDOMElement();
    view.rerender(button("echec-2", "https://example.com/capture-1.png"));
    expect(status()).toBeEmptyDOMElement();
    await click();
    await shown();
    view.rerender(button(null, "https://example.com/capture-1.png"));
    expect(status()).toHaveTextContent(plain(locale, "capture.requested"));
    // Nouvelle capture affichée : message effacé (T05b), même sans échec.
    view.rerender(button(null, "https://example.com/capture-2.png"));
    expect(status()).toBeEmptyDOMElement();
  });

  it("message d'erreur de l'action : effacé par un nouvel échec, ne revient pas ; un nouveau clic le réaffiche", async () => {
    answerKey = "capture.error";
    const view = render(button(null));
    await click();
    await shown("capture.error");
    view.rerender(button("echec-1"));
    expect(status()).toBeEmptyDOMElement();
    view.rerender(button(null));
    expect(status()).toBeEmptyDOMElement();
    await click();
    await shown("capture.error");
  });

  it("réponse lente : un échec apparaît pendant l'attente (ancien message effacé), la réponse s'affiche puis suit les échecs suivants", async () => {
    const view = render(button(null));
    await click();
    await shown();
    let resolve!: (s: CaptureState) => void;
    actions.rafraichirCapture.mockImplementationOnce(() => new Promise<CaptureState>((r) => (resolve = r)));
    await click();
    // Pendant l'attente, l'ancienne demande échoue : l'ancien message s'efface.
    view.rerender(button("echec-1"));
    expect(status()).toBeEmptyDOMElement();
    view.rerender(button(null));
    expect(status()).toBeEmptyDOMElement();
    await act(async () => resolve({ status: "already", message: plain(locale, "capture.already") }));
    await shown("capture.already");
    view.rerender(button(null));
    expect(status()).toHaveTextContent(plain(locale, "capture.already"));
    view.rerender(button("echec-2"));
    expect(status()).toBeEmptyDOMElement();
    view.rerender(button(null));
    expect(status()).toBeEmptyDOMElement();
  });

  it("deux cartes : l'échec de l'une n'efface pas le message de l'autre", async () => {
    const two = (a: string | null, b: string | null) => (
      <>
        <section aria-label="carte-vitrine">{button(a, "k1", "Vitrine")}</section>
        <section aria-label="carte-salle">{button(b, "k2", "Salle")}</section>
      </>
    );
    const view = render(two(null, null));
    await click("Vitrine");
    await click("Salle");
    const vitrine = () => within(screen.getByRole("region", { name: "carte-vitrine" })).getByRole("status");
    const salle = () => within(screen.getByRole("region", { name: "carte-salle" })).getByRole("status");
    expect(await within(screen.getByRole("region", { name: "carte-salle" })).findByText(plain(locale, "capture.requested"))).toBeInTheDocument();
    expect(vitrine()).toHaveTextContent(plain(locale, "capture.requested"));
    view.rerender(two("echec-vitrine", null));
    expect(vitrine()).toBeEmptyDOMElement();
    expect(salle()).toHaveTextContent(plain(locale, "capture.requested"));
    view.rerender(two(null, null));
    expect(vitrine()).toBeEmptyDOMElement();
    expect(salle()).toHaveTextContent(plain(locale, "capture.requested"));
  });
});
