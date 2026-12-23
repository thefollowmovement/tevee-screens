// @vitest-environment jsdom
// T08c : petits messages de « Modifier un écran » dans un navigateur simulé —
// durée « 1e3 » refusée par le formulaire, période terminée signalée, texte
// d'« Annuler » selon que la publication a réellement démarré, saisie refusée
// gardée après un déplacement, rafraîchissement automatique qui ne s'arrête
// pas tant qu'une publication attend un écran hors ligne.
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AutoRefresh } from "../auto-refresh";
import { ItemsList, PublishBar, PUBLISHING_DISCARD_WARNING, type EditorItem } from "./editor";
import { DURATION_INVALID, PERIOD_ENDED, type EditorActionState } from "./editor-state";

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

beforeEach(() => {
  for (const fn of Object.values(actions)) fn.mockReset();
  refresh.actualiserEcrans.mockReset();
  refresh.actualiserEcrans.mockResolvedValue(undefined);
  actions.reordonnerElements.mockResolvedValue(ok("Ordre enregistré."));
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("durée « 1e3 »", () => {
  it("refusée par le formulaire avec un message lisible, sans appel au serveur ; saisie gardée pour correction", async () => {
    const user = userEvent.setup();
    render(<ItemsList screenId={SCREEN} espaceClientId={SPACE} items={[item("i-a", "Menu du midi")]} />);
    const duration = screen.getByLabelText("Durée d'affichage (en secondes)");
    fireEvent.change(duration, { target: { value: "1e3" } });
    await user.click(screen.getByRole("button", { name: "Enregistrer" }));
    expect(await screen.findByText(DURATION_INVALID)).toHaveAttribute("role", "status");
    expect(DURATION_INVALID).toMatch(/nombre entier de secondes/);
    expect(actions.modifierElement).not.toHaveBeenCalled();
    expect((screen.getByLabelText("Durée d'affichage (en secondes)") as HTMLInputElement).value).toBe("1e3");

    // Correction : un entier part bien au serveur.
    actions.modifierElement.mockResolvedValue(ok("Enregistré."));
    fireEvent.change(screen.getByLabelText("Durée d'affichage (en secondes)"), { target: { value: "1000" } });
    await user.click(screen.getByRole("button", { name: "Enregistrer" }));
    await waitFor(() => expect(actions.modifierElement).toHaveBeenCalledTimes(1));
    expect((actions.modifierElement.mock.calls[0]![1] as FormData).get("duree")).toBe("1000");
  });

  it("champs de période bornés au 01/01/2000 00:00 et au 31/12/2037 23:59", () => {
    render(<ItemsList screenId={SCREEN} espaceClientId={SPACE} items={[item("i-a", "Menu du midi")]} />);
    for (const label of ["À partir du", "Jusqu'au"]) {
      expect(screen.getByLabelText(label)).toHaveAttribute("min", "2000-01-01T00:00");
      expect(screen.getByLabelText(label)).toHaveAttribute("max", "2037-12-31T23:59");
    }
  });
});

describe("période terminée", () => {
  it("avertissement (sans blocage) seulement pour l'élément dont la période est finie", () => {
    render(
      <ItemsList
        screenId={SCREEN}
        espaceClientId={SPACE}
        items={[item("i-a", "Menu du midi", { periodEnded: true, periodLabel: "Jusqu'au 01/11/2026 00:00" }), item("i-b", "Happy hour")]}
      />,
    );
    const rows = within(screen.getByRole("list", { name: "Ordre de passage" })).getAllByRole("listitem");
    expect(rows[0]).toHaveTextContent(PERIOD_ENDED, { normalizeWhitespace: false });
    expect(PERIOD_ENDED).toBe("Cette période est terminée\u00a0: ce média ne passera plus.");
    expect(rows[1]).not.toHaveTextContent(PERIOD_ENDED);
    // Les réglages restent modifiables.
    expect(within(rows[0]!).getByRole("button", { name: "Enregistrer" })).toBeEnabled();
  });
});

describe("saisie refusée gardée", () => {
  it("refus, puis déplacement d'un autre élément et fin de publication (même version des réglages) : la saisie et le message restent", async () => {
    const user = userEvent.setup();
    actions.modifierElement.mockResolvedValue({ status: "error", message: "La durée est trop longue." });
    const a = item("i-a", "Menu du midi");
    const b = item("i-b", "Happy hour");
    const { rerender } = render(<ItemsList screenId={SCREEN} espaceClientId={SPACE} items={[a, b]} />);
    const rowA = () => screen.getAllByTestId("element-ecran").find((r) => r.textContent?.includes("Menu du midi"))!;
    fireEvent.change(within(rowA()).getByLabelText("Durée d'affichage (en secondes)"), { target: { value: "4500" } });
    await user.click(within(rowA()).getByRole("button", { name: "Enregistrer" }));
    expect(await within(rowA()).findByText("La durée est trop longue.")).toBeInTheDocument();

    // Déplacement relu du serveur : l'ordre change, la version des réglages non.
    rerender(<ItemsList screenId={SCREEN} espaceClientId={SPACE} items={[b, a]} />);
    expect(within(rowA()).getByLabelText("Durée d'affichage (en secondes)")).toHaveValue(4500);
    // Fin de publication : rien de visible ne change sur l'élément.
    rerender(<ItemsList screenId={SCREEN} espaceClientId={SPACE} items={[{ ...b }, { ...a }]} />);
    expect(within(rowA()).getByLabelText("Durée d'affichage (en secondes)")).toHaveValue(4500);
    expect(within(rowA()).getByText("La durée est trop longue.")).toBeInTheDocument();

    // Durée réellement changée ailleurs : la saisie refusée est oubliée.
    rerender(
      <ItemsList
        screenId={SCREEN}
        espaceClientId={SPACE}
        items={[b, { ...a, durationSeconds: 30, durationLabel: "30 s", revision: "2026-11-24T10:05:00.000Z" }]}
      />,
    );
    expect(within(rowA()).getByLabelText("Durée d'affichage (en secondes)")).toHaveValue(30);
  });
});

describe("texte d'« Annuler »", () => {
  it("publication pas encore partie : pas d'avertissement « l'écran peut quand même recevoir » ; déjà partie : avertissement", async () => {
    const user = userEvent.setup();
    const { unmount } = render(<PublishBar screenId={SCREEN} espaceClientId={SPACE} pendingChanges={1} publishing={false} />);
    await user.click(screen.getByRole("button", { name: "Annuler" }));
    expect(screen.getByText(/Annuler la modification/)).toHaveTextContent("La liste reviendra exactement à la dernière publication.");
    expect(screen.queryByText(/peut quand même recevoir/)).toBeNull();
    unmount();

    render(<PublishBar screenId={SCREEN} espaceClientId={SPACE} pendingChanges={1} publishing />);
    await user.click(screen.getByRole("button", { name: "Annuler" }));
    expect(screen.getByText(/Annuler la modification/)).toHaveTextContent(PUBLISHING_DISCARD_WARNING, { normalizeWhitespace: false });
  });
});

describe("rafraîchissement automatique", () => {
  const MIN = 60_000;

  it("publication qui attend un écran hors ligne : continue après 20 min, plus lentement (1 min)", async () => {
    vi.useFakeTimers();
    render(<AutoRefresh active everyMs={30_000} maxMs={20 * MIN} thenEveryMs={MIN} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20 * MIN);
    });
    const during = refresh.actualiserEcrans.mock.calls.length;
    expect(during).toBe(40);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(40 * MIN);
    });
    const after = refresh.actualiserEcrans.mock.calls.length - during;
    // Une fois par minute environ (le premier tour après le plafond ne fait que ralentir).
    expect(after).toBeGreaterThanOrEqual(38);
    expect(after).toBeLessThanOrEqual(40);
  });

  it("sans rythme lent prévu : s'arrête au plafond, comme avant", async () => {
    vi.useFakeTimers();
    render(<AutoRefresh active everyMs={30_000} maxMs={20 * MIN} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20 * MIN);
    });
    const during = refresh.actualiserEcrans.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60 * MIN);
    });
    expect(refresh.actualiserEcrans.mock.calls.length).toBe(during);
  });
});
