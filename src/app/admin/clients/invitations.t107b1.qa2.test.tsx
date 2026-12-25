// T107b1 — QA tour 2 (fiche du client) : état « annulée » après un mot de
// passe initial (FR + EN, bouton caché, isolation entre clients), renvoi
// refusé sans SMTP par l'action (isolation, anglais), essai raté affiché
// « nouvel essai prévu » (message long, balises échappées, anglais), alerte
// « en attente » reformulée, zones cliquables.
import { eq, sql } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthFixture, visible, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { auditLog, clients, invitations, serviceState, users } from "@/server/db/schema";
import type { InviteFormState, ResendFormState, UserFormState } from "../gestion-actions";

const state = vi.hoisted(() => ({ headers: new Headers(), handle: undefined as unknown, revalidated: [] as string[] }));

class Redirected extends Error {
  constructor(readonly url: string) {
    super(`redirect ${url}`);
  }
}
class NotFound extends Error {}

vi.mock("next/headers", () => ({
  headers: async () => state.headers,
  cookies: async () => ({ get: () => undefined, set: () => undefined, delete: () => undefined }),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Redirected(url);
  },
  notFound: () => {
    throw new NotFound("404");
  },
  usePathname: () => "/admin",
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
}));
vi.mock("next/cache", () => ({
  revalidatePath: (path: string) => void state.revalidated.push(path),
  refresh: () => undefined,
}));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

let f: AuthFixture;
let ip = 0;
let n = 0;

beforeAll(async () => {
  f = await createAuthFixture();
  state.handle = f.handle;
});
afterAll(async () => {
  await f.close();
});
beforeEach(async () => {
  const { db } = f.handle;
  state.headers = new Headers();
  state.revalidated = [];
  await db.delete(invitations);
  await db.delete(serviceState);
  await db.delete(auditLog);
  await db.update(clients).set({ active: true });
  await db.update(users).set({ active: true, locale: "fr" });
});
afterEach(() => vi.restoreAllMocks());

async function smtp(enabled: boolean | null) {
  await f.handle.db.delete(serviceState);
  if (enabled !== null) await f.handle.db.insert(serviceState).values({ id: 1, emailEnabled: enabled });
}
async function as(who: "admin" | "a" | "admin dans l'espace de A") {
  state.headers = await f.login(who === "a" ? "a" : "admin", `198.51.100.${(ip += 1) % 250}`);
  if (who !== "admin dans l'espace de A") return;
  const { getAuthService } = await import("@/server/auth/next");
  await getAuthService().openClientSpace((await getAuthService().getSession(state.headers))!, f.ids.A);
}
async function act<T>(run: () => Promise<T>): Promise<T | string> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof Redirected) return error.url;
    if (error instanceof NotFound) return "404";
    throw error;
  }
}
const form = (values: Record<string, string>) => {
  const data = new FormData();
  for (const [k, v] of Object.entries(values)) data.append(k, v);
  return data;
};
const actions = () => import("../gestion-actions");
const resend = async (values: Record<string, string>) => {
  const { renvoyerInvitation } = await actions();
  return act<ResendFormState>(() => renvoyerInvitation({ status: "idle" }, form(values)));
};
const resetPassword = async (clientId: string, userId: string) => {
  const { renouvelerMotDePasse } = await actions();
  return act<UserFormState>(() => renouvelerMotDePasse({ status: "idle" }, form({ clientId, userId })));
};
async function page(id: string): Promise<string> {
  const { default: Page } = await import("./[id]/page");
  return renderToStaticMarkup(
    (await Page({ params: Promise.resolve({ id }), searchParams: Promise.resolve({}) } as never)) as ReactElement,
  );
}
const text = async (id: string) => visible((await page(id)).replace(/&#x27;/g, "'").replace(/&quot;/g, '"'));
const states = async (id: string) => [...(await page(id)).matchAll(/data-etat="([a-z_]+)"/g)].map((m) => m[1]);
const english = () => f.handle.db.update(users).set({ locale: "en" }).where(eq(users.id, f.ids.admin));
const rowsOf = (userId: string) => f.handle.db.select().from(invitations).where(eq(invitations.userId, userId));
const resendButtons = (html: string) => (html.match(/Renvoyer l(?:'|&#x27;)invitation/g) ?? []).length;

/** Invite (admin, SMTP réglé) une personne chez `clientId`. */
async function invited(clientId: string, name = `Invitée QA2 ${n + 1}`) {
  await as("admin");
  await smtp(true);
  const address = `qa2-page-${(n += 1)}@comptoir.example.com`;
  const { inviterUtilisateur } = await actions();
  const result = await act<InviteFormState>(() => inviterUtilisateur({ status: "idle" }, form({ clientId, nom: name, email: address })));
  if (typeof result === "string" || result.status !== "invited") throw new Error(`refusé : ${JSON.stringify(result)}`);
  const [user] = await f.handle.db.select().from(users).where(eq(users.email, address));
  const [inv] = await rowsOf(user!.id);
  return { user: user!, inv: inv!, name };
}

describe("T107b1 QA2 — « annulée » après un mot de passe initial", () => {
  it("fiche en français : « annulée », pas de « Renvoyer », pas de raison ni d'alerte", async () => {
    const { user } = await invited(f.ids.A);
    await f.handle.db.update(invitations).set({ createdAt: sql`now() - interval '30 minutes'` as never }).where(eq(invitations.userId, user.id));
    expect(await resetPassword(f.ids.A, user.id)).toMatchObject({ status: "created" });
    const html = await page(f.ids.A);
    const shown = visible(html.replace(/&#x27;/g, "'"));
    expect(await states(f.ids.A)).toEqual(["annulee"]);
    expect(shown).toContain("Invitation annulée par un mot de passe initial\u00a0: ce lien ne marche plus");
    expect(resendButtons(html)).toBe(0);
    expect(shown).not.toContain("En attente depuis plus de");
    expect(shown).not.toContain("Dernier essai échoué");
  });

  it("fiche en anglais : « cancelled », pas de bouton", async () => {
    const { user } = await invited(f.ids.A);
    await resetPassword(f.ids.A, user.id);
    await english();
    const shown = await text(f.ids.A);
    expect(shown).toContain("Invitation cancelled by an initial password: this link no longer works");
    expect(shown).not.toContain("Send the invitation again");
    expect(shown).not.toContain("Invitation annulée");
  });

  it("renvoi puis mot de passe initial : « annulée » puis « remplacée » ; un autre invité garde son bouton", async () => {
    const first = await invited(f.ids.A, "Première Invitée");
    const second = await invited(f.ids.A, "Seconde Invitée");
    expect(await resend({ clientId: f.ids.A, userId: first.user.id })).toMatchObject({ status: "resent" });
    await resetPassword(f.ids.A, first.user.id);
    const html = await page(f.ids.A);
    const etats = (await states(f.ids.A)).sort();
    expect(etats).toEqual(["annulee", "en_attente", "remplacee"]);
    // Un seul bouton « Renvoyer » : celui de la seconde invitée.
    expect(resendButtons(html)).toBe(1);
    expect(visible(html)).toContain("Seconde Invitée");
    expect((await rowsOf(second.user.id))[0]!.replacedAt).toBeNull();
  });

  it("isolation : annulation chez A, la fiche de B n'a aucune invitation de A ni état « annulée »", async () => {
    const a = await invited(f.ids.A, "Invitée Chez A");
    const b = await invited(f.ids.B, "Invitée Chez B");
    await resetPassword(f.ids.A, a.user.id);
    expect(await states(f.ids.B)).toEqual(["en_attente"]);
    const shownB = await text(f.ids.B);
    expect(shownB).not.toContain("Invitée Chez A");
    expect(shownB).toContain("Invitée Chez B");
    expect(shownB).toContain("Renvoyer l'invitation");
    expect((await rowsOf(b.user.id))[0]!.replacedAt).toBeNull();
  });

  it("isolation : mot de passe initial d'un invité de A demandé avec la fiche de B → refusé, invitation de A intacte", async () => {
    const a = await invited(f.ids.A);
    const before = await rowsOf(a.user.id);
    expect(await resetPassword(f.ids.B, a.user.id)).toMatchObject({ status: "error" });
    expect(await rowsOf(a.user.id)).toEqual(before);
    expect(await states(f.ids.A)).toEqual(["en_attente"]);
  });

  it("isolation : client A connecté ou admin dans l'espace de A → mot de passe initial d'un invité de B refusé, rien ne change", async () => {
    const b = await invited(f.ids.B);
    const before = await rowsOf(b.user.id);
    for (const who of ["a", "admin dans l'espace de A"] as const) {
      await as(who);
      const out = await resetPassword(f.ids.B, b.user.id);
      expect(typeof out === "string" || out.status !== "created").toBe(true);
    }
    expect(await rowsOf(b.user.id)).toEqual(before);
  });

  // NON BLOQUANT. `renouvelerMotDePasse` ne rafraîchit pas la fiche (pas de
  // revalidatePath, src/app/admin/gestion-actions.ts:383-397) : depuis le tour 2,
  // le mot de passe initial CHANGE la fiche (invitation « annulée », bouton caché),
  // mais l'admin continue de voir « En attente d'envoi » et « Renvoyer l'invitation »
  // jusqu'au rechargement ; un clic donne « Cette invitation a déjà été acceptée ».
  it.fails("après « Nouveau mot de passe » sur un invité, la fiche du client est rafraîchie", async () => {
    const { user } = await invited(f.ids.A);
    state.revalidated = [];
    expect(await resetPassword(f.ids.A, user.id)).toMatchObject({ status: "created" });
    expect(state.revalidated).toContain(`/admin/clients/${f.ids.A}`);
  });
});

describe("T107b1 QA2 — renvoi refusé sans SMTP (action de la fiche)", () => {
  it("SMTP coupé, renvoi d'un invité de B depuis la fiche de A : refusé, rien ne change chez B", async () => {
    const b = await invited(f.ids.B);
    await smtp(false);
    const before = await rowsOf(b.user.id);
    expect(await resend({ clientId: f.ids.A, userId: b.user.id })).toMatchObject({ status: "error" });
    expect(await rowsOf(b.user.id)).toEqual(before);
  });

  it("SMTP coupé : client A ou admin dans l'espace de A → 404 (et non le message SMTP), rien ne change", async () => {
    const b = await invited(f.ids.B);
    await smtp(false);
    const before = await rowsOf(b.user.id);
    for (const who of ["a", "admin dans l'espace de A"] as const) {
      await as(who);
      expect(await resend({ clientId: f.ids.B, userId: b.user.id })).toBe("404");
    }
    expect(await rowsOf(b.user.id)).toEqual(before);
  });

  it("SMTP coupé, en anglais : message anglais, rien n'est écrit, pas de rafraîchissement", async () => {
    const { user } = await invited(f.ids.A);
    await smtp(false);
    await english();
    state.revalidated = [];
    const before = await rowsOf(user.id);
    expect(await resend({ clientId: f.ids.A, userId: user.id })).toEqual({
      status: "error",
      message: "Sending emails is not set up on the server: the invitation cannot go out. Create the account with an initial password.",
    });
    expect(await rowsOf(user.id)).toEqual(before);
    expect(state.revalidated).toEqual([]);
  });

  it("SMTP coupé : la fiche montre l'avertissement, garde la création avec mot de passe initial, cache « Renvoyer »", async () => {
    await invited(f.ids.A);
    await smtp(false);
    const html = await page(f.ids.A);
    expect(html).toContain('data-testid="invitation-smtp"');
    expect(resendButtons(html)).toBe(0);
    expect(visible(html.replace(/&#x27;/g, "'"))).toContain("mot de passe initial");
  });
});

describe("T107b1 QA2 — essai raté encore « en attente »", () => {
  const LONG = `Error: 451 ${"tres-long-".repeat(48)}fin`;

  it("message long et balises : échappé, entier, coupable (wrap-anywhere), sans l'alerte « programme de fond »", async () => {
    const { inv } = await invited(f.ids.A);
    await f.handle.db
      .update(invitations)
      .set({
        emailStatus: "pending",
        emailLastError: `${LONG} <img src=x onerror=alert(1)>`,
        createdAt: sql`now() - interval '40 minutes'` as never,
      })
      .where(eq(invitations.id, inv.id));
    const html = await page(f.ids.A);
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    const line = /<p[^>]*data-testid="invitation-essai-rate"[^>]*>/.exec(html)?.[0] ?? "";
    expect(line).toContain("wrap-anywhere");
    expect(visible(html)).toContain(LONG);
    expect(html).not.toContain('data-testid="invitation-en-attente-longue"');
    expect(resendButtons(html)).toBe(1);
  });

  it("message qui contient des accolades {error} {minutes} : affiché tel quel, pas réinterprété", async () => {
    const { inv } = await invited(f.ids.A);
    await f.handle.db
      .update(invitations)
      .set({ emailStatus: "pending", emailLastError: "Error: 421 {error} {minutes} {date}" })
      .where(eq(invitations.id, inv.id));
    expect(await text(f.ids.A)).toContain("Dernier essai échoué\u00a0: Error: 421 {error} {minutes} {date}\u00a0; nouvel essai prévu.");
  });

  it("en anglais : « Last attempt failed: … ; another attempt is scheduled. », pas de texte français", async () => {
    const { inv } = await invited(f.ids.A);
    await f.handle.db.update(invitations).set({ emailStatus: "pending", emailLastError: "Error: 421 busy" }).where(eq(invitations.id, inv.id));
    await english();
    const shown = await text(f.ids.A);
    expect(shown).toContain("Last attempt failed: Error: 421 busy; another attempt is scheduled.");
    expect(shown).not.toContain("Dernier essai");
  });

  it("essai raté puis renvoi : la nouvelle invitation n'hérite pas de la raison", async () => {
    const { user, inv } = await invited(f.ids.A);
    await f.handle.db.update(invitations).set({ emailStatus: "pending", emailLastError: "Error: 421 ancien" }).where(eq(invitations.id, inv.id));
    expect(await resend({ clientId: f.ids.A, userId: user.id })).toMatchObject({ status: "resent" });
    const shown = await text(f.ids.A);
    expect(await states(f.ids.A)).toEqual(["en_attente", "remplacee"]);
    expect(shown).not.toContain("Error: 421 ancien");
  });
});

describe("T107b1 QA2 — alerte « en attente » reformulée, zones cliquables", () => {
  it("FR et EN : l'alerte parle du même fichier de réglages, sans jargon technique (variable d'environnement)", async () => {
    const { inv } = await invited(f.ids.A);
    await f.handle.db.update(invitations).set({ createdAt: sql`now() - interval '16 minutes'` as never }).where(eq(invitations.id, inv.id));
    const fr = await text(f.ids.A);
    expect(fr).toContain("même fichier de réglages que l'application");
    expect(fr).not.toMatch(/BETTER_AUTH|SMTP_URL|\benv\b/);
    await english();
    const en = await text(f.ids.A);
    expect(en).toContain("uses the same settings file as the app");
    expect(en).not.toMatch(/BETTER_AUTH|SMTP_URL|\benv\b/);
  });

  it("bouton « Renvoyer l'invitation » : vrai <button> d'au moins 44 px (min-h-11), nom de la personne pour les lecteurs d'écran", async () => {
    await invited(f.ids.A, "Gérante Accessible");
    const html = await page(f.ids.A);
    const button = /<button[^>]*>Renvoyer l(?:'|&#x27;)invitation<span[^>]*>[^<]*<\/span><\/button>/.exec(html)?.[0] ?? "";
    expect(button).toContain("min-h-11");
    expect(button).toContain('type="submit"');
    expect(button).toContain("Gérante Accessible");
  });
});
