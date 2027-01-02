// T107b1 — QA : cas limites des invitations par e-mail (écrans de l'admin) :
// isolation entre clients, renvoi refusé, entrées invalides, 72 h tout juste,
// message d'échec, plusieurs invitations du même compte, anglais.
import { eq, sql } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthFixture, visible, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { auditLog, clients, invitations, restaurants, serviceState, users } from "@/server/db/schema";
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
const form = (values: Record<string, string | string[]>) => {
  const data = new FormData();
  for (const [k, v] of Object.entries(values)) for (const one of Array.isArray(v) ? v : [v]) data.append(k, one);
  return data;
};
const actions = () => import("../gestion-actions");
const email = () => `invite-${(n += 1)}@comptoir.example.com`;
const invite = async (values: Record<string, string | string[]>) => {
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

const restaurantOf = async (clientId: string) => {
  const [r] = await f.handle.db.select().from(restaurants).where(eq(restaurants.clientId, clientId));
  return r!.id;
};
const rowsOf = (userId: string) => f.handle.db.select().from(invitations).where(eq(invitations.userId, userId));
const states = async (id: string) => [...(await page(id)).matchAll(/data-etat="([a-z_]+)"/g)].map((m) => m[1]);

describe("T107b1 QA — isolation entre clients", () => {
  it("client A connecté : inviter chez B ou renvoyer l'invitation d'un compte de B → 404, rien ne change", async () => {
    await as("admin");
    await smtp(true);
    const address = email();
    const created = await invite({ clientId: f.ids.B, nom: "Chez B", email: address });
    expect(created).toMatchObject({ status: "invited" });
    const [userB] = await f.handle.db.select().from(users).where(eq(users.email, address));
    await as("a");
    const before = await counts();
    expect(await invite({ clientId: f.ids.B, nom: "Intrus", email: email() })).toBe("404");
    expect(await resend({ clientId: f.ids.B, userId: userB!.id })).toBe("404");
    expect(await counts()).toEqual(before);
  });

  it("admin dans l'espace de A : identifiants de B → 404, rien ne change", async () => {
    await as("admin");
    await smtp(true);
    const address = email();
    await invite({ clientId: f.ids.B, nom: "Chez B", email: address });
    const [userB] = await f.handle.db.select().from(users).where(eq(users.email, address));
    await as("admin dans l'espace de A");
    const before = await counts();
    expect(await invite({ clientId: f.ids.B, nom: "Intrus", email: email() })).toBe("404");
    expect(await resend({ clientId: f.ids.B, userId: userB!.id })).toBe("404");
    expect(await counts()).toEqual(before);
  });

  it("invitation chez A avec un restaurant de B : refusée, ni compte ni invitation", async () => {
    await as("admin");
    await smtp(true);
    const before = await counts();
    const result = await invite({
      clientId: f.ids.A,
      nom: "Mélange",
      email: email(),
      acces: "limite",
      restaurantIds: [await restaurantOf(f.ids.B)],
    });
    expect(result).toMatchObject({ status: "error" });
    expect(await counts()).toEqual(before);
  });

  it("invitation chez A limitée à un restaurant de A : acceptée, accès en clair dans la réponse", async () => {
    await as("admin");
    await smtp(true);
    const result = await invite({
      clientId: f.ids.A,
      nom: "Limité",
      email: email(),
      acces: "limite",
      restaurantIds: [await restaurantOf(f.ids.A)],
    });
    expect(result).toMatchObject({ status: "invited" });
    expect(typeof result === "object" && "access" in result && result.access).toContain("Le Comptoir");
  });

  it("renvoi pour un compte de A en passant clientId = B : introuvable (pas de fuite), rien ne change", async () => {
    const { user } = await invited();
    const before = await counts();
    expect(await resend({ clientId: f.ids.B, userId: user.id })).toMatchObject({ status: "error" });
    expect((await rowsOf(user.id)).every((r) => r.replacedAt === null)).toBe(true);
    expect(await counts()).toEqual(before);
  });
});

describe("T107b1 QA — entrées invalides", () => {
  it.each([
    ["e-mail vide", { nom: "Personne", email: "" }],
    ["e-mail sans arobase", { nom: "Personne", email: "pas-une-adresse" }],
    ["nom vide", { nom: "   ", email: "nom-vide@comptoir.example.com" }],
    ["accès inconnu", { nom: "Personne", email: "acces@comptoir.example.com", acces: "n'importe" }],
    ["accès limité sans restaurant", { nom: "Personne", email: "aucun@comptoir.example.com", acces: "limite" }],
  ] as const)("%s : erreur, ni compte ni invitation", async (_label, values) => {
    await as("admin");
    await smtp(true);
    const before = await counts();
    expect(await invite({ clientId: f.ids.A, ...values })).toMatchObject({ status: "error" });
    expect(await counts()).toEqual(before);
  });

  it("clientId inconnu ou mal formé : erreur, rien n'est créé", async () => {
    await as("admin");
    await smtp(true);
    const before = await counts();
    expect(await invite({ clientId: "00000000-0000-4000-8000-000000000000", nom: "X", email: email() })).toMatchObject({ status: "error" });
    expect(await invite({ clientId: "pas-un-id", nom: "X", email: email() })).toMatchObject({ status: "error" });
    expect(await counts()).toEqual(before);
  });

  it("e-mail déjà utilisé (même casse ou casse différente, chez un autre client) : refusé, rien n'est créé", async () => {
    await as("admin");
    await smtp(true);
    const before = await counts();
    expect(await invite({ clientId: f.ids.A, nom: "Double", email: "gerant@comptoir.example.com" })).toMatchObject({ status: "error" });
    expect(await invite({ clientId: f.ids.A, nom: "Double", email: "GERANT@Martin.example.com" })).toMatchObject({ status: "error" });
    expect(await counts()).toEqual(before);
  });

  it("renvoi avec un userId vide ou mal formé : erreur, rien ne change", async () => {
    await invited();
    const before = await counts();
    expect(await resend({ clientId: f.ids.A, userId: "" })).toMatchObject({ status: "error" });
    expect(await resend({ clientId: f.ids.A, userId: "'; DROP TABLE users; --" })).toMatchObject({ status: "error" });
    expect(await counts()).toEqual(before);
  });
});

describe("T107b1 QA — renvoi refusé", () => {
  it("compte désactivé : bouton absent, renvoi refusé avec le message, rien ne change", async () => {
    const { user } = await invited();
    await f.handle.db.update(users).set({ active: false }).where(eq(users.id, user.id));
    expect(await text(f.ids.A)).not.toContain("Renvoyer l'invitation");
    const before = await counts();
    expect(await resend({ clientId: f.ids.A, userId: user.id })).toEqual({
      status: "error",
      message: "Ce compte est désactivé\u00a0: réactivez-le avant de renvoyer l'invitation.",
    });
    expect(await counts()).toEqual(before);
  });

  it("client désactivé : renvoi refusé, rien ne change", async () => {
    const { user } = await invited();
    await f.handle.db.update(clients).set({ active: false }).where(eq(clients.id, f.ids.A));
    expect(await text(f.ids.A)).not.toContain("Renvoyer l'invitation");
    const before = await counts();
    expect(await resend({ clientId: f.ids.A, userId: user.id })).toMatchObject({ status: "error" });
    expect(await counts()).toEqual(before);
  });

  it("compte créé avec mot de passe initial (aucune invitation) : pas d'état ni de bouton, renvoi refusé", async () => {
    await as("admin");
    await smtp(true);
    expect(await states(f.ids.A)).toEqual([]);
    const before = await counts();
    expect(await resend({ clientId: f.ids.A, userId: f.ids.userA })).toMatchObject({ status: "error" });
    expect(await counts()).toEqual(before);
  });

  it("SMTP coupé après l'invitation : bouton « Renvoyer » caché (et renvoi refusé par le serveur, test suivant)", async () => {
    await invited();
    await smtp(false);
    expect(await text(f.ids.A)).not.toContain("Renvoyer l'invitation");
  });

  // Tour 2 : le serveur refuse aussi le renvoi sans SMTP (sinon l'ancien lien était cassé
  // et le nouveau ne partait jamais).
  it.each([
    [false, "L'envoi d'e-mails n'est pas réglé sur le serveur\u00a0: l'invitation ne peut pas partir. Créez le compte avec un mot de passe initial."],
    [null, "Le programme de fond n'a pas encore indiqué si l'envoi d'e-mails est réglé\u00a0: l'invitation ne peut pas partir pour l'instant. Créez le compte avec un mot de passe initial."],
  ] as const)("SMTP %s : renvoi refusé par le serveur, ancienne invitation intacte, aucune nouvelle ligne", async (enabled, message) => {
    const { user, inv } = await invited();
    await smtp(enabled);
    const before = await rowsOf(user.id);
    expect(await resend({ clientId: f.ids.A, userId: user.id })).toEqual({ status: "error", message });
    const after = await rowsOf(user.id);
    expect(after).toEqual(before);
    expect(after).toHaveLength(1);
    expect(after[0]!.replacedAt).toBeNull();
    expect(after[0]!.linkCiphertext).toBe(inv.linkCiphertext);
    expect(after[0]!.linkCiphertext).not.toBeNull();
    expect((await f.handle.db.select().from(auditLog)).map((l) => l.action)).not.toContain("invitation.resend");
  });
});

describe("T107b1 QA — plusieurs invitations du même compte", () => {
  it("deux renvois : une seule invitation active, la plus récente d'abord, les autres « remplacées »", async () => {
    const { user } = await invited();
    expect(await resend({ clientId: f.ids.A, userId: user.id })).toMatchObject({ status: "resent" });
    expect(await resend({ clientId: f.ids.A, userId: user.id })).toMatchObject({ status: "resent" });
    const rows = await rowsOf(user.id);
    expect(rows).toHaveLength(3);
    expect(rows.filter((r) => r.replacedAt === null)).toHaveLength(1);
    expect(rows.filter((r) => r.linkCiphertext !== null)).toHaveLength(1);
    expect(await states(f.ids.A)).toEqual(["en_attente", "remplacee", "remplacee"]);
  });

  it("ancienne invitation en échec puis renvoi : l'échec ancien devient « remplacée », plus de message d'échec à l'écran", async () => {
    const { user, inv } = await invited();
    await f.handle.db
      .update(invitations)
      .set({ emailStatus: "failed", emailLastError: "Error: 550 boîte inconnue" })
      .where(eq(invitations.id, inv.id));
    expect(await text(f.ids.A)).toContain("Raison\u00a0: Error: 550 boîte inconnue");
    await resend({ clientId: f.ids.A, userId: user.id });
    const shown = await text(f.ids.A);
    expect(await states(f.ids.A)).toEqual(["en_attente", "remplacee"]);
    expect(shown).not.toContain("550 boîte inconnue");
  });

  it("ancienne en attente depuis 20 min puis renvoi : seule la nouvelle compte, pas d'alerte « plus de 15 minutes »", async () => {
    const { user, inv } = await invited();
    await f.handle.db.update(invitations).set({ createdAt: sql`now() - interval '20 minutes'` as never }).where(eq(invitations.id, inv.id));
    expect(await text(f.ids.A)).toContain("En attente depuis plus de 15\u00a0minutes");
    await resend({ clientId: f.ids.A, userId: user.id });
    expect(await text(f.ids.A)).not.toContain("En attente depuis plus de");
  });
});

describe("T107b1 QA — dates, message d'échec, jeton", () => {
  it("expiration à 72 h tout juste : expirée ; une minute avant : toujours valable", async () => {
    const { inv } = await invited();
    const set = (expiresAt: unknown) => f.handle.db.update(invitations).set({ emailStatus: "sent", expiresAt: expiresAt as never }).where(eq(invitations.id, inv.id));
    await set(sql`now() + interval '1 minute'`);
    expect(await states(f.ids.A)).toEqual(["envoyee"]);
    await set(sql`now()`);
    expect(await states(f.ids.A)).toEqual(["expiree"]);
    // Créée il y a exactement 72 h avec le délai du service.
    await f.handle.db
      .update(invitations)
      .set({ createdAt: sql`now() - interval '72 hours'` as never, expiresAt: sql`now()` as never })
      .where(eq(invitations.id, inv.id));
    expect(await states(f.ids.A)).toEqual(["expiree"]);
  });

  it("invitation créée a bien une durée de 72 h", async () => {
    const { inv } = await invited();
    expect(inv.expiresAt.getTime() - inv.createdAt.getTime()).toBe(72 * 3600 * 1000);
  });

  it("en attente et expirée (worker arrêté 3 jours) : « expirée », pas d'alerte « en attente »", async () => {
    const { inv } = await invited();
    await f.handle.db
      .update(invitations)
      .set({ createdAt: sql`now() - interval '73 hours'` as never, expiresAt: sql`now() - interval '1 hour'` as never })
      .where(eq(invitations.id, inv.id));
    expect(await states(f.ids.A)).toEqual(["expiree"]);
    expect(await text(f.ids.A)).not.toContain("En attente depuis plus de");
  });

  it("en attente depuis 15 min tout juste : signalée ; 14 min : pas encore", async () => {
    const { inv } = await invited();
    await f.handle.db.update(invitations).set({ createdAt: sql`now() - interval '14 minutes'` as never }).where(eq(invitations.id, inv.id));
    expect(await text(f.ids.A)).not.toContain("En attente depuis plus de");
    await f.handle.db.update(invitations).set({ createdAt: sql`now() - interval '15 minutes'` as never }).where(eq(invitations.id, inv.id));
    expect(await text(f.ids.A)).toContain("En attente depuis plus de 15\u00a0minutes");
  });

  it("message d'échec déjà masqué par le worker : affiché tel quel, sans lien ni jeton, balises échappées", async () => {
    const { inv } = await invited();
    await f.handle.db
      .update(invitations)
      .set({ emailStatus: "failed", emailLastError: "Error: 552 lien *** refusé <script>alert(1)</script>" })
      .where(eq(invitations.id, inv.id));
    const html = await page(f.ids.A);
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).not.toContain("/invitation/");
    expect(html).not.toContain(inv.tokenHash);
    expect(visible(html)).toContain("Error: 552 lien *** refusé");
  });

  // Tour 2 (demande du relecteur) : attente changée. Avant, la raison d'un essai raté
  // n'était pas montrée tant que l'invitation restait « en attente » ; au bout de
  // 15 minutes, l'admin lisait alors « vérifiez que le programme de fond tourne »,
  // alors que celui-ci tourne et que c'est le serveur d'e-mails qui refuse (fausse
  // piste). Maintenant : « Dernier essai échoué : … ; nouvel essai prévu », avec le
  // message déjà masqué par le worker, et pas d'alerte « programme de fond ». Les
  // autres attentes du test (état « en attente », pas de « Raison : » d'échec définitif)
  // sont gardées.
  it("erreur d'un essai intermédiaire (encore « en attente ») : raison affichée comme « nouvel essai prévu », pas comme un échec", async () => {
    const { inv } = await invited();
    await f.handle.db
      .update(invitations)
      .set({ emailStatus: "pending", emailLastError: "Error: 421 réessayez plus tard" })
      .where(eq(invitations.id, inv.id));
    const shown = await text(f.ids.A);
    expect(await states(f.ids.A)).toEqual(["en_attente"]);
    expect(shown).toContain("Dernier essai échoué\u00a0: Error: 421 réessayez plus tard\u00a0; nouvel essai prévu.");
    expect(shown).not.toContain("Raison\u00a0: Error: 421");
    expect(shown).not.toContain("Échec de l'envoi de l'invitation");
  });

  it("réponses des actions : jamais de jeton, d'empreinte, ni de lien", async () => {
    const { user, inv, result } = await invited();
    const again = await resend({ clientId: f.ids.A, userId: user.id });
    const [fresh] = (await rowsOf(user.id)).filter((r) => r.replacedAt === null);
    for (const out of [JSON.stringify(result), JSON.stringify(again)]) {
      expect(out).not.toContain(inv.tokenHash);
      expect(out).not.toContain(fresh!.tokenHash);
      expect(out).not.toContain("/invitation/");
      expect(out).not.toMatch(/token|jeton/i);
    }
    const html = await page(f.ids.A);
    expect(html).not.toContain(fresh!.tokenHash);
    expect(html).not.toContain(fresh!.linkCiphertext!);
  });
});

describe("T107b1 QA — anglais", () => {
  it("états, alerte « plus de 15 minutes », raison d'échec et refus sans SMTP « unknown » en anglais", async () => {
    const { inv } = await invited();
    await f.handle.db.update(users).set({ locale: "en" }).where(eq(users.id, f.ids.admin));
    await f.handle.db.update(invitations).set({ createdAt: sql`now() - interval '16 minutes'` as never }).where(eq(invitations.id, inv.id));
    let shown = await text(f.ids.A);
    expect(shown).toContain("Invitation waiting to be sent");
    expect(shown).not.toContain("En attente depuis");
    expect(shown).not.toContain("Invitation en attente");
    await f.handle.db.update(invitations).set({ emailStatus: "failed", emailLastError: "Error: 550" }).where(eq(invitations.id, inv.id));
    shown = await text(f.ids.A);
    expect(shown).toContain("The invitation could not be sent");
    expect(shown).toContain("Reason: Error: 550");
    await smtp(null);
    expect(await text(f.ids.A)).toContain("The background program has not yet reported");
    expect(await invite({ clientId: f.ids.A, nom: "Person", email: email() })).toMatchObject({
      status: "error",
      message: expect.stringContaining("The background program has not yet reported"),
    });
  });

  it("renvoi d'un compte désactivé, en anglais", async () => {
    const { user } = await invited();
    await f.handle.db.update(users).set({ locale: "en" }).where(eq(users.id, f.ids.admin));
    await f.handle.db.update(users).set({ active: false }).where(eq(users.id, user.id));
    expect(await resend({ clientId: f.ids.A, userId: user.id })).toEqual({
      status: "error",
      message: "This account is deactivated: reactivate it before sending the invitation again.",
    });
  });
});

describe("T107b1 QA — invitation puis mot de passe initial", () => {
  it("après « Nouveau mot de passe » sur un compte invité, le renvoi est refusé côté serveur", async () => {
    const { user } = await invited();
    const { renouvelerMotDePasse } = await actions();
    const reset = await act(() => renouvelerMotDePasse({ status: "idle" }, form({ clientId: f.ids.A, userId: user.id })));
    expect(reset).toMatchObject({ status: "created" });
    // T111 : message dédié à ce cas (avant : « déjà acceptée », inexact).
    expect(await resend({ clientId: f.ids.A, userId: user.id })).toEqual({
      status: "error",
      message:
        "Cette invitation a été annulée par un mot de passe initial\u00a0: il n'y a plus d'invitation à renvoyer. La personne se connecte avec ce mot de passe.",
    });
  });

  // Défaut corrigé au tour 2 : le mot de passe initial ferme les invitations ouvertes
  // (« annulée ») et la fiche ne propose plus « Renvoyer l'invitation ».
  it("après « Nouveau mot de passe » sur un compte invité, la fiche ne propose plus « Renvoyer l'invitation »", async () => {
    const { user } = await invited();
    const { renouvelerMotDePasse } = await actions();
    await act(() => renouvelerMotDePasse({ status: "idle" }, form({ clientId: f.ids.A, userId: user.id })));
    expect(await text(f.ids.A)).not.toContain("Renvoyer l'invitation");
  });
});
