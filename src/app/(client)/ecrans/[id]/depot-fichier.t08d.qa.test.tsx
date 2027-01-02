// @vitest-environment jsdom
// T08d QA : cas limites de la zone de dépôt (navigateur simulé). Envoi et
// action serveur simulés.
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

const png = (name: string) => new File([new Uint8Array([1, 2, 3])], name, { type: "image/png" });

beforeEach(() => {
  actions.ajouterMediaDepose.mockReset();
  upload.uploadFile.mockReset();
});
afterEach(cleanup);

function setup(pollMs = 1) {
  const view = render(<DepotFichier screenId="ecran-1" espaceClientId="espace-a" pollMs={pollMs} />);
  return { input: screen.getByLabelText("Choisir un fichier"), view };
}

describe("T08d QA : zone de dépôt, cas limites", () => {
  it("l'action serveur plante : message clair sans jargon, pas de boucle infinie", async () => {
    upload.uploadFile.mockResolvedValue({ ok: true, mediaId: "m1", name: "A.png" });
    actions.ajouterMediaDepose.mockRejectedValue(new Error("fetch failed 500"));
    const { input } = setup();
    await userEvent.upload(input, png("A.png"));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).not.toMatch(/fetch|500|xibo|http/i);
    await new Promise((r) => setTimeout(r, 30));
    expect(actions.ajouterMediaDepose).toHaveBeenCalledTimes(1);
  });

  it("plusieurs fichiers : un seul envoi à la fois, dans l'ordre ; un refus n'empêche pas les suivants", async () => {
    const order: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    upload.uploadFile.mockImplementation(async (file: File) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      order.push(file.name);
      await new Promise((r) => setTimeout(r, 5));
      inFlight -= 1;
      return file.name === "B.png" ? { ok: false, error: "Fichier trop lourd." } : { ok: true, mediaId: `id-${file.name}`, name: file.name };
    });
    actions.ajouterMediaDepose.mockImplementation(async (_p: unknown, fd: FormData) => ({ status: "ok", message: ADDED(String(fd.get("mediaId"))) }));
    const { input } = setup();
    await userEvent.upload(input, [png("A.png"), png("B.png"), png("C.png")]);
    await waitFor(() => expect(screen.getAllByText("Prêt")).toHaveLength(2));
    expect(order).toEqual(["A.png", "B.png", "C.png"]);
    expect(maxInFlight).toBe(1);
    expect(screen.getByRole("alert")).toHaveTextContent("Fichier trop lourd.");
    const added = actions.ajouterMediaDepose.mock.calls.map((c) => (c[1] as FormData).get("mediaId"));
    expect(added.sort()).toEqual(["id-A.png", "id-C.png"]);
  });

  it("page quittée pendant la préparation : on arrête d'interroger le serveur", async () => {
    upload.uploadFile.mockResolvedValue({ ok: true, mediaId: "m3", name: "Long.png" });
    actions.ajouterMediaDepose.mockResolvedValue({ status: "idle", message: DROP_WAITING, waiting: true });
    const { input, view } = setup(5);
    await userEvent.upload(input, png("Long.png"));
    await waitFor(() => expect(actions.ajouterMediaDepose).toHaveBeenCalled());
    view.unmount();
    await new Promise((r) => setTimeout(r, 20));
    const calls = actions.ajouterMediaDepose.mock.calls.length;
    await new Promise((r) => setTimeout(r, 40));
    expect(actions.ajouterMediaDepose.mock.calls.length).toBe(calls);
  });

  it("une fois « Prêt », l'action n'est plus appelée pour ce fichier", async () => {
    upload.uploadFile.mockResolvedValue({ ok: true, mediaId: "m4", name: "Une.png" });
    actions.ajouterMediaDepose
      .mockResolvedValueOnce({ status: "idle", message: DROP_WAITING, waiting: true })
      .mockResolvedValue({ status: "ok", message: ADDED("Une.png") });
    const { input } = setup();
    await userEvent.upload(input, png("Une.png"));
    await screen.findByText("Prêt");
    await new Promise((r) => setTimeout(r, 30));
    expect(actions.ajouterMediaDepose).toHaveBeenCalledTimes(2);
  });

  it("le libellé « Choisir un fichier » fait au moins 44 px (classe min-h-11) et le champ est atteignable au clavier", async () => {
    const { input } = setup();
    const label = screen.getByText("Choisir un fichier");
    expect(label.className).toMatch(/min-h-1[1-9]|min-h-\[4[4-9]px\]/);
    await userEvent.tab();
    expect(input).toHaveFocus();
  });
});
