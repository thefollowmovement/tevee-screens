// @vitest-environment jsdom
// QA T59 : boutons d'une campagne utilisés avant que la page soit prête. La
// page revient avec la réponse (rendu serveur de React), puis devient vivante
// dans le navigateur (hydratation) : un seul message, sous la bonne campagne,
// qui laisse la place à l'action suivante ; le double clic (T57) reste ignoré.
// Actions serveur simulées.
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { hydrateRoot, type ReactFormState, type Root } from "react-dom/client";
import { renderToReadableStream } from "react-dom/server.edge";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CampaignRowActions, RetryDeletion } from "./row-actions";

const calls = vi.hoisted(() => ({ mettreEnPause: vi.fn(), reprendre: vi.fn(), dupliquer: vi.fn(), supprimer: vi.fn() }));
vi.mock("./actions", () => {
  /** Marquée comme une vraie action serveur : utilisable sans JavaScript, et appelable une fois la page prête. */
  const serverAction = (id: keyof typeof calls) => {
    const marks = {
      $$FORM_ACTION: () => ({ name: `$ACTION_${id}`, method: "POST", encType: "multipart/form-data", data: new FormData() }),
      $$IS_SIGNATURE_EQUAL: (reference: string) => reference === id,
    };
    const run = async (previous: unknown, data: FormData) => calls[id](previous, data) as unknown;
    return Object.assign(run, marks, {
      bind: (_self: unknown, ...bound: unknown[]) =>
        Object.assign(async (data: FormData) => (run as (...args: unknown[]) => unknown)(...bound, data), marks),
    });
  };
  return {
    mettreEnPause: serverAction("mettreEnPause"),
    reprendre: serverAction("reprendre"),
    dupliquer: serverAction("dupliquer"),
    supprimer: serverAction("supprimer"),
  };
});

let root: Root | undefined;
beforeEach(() => {
  for (const fn of Object.values(calls)) fn.mockReset();
});
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  cleanup();
  document.body.innerHTML = "";
});

const ok = (message: string) => ({ status: "ok", message });
const no = (message: string) => ({ status: "error", message });
const list = (pausedFirst: boolean) => (
  <ul>
    {[
      { id: "c-1", name: "Promo", paused: pausedFirst },
      { id: "c-2", name: "Brunch", paused: false },
    ].map((c) => (
      <li key={c.id} aria-label={c.name}>
        <CampaignRowActions campaignId={c.id} name={c.name} espaceClientId="espace-a" paused={c.paused} retry={false} />
      </li>
    ))}
  </ul>
);
async function html(element: React.ReactElement, formState?: ReactFormState) {
  const stream = await renderToReadableStream(element, { formState });
  await stream.allReady;
  return new Response(stream).text();
}
/** Page renvoyée après un envoi sans JavaScript, devenue vivante. `errors` : écarts entre serveur et navigateur. */
async function comesBack(before: React.ReactElement, button: string, action: keyof typeof calls, answer: object, after = before) {
  const form = (await html(before)).split("<form").find((part) => part.includes(`aria-label="${button}"`))!;
  const key = /name="\$ACTION_KEY" value="([^"]+)"/.exec(form)![1]!;
  const formState = [answer, key, action, 0] as unknown as ReactFormState;
  const container = document.createElement("div");
  document.body.append(container);
  container.innerHTML = await html(after, formState);
  const beforeLive = messages();
  const errors: unknown[] = [];
  await act(async () => {
    root = hydrateRoot(container, after, { formState, onRecoverableError: (e) => errors.push(e) });
  });
  return { beforeLive, errors };
}
const messages = (scope: HTMLElement = document.body) =>
  ["alert", "status"].flatMap((role) => within(scope).queryAllByRole(role).map((m) => m.textContent));
const row = (name: string) => screen.getByRole("listitem", { name });
const button = (name: string) => screen.getByRole("button", { name });
async function press(target: HTMLElement, detail: number) {
  await act(async () => {
    fireEvent.mouseDown(target, { detail });
    fireEvent.click(target, { detail });
  });
}
function held(mock: ReturnType<typeof vi.fn>) {
  let answer: (value: unknown) => void = () => undefined;
  mock.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
  return (value: unknown) => act(async () => answer(value));
}

describe("QA T59 : page revenue avec la réponse, puis prête", () => {
  it("« Pause » acceptée : message sous cette campagne seulement, gardé quand la page devient prête", async () => {
    const { beforeLive, errors } = await comesBack(list(false), "Pause « Promo »", "mettreEnPause", ok("En pause."), list(true));
    expect(beforeLive).toEqual(["En pause."]);
    expect(errors).toEqual([]);
    expect(messages(row("Promo"))).toEqual(["En pause."]);
    expect(messages(row("Brunch"))).toEqual([]);
    expect(button("Reprendre « Promo »")).toBeEnabled();
  });

  it("l'action suivante efface ce message, et il ne revient ni avec un refus ni en rejouant la première", async () => {
    await comesBack(list(false), "Pause « Promo »", "mettreEnPause", no("Refus d'avant."));
    expect(messages()).toEqual(["Refus d'avant."]);
    const copied = held(calls.dupliquer);
    await press(button("Dupliquer « Promo »"), 1);
    expect(messages()).toEqual([]);
    await copied(no("Copie refusée."));
    expect(messages(row("Promo"))).toEqual(["Copie refusée."]);
    const paused = held(calls.mettreEnPause);
    await press(button("Pause « Promo »"), 1);
    expect(messages()).toEqual([]);
    await paused(ok("En pause."));
    expect(messages(row("Promo"))).toEqual(["En pause."]);
  });

  it("une action sur une AUTRE campagne laisse ce message en place, chacun le sien", async () => {
    await comesBack(list(false), "Pause « Promo »", "mettreEnPause", no("Refus d'avant."));
    const copied = held(calls.dupliquer);
    await press(button("Dupliquer « Brunch »"), 1);
    expect(messages(row("Promo"))).toEqual(["Refus d'avant."]);
    expect(messages(row("Brunch"))).toEqual([]);
    await copied(ok("Copiée."));
    expect(messages(row("Promo"))).toEqual(["Refus d'avant."]);
    expect(messages(row("Brunch"))).toEqual(["Copiée."]);
  });

  it("double clic dès que la page est prête : une seule demande, un seul message", async () => {
    await comesBack(list(false), "Dupliquer « Promo »", "dupliquer", ok("Copiée une fois."));
    const copied = held(calls.dupliquer);
    await press(button("Dupliquer « Promo »"), 1);
    await act(async () => fireEvent.click(button("Dupliquer « Promo »"), { detail: 2 }));
    expect(calls.dupliquer).toHaveBeenCalledTimes(1);
    expect(messages()).toEqual([]);
    await copied(ok("Copiée deux fois."));
    expect(messages()).toEqual(["Copiée deux fois."]);
    await act(async () => fireEvent.click(button("Dupliquer « Promo »"), { detail: 2 }));
    expect(calls.dupliquer).toHaveBeenCalledTimes(1);
  });

  it("« Réessayer » la suppression, refusé avant que la page soit prête : message gardé, puis effacé au nouvel essai", async () => {
    const retry = <RetryDeletion campaignId="c-1" name="Promo" espaceClientId="espace-a" />;
    const label = /aria-label="([^"]+)"/.exec(await html(retry))![1]!;
    const { errors } = await comesBack(retry, label, "supprimer", no("Refus d'avant."));
    expect(errors).toEqual([]);
    expect(messages()).toEqual(["Refus d'avant."]);
    const answer = held(calls.supprimer);
    await press(screen.getByRole("button"), 1);
    expect(messages()).toEqual([]);
    await answer(ok("Suppression demandée."));
    expect(messages()).toEqual(["Suppression demandée."]);
  });
});

it("QA T59 : « Pause » puis « Reprendre » puis « Pause » (la ligne change d'état entre deux) : jamais le message d'un tour précédent", async () => {
  const { rerender } = render(list(false));
  const turn = async (name: string, mock: ReturnType<typeof vi.fn>, answer: object, pausedAfter: boolean, text: string) => {
    const release = held(mock);
    await press(button(`${name} « Promo »`), 1);
    expect(messages()).toEqual([]);
    // La page peut se rafraîchir toute seule pendant l'attente.
    await act(async () => rerender(list(!pausedAfter)));
    expect(messages()).toEqual([]);
    await release(answer);
    await act(async () => rerender(list(pausedAfter)));
    expect(messages(row("Promo"))).toEqual([text]);
  };
  await turn("Pause", calls.mettreEnPause, ok("Pause 1."), true, "Pause 1.");
  await turn("Reprendre", calls.reprendre, ok("Reprise 1."), false, "Reprise 1.");
  await turn("Pause", calls.mettreEnPause, ok("Pause 2."), true, "Pause 2.");
});
