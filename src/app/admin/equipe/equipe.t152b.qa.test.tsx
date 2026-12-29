// T152b — QA : cas limites de la page « Équipe Tevee » (identifiants forgés,
// compte client visé, espace d'un client, envoi non réglé, double envoi, anglais).
// De bout en bout : page → action → moteur T152a → garde → better-auth → PGlite.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, eq, sql } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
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
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-t152b-qa-"));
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
const address = () => `qa-${(n += 1)}@tevee.example.com`;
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

const jargon = /\b[45]\d\d\b|\/api\/|Error|undefined|null|\[object|stack|SQL|token|jeton/i;
const msgOf = (r: unknown) => (typeof r === "object" && r && "message" in r ? String(r.message) : String(r));
const invitationsOf = async (userId: string) =>
  f.handle.db.select().from(invitations).where(eq(invitations.userId, userId));

describe("T152b QA — identifiants forgés", () => {
  it("compte client visé par « Renvoyer » et « Réactiver » : introuvable, aucune invitation, aucun changement", async () => {
    await f.handle.db.update(users).set({ active: false }).where(eq(users.id, f.ids.userB));
    await as("admin");
    const r = await resend(f.ids.userA);
    expect(r).toMatchObject({ status: "error" });
    expect(msgOf(r)).not.toMatch(jargon);
    expect(await invitationsOf(f.ids.userA)).toHaveLength(0);
    expect(await reactivate(f.ids.userB)).toMatch(/^\/admin\/equipe\?erreur=(introuvable|refuse)&/);
    expect((await userByEmail(EMAILS.b))!.active).toBe(false);
  });

  it("identifiant inexistant, vide ou bizarre : message clair, jamais d'exception brute", async () => {
    await as("admin");
    for (const id of ["inconnu-123", "", "' or 1=1 --", "../admin"]) {
      // Tour 2 (reprise du relecteur) : un identifiant vide n'a pas la forme d'un
      // identifiant, il n'est plus remis dans l'adresse (`compte=`).
      expect(await deactivate(id)).toMatch(id === "" ? /^\/admin\/equipe\?erreur=introuvable$/ : /^\/admin\/equipe\?erreur=(introuvable|refuse)&compte=/);
      const r = await resend(id);
      expect(r).toMatchObject({ status: "error" });
      expect(msgOf(r)).not.toMatch(jargon);
    }
    expect((await userByEmail(EMAILS.admin))!.active).toBe(true);
  });

  it("résultat forgé dans l'adresse avec le compte d'un client : aucun nom de client ni message inventé", async () => {
    await as("admin");
    const [a] = await f.handle.db.select().from(users).where(eq(users.id, f.ids.userA));
    const html = await page({ resultat: "desactive", compte: f.ids.userA });
    expect(html).not.toContain(a!.name);
    expect(html).not.toContain('role="status"');
  });

  it("se désactiver soi-même : pas de bouton sur sa carte, refus forcé même en double", async () => {
    await as("admin");
    expect(cardOf(await page(), f.ids.admin)).not.toContain("Désactiver<");
    for (let i = 0; i < 2; i += 1) {
      expect(await deactivate(f.ids.admin)).toBe(`/admin/equipe?erreur=soi-meme&compte=${f.ids.admin}`);
    }
    expect((await userByEmail(EMAILS.admin))!.active).toBe(true);
  });

  it("membre désactivé : toutes ses sessions sont fermées", async () => {
    const bob = await secondMember();
    await as("admin");
    expect(await deactivate(bob.id)).toBe(`/admin/equipe?resultat=desactive&compte=${bob.id}`);
    // Ses sessions sont fermées : plus aucune ligne de session pour lui.
    expect(await f.handle.db.select().from(sessions).where(eq(sessions.userId, bob.id))).toHaveLength(0);
  });
});

describe("T152b QA — accès", () => {
  it("admin dans l'espace d'un client : page et toutes les actions refusées, même avec un identifiant de l'équipe", async () => {
    await as("admin dans l'espace de A");
    expect(await page()).not.toContain("Équipe Tevee</h1>");
    expect(await deactivate(f.ids.admin)).toBe("404");
    expect(await resend(f.ids.admin)).toBe("404");
    expect(await create({ nom: "Intrus", email: "intrus@example.com" })).toBe("404");
    expect(await userByEmail("intrus@example.com")).toBeUndefined();
  });

  it("compte client désactivé ou anonyme : jamais de page ni de création", async () => {
    await as("anonyme");
    expect(await create({ nom: "Intrus", email: "intrus2@example.com" })).toBe("/connexion");
    expect(await resend(f.ids.admin)).toBe("/connexion");
    expect(await deactivate(f.ids.admin)).toBe("/connexion");
    expect(await reactivate(f.ids.admin)).toBe("/connexion");
    expect(await userByEmail("intrus2@example.com")).toBeUndefined();
  });
});

describe("T152b QA — formulaire « Ajouter un membre de l'équipe »", () => {
  it("entrées vides ou invalides : refus clair sans jargon, rien n'est créé", async () => {
    await as("admin");
    const before = (await f.handle.db.select().from(users)).length;
    for (const values of [
      { nom: "", email: address() },
      { nom: "   ", email: address() },
      { nom: "Sans adresse", email: "" },
      { nom: "Mauvaise adresse", email: "pas-une-adresse" },
      {},
    ]) {
      for (const run of [invite, create]) {
        const r = await run(values as Record<string, string>);
        expect(r, JSON.stringify(values)).toMatchObject({ status: "error" });
        expect(msgOf(r)).not.toMatch(jargon);
      }
    }
    expect((await f.handle.db.select().from(users)).length).toBe(before);
  });

  it("langue forgée : le compte est créé avec une langue connue", async () => {
    await as("admin");
    const email = address();
    const r = await create({ nom: "Langue Forgée", email, langue: "xx" });
    expect(r).toMatchObject({ status: "created" });
    expect(["fr", "en"]).toContain((await userByEmail(email))!.locale);
  });

  it("double envoi du formulaire (même adresse) : un seul compte, une seule invitation, second refus clair", async () => {
    await as("admin");
    const email = address();
    const [first, second] = await Promise.all([invite({ nom: "Double", email }), invite({ nom: "Double", email })]);
    const statuses = [first, second].map((r) => (typeof r === "string" ? r : r.status)).sort();
    expect(statuses).toEqual(["error", "invited"]);
    const rows = await f.handle.db.select().from(users).where(eq(users.email, email));
    expect(rows).toHaveLength(1);
    expect(await invitationsOf(rows[0]!.id)).toHaveLength(1);
    // Puis création avec mot de passe sur la même adresse : refusée.
    expect(await create({ nom: "Double", email })).toMatchObject({ status: "error" });
  });

  it("adresse en majuscules d'un membre existant : refusée comme doublon", async () => {
    await as("admin");
    const r = await invite({ nom: "Majuscules", email: EMAILS.admin.toUpperCase() });
    expect(r).toMatchObject({ status: "error" });
  });

  it("le mot de passe initial n'apparaît jamais dans la page après coup", async () => {
    await as("admin");
    const email = address();
    const r = await create({ nom: "Secret", email });
    if (typeof r === "string" || r.status !== "created") throw new Error(JSON.stringify(r));
    expect(await page()).not.toContain(r.initialPassword);
  });
});

describe("T152b QA — envoi d'e-mails non réglé", () => {
  it("invitation et renvoi appelés directement : refus clair, rien ne part, jamais « part dans la minute »", async () => {
    await as("admin");
    const email = address();
    await invite({ nom: "Attente", email });
    const user = (await userByEmail(email))!;
    const before = await invitationsOf(user.id);
    await smtp(false);
    const r = await resend(user.id);
    expect(r).toMatchObject({ status: "error" });
    expect(JSON.stringify(r)).not.toMatch(/part dans la minute|envoyé|jargon/);
    expect(await invitationsOf(user.id)).toEqual(before);
    const r2 = await invite({ nom: "Refus", email: address() });
    expect(r2).toMatchObject({ status: "error" });
    expect(JSON.stringify(r2)).not.toMatch(/part dans la minute/);
  });

  it("état de l'envoi inconnu (aucune ligne d'état) : avertissement et pas d'invitation", async () => {
    await f.handle.db.delete(serviceState);
    await as("admin");
    const html = await page();
    expect(html).toContain('data-testid="envoi-non-regle"');
    expect(html).not.toContain("Envoyer l'invitation");
    const email = address();
    expect(await invite({ nom: "Inconnu", email })).toMatchObject({ status: "error" });
    expect(await userByEmail(email)).toBeUndefined();
  });
});

describe("T152b QA — anglais", () => {
  it("admin en anglais : messages des actions en anglais, sans code ni jargon", async () => {
    await f.handle.db.update(users).set({ locale: "en" }).where(eq(users.id, f.ids.admin));
    await as("admin");
    const dup = await invite({ nom: "Dup", email: EMAILS.a });
    expect(dup).toMatchObject({ status: "error" });
    const msg = (dup as { message: string }).message;
    expect(msg).not.toMatch(/[éèàç]|adresse|déjà/i);
    expect(msg).not.toMatch(jargon);
    const gone = await resend("inconnu-123");
    expect((gone as { message: string }).message).toMatch(/[a-z]/);
    expect((gone as { message: string }).message).not.toMatch(/[éèàç]/);
    const html = await page({ erreur: "soi-meme", compte: f.ids.admin });
    expect(html).toContain("You cannot deactivate your own account");
    expect(html).not.toMatch(/Désactiver|Renvoyer l'invitation|Équipe Tevee<\/h1>/);
  });

  it("tour 2 — réactiver un compte déjà actif, admin en anglais : « was already active », sans français", async () => {
    const bob = await secondMember();
    await f.handle.db.update(users).set({ locale: "en" }).where(eq(users.id, f.ids.admin));
    await as("admin");
    expect(await reactivate(bob.id)).toBe(`/admin/equipe?resultat=deja-actif&compte=${bob.id}`);
    const html = await page({ resultat: "deja-actif", compte: bob.id });
    expect(html).toContain("Bob Équipe was already active.");
    expect(html).not.toMatch(/était déjà actif|role="alert"/);
  });
});

/** Le temps de `run`, l'admin connecté ne peut plus se reconnecter (mot de passe retiré, session gardée). */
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

describe("T152b QA tour 2 — adresse de retour (`compte=`)", () => {
  it("identifiant de bonne forme d'un compte client : refusé, compte client inchangé, page sans son nom ni message de réussite", async () => {
    await as("admin");
    const [a] = await f.handle.db.select().from(users).where(eq(users.id, f.ids.userA));
    const back = await deactivate(f.ids.userA);
    expect(back).toMatch(/^\/admin\/equipe\?erreur=(introuvable|refuse)&compte=/);
    expect((await userByEmail(EMAILS.a))!.active).toBe(true);
    expect(await f.handle.db.select().from(auditLog).where(eq(auditLog.action, "team.deactivate"))).toEqual([]);
    const query = Object.fromEntries(new URL(String(back), "http://localhost").searchParams);
    const html = await page(query);
    expect(html).not.toContain(a!.name);
    expect(html).not.toContain(a!.email);
    expect(html).not.toContain('role="status"');
    // Même compte client avec un « résultat » forgé : aucun message, aucun nom.
    for (const resultat of ["deja-actif", "reactive", "deja-desactive"]) {
      const forged = await page({ resultat, compte: f.ids.userA });
      expect(forged).not.toContain(a!.name);
      expect(forged).not.toContain('role="status"');
    }
  });

  it("limite de forme : 128 caractères gardés dans l'adresse, 129 retirés", async () => {
    await as("admin");
    const ok = "x".repeat(128);
    expect(await deactivate(ok)).toBe(`/admin/equipe?erreur=introuvable&compte=${ok}`);
    expect(await reactivate("x".repeat(129))).toBe("/admin/equipe?erreur=introuvable");
  });

  it("identifiant qui contient « &resultat=… » : encodé, aucun paramètre ajouté à l'adresse", async () => {
    await as("admin");
    const back = String(await deactivate(`${f.ids.admin}&resultat=desactive`));
    const params = new URL(back, "http://localhost").searchParams;
    expect(params.getAll("resultat")).toEqual([]);
    expect(params.get("erreur")).toBe("introuvable");
    expect(params.get("compte")).toBe(`${f.ids.admin}&resultat=desactive`);
    expect((await userByEmail(EMAILS.admin))!.active).toBe(true);
  });

  it("`compte=` invalide passé directement dans l'adresse de la page : rendu normal, aucun message inventé", async () => {
    await as("admin");
    const nul = String.fromCharCode(0);
    for (const compte of ["", "x".repeat(300), `a${nul}b`, '"><script>alert(1)</script>', "../admin", f.ids.admin.toUpperCase()]) {
      const html = await page({ resultat: "desactive", compte });
      expect(html, JSON.stringify(compte)).toContain("Équipe Tevee</h1>");
      expect(html).not.toContain('role="status"');
      expect(html).not.toContain("<script>alert(1)");
    }
    // Paramètre répété (tableau) : ignoré, même s'il contient un vrai membre.
    const html = await page({ resultat: "deja-actif", compte: [f.ids.admin, f.ids.admin] } as never);
    expect(html).not.toContain('role="status"');
    // Avec un vrai membre : le message apparaît (le test ci-dessus n'est pas vide de sens).
    expect(await page({ resultat: "deja-actif", compte: f.ids.admin })).toContain('role="status"');
  });
});

describe("T152b QA tour 2 — dernier compte actif et réactivation", () => {
  it("dernier compte actif : refusé ; réactiver un autre membre qui peut se connecter le rend désactivable", async () => {
    const bob = await secondMember();
    const carol = await secondMember();
    await as("admin");
    expect(await deactivate(carol.id)).toBe(`/admin/equipe?resultat=desactive&compte=${carol.id}`);
    await withoutAdminPassword(async () => {
      expect(await deactivate(bob.id)).toBe(`/admin/equipe?erreur=dernier&compte=${bob.id}`);
      expect((await userByEmail(bob.email))!.active).toBe(true);
      // Réactiver un compte désactivé n'est jamais bloqué par la règle du dernier compte.
      expect(await reactivate(carol.id)).toBe(`/admin/equipe?resultat=reactive&compte=${carol.id}`);
      expect((await userByEmail(carol.email))!.active).toBe(true);
      // Carol peut se connecter : Bob n'est plus le dernier.
      expect(cardOf(await page(), bob.id)).toContain("Désactiver");
      expect(await deactivate(bob.id)).toBe(`/admin/equipe?resultat=desactive&compte=${bob.id}`);
      // Puis Carol devient la dernière : refusée à son tour.
      expect(await deactivate(carol.id)).toBe(`/admin/equipe?erreur=dernier&compte=${carol.id}`);
      expect((await userByEmail(carol.email))!.active).toBe(true);
    });
  });

  it("dernier compte actif, admin en anglais : message d'erreur en anglais", async () => {
    const bob = await secondMember();
    await f.handle.db.update(users).set({ locale: "en" }).where(eq(users.id, f.ids.admin));
    await as("admin");
    await withoutAdminPassword(async () => {
      expect(await deactivate(bob.id)).toBe(`/admin/equipe?erreur=dernier&compte=${bob.id}`);
      const html = await page({ erreur: "dernier", compte: bob.id });
      expect(html).toContain("This is the last active Tevee team account that can sign in");
      expect(cardOf(html, bob.id)).toContain("Last active Tevee team account");
      expect(html).not.toMatch(/dernier compte actif/i);
    });
  });
});
