// @vitest-environment jsdom
// T78 : pendant l'envoi d'une confirmation du commerçant, un lecteur d'écran
// entend que c'est en cours ; le résultat n'est annoncé qu'une fois, par la
// page. Le libellé du bouton ne change pas (T55). Actions serveur simulées.
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CampaignRowActions } from "./campagnes/row-actions";
import { ExpressRowActions } from "./diffusion-express/row-actions";
import { MediaActions } from "./mediatheque/media-actions";

const action = vi.hoisted(() => vi.fn());
vi.mock("./campagnes/actions", () => ({
  enregistrerCampagne: vi.fn(),
  mettreEnPause: vi.fn(),
  reprendre: vi.fn(),
  dupliquer: vi.fn(),
  supprimer: action,
}));
vi.mock("./diffusion-express/actions", () => ({ lancerDiffusion: vi.fn(), annulerDiffusion: action }));
vi.mock("./mediatheque/actions", () => ({ supprimerMedia: action, reessayerEnvoi: vi.fn() }));

let answer: (result: unknown) => void;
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
  action.mockReset();
  action.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
});
afterEach(cleanup);

const element = (what: string, locale: "fr" | "en") =>
  what === "campagne" ? (
    <CampaignRowActions campaignId="x" name="Promo" espaceClientId="a" paused={false} retry={false} locale={locale} />
  ) : what === "diffusion express" ? (
    <ExpressRowActions broadcastId="x" mediaName="Promo" espaceClientId="a" stopping={false} locale={locale} />
  ) : (
    <MediaActions mediaId="x" name="Promo" clientId="a" canDelete retryUpload={null} retryDelete={false} locale={locale} />
  );

/** Tout ce qu'un lecteur d'écran annonce tout seul à cet instant. */
const announced = () =>
  [...document.querySelectorAll("[aria-live], [role=status], [role=alert]")].map((zone) => zone.textContent).filter(Boolean);

describe.each(["campagne", "diffusion express", "visuel"])("T78 — annonce de l'envoi : %s", (what) => {
  it.each([
    ["fr", /^(Supprimer|Arrêter)/, /^Oui/, "Envoi de la demande…", { status: "ok", message: "C'est demandé." }],
    ["fr", /^(Supprimer|Arrêter)/, /^Oui/, "Envoi de la demande…", { status: "error", message: "Refusé." }],
    ["en", /^(Delete|Stop)/, /^Yes/, "Sending request…", { status: "ok", message: "Requested." }],
  ] as const)("%s : annoncé pendant l'envoi, puis le résultat seul, une fois", async (locale, open, yes, sending, result) => {
    const user = userEvent.setup();
    render(element(what, locale));
    await user.click(screen.getByRole("button", { name: open }));
    const dialog = screen.getByRole("dialog");
    // La zone existe avant l'envoi : c'est son changement de texte qui est lu.
    expect(dialog.querySelector("[aria-live=polite]")).toBeEmptyDOMElement();
    expect(announced()).toEqual([]);
    const confirm = screen.getByRole("button", { name: yes });
    const label = confirm.textContent;
    await user.click(confirm);
    await waitFor(() => expect(announced()).toEqual([sending]));
    expect(dialog.querySelector("[aria-live=polite]")).toHaveTextContent(sending);
    expect(confirm).toHaveTextContent(label!);
    await act(async () => answer(result));
    expect(announced()).toEqual([result.message]);
    expect(dialog).not.toHaveAttribute("open");
  });
});
