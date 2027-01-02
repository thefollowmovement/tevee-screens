// T111 — acceptation réussie mais ouverture de la session en échec : une
// ligne fixe dans la console (trace côté serveur), sans aucune valeur (ni
// e-mail, ni jeton, ni mot de passe, ni message d'erreur) ; la page dit que le
// mot de passe est enregistré.
import { afterEach, describe, expect, it, vi } from "vitest";
import { translate } from "@/i18n";

const TOKEN = "Tok_en-T111".padEnd(43, "z");
const EMAIL = "invitee-t111@comptoir.example.com";
const PASSWORD = "Mot-de-passe-choisi-T111";
const state = vi.hoisted(() => ({ signIn: (() => Promise.resolve({ ok: true, home: "/ecrans" })) as () => Promise<unknown> }));

vi.mock("next/headers", () => ({ headers: async () => new Headers({ "x-forwarded-for": "198.51.100.9" }) }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`redirect ${url}`);
  },
}));
vi.mock("@/server/auth/next", () => ({
  clientIp: () => "198.51.100.9",
  getInvitationService: () => ({ acceptInvitation: async () => ({ ok: true, userId: "u-1", email: EMAIL }) }),
  getAuthService: () => ({ signIn: () => state.signIn() }),
}));

const { accepterInvitation } = await import("./actions");
const LINE = "Invitation acceptée, mais l'ouverture de la session a échoué\u00a0: la personne doit se connecter elle-même.";

function form() {
  const data = new FormData();
  data.append("jeton", TOKEN);
  data.append("motDePasse", PASSWORD);
  data.append("confirmation", PASSWORD);
  data.append("langue", "en");
  return data;
}
const printedBy = (spies: { mock: { calls: unknown[][] } }[]) => spies.flatMap((s) => s.mock.calls.map((c) => c.map(String).join(" "))).join("\n");

afterEach(() => vi.restoreAllMocks());

describe("T111 — connexion ratée juste après l'acceptation", () => {
  it("signIn lève une erreur (qui contient e-mail et jeton) : une seule ligne fixe, aucune valeur, message de la page dans sa langue", async () => {
    state.signIn = () => Promise.reject(new Error(`panne pour ${EMAIL} avec ${TOKEN} et ${PASSWORD}`));
    const spies = (["error", "warn", "log", "info", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
    const result = await accepterInvitation({ status: "idle" }, form());
    expect(result).toEqual({ status: "signInFailed", message: translate("en", "invitation.signInFailed") });
    expect(spies[0]!.mock.calls).toEqual([[LINE]]);
    const printed = printedBy(spies);
    expect(printed).toBe(LINE);
    for (const value of [EMAIL, TOKEN, PASSWORD, "panne"]) expect(printed).not.toContain(value);
  });

  it("signIn répond « refusé » sans lever d'erreur : rien n'est écrit dans la console", async () => {
    state.signIn = () => Promise.resolve({ ok: false, reason: "invalid", message: "refusé" });
    const spies = (["error", "warn", "log", "info", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
    expect(await accepterInvitation({ status: "idle" }, form())).toMatchObject({ status: "signInFailed" });
    expect(printedBy(spies)).toBe("");
  });
});
