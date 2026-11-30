// @vitest-environment jsdom
// QA T14k — message sous « Rafraîchir la capture » effacé quand la carte
// affiche un nouvel échec. Cas limites non couverts par le développeur :
// réponse arrivée pendant qu'un échec change, nouveau clic après effacement
// (en anglais), message d'erreur de l'action, échec qui disparaît ensuite,
// textes visibles sans jargon (français et anglais).
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LOCALES, translate, type Locale, type MessageKey } from "@/i18n";
import {
  CAPTURE_FAILED_GENERIC,
  CAPTURE_GAVE_UP_OFFLINE,
  CAPTURE_TIMEOUT,
  CAPTURE_TOO_OLD,
  CAPTURE_TOO_OLD_REPLACED,
  clientCaptureFailure,
} from "@/server/screens/capture-errors";
import { CaptureButton } from "./capture-button";
import type { CaptureState } from "./capture-messages";

const actions = vi.hoisted(() => ({ rafraichirCapture: vi.fn(), actualiserEcrans: vi.fn() }));
vi.mock("./actions", () => actions);

afterEach(cleanup);
beforeEach(() => {
  actions.rafraichirCapture.mockReset();
});

/** Messages sans paramètre seulement. */
const plain = translate as (locale: Locale, key: MessageKey) => string;

const msg = (locale: Locale, key: MessageKey): CaptureState => ({
  status: key === "capture.error" || key === "capture.notFound" ? "error" : key.startsWith("capture.already") ? "already" : "requested",
  message: plain(locale, key),
});

function button(props: { failureId?: string | null; locale: Locale }): ReactElement {
  return (
    <CaptureButton
      key="sans-capture"
      screenId="ecran-1"
      screenName="Vitrine"
      espaceClientId="client-a"
      failureId={props.failureId ?? null}
      locale={props.locale}
    />
  );
}

const status = () => screen.getByRole("status");
const click = (locale: Locale) =>
  userEvent.click(screen.getByRole("button", { name: translate(locale, "capture.buttonLabel", { name: "Vitrine" }) }));

describe("QA T14k — bouton de capture, en anglais", () => {
  it("demande → échec : effacé ; nouveau clic (même réponse) : réaffiché ; nouvel échec : effacé de nouveau", async () => {
    // Chaque réponse d'une action serveur est un nouvel objet (désérialisé).
    actions.rafraichirCapture.mockImplementation(async () => msg("en", "capture.requested"));
    const view = render(button({ locale: "en" }));
    await click("en");
    expect(await screen.findByText(translate("en", "capture.requested"))).toBeInTheDocument();
    view.rerender(button({ locale: "en", failureId: "job-2" }));
    expect(status()).toBeEmptyDOMElement();

    await click("en");
    expect(await screen.findByText(translate("en", "capture.requested"))).toBeInTheDocument();
    // L'échec affiché est toujours job-2 (la page ne s'est pas encore rafraîchie) : le message reste.
    view.rerender(button({ locale: "en", failureId: "job-2" }));
    expect(status()).toHaveTextContent(translate("en", "capture.requested"));
    view.rerender(button({ locale: "en", failureId: null }));
    expect(status()).toHaveTextContent(translate("en", "capture.requested"));
    view.rerender(button({ locale: "en", failureId: "job-3" }));
    expect(status()).toBeEmptyDOMElement();
    expect(screen.queryByText(/requested/i)).not.toBeInTheDocument();
  });

  it("l'échec change PENDANT la demande (réponse lente) : la réponse arrivée après reste visible", async () => {
    let resolve!: (s: CaptureState) => void;
    actions.rafraichirCapture.mockImplementation(() => new Promise<CaptureState>((r) => (resolve = r)));
    const view = render(button({ locale: "en", failureId: "job-1" }));
    await click("en");
    view.rerender(button({ locale: "en", failureId: "job-2" }));
    await act(async () => resolve(msg("en", "capture.already")));
    expect(await screen.findByText(translate("en", "capture.already"))).toBeInTheDocument();
    view.rerender(button({ locale: "en", failureId: "job-2" }));
    expect(status()).toHaveTextContent(translate("en", "capture.already"));
  });

  it("erreur de l'action (écran introuvable) alors qu'un échec est déjà affiché : l'erreur est bien montrée", async () => {
    actions.rafraichirCapture.mockImplementation(async () => msg("en", "capture.notFound"));
    render(button({ locale: "en", failureId: "job-7" }));
    await click("en");
    expect(await screen.findByText(translate("en", "capture.notFound"))).toBeInTheDocument();
  });

  it("sans `failureId` (prop absente) : comportement d'avant, le message reste", async () => {
    actions.rafraichirCapture.mockImplementation(async () => msg("en", "capture.requested"));
    const view = render(
      <CaptureButton key="k" screenId="ecran-1" screenName="Vitrine" espaceClientId="client-a" locale="en" />,
    );
    await click("en");
    expect(await screen.findByText(translate("en", "capture.requested"))).toBeInTheDocument();
    view.rerender(<CaptureButton key="k" screenId="ecran-1" screenName="Vitrine" espaceClientId="client-a" locale="en" />);
    expect(status()).toHaveTextContent(translate("en", "capture.requested"));
  });

  // DÉFAUT (non bloquant) : une fois effacé par un échec, le vieux message
  // « Snapshot requested — it will appear within a minute. » REVIENT tout seul
  // si l'échec cesse d'être affiché sans nouveau clic (ex. un collègue, un autre
  // onglet ou l'admin dans l'espace redemande une capture → la carte passe « en
  // cours », `failureId` redevient null ; ou l'échec est purgé après 7 jours).
  // Cause : `capture-button.tsx` ne cache le message que tant que
  // `failureId !== null && failureId !== failureAtAnswer` ; l'effacement n'est
  // pas mémorisé. Impact faible (une capture est alors bien en cours), mais le
  // message affiché parle d'une demande qui a échoué.
  it.fails("échec affiché puis retiré sans nouveau clic : le vieux message ne revient pas", async () => {
    actions.rafraichirCapture.mockImplementation(async () => msg("en", "capture.requested"));
    const view = render(button({ locale: "en" }));
    await click("en");
    expect(await screen.findByText(translate("en", "capture.requested"))).toBeInTheDocument();
    view.rerender(button({ locale: "en", failureId: "job-2" }));
    expect(status()).toBeEmptyDOMElement();
    view.rerender(button({ locale: "en", failureId: null }));
    expect(status()).toBeEmptyDOMElement();
  });
});

describe("QA T14k — textes vus par le commerçant : ni jargon Xibo, ni code HTTP", () => {
  const JARGON = /xibo|http|\bapi\b|\b[1-5]\d\d\b|display|token|worker|job|cms/i;
  const KEYS: MessageKey[] = [
    "capture.requested",
    "capture.requestedOffline",
    "capture.already",
    "capture.alreadyOffline",
    "capture.notFound",
    "capture.error",
    "capture.failed.offline",
    "capture.failed.tooOld",
    "capture.failed.timeout",
    "capture.failed.generic",
  ];
  it.each(LOCALES)("messages du bouton et notes d'échec (%s)", (locale) => {
    for (const key of KEYS) expect(plain(locale, key), key).not.toMatch(JARGON);
    const raw = [
      CAPTURE_TOO_OLD_REPLACED,
      CAPTURE_TOO_OLD,
      CAPTURE_TIMEOUT,
      CAPTURE_GAVE_UP_OFFLINE,
      CAPTURE_FAILED_GENERIC,
      "Xibo est en erreur (code 500) pour GET /display/screenshot/{displayId}, après 3 essai(s). Détail de Xibo trop long : non lu.",
      "Élément introuvable dans Xibo (GET /display/screenshot/{displayId}). Détail de Xibo trop long : non lu.",
      null,
    ];
    for (const error of raw) {
      const note = clientCaptureFailure(error, locale);
      expect(note, String(error)).not.toMatch(JARGON);
      expect(note.length).toBeGreaterThan(0);
    }
    // La vieille demande remplacée par un clic : même texte que celle abandonnée par l'entretien.
    expect(clientCaptureFailure(CAPTURE_TOO_OLD_REPLACED, locale)).toBe(translate(locale, "capture.failed.tooOld"));
  });
});
