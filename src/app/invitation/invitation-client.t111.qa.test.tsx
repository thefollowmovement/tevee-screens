// @vitest-environment jsdom
// T111 (QA) — page du lien : cas limites du fragment `#` (ajouts bizarres,
// jeton encodé, double `#`, espaces), effacement de l'adresse AVANT la réponse
// du serveur, double montage (mode strict) avec l'ancienne forme, adresse
// effacée quand le serveur est indisponible, `history.replaceState` qui lève
// une exception, page entièrement en anglais.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Component, StrictMode, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { translate } from "@/i18n";
import type { InvitationClient as InvitationClientType } from "./invitation-client";

const calls = vi.hoisted(() => ({
  read: [] as unknown[],
  sent: [] as unknown[],
  answers: [] as unknown[],
  /** Réponse de lireInvitation ; `pending` : jamais de réponse ; `reject` : panne. */
  result: undefined as unknown,
}));
vi.mock("./actions", () => ({
  lireInvitation: (token: unknown) => {
    calls.read.push(token);
    if (calls.result === "pending") return new Promise(() => undefined);
    if (calls.result === "reject") return Promise.reject(new Error("panne"));
    return Promise.resolve(calls.result);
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
const TOKEN = "Qa_T111-tok".padEnd(43, "Q");
const VALID_FR = { state: "valide", name: "Inès", email: "ines@example.com", locale: "fr" };
const VALID_EN = { state: "valide", name: "Jane", email: "jane@example.com", locale: "en" };

const settle = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
const address = () => `${window.location.pathname}${window.location.search}${window.location.hash}`;
const hiddenToken = () => (document.querySelector('input[name="jeton"]') as HTMLInputElement | null)?.value;

function page(props: { pathToken?: string; locale?: "fr" | "en" } = {}) {
  return (
    <InvitationClient
      locale={props.locale ?? "fr"}
      localeChosen={false}
      minLength={12}
      {...(props.pathToken ? { pathToken: props.pathToken } : {})}
    />
  );
}
async function open(addr: string, props: { pathToken?: string; strict?: boolean; locale?: "fr" | "en" } = {}) {
  window.history.replaceState(null, "", addr);
  const view = render(props.strict ? <StrictMode>{page(props)}</StrictMode> : page(props));
  await settle();
  return view;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  calls.read.length = 0;
  calls.sent.length = 0;
  calls.answers.length = 0;
  calls.result = VALID_FR;
});
calls.result = VALID_FR;

describe("T111 QA — fragments bizarres : ce qui est envoyé au serveur", () => {
  it.each([
    [`#${TOKEN}&a=b?c`, TOKEN],
    [`#${TOKEN}?a=b&c=d#e`, TOKEN],
    [`#${TOKEN}?#`, TOKEN],
    [`#${TOKEN}&&&`, TOKEN],
    // Ajout encodé APRÈS un vrai séparateur : ignoré aussi.
    [`#${TOKEN}?x=%E0%A4%A`, TOKEN],
    // Jeton écrit en %XX (caractères permis d'un jeton) : c'est le même jeton.
    [`#${encodeURIComponent(TOKEN).replace(/Q/g, "%51")}`, TOKEN],
    [`#?${TOKEN}`, ""],
    [`#&${TOKEN}`, ""],
    ["#&", ""],
    ["#?", ""],
    ["#", ""],
    ["", ""],
  ])("fragment %j → %j (vide : aucun appel au serveur, page « sans lien », T160)", async (hash, expected) => {
    calls.result = expected === TOKEN ? VALID_FR : { state: "inconnue" };
    await open(`/invitation${hash}`);
    expect(calls.read).toEqual(expected === "" ? [] : [expected]);
    expect(document.querySelector("[data-etat]")?.getAttribute("data-etat")).toBe(expected === "" ? "sans_lien" : "valide");
    expect(address()).toBe("/invitation");
  });

  // T210 : règle changée — encodage illisible : aucun appel non plus, mais
  // page « lien inconnu » (avant : « sans lien »), pas d'erreur.
  it.each([`#${TOKEN}%E0%A4%A`, "#%"])("fragment illisible %j : aucun appel au serveur, page « lien inconnu »", async (hash) => {
    await open(`/invitation${hash}`);
    expect(calls.read).toEqual([]);
    expect(document.querySelector("[data-etat]")?.getAttribute("data-etat")).toBe("inconnue");
    expect(address()).toBe("/invitation");
  });

  it.each([
    // Double `#` : le second fait partie du jeton → jeton modifié, envoyé tel quel.
    [`##${TOKEN}`, `#${TOKEN}`],
    [`#${TOKEN}#`, `${TOKEN}#`],
    [`#${TOKEN}#?utm=1`, `${TOKEN}#`],
    // Espaces : jamais retirés (un jeton modifié n'est pas « réparé »).
    [`#%20${TOKEN}`, ` ${TOKEN}`],
    [`#${TOKEN}%20`, `${TOKEN} `],
    [`#${TOKEN}%20?utm=1`, `${TOKEN} `],
    [`#${TOKEN.slice(0, 20)}%20${TOKEN.slice(20)}`, `${TOKEN.slice(0, 20)} ${TOKEN.slice(20)}`],
    // Coupé au milieu par un `?` ou un `&` : le début seul est envoyé, jamais le jeton entier.
    [`#${TOKEN.slice(0, 20)}?${TOKEN.slice(20)}`, TOKEN.slice(0, 20)],
    [`#${TOKEN.slice(0, 20)}&${TOKEN.slice(20)}`, TOKEN.slice(0, 20)],
    // Majuscules/minuscules : un autre jeton.
    [`#${TOKEN.toLowerCase()}`, TOKEN.toLowerCase()],
  ])("jeton modifié %j : envoyé sans retouche (%j), page « lien inconnu »", async (hash, expected) => {
    calls.result = { state: "inconnue" };
    await open(`/invitation${hash}`);
    expect(calls.read).toEqual([expected]);
    expect(calls.read[0]).not.toBe(TOKEN);
    expect(screen.getByText(translate("fr", "invitation.unknown.title"))).toBeTruthy();
    expect(address()).toBe("/invitation");
  });
});

describe("T111 QA — effacement de l'adresse", () => {
  it("l'adresse est effacée dès la lecture, AVANT la réponse du serveur (page encore « chargement »)", async () => {
    calls.result = "pending";
    await open(`/invitation#${TOKEN}`);
    expect(screen.getByRole("status").textContent).toBe(translate("fr", "invitation.loading"));
    expect(address()).toBe("/invitation");
    expect(window.location.href).not.toContain(TOKEN);
  });

  it("serveur indisponible : l'adresse est effacée quand même, message « indisponible »", async () => {
    calls.result = "reject";
    await open(`/invitation#${TOKEN}`);
    expect(address()).toBe("/invitation");
    expect(document.querySelector('[data-etat="indisponible"]')).not.toBeNull();
  });

  it("ancienne forme avec un fragment en plus (/invitation/<jeton>#autre) : le jeton du chemin sert, tout est effacé", async () => {
    await open(`/invitation/${TOKEN}#autre?x`, { pathToken: TOKEN });
    expect(calls.read).toEqual([TOKEN]);
    expect(address()).toBe("/invitation");
    expect(hiddenToken()).toBe(TOKEN);
  });

  it("ancienne forme en mode strict (double montage) : jamais un jeton vide, formulaire avec le jeton", async () => {
    await open(`/invitation/${TOKEN}`, { pathToken: TOKEN, strict: true });
    expect(calls.read.length).toBeGreaterThan(0);
    expect(calls.read.every((t) => t === TOKEN)).toBe(true);
    expect(address()).toBe("/invitation");
    expect(hiddenToken()).toBe(TOKEN);
  });

  it("mode strict, fragment avec ajouts : chaque lecture porte le jeton entier, formulaire puis deux envois avec le jeton", async () => {
    calls.answers.push({ status: "password", field: "new", message: translate("fr", "error.password.tooSimple") });
    await open(`/invitation#${TOKEN}?utm_source=mail&x=1`, { strict: true });
    expect(calls.read.every((t) => t === TOKEN)).toBe(true);
    const submit = () =>
      act(async () => {
        fireEvent.click(screen.getByRole("button"));
        await new Promise((r) => setTimeout(r, 0));
      });
    await submit();
    await submit();
    expect(calls.sent).toEqual([TOKEN, TOKEN]);
    expect(address()).toBe("/invitation");
  });

  it("une seule écriture dans l'historique, en « remplacer » (jamais pushState)", async () => {
    window.history.replaceState(null, "", `/invitation#${TOKEN}`);
    const replace = vi.spyOn(window.history, "replaceState");
    const push = vi.spyOn(window.history, "pushState");
    render(page());
    await settle();
    expect(push).not.toHaveBeenCalled();
    expect(replace).toHaveBeenCalledTimes(1);
    expect(replace.mock.calls[0]![2]).toBe("/invitation");
  });

  // Tour 2 : un nouveau montage dans le MÊME document (action qui rafraîchit
  // la page) relit le jeton déjà lu ; un nouveau document (rechargement,
  // simulé par un module relu à neuf) n'a aucun jeton fantôme.
  it("après l'effacement, un nouveau montage dans le même document relit le jeton ; un nouveau document donne « sans lien » (T160)", async () => {
    await open(`/invitation#${TOKEN}`);
    cleanup();
    calls.read.length = 0;
    render(page());
    await settle();
    expect(calls.read).toEqual([TOKEN]);
    expect(hiddenToken()).toBe(TOKEN);
    cleanup();
    await newDocument();
    calls.read.length = 0;
    calls.result = { state: "inconnue" };
    render(page());
    await settle();
    // T160 : aucun jeton → aucun appel au serveur, message « rouvrez le lien ».
    expect(calls.read).toEqual([]);
    expect(screen.getByText(translate("fr", "invitation.noLink.title"))).toBeTruthy();
    expect(screen.queryByText(translate("fr", "invitation.unknown.title"))).toBeNull();
  });
});

class Boundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override render() {
    return this.state.failed ? <p data-testid="page-cassee">cassée</p> : this.props.children;
  }
}

describe("T111 QA — history.replaceState qui lève une exception", () => {
  // Trouvé par la QA T111, corrigé au tour 2 : `replaceState` est entouré
  // d'un try/catch ; s'il lève (navigateur qui limite les appels, document
  // dans un cadre isolé), la page lit quand même le lien et montre le formulaire.
  it("replaceState lève une SecurityError : la page montre quand même le formulaire avec le jeton", async () => {
    window.history.replaceState(null, "", `/invitation#${TOKEN}`);
    vi.spyOn(window.history, "replaceState").mockImplementation(() => {
      throw new DOMException("refusé", "SecurityError");
    });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const swallow = (e: ErrorEvent) => e.preventDefault();
    window.addEventListener("error", swallow);
    try {
      render(
        <Boundary>
          <InvitationClient locale="fr" localeChosen={false} minLength={12} />
        </Boundary>,
      );
      await settle();
    } finally {
      window.removeEventListener("error", swallow);
    }
    expect(screen.queryByTestId("page-cassee")).toBeNull();
    expect(calls.read).toEqual([TOKEN]);
    expect(hiddenToken()).toBe(TOKEN);
  });
});

const FRENCH = /[àâçéèêëîïôûùü]|\b(le|la|les|des|votre|vous|mot de passe|lien|invitation acceptée)\b/i;

describe("T111 QA — page entièrement en anglais", () => {
  it("lien valide en anglais : aucun mot français à l'écran, ni avant ni après une erreur de mot de passe", async () => {
    calls.result = VALID_EN;
    calls.answers.push({ status: "password", field: "new", message: translate("en", "error.password.tooSimple") });
    const { container } = await open(`/invitation#${TOKEN}?utm=1`, { locale: "en" });
    expect(container.textContent).toContain(translate("en", "invitation.heading"));
    expect(container.textContent!.replace("Jane", "")).not.toMatch(FRENCH);
    await act(async () => {
      fireEvent.click(screen.getByRole("button"));
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(screen.getByRole("alert").textContent).toBe(translate("en", "error.password.tooSimple"));
    expect(container.textContent!.replace("Jane", "")).not.toMatch(FRENCH);
    expect(address()).toBe("/invitation");
  });

  it.each(["inconnue", "expiree", "utilisee", "remplacee"])("lien %s en anglais : aucun mot français, ni code technique", async (reason) => {
    calls.result = { state: reason };
    const { container } = await open(`/invitation#${TOKEN}&x`, { locale: "en" });
    expect(container.textContent!.length).toBeGreaterThan(20);
    expect(container.textContent).not.toMatch(FRENCH);
    expect(container.textContent).not.toMatch(/xibo|\b[45]\d\d\b|http/i);
  });

  it("serveur indisponible en anglais : texte anglais", async () => {
    calls.result = "reject";
    const { container } = await open(`/invitation#${TOKEN}`, { locale: "en" });
    expect(container.textContent).toBe(translate("en", "invitation.unavailable"));
    expect(container.textContent).not.toMatch(FRENCH);
  });
});
