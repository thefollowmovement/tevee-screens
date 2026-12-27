// @vitest-environment jsdom
// T08d : zone de dépôt de « Modifier un écran » dans un navigateur simulé.
// L'envoi (`uploadFile`, même route que la médiathèque) et l'action serveur
// sont simulés : on vérifie les états affichés et ce qui leur est envoyé.
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fr } from "@/i18n/fr";
import { FORMAT_NOT_SUPPORTED } from "@/server/media/formats";
import { DepotFichier } from "./depot-fichier";
import { ADDED, DROP_WAITING } from "./editor-state";

const actions = vi.hoisted(() => ({ ajouterMediaDepose: vi.fn() }));
vi.mock("./actions", () => actions);
const upload = vi.hoisted(() => ({ uploadFile: vi.fn() }));
vi.mock("../../mediatheque/import-zone", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../mediatheque/import-zone")>()),
  uploadFile: upload.uploadFile,
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => undefined }) }));

const png = (name = "Affiche.png") => new File([new Uint8Array([1, 2, 3])], name, { type: "image/png" });

beforeEach(() => {
  actions.ajouterMediaDepose.mockReset();
  upload.uploadFile.mockReset();
});
afterEach(cleanup);

function setup() {
  render(<DepotFichier screenId="ecran-1" espaceClientId="espace-a" pollMs={1} />);
  return screen.getByLabelText("Choisir un fichier");
}

describe("dépôt d'un fichier sur la page d'un écran", () => {
  it("vrai champ fichier accessible par son libellé « Choisir un fichier »", () => {
    const input = setup();
    expect(input).toHaveAttribute("type", "file");
    expect(screen.getByText("Choisir un fichier").tagName).toBe("LABEL");
  });

  it("envoi, préparation, puis « Prêt » : l'action reçoit l'écran, le média et l'espace", async () => {
    let finishUpload: (v: unknown) => void = () => undefined;
    upload.uploadFile.mockImplementation((_file: File, _space: string, onProgress: (p: number) => void) => {
      onProgress(40);
      return new Promise((resolve) => {
        finishUpload = resolve;
      });
    });
    actions.ajouterMediaDepose
      .mockResolvedValueOnce({ status: "idle", message: DROP_WAITING, waiting: true })
      .mockResolvedValueOnce({ status: "ok", message: ADDED("Affiche.png") });
    const input = setup();
    await userEvent.upload(input, png());
    expect(await screen.findByText("Envoi en cours… 40 %")).toBeInTheDocument();
    expect(upload.uploadFile.mock.calls[0]![1]).toBe("espace-a");
    finishUpload({ ok: true, mediaId: "media-1", name: "Affiche.png" });
    expect(await screen.findByText("Prêt")).toBeInTheDocument();
    expect(screen.getByText(ADDED("Affiche.png"))).toBeInTheDocument();
    expect(actions.ajouterMediaDepose).toHaveBeenCalledTimes(2);
    const fd = actions.ajouterMediaDepose.mock.calls[0]![1] as FormData;
    expect(Object.fromEntries(fd)).toEqual({ screenId: "ecran-1", mediaId: "media-1", espaceClientId: "espace-a" });
  });

  it("fichier refusé avant envoi : message clair, rien envoyé ni ajouté", async () => {
    const input = setup();
    fireEvent.change(input, { target: { files: [new File(["%PDF"], "devis.pdf", { type: "application/pdf" })] } });
    expect((await screen.findByRole("alert")).textContent).toContain(FORMAT_NOT_SUPPORTED);
    expect(screen.getByText("Non ajouté")).toBeInTheDocument();
    expect(upload.uploadFile).not.toHaveBeenCalled();
    expect(actions.ajouterMediaDepose).not.toHaveBeenCalled();
  });

  it("refus du serveur ou échec de la préparation : message affiché tel quel, sans jargon", async () => {
    // Refus renvoyé par la route d'envoi (`mediaError.tooLargeAny`, texte du dictionnaire) :
    // le composant l'affiche tel quel, insécable comprise.
    const tooLarge = fr["mediaError.tooLargeAny"];
    expect(tooLarge).toContain("\u00a0: ");
    upload.uploadFile.mockResolvedValueOnce({ ok: false, error: tooLarge });
    const input = setup();
    await userEvent.upload(input, png("Grosse.png"));
    expect((await screen.findByRole("alert")).textContent).toBe(tooLarge);
    expect(actions.ajouterMediaDepose).not.toHaveBeenCalled();

    cleanup();
    upload.uploadFile.mockResolvedValueOnce({ ok: true, mediaId: "media-2", name: "Promo.png" });
    actions.ajouterMediaDepose.mockResolvedValueOnce({ status: "error", message: "L'envoi vers vos écrans a échoué. Réessayez." });
    const again = setup();
    await userEvent.upload(again, png("Promo.png"));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("L'envoi vers vos écrans a échoué. Réessayez."));
  });

  it("glisser-déposer : le fichier déposé suit le même parcours", async () => {
    upload.uploadFile.mockResolvedValueOnce({ ok: true, mediaId: "media-3", name: "Glissé.png" });
    actions.ajouterMediaDepose.mockResolvedValueOnce({ status: "ok", message: ADDED("Glissé.png") });
    setup();
    fireEvent.drop(screen.getByTestId("zone-depot-ecran"), { dataTransfer: { files: [png("Glissé.png")] } });
    expect(await screen.findByText("Prêt")).toBeInTheDocument();
    expect(upload.uploadFile).toHaveBeenCalledTimes(1);
  });
});
