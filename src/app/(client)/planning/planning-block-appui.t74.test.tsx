// @vitest-environment jsdom
// T74 : ouvrir et refermer un créneau de la grille (appui, Échap, passer à autre chose).
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { GridBlock } from "./planning-block";

afterEach(cleanup);

it("un appui ouvre, un second referme ; Échap et la perte du focus aussi", () => {
  render(
    <GridBlock label="Midi, jeudi" name="Midi" hours="11:00 – 13:00" kind="campaign" colorIndex={0} colorClass="" top={3} height={6} lane={1} laneCount={2} columnHeight={48} />,
  );
  const button = screen.getByRole("button", { name: "Midi, jeudi" });
  const open = () => button.getAttribute("aria-expanded") === "true";
  const width = () => screen.getByTestId("bloc-planning").style.width;
  expect([open(), width()]).toEqual([false, "calc(50% - 2px)"]);
  act(() => button.click());
  expect([open(), width()]).toEqual([true, "calc(100% - 2px)"]);
  act(() => button.click());
  expect(open()).toBe(false);
  for (const leave of [() => fireEvent.keyDown(button, { key: "Escape" }), () => fireEvent.blur(button)]) {
    act(() => button.click());
    expect(open()).toBe(true);
    leave();
    expect([open(), width()]).toEqual([false, "calc(50% - 2px)"]);
  }
});

it("T75b, sans jamais compter sur le focus (Safari) : toucher ailleurs ou Échap referme, toucher un autre créneau l'ouvre à la place", () => {
  const block = { hours: "11:00 – 13:00", kind: "campaign", colorIndex: 0, colorClass: "", top: 3, height: 6, laneCount: 2, columnHeight: 48 };
  render(
    <>
      <p>Ailleurs</p>
      <GridBlock {...block} label="Midi, jeudi" name="Midi" lane={0} />
      <GridBlock {...block} label="Goûter, jeudi" name="Goûter" lane={1} />
    </>,
  );
  const [midi, gouter] = ["Midi, jeudi", "Goûter, jeudi"].map((name) => screen.getByRole("button", { name })) as [HTMLElement, HTMLElement];
  const open = () => [midi, gouter].map((b) => b.getAttribute("aria-expanded") === "true");
  // Un appui comme Safari l'envoie : jamais de focus, donc jamais de perte de focus ; `detail` vaut 1 (doigt ou souris).
  const press = (target: Element) => {
    fireEvent.pointerDown(target);
    fireEvent.click(target, { detail: 1 });
  };
  press(midi);
  expect(document.activeElement).toBe(document.body);
  expect(open()).toEqual([true, false]);
  // Dans le créneau ouvert (nom ou heures) : pas « ailleurs », c'est le second appui.
  fireEvent.pointerDown(midi.querySelectorAll("span")[1]!);
  expect(open()).toEqual([true, false]);
  fireEvent.click(midi);
  expect(open()).toEqual([false, false]);
  press(midi);
  press(screen.getByText("Ailleurs"));
  expect(open()).toEqual([false, false]);
  press(midi);
  press(gouter);
  expect(open()).toEqual([false, true]);
  fireEvent.keyDown(document.body, { key: "Escape" });
  expect(open()).toEqual([false, false]);
  // Ouvert au clavier, puis touché : Safari retire d'abord le focus ; le créneau se referme quand même.
  fireEvent.click(midi);
  fireEvent.pointerDown(midi);
  fireEvent.blur(midi);
  fireEvent.click(midi, { detail: 1 }); // un vrai toucher : `detail` vaut 1 (0 : clavier)
  expect(open()).toEqual([false, false]);
  // Appui resté sans clic, puis Tab (perte du focus) : « Entrée » rouvre du premier coup.
  fireEvent.click(midi);
  fireEvent.pointerDown(midi);
  fireEvent.blur(midi);
  fireEvent.click(midi, { detail: 0 });
  expect(open()).toEqual([true, false]);
});
