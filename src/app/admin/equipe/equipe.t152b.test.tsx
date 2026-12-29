// T152b — page « Équipe Tevee » (/admin/equipe) : qui y a accès, liste des
// comptes, « Ajouter un membre de l'équipe » (invitation ou mot de passe
// initial, envoi d'e-mails réglé ou non), renvoi, désactivation / réactivation
// (jamais soi-même), « Modifier l'adresse e-mail » (T151b), FR + EN, menu.
// De bout en bout : page → action → moteur T152a → garde → better-auth → PGlite.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, eq, sql } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { adminMenu } from "@/components/espace-shell";
import { createAuthFixture, EMAILS, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { accounts, auditLog, clients, emailChangeNotices, invitations, serviceState, sessions, users } from "@/server/db/schema";
import type { TeamMemberFormState, TeamResendState } from "./actions";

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
  usePathname: () => "/admin/equipe",
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
}));
vi.mock("next/cache", () => ({
  revalidatePath: (p: string) => void state.revalidated.push(p),
  refresh: () => undefined,
}));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

let f: AuthFixture;
let storageDir: string;
let ip = 0;
let n = 0;
const nextIp = () => `203.0.113.${((ip += 1) % 250) + 1}`;

beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-t152b-"));
  vi.stubEnv("STORAGE_DIR", storageDir);
  f = await createAuthFixture();
  state.handle = f.handle;
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await f.close();
  await rm(storageDir, { recursive: true, force: true });
});
beforeEach(async () => {
  const { db } = f.handle;
  state.headers = new Headers();
  state.revalidated = [];
  await db.delete(sessions);
  await db.delete(emailChangeNotices);
  await db.delete(invitations);
  await db.delete(auditLog);
  await db.delete(users).where(sql`${users.id} not in (${f.ids.admin}, ${f.ids.userA}, ${f.ids.userB})`);
  await db.update(clients).set({ active: true });
  await db.update(users).set({ active: true, locale: "fr" });
  await db.update(users).set({ email: EMAILS.admin }).where(eq(users.id, f.ids.admin));
  await smtp(true);
});

async function smtp(enabled: boolean) {
  await f.handle.db.delete(serviceState);
  await f.handle.db.insert(serviceState).values({ id: 1, emailEnabled: enabled });
}
async function as(who: "anonyme" | "admin" | "a" | "admin dans l'espace de A") {
  if (who === "anonyme") return void (state.headers = new Headers());
  state.headers = await f.login(who === "a" ? "a" : "admin", nextIp());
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
const actions = () => import("./actions");
const decode = (html: string) => html.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");

async function page(query: Record<string, string> = {}): Promise<string> {
  const { default: Page } = await import("./page");
  try {
    return decode(renderToStaticMarkup((await Page({ searchParams: Promise.resolve(query) } as never)) as ReactElement));
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    if (error instanceof NotFound) return "404";
    throw error;
  }
}
/** Carte d'un membre dans la page (du `<li>` à sa fin). */
function cardOf(html: string, userId: string): string {
  const start = html.indexOf(`data-membre="${userId}"`);
  expect(start, `carte de ${userId}`).toBeGreaterThan(-1);
  const end = html.indexOf("</li>", start);
  return html.slice(start, end);
}
const invite = async (values: Record<string, string>) => {
  const { inviterMembre } = await actions();
  return act<TeamMemberFormState>(() => inviterMembre({ status: "idle" }, form(values)));
};
const create = async (values: Record<string, string>) => {
  const { creerMembre } = await actions();
  return act<TeamMemberFormState>(() => creerMembre({ status: "idle" }, form(values)));
};
const resend = async (userId: string) => {
  const { renvoyerInvitationMembre } = await actions();
  return act<TeamResendState>(() => renvoyerInvitationMembre({ status: "idle" }, form({ userId })));
};
const deactivate = async (userId: string) => {
  const { desactiverMembre } = await actions();
  return act(() => desactiverMembre(form({ userId })));
};
const reactivate = async (userId: string) => {
  const { reactiverMembre } = await actions();
  return act(() => reactiverMembre(form({ userId })));
};
const address = () => `membre-${(n += 1)}@tevee.example.com`;
async function userByEmail(email: string) {
  const [row] = await f.handle.db.select().from(users).where(eq(users.email, email));
  return row;
}
/** Un second membre de l'équipe avec un mot de passe (créé par l'action, comme sur la page). */
async function secondMember() {
  await as("admin");
  const email = address();
  const created = await create({ nom: "Bob Équipe", email, langue: "fr" });
  if (typeof created === "string" || created.status !== "created") throw new Error(JSON.stringify(created));
  return (await userByEmail(email))!;
}

describe("T152b — qui a accès à /admin/equipe", () => {
  it("menu admin : lien « Équipe Tevee » (FR) / « Tevee team » (EN) vers /admin/equipe", () => {
    expect(adminMenu("fr")).toContainEqual(expect.objectContaining({ href: "/admin/equipe", label: "Équipe Tevee" }));
    expect(adminMenu("en")).toContainEqual(expect.objectContaining({ href: "/admin/equipe", label: "Tevee team" }));
  });

  it("non connecté → page de connexion ; compte client → introuvable ; admin dans l'espace d'un client → renvoyé vers l'espace", async () => {
    await as("anonyme");
    expect(await page()).toBe("→ /connexion");
    await as("a");
    expect(await page()).toBe("404");
    await as("admin dans l'espace de A");
    expect(await page()).toBe("→ /ecrans");
  });

  it("actions : compte client et admin dans l'espace d'un client → introuvable, rien n'est créé ni désactivé", async () => {
    const bob = await secondMember();
    for (const who of ["a", "admin dans l'espace de A"] as const) {
      await as(who);
      const email = address();
      expect(await invite({ nom: "Intrus", email })).toBe("404");
      expect(await create({ nom: "Intrus", email })).toBe("404");
      expect(await resend(bob.id)).toBe("404");
      expect(await deactivate(bob.id)).toBe("404");
      expect(await reactivate(bob.id)).toBe("404");
      expect(await userByEmail(email)).toBeUndefined();
    }
    expect((await userByEmail(bob.email))!.active).toBe(true);
    await as("anonyme");
    expect(await invite({ nom: "Intrus", email: address() })).toBe("/connexion");
  });

  it("aucun compte d'un client n'apparaît dans la liste", async () => {
    await as("admin");
    const html = await page();
    expect(html).not.toContain(EMAILS.a);
    expect(html).not.toContain(EMAILS.b);
    expect(html).toContain(EMAILS.admin);
  });
});

describe("T152b — liste des comptes", () => {
  it("son propre compte : nom, e-mail, dernière connexion, actif, « (vous) », pas de « Désactiver », note claire, « Modifier l'adresse e-mail »", async () => {
    await as("admin");
    const html = await page();
    expect(html).toContain("<h1");
    expect(html).toContain("Équipe Tevee");
    const card = cardOf(html, f.ids.admin);
    expect(card).toContain(EMAILS.admin);
    expect(card).toContain("(vous)");
    expect(card).toContain("Dernière connexion");
    // Session ouverte par `as("admin")` : une date, pas « aucune connexion ».
    expect(card).not.toContain("Aucune connexion connue");
    expect(card).toContain("Actif");
    expect(card).toContain("Aucune invitation (mot de passe déjà choisi)");
    expect(card).not.toContain(">Désactiver<");
    expect(card).toContain("vous ne pouvez pas le désactiver vous-même");
    expect(card).toContain("Modifier l'adresse e-mail");
  });

  it("un autre membre : bouton « Désactiver » avec son nom pour les lecteurs d'écran, « Modifier l'adresse e-mail »", async () => {
    const bob = await secondMember();
    const html = await page();
    const card = cardOf(html, bob.id);
    expect(card).toContain("Bob Équipe");
    expect(card).toContain("Aucune connexion connue");
    expect(card).toContain("Désactiver");
    expect(card).toContain("Modifier l'adresse e-mail");
    expect(card).not.toContain("(vous)");
  });
});

describe("T152b — ajouter un membre de l'équipe", () => {
  it("envoi réglé : invitation enregistrée, message « part dans la minute » (jamais « envoyé »), carte « en attente » avec « Renvoyer l'invitation »", async () => {
    await as("admin");
    const html0 = await page();
    expect(html0).toContain("Ajouter un membre de l'équipe");
    expect(html0).toContain("Envoyer l'invitation");
    expect(html0).toContain("Créer avec un mot de passe initial");
    expect(html0).toMatch(/<label[^>]*for="[^"]+-nom"/);
    expect(html0).toMatch(/<label[^>]*for="[^"]+-email"/);
    expect(html0).toMatch(/<label[^>]*for="[^"]+-langue"/);
    expect(html0).not.toContain('data-testid="envoi-non-regle"');

    const email = address();
    const result = await invite({ nom: "Camille Équipe", email, langue: "en" });
    expect(result).toEqual({ status: "invited", name: "Camille Équipe", email });
    expect(state.revalidated).toContain("/admin/equipe");
    const user = (await userByEmail(email))!;
    expect(user.role).toBe("admin");
    expect(user.clientId).toBeNull();
    expect(user.locale).toBe("en");

    const card = cardOf(await page(), user.id);
    expect(card).toContain('data-etat="en_attente"');
    expect(card).toContain("Renvoyer l'invitation");
    expect(await resend(user.id)).toEqual({
      status: "resent",
      message: "Nouvelle invitation créée\u00a0: l'ancien lien ne marche plus, le nouvel e-mail part dans la minute.",
    });
  });

  it("le message de réussite d'une invitation ne dit jamais qu'un e-mail est parti", async () => {
    const { translateAdmin } = await import("@/i18n/admin");
    const fr = translateAdmin("fr", "admin.team.invited", { name: "X", email: "x@example.com" });
    const en = translateAdmin("en", "admin.team.invited", { name: "X", email: "x@example.com" });
    expect(fr).toContain("part dans la minute");
    expect(fr).not.toMatch(/envoyé|est parti/);
    expect(en).toContain("goes out within a minute");
    expect(en).not.toMatch(/\bsent\b/);
  });

  it("adresse déjà prise : refus clair, aucun compte en plus", async () => {
    await as("admin");
    const result = await invite({ nom: "Doublon", email: EMAILS.a });
    expect(result).toMatchObject({ status: "error" });
    expect(JSON.stringify(result)).not.toMatch(/\b[45]\d\d\b|\/api\//);
    expect((await f.handle.db.select().from(users).where(eq(users.name, "Doublon"))).length).toBe(0);
  });

  it("envoi d'e-mails non réglé : avertissement, pas de bouton « Envoyer l'invitation », invitation refusée sans rien créer, mot de passe initial montré une fois", async () => {
    await smtp(false);
    await as("admin");
    const html = await page();
    expect(html).toContain('data-testid="envoi-non-regle"');
    expect(html).toContain("L'envoi d'e-mails n'est pas réglé sur le serveur");
    expect(html).not.toContain("Envoyer l'invitation");
    expect(html).toContain("Créer avec un mot de passe initial");

    const refused = address();
    const r = await invite({ nom: "Sans e-mail", email: refused });
    expect(r).toMatchObject({ status: "error" });
    expect(await userByEmail(refused)).toBeUndefined();

    const email = address();
    const created = await create({ nom: "Dana Équipe", email });
    if (typeof created === "string" || created.status !== "created") throw new Error(JSON.stringify(created));
    expect(created.initialPassword.length).toBeGreaterThanOrEqual(10);
    const user = (await userByEmail(email))!;
    expect(user.role).toBe("admin");
    expect((await f.service.signIn({ email, password: created.initialPassword, ip: nextIp() })).ok).toBe(true);
  });

  it("membre invité quand l'envoi n'est plus réglé : pas de « Renvoyer », phrase claire", async () => {
    await as("admin");
    const email = address();
    await invite({ nom: "Eli Équipe", email });
    const user = (await userByEmail(email))!;
    await smtp(false);
    const card = cardOf(await page(), user.id);
    expect(card).not.toContain("Renvoyer l'invitation");
    expect(card).toContain("Renvoi de l'invitation impossible tant que l'envoi d'e-mails n'est pas réglé.");
  });
});

/**
 * L'admin connecté perd son mot de passe le temps de `run` (sa session reste
 * ouverte, mais il ne pourrait plus se reconnecter) : Bob devient le dernier
 * compte actif de l'équipe qui peut se connecter. Mot de passe remis ensuite.
 */
async function withoutAdminPassword(run: () => Promise<void>) {
  const { db } = f.handle;
  const own = and(eq(accounts.providerId, "credential"), eq(accounts.accountId, f.ids.admin));
  const [row] = await db.select({ password: accounts.password }).from(accounts).where(own);
  expect(row?.password, "mot de passe de l'admin de test").toBeTruthy();
  await db.update(accounts).set({ password: null }).where(own);
  try {
    await run();
  } finally {
    await db.update(accounts).set({ password: row!.password }).where(own);
  }
}
/** Texte du message `role="alert"` de la page (un seul attendu). */
function alertText(html: string): string | undefined {
  return /role="alert"[^>]*>([^<]*)</.exec(html)?.[1];
}

describe("T152b — désactiver / réactiver", () => {
  it("désactiver un autre membre puis le réactiver : messages sur la page, sessions fermées", async () => {
    const bob = await secondMember();
    expect(await deactivate(bob.id)).toBe(`/admin/equipe?resultat=desactive&compte=${bob.id}`);
    expect((await userByEmail(bob.email))!.active).toBe(false);
    let html = await page({ resultat: "desactive", compte: bob.id });
    expect(html).toContain("Bob Équipe est désactivé\u00a0: ses connexions en cours ont été fermées.");
    expect(cardOf(html, bob.id)).toContain("Désactivé");
    expect(cardOf(html, bob.id)).toContain("Réactiver");
    // Double clic : rien ne change, message juste.
    expect(await deactivate(bob.id)).toBe(`/admin/equipe?resultat=deja-desactive&compte=${bob.id}`);

    expect(await reactivate(bob.id)).toBe(`/admin/equipe?resultat=reactive&compte=${bob.id}`);
    expect((await userByEmail(bob.email))!.active).toBe(true);
    html = await page({ resultat: "reactive", compte: bob.id });
    expect(html).toContain("Bob Équipe est réactivé.");
  });

  it("se désactiver soi-même (formulaire forgé) : refusé, message clair, compte toujours actif", async () => {
    await as("admin");
    expect(await deactivate(f.ids.admin)).toBe(`/admin/equipe?erreur=soi-meme&compte=${f.ids.admin}`);
    expect((await userByEmail(EMAILS.admin))!.active).toBe(true);
    const html = await page({ erreur: "soi-meme", compte: f.ids.admin });
    expect(html).toContain('role="alert"');
    expect(html).toContain("désactiver votre propre compte");
  });

  it("dernier compte actif qui peut se connecter (formulaire forgé) : refusé, il reste actif, message clair, pas de « Désactiver » sur sa carte", async () => {
    const bob = await secondMember();
    await withoutAdminPassword(async () => {
      expect(await deactivate(bob.id)).toBe(`/admin/equipe?erreur=dernier&compte=${bob.id}`);
      expect((await userByEmail(bob.email))!.active).toBe(true);
      expect(await f.handle.db.select().from(auditLog).where(eq(auditLog.action, "team.deactivate"))).toEqual([]);

      const html = await page({ erreur: "dernier", compte: bob.id });
      expect(alertText(html)).toContain("C'est le dernier compte actif de l'équipe Tevee qui peut se connecter");
      expect(html).not.toContain('role="status"');
      const card = cardOf(html, bob.id);
      expect(card).toContain("Actif");
      expect(card).not.toContain("Désactiver");
      expect(card).toContain('data-testid="note-desactivation"');
      expect(card).toContain("Dernier compte actif de l'équipe Tevee");
      expect(card).toContain("Modifier l'adresse e-mail");
    });
    // Dès qu'un autre compte peut de nouveau se connecter, Bob peut être désactivé.
    expect(cardOf(await page(), bob.id)).toContain("Désactiver");
    expect(cardOf(await page(), bob.id)).not.toContain("Dernier compte actif");
  });

  it("réactiver un compte déjà actif (double clic) : rien ne change, message « était déjà actif »", async () => {
    const bob = await secondMember();
    expect(await reactivate(bob.id)).toBe(`/admin/equipe?resultat=deja-actif&compte=${bob.id}`);
    expect((await userByEmail(bob.email))!.active).toBe(true);
    const html = await page({ resultat: "deja-actif", compte: bob.id });
    expect(html).toContain("Bob Équipe était déjà actif.");
    expect(html).not.toContain('role="alert"');
  });

  it("identifiant de compte sans forme possible (vide, démesuré, caractère de contrôle) : « introuvable », jamais remis dans l'adresse", async () => {
    await as("admin");
    const nul = String.fromCharCode(0);
    for (const userId of ["", "x".repeat(300), `a${nul}b`, `a${String.fromCharCode(10)}b`]) {
      expect(await deactivate(userId)).toBe("/admin/equipe?erreur=introuvable");
      expect(await reactivate(userId)).toBe("/admin/equipe?erreur=introuvable");
    }
    // Identifiant possible mais inconnu : il reste dans l'adresse (la page n'y trouve aucun compte).
    expect(await deactivate("compte-inconnu")).toBe("/admin/equipe?erreur=introuvable&compte=compte-inconnu");
  });

  it("code inconnu dans l'adresse : aucun message inventé", async () => {
    await as("admin");
    const html = await page({ resultat: "<script>", erreur: "toString", compte: f.ids.admin });
    expect(html).not.toContain('role="alert"');
    expect(html).not.toContain('role="status"');
  });

  it("compte d'un client visé par les actions de l'équipe : introuvable, rien ne change", async () => {
    await as("admin");
    const redirected = await deactivate(f.ids.userA);
    expect(redirected).toMatch(/^\/admin\/equipe\?erreur=(introuvable|refuse)&/);
    expect((await userByEmail(EMAILS.a))!.active).toBe(true);
  });
});

describe("T152b — « Modifier l'adresse e-mail » (T151b) depuis la page", () => {
  it("adresse d'un autre membre changée : page « Équipe Tevee » rafraîchie, nouvelle adresse sur sa carte", async () => {
    const bob = await secondMember();
    state.revalidated = [];
    const { modifierAdresseEmail } = await import("../gestion-actions");
    const result = await act(() => modifierAdresseEmail({ status: "idle" }, form({ userId: bob.id, email: "bob.nouveau@tevee.example.com" })));
    expect(result).toMatchObject({ status: "changed", userId: bob.id, email: "bob.nouveau@tevee.example.com", own: false });
    expect(state.revalidated).toContain("/admin/equipe");
    expect(cardOf(await page(), bob.id)).toContain("bob.nouveau@tevee.example.com");
  });
});

describe("T152b — anglais", () => {
  it("admin en anglais : page entière en anglais", async () => {
    await f.handle.db.update(users).set({ locale: "en" }).where(eq(users.id, f.ids.admin));
    await smtp(false);
    await as("admin");
    const html = await page();
    expect(html).toContain("Tevee team");
    expect(html).toContain("Add a team member");
    expect(html).toContain("Email sending isn't set up on the server");
    expect(html).toContain("(you)");
    expect(html).toContain("This is your account: you can't deactivate it yourself.");
    expect(html).not.toContain("Ajouter un membre");
    expect(html).not.toContain("Dernière connexion");
  });
});
