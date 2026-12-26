// T107b1 — invitations par e-mail, écrans de l'admin : fabrique du service,
// refus sans SMTP, création et renvoi depuis la fiche du client, état de
// chaque invitation, accès réservé à l'équipe Tevee hors espace, FR + EN,
// et jamais de jeton à l'écran.
import { eq, sql } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthFixture, visible, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { accounts, auditLog, clients, invitations, restaurants, serviceState, userRestaurants, users } from "@/server/db/schema";
import type { InviteFormState, ResendFormState } from "../gestion-actions";

const state = vi.hoisted(() => ({ headers: new Headers(), handle: undefined as unknown }));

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
vi.mock("next/cache", () => ({ revalidatePath: () => undefined, refresh: () => undefined }));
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
async function as(who: "anonyme" | "admin" | "a" | "admin dans l'espace de A") {
  if (who === "anonyme") return void (state.headers = new Headers());
  state.headers = await f.login(who === "a" ? "a" : "admin", `203.0.113.${(ip += 1) % 250}`);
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
  for (const [k, v] of Object.entries(values)) data.set(k, v);
  return data;
};
const actions = () => import("../gestion-actions");
const email = () => `invite-${(n += 1)}@comptoir.example.com`;
const invite = async (values: Record<string, string>) => {
  const { inviterUtilisateur } = await actions();
  return act<InviteFormState>(() => inviterUtilisateur({ status: "idle" }, form(values)));
};
const resend = async (values: Record<string, string>) => {
  const { renvoyerInvitation } = await actions();
  return act<ResendFormState>(() => renvoyerInvitation({ status: "idle" }, form(values)));
};
async function page(id: string): Promise<string> {
  const { default: Page } = await import("./[id]/page");
  return renderToStaticMarkup(
    (await Page({ params: Promise.resolve({ id }), searchParams: Promise.resolve({}) } as never)) as ReactElement,
  );
}
const text = async (id: string) => visible((await page(id)).replace(/&#x27;/g, "'").replace(/&quot;/g, '"'));
const states = async (id: string) => [...(await page(id)).matchAll(/data-etat="([a-z_]+)"/g)].map((m) => m[1]);
const counts = async () => ({
  users: (await f.handle.db.select().from(users)).length,
  invitations: (await f.handle.db.select().from(invitations)).length,
});
/** Invite (SMTP réglé) une personne chez A et rend son compte et son invitation. */
async function invited() {
  await as("admin");
  await smtp(true);
  const address = email();
  const result = await invite({ clientId: f.ids.A, nom: "Nouvelle Gérante", email: address });
  if (typeof result === "string" || result.status !== "invited") throw new Error(`refusé : ${JSON.stringify(result)}`);
  const [user] = await f.handle.db.select().from(users).where(eq(users.email, address));
  const [inv] = await f.handle.db.select().from(invitations).where(eq(invitations.userId, user!.id));
  return { user: user!, inv: inv!, address, result };
}

describe("T107b1 — fabrique et refus côté serveur", () => {
  it("getInvitationService() rend toujours le même service, sur la base de l'app", async () => {
    const { getInvitationService } = await import("@/server/auth/next");
    expect(getInvitationService()).toBe(getInvitationService());
    await as("admin");
    const { getAuthService } = await import("@/server/auth/next");
    const ctx = (await getAuthService().getSession(state.headers))!.ctx;
    await smtp(true);
    expect(await getInvitationService().emailAvailability(ctx)).toEqual({ canSend: true });
  });

  it.each([
    [false, "L'envoi d'e-mails n'est pas réglé sur le serveur\u00a0: l'invitation ne peut pas partir. Créez le compte avec un mot de passe initial."],
    [null, "Le programme de fond n'a pas encore indiqué si l'envoi d'e-mails est réglé\u00a0: l'invitation ne peut pas partir pour l'instant. Créez le compte avec un mot de passe initial."],
  ] as const)("SMTP %s : invitation refusée avec un message clair, rien n'est créé", async (enabled, message) => {
    await as("admin");
    await smtp(enabled);
    const before = await counts();
    expect(await invite({ clientId: f.ids.A, nom: "Personne", email: email() })).toEqual({ status: "error", message });
    expect(await counts()).toEqual(before);
  });
});

describe("T107b1 — accès réservé à l'équipe Tevee hors espace", () => {
  it.each([
    ["anonyme", "/connexion"],
    ["a", "404"],
    ["admin dans l'espace de A", "404"],
  ] as const)("%s : ni invitation ni renvoi (%s), rien ne change", async (who, outcome) => {
    const { user } = await invited();
    await as(who);
    const before = await counts();
    expect(await invite({ clientId: f.ids.A, nom: "Intrus", email: email() })).toBe(outcome);
    expect(await resend({ clientId: f.ids.A, userId: user.id })).toBe(outcome);
    expect(await counts()).toEqual(before);
  });

  it("un client ne voit pas la fiche (404) ; un admin dans l'espace d'un client est renvoyé vers ses écrans", async () => {
    await invited();
    await as("a");
    expect(await act(() => page(f.ids.A))).toBe("404");
    await as("admin dans l'espace de A");
    expect(await act(() => page(f.ids.A))).toBe("/ecrans");
  });

  it("liste des invitations : refusée à un client et à un admin dans un espace ; la fiche d'un autre client ne les montre pas", async () => {
    const { getAuthService, getInvitationService } = await import("@/server/auth/next");
    const { AccessDeniedError } = await import("@/server/auth");
    await invited();
    expect(await getInvitationService().listInvitations((await getAuthService().getSession(state.headers))!.ctx, f.ids.A)).toHaveLength(1);
    expect(await getInvitationService().listInvitations((await getAuthService().getSession(state.headers))!.ctx, f.ids.B)).toEqual([]);
    expect(await text(f.ids.B)).not.toContain("Invitation en attente d'envoi");
    for (const who of ["a", "admin dans l'espace de A"] as const) {
      await as(who);
      const ctx = (await getAuthService().getSession(state.headers))!.ctx;
      await expect(getInvitationService().listInvitations(ctx, f.ids.A)).rejects.toBeInstanceOf(AccessDeniedError);
    }
  });

  it("renvoi pour le compte d'un autre client : introuvable, rien ne change", async () => {
    const { user } = await invited();
    const before = await counts();
    expect(await resend({ clientId: f.ids.B, userId: user.id })).toEqual({
      status: "error",
      message: "Ce compte est introuvable. Rechargez la page.",
    });
    expect(await counts()).toEqual(before);
  });
});

describe("T107b1 — fiche du client", () => {
  it("SMTP non réglé : l'admin le voit, pas de formulaire d'invitation, la création avec mot de passe initial reste", async () => {
    await as("admin");
    await smtp(false);
    const shown = await text(f.ids.A);
    expect(shown).toContain("L'envoi d'e-mails n'est pas réglé sur le serveur");
    expect(shown).not.toContain("Envoyer l'invitation");
    expect(shown).toContain("Créer l'utilisateur");
  });

  it("SMTP réglé : formulaire d'invitation (vrais <label>, bouton ≥ 44 px) et création avec mot de passe initial", async () => {
    await as("admin");
    await smtp(true);
    const html = await page(f.ids.A);
    const shown = visible(html.replace(/&#x27;/g, "'"));
    expect(shown).toContain("Inviter par e-mail");
    expect(shown).toContain("valable 72\u00a0heures");
    expect(shown).toContain("Créer l'utilisateur");
    const formHtml = html.slice(html.indexOf('data-testid="formulaire-invitation"'));
    expect(formHtml).toMatch(/<label[^>]*for="[^"]+-email"/);
    expect(formHtml).toMatch(/<button type="submit" class="[^"]*min-h-1[12][^"]*">Envoyer l&#x27;invitation<\/button>/);
  });

  it("invitation créée : compte sans mot de passe, réponse sans lien ni jeton, état « en attente d'envoi » sur la fiche", async () => {
    const { user, inv, address, result } = await invited();
    expect(result).toEqual({ status: "invited", email: address, name: "Nouvelle Gérante" });
    expect(await f.handle.db.select().from(accounts).where(eq(accounts.userId, user.id))).toHaveLength(0);
    const html = await page(f.ids.A);
    expect(visible(html.replace(/&#x27;/g, "'"))).toContain("Invitation en attente d'envoi");
    // Ni l'empreinte, ni le lien chiffré, ni un lien d'invitation à l'écran.
    expect(html).not.toContain(inv.tokenHash);
    expect(html).not.toContain(inv.linkCiphertext!);
    expect(html).not.toContain("/invitation/");
    expect(JSON.stringify(result)).not.toContain(inv.tokenHash);
  });

  it("chaque état est lisible : envoyée, échec (avec le message), acceptée, expirée, remplacée", async () => {
    const { inv } = await invited();
    const { db } = f.handle;
    const set = (values: Partial<typeof invitations.$inferInsert>) => db.update(invitations).set(values).where(eq(invitations.id, inv.id));
    await set({ emailStatus: "sent", emailSentAt: new Date() });
    expect(await text(f.ids.A)).toContain("Invitation envoyée");
    await set({ emailStatus: "failed", emailLastError: "Error: connexion au serveur d'e-mails refusée" });
    expect(await text(f.ids.A)).toContain("Échec de l'envoi de l'invitation");
    expect(await text(f.ids.A)).toContain("Raison\u00a0: Error: connexion au serveur d'e-mails refusée");
    await set({ emailStatus: "sent", expiresAt: sql`now() - interval '1 hour'` as never });
    expect(await text(f.ids.A)).toContain("Invitation expirée\u00a0: le lien ne marche plus");
    await set({ usedAt: new Date() });
    expect(await text(f.ids.A)).toContain("Invitation acceptée");
    // Remplacée : se fier à replacedAt (l'e-mail d'une invitation remplacée reste « pending »).
    // Tour 2 : remplacée par un vrai renvoi (une invitation remplacée sans invitation plus
    // récente est maintenant « annulée par un mot de passe initial », test plus bas) ; seule
    // la nouvelle est « en attente d'envoi ».
    await set({ usedAt: null, emailStatus: "pending" });
    expect(await resend({ clientId: f.ids.A, userId: inv.userId })).toMatchObject({ status: "resent" });
    const [old] = await db.select().from(invitations).where(eq(invitations.id, inv.id));
    expect(old!.replacedAt).not.toBeNull();
    expect(old!.emailStatus).toBe("pending");
    const shown = await text(f.ids.A);
    expect(shown).toContain("Invitation remplacée par un nouvel envoi");
    expect(shown.split("Invitation en attente d'envoi")).toHaveLength(2);
    expect(await states(f.ids.A)).toEqual(["en_attente", "remplacee"]);
  });

  it("essai d'envoi raté, nouvel essai prévu : la raison est affichée (masquée), sans l'alerte « programme de fond »", async () => {
    const { inv } = await invited();
    await f.handle.db
      .update(invitations)
      .set({
        emailStatus: "pending",
        emailAttempts: 1,
        emailLastError: "Error: 421 serveur occupé <b>…</b>",
        emailNextAttemptAt: sql`now() + interval '1 minute'` as never,
        createdAt: sql`now() - interval '20 minutes'` as never,
      })
      .where(eq(invitations.id, inv.id));
    const html = await page(f.ids.A);
    const shown = await text(f.ids.A);
    expect(await states(f.ids.A)).toEqual(["en_attente"]);
    expect(shown).toContain("Invitation en attente d'envoi");
    expect(shown).toContain("Dernier essai échoué\u00a0: Error: 421 serveur occupé &lt;b&gt;…&lt;/b&gt;\u00a0; nouvel essai prévu.");
    expect(html).not.toContain("<b>");
    expect(html).not.toContain(inv.tokenHash);
    expect(shown).not.toContain("En attente depuis plus de");
    expect(shown).not.toContain("programme de fond");
    expect(shown).not.toContain("Raison\u00a0:");
    // Même invitation sans essai raté : l'alerte revient, sans la raison.
    await f.handle.db.update(invitations).set({ emailLastError: null }).where(eq(invitations.id, inv.id));
    const again = await text(f.ids.A);
    expect(again).toContain("En attente depuis plus de 15\u00a0minutes");
    expect(again).not.toContain("Dernier essai échoué");
    // En anglais.
    await f.handle.db.update(invitations).set({ emailLastError: "Error: 421 busy" }).where(eq(invitations.id, inv.id));
    await f.handle.db.update(users).set({ locale: "en" }).where(eq(users.id, f.ids.admin));
    expect(await text(f.ids.A)).toContain("Last attempt failed: Error: 421 busy; another attempt is scheduled.");
  });

  it("« Nouveau mot de passe initial » sur un compte invité : invitation annulée (plus envoyée ni utilisable), « Renvoyer » caché", async () => {
    const { user, inv } = await invited();
    expect(await text(f.ids.A)).toContain("Renvoyer l'invitation");
    const { renouvelerMotDePasse } = await actions();
    expect(await act(() => renouvelerMotDePasse({ status: "idle" }, form({ clientId: f.ids.A, userId: user.id })))).toMatchObject({
      status: "created",
    });
    const [row] = await f.handle.db.select().from(invitations).where(eq(invitations.id, inv.id));
    expect(row!.replacedAt).not.toBeNull();
    expect(row!.linkCiphertext).toBeNull();
    expect(row!.usedAt).toBeNull();
    const shown = await text(f.ids.A);
    expect(await states(f.ids.A)).toEqual(["annulee"]);
    expect(shown).toContain("Invitation annulée par un mot de passe initial\u00a0: ce lien ne marche plus");
    expect(shown).not.toContain("Invitation remplacée par un nouvel envoi");
    expect(shown).not.toContain("Renvoyer l'invitation");
    // Envoi par le programme de fond et lien : voir invitations.t107a.test.ts (« T107b1 — mot de passe initial »).
    await f.handle.db.update(users).set({ locale: "en" }).where(eq(users.id, f.ids.admin));
    expect(await text(f.ids.A)).toContain("Invitation cancelled by an initial password: this link no longer works");
  });

  it("en attente d'envoi depuis plus de 15 minutes : signalée (worker sans secret ou arrêté)", async () => {
    const { inv } = await invited();
    expect(await text(f.ids.A)).not.toContain("En attente depuis plus de");
    await f.handle.db
      .update(invitations)
      .set({ createdAt: sql`now() - interval '16 minutes'` as never })
      .where(eq(invitations.id, inv.id));
    expect(await text(f.ids.A)).toContain("En attente depuis plus de 15\u00a0minutes");
    // Une invitation partie n'est pas signalée.
    await f.handle.db.update(invitations).set({ emailStatus: "sent" }).where(eq(invitations.id, inv.id));
    expect(await text(f.ids.A)).not.toContain("En attente depuis plus de");
  });

  it("« Renvoyer l'invitation » : nouveau lien, l'ancien remplacé ; refusé une fois acceptée (bouton absent)", async () => {
    const { user, inv } = await invited();
    expect(await text(f.ids.A)).toContain("Renvoyer l'invitation");
    expect(await resend({ clientId: f.ids.A, userId: user.id })).toEqual({
      status: "resent",
      message: "Nouvelle invitation créée\u00a0: l'ancien lien ne marche plus, le nouvel e-mail part dans la minute.",
    });
    const rows = await f.handle.db.select().from(invitations).where(eq(invitations.userId, user.id));
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.id === inv.id)!.replacedAt).not.toBeNull();
    expect((await f.handle.db.select().from(auditLog)).map((l) => l.action)).toContain("invitation.resend");
    const shown = await text(f.ids.A);
    expect(shown).toContain("Invitation remplacée par un nouvel envoi");
    expect(shown).toContain("Invitation en attente d'envoi");
    await f.handle.db
      .update(invitations)
      .set({ usedAt: new Date() })
      .where(sql`${invitations.userId} = ${user.id} AND ${invitations.replacedAt} IS NULL`);
    expect(await text(f.ids.A)).not.toContain("Renvoyer l'invitation");
    expect(await resend({ clientId: f.ids.A, userId: user.id })).toEqual({
      status: "error",
      message: "Cette invitation a déjà été acceptée\u00a0: le compte a son mot de passe.",
    });
  });

  // Complète la QA (accès limité à un restaurant de A accepté, restaurant de B refusé,
  // limité sans restaurant refusé) : accès réellement enregistré, mélange A + B, message exact.
  it("choix des restaurants : seul le restaurant coché de A est enregistré ; sans restaurant ou avec un de B : refusé", async () => {
    await as("admin");
    await smtp(true);
    const { db } = f.handle;
    const [first] = await db.select().from(restaurants).where(eq(restaurants.clientId, f.ids.A));
    const [second] = await db.insert(restaurants).values({ clientId: f.ids.A, name: "Le Comptoir Gare" }).returning();
    const [ofB] = await db.select().from(restaurants).where(eq(restaurants.clientId, f.ids.B));
    const { inviterUtilisateur } = await actions();
    const send = (restaurantIds: string[], address = email()) => {
      const data = form({ clientId: f.ids.A, nom: "Gérante Limitée", email: address, acces: "limite" });
      for (const id of restaurantIds) data.append("restaurantIds", id);
      return act<InviteFormState>(() => inviterUtilisateur({ status: "idle" }, data));
    };
    try {
      const address = email();
      expect(await send([second!.id], address)).toMatchObject({ status: "invited", access: expect.stringContaining("Le Comptoir Gare") });
      const [user] = await db.select().from(users).where(eq(users.email, address));
      expect(user!.limitedToRestaurants).toBe(true);
      expect((await db.select().from(userRestaurants).where(eq(userRestaurants.userId, user!.id))).map((r) => r.restaurantId)).toEqual([
        second!.id,
      ]);
      expect(await db.select().from(invitations).where(eq(invitations.userId, user!.id))).toHaveLength(1);

      const before = await counts();
      expect(await send([])).toEqual({ status: "error", message: "Cochez au moins un restaurant." });
      const mixed = await send([first!.id, ofB!.id]);
      expect(mixed).toMatchObject({ status: "error" });
      expect(JSON.stringify(mixed)).not.toContain("Boulangerie Martin");
      expect(await send([ofB!.id])).toMatchObject({ status: "error" });
      expect(await counts()).toEqual(before);
    } finally {
      await db.delete(userRestaurants).where(eq(userRestaurants.restaurantId, second!.id));
      await db.delete(restaurants).where(eq(restaurants.id, second!.id));
    }
  });

  it("en anglais (langue de l'admin) : textes et refus traduits", async () => {
    const { user } = await invited();
    await f.handle.db.update(users).set({ locale: "en" }).where(eq(users.id, f.ids.admin));
    const shown = await text(f.ids.A);
    expect(shown).toContain("Invite by email");
    expect(shown).toContain("Invitation waiting to be sent");
    expect(shown).toContain("Send the invitation again");
    await smtp(false);
    expect(await text(f.ids.A)).toContain("Sending emails is not set up on the server");
    expect(await invite({ clientId: f.ids.A, nom: "Person", email: email() })).toEqual({
      status: "error",
      message: "Sending emails is not set up on the server: the invitation cannot go out. Create the account with an initial password.",
    });
    // Tour 2 : le renvoi est aussi refusé sans SMTP (traduit).
    expect(await resend({ clientId: f.ids.A, userId: user.id })).toEqual({
      status: "error",
      message: "Sending emails is not set up on the server: the invitation cannot go out. Create the account with an initial password.",
    });
    await smtp(true);
    await f.handle.db.update(invitations).set({ usedAt: new Date() }).where(eq(invitations.userId, user.id));
    expect(await resend({ clientId: f.ids.A, userId: user.id })).toEqual({
      status: "error",
      message: "This invitation has already been accepted: the account has its password.",
    });
  });
});
