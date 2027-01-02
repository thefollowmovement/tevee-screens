// @vitest-environment jsdom
// T67, partie B : le formulaire (libellés, aide à la saisie, erreurs reliées
// aux champs, champs vidés, double clic).
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PasswordForm } from "./password-form";
import type { PasswordFormState } from "./password-form-state";

const action = vi.fn<(previous: PasswordFormState, formData: FormData) => Promise<PasswordFormState>>();
beforeEach(() => {
  action.mockReset();
});
afterEach(cleanup);

const show = (locale: "fr" | "en" = "fr") =>
  render(<PasswordForm action={action} email="lea@example.com" espaceClientId="client-a" minLength={12} locale={locale} />);
const current = () => screen.getByLabelText("Mot de passe actuel");
const next = () => screen.getByLabelText("Nouveau mot de passe");
const confirm = () => screen.getByLabelText("Confirmez le nouveau mot de passe");
async function fill(user: ReturnType<typeof userEvent.setup>) {
  await user.type(current(), "ancien-secret");
  await user.type(next(), "nouveau-secret-1");
  await user.type(confirm(), "nouveau-secret-1");
}

it("trois champs mot de passe, libellés et aide à la saisie justes, 44 px ; l'e-mail n'est jamais envoyé", async () => {
  action.mockResolvedValue({ status: "ok", message: "Mot de passe changé." });
  const user = userEvent.setup();
  const { container } = show();
  for (const [input, autocomplete] of [
    [current(), "current-password"],
    [next(), "new-password"],
    [confirm(), "new-password"],
  ] as const) {
    expect(input).toHaveAttribute("type", "password");
    expect(input).toHaveAttribute("autocomplete", autocomplete);
    expect(input).toHaveClass("min-h-11");
  }
  expect(next()).toHaveAccessibleDescription("12 caractères au minimum.");
  expect(screen.getByRole("button")).toHaveClass("min-h-11");
  expect(container.querySelector('[autocomplete="username"]')).toHaveValue("lea@example.com");
  await fill(user);
  await user.click(screen.getByRole("button", { name: "Changer le mot de passe" }));
  expect(await screen.findByRole("status")).toHaveTextContent("Mot de passe changé.");
  expect([...action.mock.calls[0]![1].keys()].sort()).toEqual(
    ["confirmation", "espaceClientId", "motDePasseActuel", "nouveauMotDePasse"].sort(),
  );
  for (const input of [current(), next(), confirm()]) expect(input).toHaveValue("");
});

it("refus : message relié au champ, curseur dedans, champs vidés ; refus général affiché à part", async () => {
  action.mockResolvedValueOnce({ status: "error", field: "current", message: "Pas le bon." });
  action.mockResolvedValueOnce({ status: "error", field: null, message: "Trop de tentatives." });
  const user = userEvent.setup();
  show();
  await fill(user);
  await user.click(screen.getByRole("button"));
  expect(await screen.findByRole("alert")).toHaveTextContent("Pas le bon.");
  expect(current()).toHaveAccessibleDescription("Pas le bon.");
  expect(current()).toHaveAttribute("aria-invalid", "true");
  expect(current()).toHaveFocus();
  expect(next()).toHaveAttribute("aria-invalid", "false");
  expect(document.body.innerHTML).not.toMatch(/secret/);
  await user.click(screen.getByRole("button"));
  expect(await screen.findByText("Trop de tentatives.")).toHaveAttribute("role", "alert");
  expect(current()).toHaveAttribute("aria-invalid", "false");
});

it("double clic : un seul envoi ; bouton inactif pendant l'envoi", async () => {
  let release: (s: PasswordFormState) => void = () => {};
  action.mockImplementation(() => new Promise((resolve) => (release = resolve)));
  const user = userEvent.setup();
  show();
  await fill(user);
  await user.dblClick(screen.getByRole("button"));
  expect(await screen.findByRole("button", { name: "Changement…" })).toBeDisabled();
  release({ status: "ok", message: "Fait." });
  expect(await screen.findByRole("status")).toHaveTextContent("Fait.");
  expect(action).toHaveBeenCalledTimes(1);
});

it("en anglais", () => {
  show("en");
  expect(screen.getByLabelText("Current password")).toBeInTheDocument();
  expect(screen.getByLabelText("New password")).toHaveAccessibleDescription("At least 12 characters.");
  expect(screen.getByRole("button", { name: "Change password" })).toBeInTheDocument();
});
