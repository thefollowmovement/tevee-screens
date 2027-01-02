// @vitest-environment jsdom
// T111 — page du lien : le jeton est effacé de la barre d'adresse et de
// l'historique dès sa lecture (fragment `#` et ancienne forme
// `/invitation/<jeton>`), reste en mémoire pour le formulaire (y compris après
// une erreur de mot de passe puis un nouvel essai) ; ajouts `?…` / `&…` après
// le jeton ignorés, sans accepter pour autant un jeton modifié.
// Tour 2 : remontage sur `/invitation` (rafraîchissement par une action)
// → jeton relu dans la mémoire du document.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { translate } from "@/i18n";
import type { InvitationClient as InvitationClientType } from "./invitation-client";

const calls = vi.hoisted(() => ({
  read: [] as unknown[],
  sent: [] as unknown[],
  answers: [] as unknown[],
  result: { state: "valide", name: "Inès", email: "ines@example.com", locale: "fr" } as unknown,
}));
vi.mock("./actions", () => ({
  lireInvitation: async (token: unknown) => {
    calls.read.push(token);
    return calls.result;
  },
  accepterInvitation: async (_prev: unknown, formData: FormData) => {
    calls.sent.push(formData.get("jeton"));
    return calls.answers.shift() ?? { status: "idle" };
  },
}));

let InvitationClient: typeof InvitationClientType;
/** Nouveau document (T160) : module du lien relu à neuf, donc aucun jeton lu avant. */
async function newDocument() {
  vi.resetModules();
  ({ InvitationClient } = await import("./invitation-client"));
}
beforeEach(newDocument);
const TOKEN = "Abc_def-123".padEnd(43, "x");
const VALID = { state: "valide", name: "Inès", email: "ines@example.com", locale: "fr" };

const settle = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });

async function open(address: string, props: { pathToken?: string; strict?: boolean } = {}) {
  window.history.replaceState(null, "", address);
  const page = <InvitationClient locale="fr" localeChosen={false} minLength={12} {...(props.pathToken ? { pathToken: props.pathToken } : {})} />;
  const view = render(props.strict ? <StrictMode>{page}</StrictMode> : page);
  await settle();
  return view;
}
const hiddenToken = (container: HTMLElement) => (container.querySelector('input[name="jeton"]') as HTMLInputElement | null)?.value;
const address = () => `${window.location.pathname}${window.location.search}${window.location.hash}`;

afterEach(() => {
  cleanup();
  calls.read.length = 0;
  calls.sent.length = 0;
  calls.answers.length = 0;
  calls.result = VALID;
});

describe("T111 — jeton effacé de l'adresse après lecture", () => {
  it("#<jeton> : l'adresse devient /invitation, sans nouvelle entrée d'historique ; le jeton reste dans le formulaire", async () => {
    window.history.replaceState(null, "", "/connexion");
    window.history.pushState(null, "", `/invitation#${TOKEN}`);
    const length = window.history.length;
    render(<InvitationClient locale="fr" localeChosen={false} minLength={12} />);
    await settle();
    expect(calls.read).toEqual([TOKEN]);
    expect(address()).toBe("/invitation");
    expect(window.location.href).not.toContain(TOKEN);
    expect(window.history.length).toBe(length);
    expect(hiddenToken(document.body)).toBe(TOKEN);
  });

  it("ancienne forme /invitation/<jeton> : l'adresse devient /invitation, le jeton du chemin sert au formulaire", async () => {
    const { container } = await open(`/invitation/${TOKEN}`, { pathToken: TOKEN });
    expect(calls.read).toEqual([TOKEN]);
    expect(address()).toBe("/invitation");
    expect(hiddenToken(container)).toBe(TOKEN);
  });

  it("partie ?… avant le # et ajout après le jeton : tout est effacé de l'adresse", async () => {
    await open(`/invitation?utm_source=mail#${TOKEN}&utm_medium=email`);
    expect(calls.read).toEqual([TOKEN]);
    expect(address()).toBe("/invitation");
  });

  it("lien inconnu : l'adresse est effacée aussi (rien du fragment ne reste)", async () => {
    calls.result = { state: "inconnue" };
    await open("/invitation#pas-un-jeton");
    expect(address()).toBe("/invitation");
    expect(screen.getByText(translate("fr", "invitation.unknown.title"))).toBeTruthy();
  });

  it("mode strict de React (effet lancé deux fois) : le jeton lu avant l'effacement est gardé, jamais un jeton vide", async () => {
    const { container } = await open(`/invitation#${TOKEN}`, { strict: true });
    expect(calls.read.length).toBeGreaterThan(0);
    expect(calls.read.every((t) => t === TOKEN)).toBe(true);
    expect(address()).toBe("/invitation");
    expect(hiddenToken(container)).toBe(TOKEN);
    expect(container.querySelector('[data-etat="valide"]')).not.toBeNull();
  });

  it("erreur de mot de passe puis nouvel essai : les deux envois portent le jeton, l'adresse reste effacée", async () => {
    calls.answers.push(
      { status: "password", field: "new", message: translate("fr", "error.password.tooSimple") },
      { status: "password", field: "confirm", message: translate("fr", "error.password.confirmMismatch") },
    );
    const { container } = await open(`/invitation#${TOKEN}`);
    expect(address()).toBe("/invitation");
    const submit = () =>
      act(async () => {
        fireEvent.click(screen.getByRole("button"));
        await new Promise((r) => setTimeout(r, 0));
      });
    await submit();
    expect(screen.getByRole("alert").textContent).toBe(translate("fr", "error.password.tooSimple"));
    expect(hiddenToken(container)).toBe(TOKEN);
    await submit();
    expect(screen.getByRole("alert").textContent).toBe(translate("fr", "error.password.confirmMismatch"));
    expect(calls.sent).toEqual([TOKEN, TOKEN]);
    expect(hiddenToken(container)).toBe(TOKEN);
    expect(address()).toBe("/invitation");
    // Le jeton n'a été lu qu'une fois (pas de relecture d'une adresse vide).
    expect(calls.read).toEqual([TOKEN]);
  });
});

describe("T111 tour 2 — page remontée après l'effacement, dans le même document", () => {
  it("ancienne forme puis remontage sur /invitation sans pathToken ni fragment (choix de la langue) : jeton relu tel quel, formulaire valide", async () => {
    await open(`/invitation/${TOKEN}`, { pathToken: TOKEN });
    expect(address()).toBe("/invitation");
    cleanup();
    calls.read.length = 0;
    // Le routeur redessine `/invitation` : InvitationClient sans pathToken, adresse sans fragment.
    const { container } = render(<InvitationClient locale="en" localeChosen={true} minLength={12} />);
    await settle();
    expect(calls.read).toEqual([TOKEN]);
    expect(hiddenToken(container)).toBe(TOKEN);
    expect(container.querySelector('[data-etat="valide"]')).not.toBeNull();
    expect(address()).toBe("/invitation");
  });

  it("fragment puis remontage : jeton relu ; un nouveau fragment reste prioritaire sur le jeton déjà lu", async () => {
    await open(`/invitation#${TOKEN}`);
    cleanup();
    calls.read.length = 0;
    render(<InvitationClient locale="fr" localeChosen={false} minLength={12} />);
    await settle();
    expect(calls.read).toEqual([TOKEN]);
    cleanup();
    calls.read.length = 0;
    const other = "Autre_jeton-9".padEnd(43, "y");
    await open(`/invitation#${other}`);
    expect(calls.read).toEqual([other]);
  });

  it("le jeton lu n'est jamais remplacé par une chaîne vide (fragment vide ou illisible au remontage)", async () => {
    await open(`/invitation#${TOKEN}`);
    for (const hash of ["#", "#?utm=1", "#%"]) {
      cleanup();
      calls.read.length = 0;
      await open(`/invitation${hash}`);
      expect(calls.read).toEqual([TOKEN]);
    }
  });
});

describe("T111 — ajouts après le jeton dans le fragment", () => {
  it.each([
    [`#${TOKEN}?utm_source=mail`, TOKEN],
    [`#${TOKEN}&utm_source=mail`, TOKEN],
    [`#${TOKEN}?a=1&b=2`, TOKEN],
    [`#${TOKEN}&`, TOKEN],
    [`#${TOKEN}?`, TOKEN],
  ])("fragment %s : envoi de %j", async (hash, expected) => {
    await open(`/invitation${hash}`);
    expect(calls.read).toEqual([expected]);
  });

  // T160 : aucun jeton → aucun appel au serveur, message « rouvrez le lien ».
  it.each(["#?utm_source=mail", "#&x"])("fragment %s sans jeton : aucun envoi, page « sans lien »", async (hash) => {
    const { container } = await open(`/invitation${hash}`);
    expect(calls.read).toEqual([]);
    expect(container.querySelector('[data-etat="sans_lien"]')).not.toBeNull();
  });

  it.each([
    // `?` encodé : fait partie du jeton, qui est alors modifié → envoyé tel quel (le serveur dira « inconnu »).
    [`#${TOKEN}%3Futm`, `${TOKEN}?utm`],
    [`#${TOKEN}%26x`, `${TOKEN}&x`],
    // Caractère en plus avant le jeton ou collé après : rien n'est coupé.
    [`#x${TOKEN}?utm`, `x${TOKEN}`],
    [`#${TOKEN}x?utm`, `${TOKEN}x`],
    [`#${TOKEN.slice(1)}?utm`, TOKEN.slice(1)],
    [`#${TOKEN}#autre`, `${TOKEN}#autre`],
  ])("jeton modifié %s : envoyé sans retouche (%j), donc pas accepté par erreur", async (hash, expected) => {
    calls.result = { state: "inconnue" };
    await open(`/invitation${hash}`);
    expect(calls.read).toEqual([expected]);
    expect(calls.read[0]).not.toBe(TOKEN);
    expect(screen.getByText(translate("fr", "invitation.unknown.title"))).toBeTruthy();
  });
});
