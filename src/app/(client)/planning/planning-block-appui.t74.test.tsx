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
