// @vitest-environment jsdom
// QA T75b : créneau de la grille, gestes mélangés (souris, toucher, clavier).
// Un appui commencé puis abandonné (défilement au doigt, bouton de souris relâché
// ailleurs, clic droit) ne doit rien laisser derrière lui.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GridBlock } from "./planning-block";

const block = { hours: "11:00 – 13:00", kind: "campaign", colorIndex: 0, colorClass: "", top: 3, height: 6, laneCount: 2, columnHeight: 48 };
let midi: HTMLElement;
let gouter: HTMLElement;
let ailleurs: HTMLElement;
beforeEach(() => {
  render(
    <>
      <button type="button">Semaine suivante</button>
      <GridBlock {...block} label="Midi, jeudi" name="Midi" lane={0} />
      <GridBlock {...block} label="Goûter, jeudi" name="Goûter" lane={1} />
    </>,
  );
  midi = screen.getByRole("button", { name: "Midi, jeudi" });
  gouter = screen.getByRole("button", { name: "Goûter, jeudi" });
  ailleurs = screen.getByRole("button", { name: "Semaine suivante" });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const open = () => [midi, gouter].map((b) => b.getAttribute("aria-expanded") === "true");
const press = (target: Element) => {
  fireEvent.pointerDown(target);
  fireEvent.click(target);
};
/** Entrée, Espace ou lecteur d'écran : un clic sans appui (aucun `pointerdown`). */
const activate = (target: Element) => fireEvent.click(target, { detail: 0 });
/** Doigt posé sur le créneau puis défilement : le navigateur annule l'appui, pas de clic. */
const scrollFrom = (target: Element) => {
  fireEvent.pointerDown(target, { pointerType: "touch" });
  fireEvent.pointerCancel(target, { pointerType: "touch" });
};

describe("appui commencé sur un créneau ouvert, puis abandonné", () => {
  it("défilement, Échap, puis Entrée : le créneau se rouvre dès la première fois", () => {
    press(midi);
    scrollFrom(midi);
    expect(open()).toEqual([true, false]);
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(open()).toEqual([false, false]);
    activate(midi);
    expect(open()).toEqual([true, false]);
  });

  it("souris relâchée ailleurs, passage à un autre bouton, puis Entrée : il se rouvre aussi", () => {
    press(midi);
    fireEvent.pointerDown(midi, { pointerType: "mouse" });
    fireEvent.pointerUp(ailleurs, { pointerType: "mouse" });
    press(ailleurs);
    expect(open()).toEqual([false, false]);
    activate(midi);
    expect(open()).toEqual([true, false]);
  });
});

it("appui abandonné sur un créneau fermé : il reste fermé, l'appui suivant l'ouvre et le second le referme", () => {
  scrollFrom(midi);
  expect(open()).toEqual([false, false]);
  press(midi);
  expect(open()).toEqual([true, false]);
  scrollFrom(midi);
  press(midi);
  expect(open()).toEqual([false, false]);
});

it("clavier seul : ouvrir, refermer, rouvrir ; un autre créneau ; une autre touche ne referme rien", () => {
  for (const expected of [true, false, true]) {
    activate(midi);
    expect(open()).toEqual([expected, false]);
  }
  fireEvent.keyDown(midi, { key: "ArrowDown" });
  expect(open()).toEqual([true, false]);
  // Tab : la perte du focus referme, puis l'autre s'ouvre.
  fireEvent.blur(midi);
  activate(gouter);
  expect(open()).toEqual([false, true]);
  fireEvent.keyDown(gouter, { key: "Escape" });
  expect(open()).toEqual([false, false]);
});

it("toucher ailleurs marche même si l'élément touché arrête l'événement ; il reçoit bien son propre clic", () => {
  const clicked = vi.fn();
  ailleurs.addEventListener("pointerdown", (e) => e.stopPropagation());
  ailleurs.addEventListener("click", clicked);
  press(midi);
  press(ailleurs);
  expect(open()).toEqual([false, false]);
  expect(clicked).toHaveBeenCalledTimes(1);
});

it("rien n'est écouté sur la page quand aucun créneau n'est ouvert, ni après son départ (changement de semaine)", () => {
  const add = vi.spyOn(document, "addEventListener");
  const remove = vi.spyOn(document, "removeEventListener");
  const ours = (spy: typeof add | typeof remove) => spy.mock.calls.filter(([type]) => type === "pointerdown" || type === "keydown").length;
  press(midi);
  expect([ours(add), ours(remove)]).toEqual([2, 0]);
  cleanup();
  expect([ours(add), ours(remove)]).toEqual([2, 2]);
});
