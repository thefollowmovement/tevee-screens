// @vitest-environment jsdom
// QA T57 : la protection contre le double clic ne gêne pas l'usage normal.
// Actions serveur simulées.
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ItemsList, MiniLibrary, type EditorItem } from "./ecrans/[id]/editor";

const editor = vi.hoisted(() => ({
  ajouterMedia: vi.fn(),
  annulerModifications: vi.fn(),
  modifierElement: vi.fn(),
  publierEcran: vi.fn(),
  reordonnerElements: vi.fn(),
  retirerElement: vi.fn(),
}));
vi.mock("./ecrans/[id]/actions", () => editor);

beforeEach(() => {
  for (const fn of Object.values(editor)) fn.mockReset().mockResolvedValue({ status: "ok", message: "Done." });
});
afterEach(cleanup);

async function press(button: HTMLElement, detail: number) {
  await act(async () => {
    if (detail > 0) fireEvent.mouseDown(button, { detail });
    fireEvent.click(button, { detail });
  });
}
const sent = (fn: ReturnType<typeof vi.fn>, field: string) => fn.mock.calls.map((call) => (call[1] as FormData).get(field));
const item = (id: string): EditorItem => ({
  id,
  name: id,
  type: "image",
  thumbnailUrl: null,
  durationSeconds: 10,
  durationLabel: "10 s",
  periodLabel: "Always",
  fromValue: "",
  toValue: "",
  notReadyNote: null,
});

it("« Add » : deux lignes différentes coup sur coup, la première réponse pas encore arrivée — les deux partent", async () => {
  const answers: (() => void)[] = [];
  editor.ajouterMedia.mockImplementation(() => new Promise((resolve) => answers.push(() => resolve({ status: "ok", message: "Done." }))));
  const media = ["A", "B"].map((id) => ({ id, name: id, type: "image" as const, thumbnailUrl: null, ready: true, stateLabel: "Ready" }));
  render(<MiniLibrary screenId="e-1" espaceClientId="espace-a" media={media} locale="en" />);
  await press(screen.getByRole("button", { name: /^Add “A”/ }), 1);
  await press(screen.getByRole("button", { name: /^Add “B”/ }), 1);
  await waitFor(() => expect(sent(editor.ajouterMedia, "mediaId")).toEqual(["A", "B"]));
  await act(async () => answers.forEach((answer) => answer()));
});

it("« Remove » refusé par le serveur : message affiché, le second clic ne redemande rien, un nouveau clic redemande", async () => {
  editor.retirerElement.mockResolvedValue({ status: "error", message: "Try again later." });
  render(<ItemsList screenId="e-1" espaceClientId="espace-a" items={["A", "B"].map(item)} locale="en" />);
  const first = () => screen.getAllByRole("button", { name: /^Remove “/ })[0]!;
  await press(first(), 1);
  expect(await screen.findByText("Try again later.")).toBeVisible();
  // L'élément est revenu, sous le doigt.
  expect(first()).toHaveAccessibleName(/“A”/);
  await press(first(), 2);
  expect(sent(editor.retirerElement, "itemId")).toEqual(["A"]);
  await press(first(), 1);
  expect(sent(editor.retirerElement, "itemId")).toEqual(["A", "A"]);
});

it("après un clic sur « Remove », un double clic ailleurs dans la page et le clavier répété restent entiers", async () => {
  const other = vi.fn();
  render(
    <>
      <ItemsList screenId="e-1" espaceClientId="espace-a" items={["A", "B", "C"].map(item)} locale="en" />
      <button onClick={other}>Next week</button>
    </>,
  );
  await press(screen.getByRole("button", { name: /^Remove “A”/ }), 1);
  // Clavier juste après la souris, sans nouvel appui de souris.
  await press(screen.getByRole("button", { name: /^Remove “B”/ }), 0);
  await press(screen.getByRole("button", { name: /^Remove “C”/ }), 0);
  expect(sent(editor.retirerElement, "itemId")).toEqual(["A", "B", "C"]);
  // Nouvelle série sur un bouton qui ne se protège pas : ses deux clics comptent.
  await press(screen.getByRole("button", { name: "Next week" }), 1);
  await press(screen.getByRole("button", { name: "Next week" }), 2);
  expect(other).toHaveBeenCalledTimes(2);
});
