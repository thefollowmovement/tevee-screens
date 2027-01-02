// @vitest-environment jsdom
// Tests QA (T08c) : « Modifier la durée et la période » dans un navigateur
// simulé — valeurs bizarres de durée, saisie refusée (par le formulaire ou par
// le serveur) gardée après déplacement / fin de publication / modification
// d'un AUTRE élément, rafraîchissement automatique ralenti puis arrêté.
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AutoRefresh } from "../auto-refresh";
import { ItemsList, PublishBar, PUBLISHING_DISCARD_WARNING, type EditorItem } from "./editor";
import { DURATION_INVALID, type EditorActionState } from "./editor-state";

const actions = vi.hoisted(() => ({
  ajouterMedia: vi.fn(),
  modifierElement: vi.fn(),
  retirerElement: vi.fn(),
  reordonnerElements: vi.fn(),
  annulerModifications: vi.fn(),
  publierEcran: vi.fn(),
}));
vi.mock("./actions", () => actions);
const refresh = vi.hoisted(() => ({ actualiserEcrans: vi.fn() }));
vi.mock("../actions", () => refresh);

const SPACE = "espace-a";
const SCREEN = "ecran-1";
const DUREE = "Durée d'affichage (en secondes)";

function item(id: string, name: string, extra: Partial<EditorItem> = {}): EditorItem {
  return {
    id,
    name,
    type: "image",
    thumbnailUrl: null,
    durationSeconds: 8,
    durationLabel: "8 s",
    periodLabel: "Tout le temps",
    fromValue: "",
    toValue: "",
    notReadyNote: null,
    revision: "2026-11-24T10:00:00.000Z",
    ...extra,
  };
}

const ok = (message: string): EditorActionState => ({ status: "ok", message });
const row = (name: string) => screen.getAllByTestId("element-ecran").find((r) => r.textContent?.includes(name))!;

beforeEach(() => {
  for (const fn of Object.values(actions)) fn.mockReset();
  refresh.actualiserEcrans.mockReset();
  refresh.actualiserEcrans.mockResolvedValue(undefined);
  actions.reordonnerElements.mockResolvedValue(ok("Ordre enregistré."));
  actions.modifierElement.mockResolvedValue(ok("Enregistré."));
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("QA T08c : valeurs bizarres de durée", () => {
  // Valeurs qu'un champ « nombre » de navigateur laisse passer (nombres
  // décimaux valides au sens HTML) mais qui ne sont pas des secondes entières.
  it.each(["1e3", "1E3", "1.0", "1e+2", "60.00"])(
    "« %s » refusé par le formulaire, sans appel au serveur, saisie gardée",
    async (value) => {
      const user = userEvent.setup();
      render(<ItemsList screenId={SCREEN} espaceClientId={SPACE} items={[item("i-a", "Menu du midi")]} />);
      fireEvent.change(screen.getByLabelText(DUREE), { target: { value } });
      expect((screen.getByLabelText(DUREE) as HTMLInputElement).value).toBe(value);
      await user.click(screen.getByRole("button", { name: "Enregistrer" }));
      expect(await screen.findByText(DURATION_INVALID)).toBeInTheDocument();
      expect(actions.modifierElement).not.toHaveBeenCalled();
      expect((screen.getByLabelText(DUREE) as HTMLInputElement).value).toBe(value);
    },
  );

  // Hors min=1 / max=86400 / step=1 : le navigateur bloque lui-même l'envoi
  // (message natif), le serveur n'est jamais appelé.
  it.each(["1.5", "-1", "-0", ".5", "2e-1", "0", "86401", "1e9"])(
    "« %s » bloqué avant le serveur (contrôle natif du champ)",
    async (value) => {
      const user = userEvent.setup();
      render(<ItemsList screenId={SCREEN} espaceClientId={SPACE} items={[item("i-a", "Menu du midi")]} />);
      fireEvent.change(screen.getByLabelText(DUREE), { target: { value } });
      await user.click(screen.getByRole("button", { name: "Enregistrer" }));
      await new Promise((r) => setTimeout(r, 50));
      expect(actions.modifierElement).not.toHaveBeenCalled();
      expect(screen.queryByText("Enregistré.")).toBeNull();
    },
  );

  it.each([
    ["12", "12"],
    ["", ""],
    ["007", "007"],
    ["86400", "86400"],
  ])("« %s » transmis au serveur (qui tranche)", async (value, sent) => {
    const user = userEvent.setup();
    render(<ItemsList screenId={SCREEN} espaceClientId={SPACE} items={[item("i-a", "Menu du midi")]} />);
    fireEvent.change(screen.getByLabelText(DUREE), { target: { value } });
    await user.click(screen.getByRole("button", { name: "Enregistrer" }));
    await waitFor(() => expect(actions.modifierElement).toHaveBeenCalledTimes(1));
    expect((actions.modifierElement.mock.calls[0]![1] as FormData).get("duree")).toBe(sent);
  });
});

describe("QA T08c : saisie refusée gardée", () => {
  it("refus du formulaire (« 1e3 ») puis déplacement : la saisie et le message restent", async () => {
    const user = userEvent.setup();
    const a = item("i-a", "Menu du midi");
    const c = item("i-c", "Happy hour", { durationSeconds: null, durationLabel: "automatique" });
    const { rerender } = render(<ItemsList screenId={SCREEN} espaceClientId={SPACE} items={[a, c]} />);
    fireEvent.change(within(row("Menu du midi")).getByLabelText("Jusqu'au"), { target: { value: "2030-01-01T10:00" } });
    fireEvent.change(within(row("Menu du midi")).getByLabelText(DUREE), { target: { value: "1e3" } });
    await user.click(within(row("Menu du midi")).getByRole("button", { name: "Enregistrer" }));
    expect(await within(row("Menu du midi")).findByText(DURATION_INVALID)).toBeInTheDocument();

    rerender(<ItemsList screenId={SCREEN} espaceClientId={SPACE} items={[c, a]} />);
    expect(within(row("Menu du midi")).getByText(DURATION_INVALID)).toBeInTheDocument();
    expect((within(row("Menu du midi")).getByLabelText(DUREE) as HTMLInputElement).value).toBe("1e3");
    expect(within(row("Menu du midi")).getByLabelText("Jusqu'au")).toHaveValue("2030-01-01T10:00");
  });

  it("refus du serveur, puis l'AUTRE élément est modifié (sa version change) : la saisie du premier reste", async () => {
    const user = userEvent.setup();
    actions.modifierElement.mockResolvedValueOnce({
      status: "error",
      message: "Les dates de la période d'affichage doivent être au plus tard le 31 décembre 2037.",
    });
    const a = item("i-a", "Menu du midi");
    const c = item("i-c", "Happy hour");
    const { rerender } = render(<ItemsList screenId={SCREEN} espaceClientId={SPACE} items={[a, c]} />);
    fireEvent.change(within(row("Menu du midi")).getByLabelText("Jusqu'au"), { target: { value: "2037-12-31T23:59" } });
    fireEvent.change(within(row("Menu du midi")).getByLabelText(DUREE), { target: { value: "45" } });
    await user.click(within(row("Menu du midi")).getByRole("button", { name: "Enregistrer" }));
    expect(await within(row("Menu du midi")).findByText(/31 décembre 2037/)).toBeInTheDocument();

    rerender(
      <ItemsList
        screenId={SCREEN}
        espaceClientId={SPACE}
        items={[a, { ...c, durationSeconds: 20, durationLabel: "20 s", revision: "2026-11-24T10:09:00.000Z" }]}
      />,
    );
    expect(within(row("Menu du midi")).getByLabelText(DUREE)).toHaveValue(45);
    expect(within(row("Menu du midi")).getByLabelText("Jusqu'au")).toHaveValue("2037-12-31T23:59");
    expect(within(row("Happy hour")).getByLabelText(DUREE)).toHaveValue(20);

    // Même valeurs mais nouvelle révision (« Annuler » réécrit l'élément) : saisie oubliée.
    rerender(<ItemsList screenId={SCREEN} espaceClientId={SPACE} items={[{ ...a, revision: "2026-11-24T10:10:00.000Z" }, c]} />);
    expect(within(row("Menu du midi")).getByLabelText(DUREE)).toHaveValue(8);
    expect(within(row("Menu du midi")).queryByText(/31 décembre 2037/)).toBeNull();
  });

  it("période terminée : avertissement visible, l'enregistrement part quand même au serveur", async () => {
    const user = userEvent.setup();
    render(
      <ItemsList
        screenId={SCREEN}
        espaceClientId={SPACE}
        items={[item("i-a", "Menu du midi", { periodEnded: true, toValue: "2026-11-01T00:00" })]}
      />,
    );
    expect(screen.getByTestId("periode-terminee")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Enregistrer" }));
    await waitFor(() => expect(actions.modifierElement).toHaveBeenCalledTimes(1));
  });
});

describe("QA T08c : « Annuler » sans publication en cours", () => {
  it("publishing non fourni : pas d'avertissement de publication en cours", async () => {
    const user = userEvent.setup();
    render(<PublishBar screenId={SCREEN} espaceClientId={SPACE} pendingChanges={2} />);
    await user.click(screen.getByRole("button", { name: "Annuler" }));
    expect(screen.getByText(/Annuler les 2 modifications/).textContent).not.toContain(PUBLISHING_DISCARD_WARNING);
  });
});

describe("QA T08c : rafraîchissement automatique", () => {
  const MIN = 60_000;

  it("onglet caché pendant le rythme lent : pas d'appel ; revisible : reprend ; démonté : plus rien", async () => {
    vi.useFakeTimers();
    let visibility: DocumentVisibilityState = "visible";
    const spy = vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
    const { unmount } = render(<AutoRefresh active everyMs={30_000} maxMs={20 * MIN} thenEveryMs={MIN} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(21 * MIN);
    });
    const base = refresh.actualiserEcrans.mock.calls.length;
    visibility = "hidden";
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10 * MIN);
    });
    expect(refresh.actualiserEcrans.mock.calls.length).toBe(base);
    visibility = "visible";
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3 * MIN);
    });
    expect(refresh.actualiserEcrans.mock.calls.length).toBe(base + 3);
    unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10 * MIN);
    });
    expect(refresh.actualiserEcrans.mock.calls.length).toBe(base + 3);
    spy.mockRestore();
  });

  it("publication terminée pendant le rythme lent (active=false) : arrêt complet", async () => {
    vi.useFakeTimers();
    const { rerender } = render(<AutoRefresh active everyMs={30_000} maxMs={20 * MIN} thenEveryMs={MIN} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(25 * MIN);
    });
    rerender(<AutoRefresh active={false} everyMs={30_000} maxMs={20 * MIN} thenEveryMs={MIN} />);
    const base = refresh.actualiserEcrans.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30 * MIN);
    });
    expect(refresh.actualiserEcrans.mock.calls.length).toBe(base);
  });

  it("refresh qui échoue (réseau coupé) : on continue au rythme lent", async () => {
    vi.useFakeTimers();
    refresh.actualiserEcrans.mockRejectedValue(new Error("réseau"));
    render(<AutoRefresh active everyMs={30_000} maxMs={MIN} thenEveryMs={MIN} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6 * MIN);
    });
    // 2 appels pendant la première minute, puis ~1 par minute.
    expect(refresh.actualiserEcrans.mock.calls.length).toBeGreaterThanOrEqual(5);
  });
});
