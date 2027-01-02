// @vitest-environment jsdom
// T107b2 — QA : lecture du jeton dans le fragment `#` par la page (navigateur
// simulé). Le jeton part en POST (action serveur, simulée ici) ; fragment
// vide, encodé, illisible, avec `?` ou `&` en plus ; ancienne forme
// `/invitation/<jeton>` ; panne ; langue de l'invitation.
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { translate } from "@/i18n";
import type { InvitationClient as InvitationClientType } from "./invitation-client";

const calls = vi.hoisted(() => ({ read: [] as unknown[], result: { state: "inconnue" } as unknown, fail: false }));
vi.mock("./actions", () => ({
  lireInvitation: async (token: unknown) => {
    calls.read.push(token);
    if (calls.fail) throw new Error("panne");
    return calls.result;
  },
  accepterInvitation: async () => ({ status: "idle" }),
}));

let InvitationClient: typeof InvitationClientType;
/** Nouveau document (T160) : module du lien relu à neuf, donc aucun jeton lu avant. */
async function newDocument() {
  vi.resetModules();
  ({ InvitationClient } = await import("./invitation-client"));
}
beforeEach(newDocument);
const TOKEN = "Abc_def-123".padEnd(43, "x");

async function open(hash: string, props: { pathToken?: string; localeChosen?: boolean } = {}) {
  window.history.replaceState(null, "", `/invitation${hash}`);
  const view = render(<InvitationClient locale="fr" localeChosen={props.localeChosen ?? false} minLength={12} {...(props.pathToken ? { pathToken: props.pathToken } : {})} />);
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
  return view;
}

afterEach(() => {
  cleanup();
  calls.read.length = 0;
  calls.result = { state: "inconnue" };
  calls.fail = false;
});

describe("T107b2 QA — jeton lu dans le fragment #", () => {
  it("#<jeton> : envoyé tel quel, une seule fois, et seulement dans le champ caché du formulaire", async () => {
    calls.result = { state: "valide", name: "Inès", email: "ines@example.com", locale: "fr" };
    const { container } = await open(`#${TOKEN}`);
    expect(calls.read).toEqual([TOKEN]);
    expect((container.querySelector('input[name="jeton"]') as HTMLInputElement).value).toBe(TOKEN);
    expect(container.textContent).not.toContain(TOKEN);
  });

  it("fragment encodé (%41…) : décodé avant l'envoi", async () => {
    await open(`#${encodeURIComponent(TOKEN).replace("A", "%41")}`);
    expect(calls.read).toEqual([TOKEN]);
  });

  // T160 : plus d'appel avec un jeton vide ; message « rouvrez le lien » (avant : « lien inconnu »).
  it.each(["", "#"])("fragment %j vide : rien envoyé au serveur, message « sans lien », pas de plantage", async (hash) => {
    await open(hash);
    expect(calls.read).toEqual([]);
    expect(screen.getByText(translate("fr", "invitation.noLink.title"))).toBeTruthy();
  });

  // T210 : fragment illisible (lien abîmé) : toujours rien envoyé, mais message « lien inconnu » (avant : « sans lien »).
  it.each(["#%E0%A4%A", "#%"])("fragment %j illisible : rien envoyé au serveur, message « lien inconnu », pas de plantage", async (hash) => {
    await open(hash);
    expect(calls.read).toEqual([]);
    expect(screen.getByText(translate("fr", "invitation.unknown.title"))).toBeTruthy();
  });

  it("ancienne forme /invitation/<jeton> : le jeton du chemin passe avant le fragment", async () => {
    await open("#autre-chose", { pathToken: TOKEN });
    expect(calls.read).toEqual([TOKEN]);
  });

  it("panne pendant la lecture : message « indisponible », pas de formulaire", async () => {
    calls.fail = true;
    const { container } = await open(`#${TOKEN}`);
    expect(container.querySelector('[data-etat="indisponible"]')).not.toBeNull();
    expect(container.querySelector("form")).toBeNull();
  });

  it("invitation en anglais, langue non choisie sur la page : la page s'affiche en anglais", async () => {
    calls.result = { state: "valide", name: "Ann", email: "ann@example.com", locale: "en" };
    await open(`#${TOKEN}`);
    expect(screen.getByText(translate("en", "invitation.heading"))).toBeTruthy();
    expect(screen.getByRole("button").textContent).toBe(translate("en", "invitation.submit"));
  });

  it("langue choisie sur la page (cookie) : elle l'emporte sur celle de l'invitation", async () => {
    calls.result = { state: "valide", name: "Ann", email: "ann@example.com", locale: "en" };
    await open(`#${TOKEN}`, { localeChosen: true });
    expect(screen.getByText(translate("fr", "invitation.heading"))).toBeTruthy();
  });

  // Corrigé par T111 : un outil de suivi qui ajoute `?…` ou `&…` APRÈS le jeton
  // dans le fragment rendait le lien « inconnu ». Les ajouts habituels se font
  // dans la partie `?` avant le `#` (sans effet ici). Seul le jeton est gardé.
  it.each([`#${TOKEN}?utm_source=mail`, `#${TOKEN}&utm_source=mail`])("fragment %s : seul le jeton est envoyé (souhaitable)", async (hash) => {
    await open(hash);
    expect(calls.read).toEqual([TOKEN]);
  });

  it("partie ?… avant le # (ajout habituel des outils de suivi) : sans effet sur le jeton", async () => {
    window.history.replaceState(null, "", `/invitation?utm_source=mail#${TOKEN}`);
    render(<InvitationClient locale="fr" localeChosen={false} minLength={12} />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(calls.read).toEqual([TOKEN]);
  });
});
