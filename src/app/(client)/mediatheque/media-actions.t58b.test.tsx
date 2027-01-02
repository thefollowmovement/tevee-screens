// @vitest-environment jsdom
// T58b : le message d'une carte de la médiathèque est toujours celui de la
// DERNIÈRE action de la personne, sur la bonne carte, et annoncé avec le bon
// rôle (refus : `alert`, demande acceptée : `status`). Vraie page et vraies
// cartes ; session, liste des médias et actions serveur simulées.
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { LibraryItem } from "@/server/media/library";
import MediathequePage from "./page";

const actions = vi.hoisted(() => ({ supprimerMedia: vi.fn(), reessayerEnvoi: vi.fn() }));
const library = vi.hoisted(() => ({ items: [] as unknown[] }));
vi.mock("./actions", () => actions);
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => undefined }) }));
vi.mock("@/server/auth/next", () => ({
  requireClientSpace: async () => ({ ctx: {}, client: { id: "espace-a" }, user: { role: "client", locale: "fr" }, actingAs: false }),
}));
vi.mock("@/server/i18n/request", () => ({ getRequestLocale: async () => "fr" }));
vi.mock("@/server/media/library", () => ({
  listLibrary: async () => library.items,
  localizeMediaMessage: (_locale: string, message: string) => message,
}));
vi.mock("@/components/espace-shell", () => ({ EspaceClient: (props: { children: React.ReactNode }) => props.children }));

const REFUSED = { status: "error", message: "Suppression refusée.", places: ["Écran « Vitrine »"] };
const DELETED = { status: "ok", message: "Suppression demandée." };
const SENT = { status: "ok", message: "Nouvel envoi demandé." };
const NOT_SENT = { status: "error", message: "Envoi refusé." };

const visual = (id: string, name: string) =>
  ({
    id,
    name,
    type: "image",
    sizeBytes: 1000,
    durationMs: null,
    createdAt: new Date(),
    preview: "none",
    state: { kind: "upload_failed", message: "Échec de l'envoi.", technical: null },
  }) as unknown as LibraryItem;

beforeAll(() => {
  // jsdom ne connaît pas showModal/close.
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
});
beforeEach(() => {
  library.items = [visual("m-cafe", "Café"), visual("m-the", "Thé")];
  for (const fn of Object.values(actions)) fn.mockReset();
});
afterEach(cleanup);

const card = (name: string) => screen.getByRole("heading", { name }).closest("li")!;
/** Ce qu'annonce la carte : [rôle, texte] de chaque message. */
const messages = (name: string) =>
  ["alert", "status"].flatMap((role) => within(card(name)).queryAllByRole(role).map((m) => [role, m.textContent]));
const click = (name: string, button: RegExp) =>
  act(async () => within(card(name)).getByRole("button", { name: button }).click());
const resend = (name: string) => click(name, /^Réessayer/);
async function remove(name: string) {
  await click(name, /^Supprimer/);
  await click(name, /^Oui, supprimer/);
}

describe("T58b — message de la dernière action", () => {
  it.each([
    ["accepté", SENT, "status"],
    ["refusé", NOT_SENT, "alert"],
  ])("suppression refusée, puis nouvel envoi %s : le message de l'envoi, seul", async (_case, answer, role) => {
    actions.supprimerMedia.mockResolvedValue(REFUSED);
    actions.reessayerEnvoi.mockResolvedValue(answer);
    render(await MediathequePage());
    await remove("Café");
    expect(messages("Café")).toEqual([["alert", "Suppression refusée.Écran « Vitrine »"]]);
    await resend("Café");
    expect(messages("Café")).toEqual([[role, answer.message]]);
  });

  it.each([
    ["acceptée", DELETED, "status", "Suppression demandée."],
    ["refusée", REFUSED, "alert", "Suppression refusée.Écran « Vitrine »"],
  ])("nouvel envoi refusé, puis suppression %s : le message de la suppression, seul", async (_case, answer, role, text) => {
    actions.reessayerEnvoi.mockResolvedValue(NOT_SENT);
    actions.supprimerMedia.mockResolvedValue(answer);
    render(await MediathequePage());
    await resend("Café");
    expect(messages("Café")).toEqual([["alert", "Envoi refusé."]]);
    await remove("Café");
    expect(messages("Café")).toEqual([[role, text]]);
  });

  it("pendant l'envoi d'une nouvelle action : aucun ancien message, même de la même action", async () => {
    actions.supprimerMedia.mockResolvedValueOnce(REFUSED);
    actions.reessayerEnvoi.mockResolvedValueOnce(SENT);
    render(await MediathequePage());
    await remove("Café");
    await resend("Café");
    let answer: (value: unknown) => void = () => undefined;
    actions.supprimerMedia.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    await remove("Café");
    expect(messages("Café")).toEqual([]);
    await act(async () => answer(DELETED));
    expect(messages("Café")).toEqual([["status", "Suppression demandée."]]);
  });

  it("chaque message reste sur son visuel, même quand la liste change", async () => {
    actions.supprimerMedia.mockResolvedValue(REFUSED);
    actions.reessayerEnvoi.mockResolvedValue(SENT);
    const { rerender } = render(await MediathequePage());
    await remove("Thé");
    expect(messages("Café")).toEqual([]);
    await resend("Café");
    expect(messages("Café")).toEqual([["status", "Nouvel envoi demandé."]]);
    expect(messages("Thé")).toEqual([["alert", "Suppression refusée.Écran « Vitrine »"]]);
    expect((actions.supprimerMedia.mock.calls[0]![1] as FormData).get("mediaId")).toBe("m-the");
    expect((actions.reessayerEnvoi.mock.calls[0]![1] as FormData).get("mediaId")).toBe("m-cafe");
    // « Café » disparaît, un visuel arrive en tête : « Thé » garde son message, le nouveau n'en a pas.
    library.items = [visual("m-eau", "Eau"), visual("m-the", "Thé")];
    rerender(await MediathequePage());
    expect(messages("Eau")).toEqual([]);
    expect(messages("Thé")).toEqual([["alert", "Suppression refusée.Écran « Vitrine »"]]);
  });
});
