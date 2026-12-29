// T151b — QA : cas limites de « Modifier l'adresse e-mail » (interface), de bout
// en bout : action serveur → moteur T151a → garde → session better-auth → PGlite.
// Identifiants forgés, admin dans l'espace d'un client sur son propre compte,
// adresse nettoyée, deux changements de suite, changements simultanés, compte
// désactivé, connexion avant/après, trop d'essais du mot de passe, panne de la
// base, aucune fuite (mot de passe, lien d'invitation) dans l'état renvoyé ni
// dans le HTML, textes anglais sans français, nom de compte long ou piégé,
// messages pour toutes les combinaisons invitation / envoi d'e-mails.
// Aucune date fixe : les délais sont relatifs à l'heure de la base.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { adminEn } from "@/i18n/admin/en";
import { adminFr } from "@/i18n/admin/fr";
import { adminTranslator } from "@/i18n/admin";
import { breakQueries, createAuthFixture, EMAILS, everything, PASSWORDS, visible, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { requestHeadersFrom } from "@/server/auth/auth-test-helpers";
import { auditLog, clients, emailChangeNotices, invitations, serviceState, sessions, users } from "@/server/db/schema";
import type { EmailChangeFormState, InviteFormState } from "../gestion-actions";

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
const nextIp = () => `198.51.100.${((ip += 1) % 250) + 1}`;

beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-t151b-qa-"));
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
  await db.update(users).set({ email: EMAILS.admin, name: "Admin Tevee" }).where(eq(users.id, f.ids.admin));
  await db.update(users).set({ email: EMAILS.a, name: "Gérant A" }).where(eq(users.id, f.ids.userA));
  await db.update(users).set({ email: EMAILS.b, name: "Gérant B" }).where(eq(users.id, f.ids.userB));
  await smtp(true);
});
afterEach(() => vi.restoreAllMocks());

async function smtp(enabled: boolean) {
  await f.handle.db.delete(serviceState);
  await f.handle.db.insert(serviceState).values({ id: 1, emailEnabled: enabled });
}
async function as(who: "admin" | "a" | "admin dans l'espace de A") {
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
const form = (values: Record<string, string | Blob>) => {
  const data = new FormData();
  for (const [k, v] of Object.entries(values)) data.set(k, v);
  return data;
};
const actions = () => import("../gestion-actions");
const change = async (values: Record<string, string | Blob>) => {
  const { modifierAdresseEmail } = await actions();
  return act<EmailChangeFormState>(() => modifierAdresseEmail({ status: "idle" }, form(values)));
};
async function emailOf(userId: string) {
  const [row] = await f.handle.db.select({ email: users.email, active: users.active }).from(users).where(eq(users.id, userId));
  return row!;
}
async function sessionCount(userId: string) {
  return (await f.handle.db.select({ id: sessions.id }).from(sessions).where(eq(sessions.userId, userId))).length;
}
const changeAudits = async () => (await f.handle.db.select().from(auditLog)).filter((l) => l.action === "user.email_change");
const signIn = (email: string, password: string) => f.service.signIn({ email, password, ip: nextIp() });
const decode = (html: string) => html.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");

async function clientPage(id: string): Promise<string> {
  const { default: Page } = await import("./[id]/page");
  return decode(
    renderToStaticMarkup((await Page({ params: Promise.resolve({ id }), searchParams: Promise.resolve({}) } as never)) as ReactElement),
  );
}
async function adminHome(): Promise<string> {
  const { default: Page } = await import("../page");
  return decode(renderToStaticMarkup((await Page({ searchParams: Promise.resolve({}) } as never)) as ReactElement));
}

/** Invite (envoi réglé) une personne chez A : compte sans mot de passe, invitation en attente. */
async function invited(name = "Camille Invitée") {
  const address = `qa-invite-${(n += 1)}@comptoir.example.com`;
  const { inviterUtilisateur } = await actions();
  const result = await act<InviteFormState>(() => inviterUtilisateur({ status: "idle" }, form({ clientId: f.ids.A, nom: name, email: address })));
  if (typeof result === "string" || result.status !== "invited") throw new Error(`refusé : ${JSON.stringify(result)}`);
  const [user] = await f.handle.db.select().from(users).where(eq(users.email, address));
  return user!;
}
async function expire(userId: string) {
  await f.handle.db.update(invitations).set({ expiresAt: sql`now() - interval '1 minute'` }).where(eq(invitations.userId, userId));
}

/** Second admin avec mot de passe, connecté (compteur d'essais neuf : nouvel identifiant). */
async function secondAdmin() {
  const email = `qa-admin-${(n += 1)}@tevee.example.com`;
  const password = "second-admin-mot-de-passe-solide";
  const [row] = await f.handle.db.insert(users).values({ email, name: "Admin Deux", role: "admin" }).returning();
  const { hashPassword, storePasswordHash } = await import("@/server/auth/passwords");
  await storePasswordHash(f.handle.db, row!.id, await hashPassword(f.auth, password));
  const result = await f.service.signIn({ email, password, ip: nextIp() });
  if (!result.ok) throw new Error("connexion du second admin refusée");
  state.headers = requestHeadersFrom(result.headers);
  return { id: row!.id, email, password };
}

const ERR = {
  notFound: "Ce compte est introuvable. Rechargez la page.",
  invalid: "Cette adresse e-mail n'est pas valide\u00a0: vérifiez-la, puis réessayez.",
  taken: "Cette adresse e-mail est déjà utilisée par un autre compte.",
  unchanged: "C'est déjà l'adresse e-mail de ce compte\u00a0: rien n'a été changé.",
} as const;

describe("T151b QA — identifiants forgés envoyés à la main", () => {
  it("identifiant inexistant, mal formé, piégé ou fichier : « introuvable », relié à l'adresse, rien ne change nulle part", async () => {
    await as("admin");
    const forged: (string | Blob)[] = [
      "ffffffff-ffff-4fff-bfff-ffffffffffff",
      "pas-un-uuid",
      "' OR 1=1 --",
      `${f.ids.userA} `,
      ` ${f.ids.userA}`,
      f.ids.userA.toUpperCase(),
      "../../admin",
      "x".repeat(5000),
      new Blob([f.ids.userA]),
    ];
    for (const [i, userId] of forged.entries()) {
      const label = typeof userId === "string" ? userId.slice(0, 40) : "Blob";
      const result = await change({ userId, email: `forge${i}@example.com` });
      // Variante de l'identifiant de A (casse, espaces) : tolérée seulement si c'est bien A qui change.
      if (typeof result !== "string" && result.status === "changed") {
        expect(result.userId, label).toBe(f.ids.userA);
        continue;
      }
      expect(result, label).toEqual({ status: "error", message: ERR.notFound, field: "email" });
    }
    expect(await emailOf(f.ids.userB)).toEqual({ email: EMAILS.b, active: true });
    expect(await emailOf(f.ids.admin)).toEqual({ email: EMAILS.admin, active: true });
  });

  it("champs en double (deux userId) : seul le premier compte, jamais deux comptes changés", async () => {
    await as("admin");
    const { modifierAdresseEmail } = await actions();
    const data = new FormData();
    data.append("userId", f.ids.userA);
    data.append("userId", f.ids.userB);
    data.set("email", "double@comptoir.example.com");
    const result = await act(() => modifierAdresseEmail({ status: "idle" }, data));
    expect(result).toMatchObject({ status: "changed", userId: f.ids.userA });
    expect(await emailOf(f.ids.userB)).toEqual({ email: EMAILS.b, active: true });
    expect(await changeAudits()).toHaveLength(1);
  });

  it("compte commerçant qui poste pour un compte d'un autre client, ou pour le sien : 404, aucune session fermée", async () => {
    await f.login("a", nextIp());
    const bSession = await f.login("b", nextIp());
    await as("a");
    const before = { a: await sessionCount(f.ids.userA), b: await sessionCount(f.ids.userB) };
    expect(await change({ userId: f.ids.userB, email: "pirate@example.com" })).toBe("404");
    expect(await change({ userId: f.ids.userA, email: "pirate@example.com", motDePasseActuel: PASSWORDS.a })).toBe("404");
    expect({ a: await sessionCount(f.ids.userA), b: await sessionCount(f.ids.userB) }).toEqual(before);
    const { getAuthService } = await import("@/server/auth/next");
    expect(await getAuthService().getSession(bSession)).not.toBeNull();
    expect(await changeAudits()).toEqual([]);
  });

  it("admin « dans l'espace » de A qui poste pour SON compte avec le bon mot de passe : 404, adresse et sessions intactes, aucun essai compté", async () => {
    const other = await f.login("admin", nextIp());
    await as("admin dans l'espace de A");
    for (let i = 0; i < 7; i += 1) {
      expect(await change({ userId: f.ids.admin, email: `moi${i}@tevee.example.com`, motDePasseActuel: "faux" })).toBe("404");
    }
    expect(await change({ userId: f.ids.admin, email: "moi@tevee.example.com", motDePasseActuel: PASSWORDS.admin })).toBe("404");
    expect(await emailOf(f.ids.admin)).toEqual({ email: EMAILS.admin, active: true });
    const { getAuthService } = await import("@/server/auth/next");
    expect(await getAuthService().getSession(other)).not.toBeNull();
    expect(await changeAudits()).toEqual([]);
    // Ressorti de l'espace : les essais refusés en 404 n'ont pas bloqué son compte.
    await as("admin");
    expect(await change({ userId: f.ids.admin, email: "moi@tevee.example.com", motDePasseActuel: PASSWORDS.admin })).toMatchObject({
      status: "changed",
      own: true,
    });
  });
});

describe("T151b QA — adresses", () => {
  it("espaces et majuscules : la réponse, la fiche et la connexion utilisent l'adresse nettoyée", async () => {
    await as("admin");
    const result = await change({ userId: f.ids.userA, email: "\t  Zoe.MARTIN@Comptoir.EXAMPLE.com  \n" });
    expect(result).toMatchObject({ status: "changed", email: "zoe.martin@comptoir.example.com" });
    const html = await clientPage(f.ids.A);
    expect(html).toContain("zoe.martin@comptoir.example.com");
    expect(html).not.toContain("Zoe.MARTIN");
    expect((await signIn("ZOE.martin@comptoir.example.com", PASSWORDS.a)).ok).toBe(true);
  });

  it.each([
    ["espace au milieu", "zoe martin@comptoir.example.com"],
    ["deux @", "zoe@@comptoir.example.com"],
    ["retour à la ligne au milieu", "zoe\n@comptoir.example.com"],
    ["caractère de contrôle", "zoe\u0007@comptoir.example.com"],
    ["espace invisible collée", "zoe\u200b@comptoir.example.com"],
    ["sans domaine", "zoe@"],
    ["trop longue", `${"z".repeat(250)}@example.com`],
    ["seulement des espaces", "     "],
  ])("adresse refusée (%s) : message clair, relié au champ, rien ne change", async (_label, email) => {
    await as("admin");
    expect(await change({ userId: f.ids.userA, email })).toEqual({ status: "error", message: ERR.invalid, field: "email" });
    expect(await emailOf(f.ids.userA)).toEqual({ email: EMAILS.a, active: true });
  });

  it("champ e-mail absent ou fichier : refus, pas de plantage", async () => {
    await as("admin");
    for (const values of [{ userId: f.ids.userA }, { userId: f.ids.userA, email: new Blob(["x@example.com"]) }] as Record<string, string | Blob>[]) {
      expect(await change(values)).toEqual({ status: "error", message: ERR.invalid, field: "email" });
    }
  });

  it("adresse d'un compte invité (sans mot de passe) d'un autre client, ou d'un compte désactivé : déjà prise", async () => {
    await as("admin");
    const guest = await invited();
    await f.handle.db.update(users).set({ active: false }).where(eq(users.id, f.ids.userB));
    expect(await change({ userId: f.ids.userA, email: guest.email.toUpperCase() })).toEqual({ status: "error", message: ERR.taken, field: "email" });
    expect(await change({ userId: f.ids.userA, email: EMAILS.b })).toEqual({ status: "error", message: ERR.taken, field: "email" });
    expect(await emailOf(f.ids.userA)).toEqual({ email: EMAILS.a, active: true });
  });

  it("deux changements de suite : chaque fois la dernière adresse seule marche ; revenir à l'adresse d'origine est permis", async () => {
    await as("admin");
    expect(await change({ userId: f.ids.userA, email: "un@comptoir.example.com" })).toMatchObject({ status: "changed", email: "un@comptoir.example.com" });
    expect(await f.login("a", nextIp()).catch(() => "refusé")).toBe("refusé");
    const session = await signIn("un@comptoir.example.com", PASSWORDS.a);
    expect(session.ok).toBe(true);
    expect(await change({ userId: f.ids.userA, email: "deux@comptoir.example.com" })).toMatchObject({ status: "changed", email: "deux@comptoir.example.com" });
    // La session ouverte avec la première nouvelle adresse est fermée par le second changement.
    expect(await sessionCount(f.ids.userA)).toBe(0);
    expect((await signIn("un@comptoir.example.com", PASSWORDS.a)).ok).toBe(false);
    expect((await signIn("deux@comptoir.example.com", PASSWORDS.a)).ok).toBe(true);
    // Même adresse une seconde fois : « rien n'a changé ».
    expect(await change({ userId: f.ids.userA, email: "DEUX@comptoir.example.com" })).toEqual({ status: "error", message: ERR.unchanged, field: "email" });
    // L'ancienne adresse d'origine est libre : y revenir marche.
    expect(await change({ userId: f.ids.userA, email: EMAILS.a })).toMatchObject({ status: "changed", email: EMAILS.a });
    expect((await signIn(EMAILS.a, PASSWORDS.a)).ok).toBe(true);
    const audits = await changeAudits();
    expect(audits).toHaveLength(3);
    // L'adresse libérée par A peut être reprise par B.
    expect(await change({ userId: f.ids.userB, email: "un@comptoir.example.com" })).toMatchObject({ status: "changed" });
  });

  it("deux comptes vers la même adresse en même temps : un seul gagne, l'autre « déjà prise »", async () => {
    await as("admin");
    const results = await Promise.all([
      change({ userId: f.ids.userA, email: "meme@example.com" }),
      change({ userId: f.ids.userB, email: "MEME@example.com" }),
    ]);
    const statuses = results.map((r) => (typeof r === "string" ? r : r.status)).sort();
    expect(statuses).toEqual(["changed", "error"]);
    expect(results.find((r) => typeof r !== "string" && r.status === "error")).toEqual({ status: "error", message: ERR.taken, field: "email" });
    const emails = [(await emailOf(f.ids.userA)).email, (await emailOf(f.ids.userB)).email];
    expect(emails.filter((e) => e === "meme@example.com")).toHaveLength(1);
  });
});

describe("T151b QA — compte désactivé et connexion", () => {
  it("compte désactivé : il reste désactivé, ne peut se connecter ni avec l'ancienne ni avec la nouvelle ; réactivé, seule la nouvelle marche", async () => {
    await f.handle.db.update(users).set({ active: false }).where(eq(users.id, f.ids.userA));
    await as("admin");
    expect(await change({ userId: f.ids.userA, email: "desactive@comptoir.example.com" })).toMatchObject({ status: "changed", active: false });
    expect(await emailOf(f.ids.userA)).toEqual({ email: "desactive@comptoir.example.com", active: false });
    expect((await signIn("desactive@comptoir.example.com", PASSWORDS.a)).ok).toBe(false);
    expect((await signIn(EMAILS.a, PASSWORDS.a)).ok).toBe(false);
    await f.handle.db.update(users).set({ active: true }).where(eq(users.id, f.ids.userA));
    expect((await signIn(EMAILS.a, PASSWORDS.a)).ok).toBe(false);
    expect((await signIn("desactive@comptoir.example.com", PASSWORDS.a)).ok).toBe(true);
  });

  it("client désactivé : le changement passe ; la fiche ne propose pas « Renvoyer » (pas de clientId de renvoi)", async () => {
    await as("admin");
    const guest = await invited();
    await expire(guest.id);
    await f.handle.db.update(clients).set({ active: false }).where(eq(clients.id, f.ids.A));
    expect(await change({ userId: guest.id, email: "client-ferme@comptoir.example.com" })).toMatchObject({
      status: "changed",
      needsInvitation: true,
    });
    const html = await clientPage(f.ids.A);
    expect(html).not.toContain('data-testid="renvoyer-apres-changement"');
    // Et un renvoi posté à la main pour ce client fermé est refusé par le serveur.
    const { renvoyerInvitation } = await actions();
    expect(await act(() => renvoyerInvitation({ status: "idle" }, form({ clientId: f.ids.A, userId: guest.id })))).toMatchObject({ status: "error" });
    const valid = await f.handle.db
      .select()
      .from(invitations)
      .where(and(eq(invitations.userId, guest.id), isNull(invitations.replacedAt), sql`${invitations.expiresAt} > now()`));
    expect(valid).toEqual([]);
  });

  it("invité dont l'invitation a expiré : après le changement, aucune connexion possible (pas de mot de passe), ni ancienne ni nouvelle", async () => {
    await as("admin");
    const guest = await invited();
    await expire(guest.id);
    expect(await change({ userId: guest.id, email: "nouvelle-invitee@comptoir.example.com" })).toMatchObject({ needsInvitation: true });
    for (const email of [guest.email, "nouvelle-invitee@comptoir.example.com"]) {
      for (const password of ["", "n-importe-quoi-de-long"]) expect((await signIn(email, password)).ok).toBe(false);
    }
  });

  it("invité deux fois de suite (invitation en attente) : une seule invitation valable, vers la dernière adresse", async () => {
    await as("admin");
    const guest = await invited();
    await change({ userId: guest.id, email: "etape1@comptoir.example.com" });
    expect(await change({ userId: guest.id, email: "etape2@comptoir.example.com" })).toMatchObject({
      status: "changed",
      invitation: { emailSending: true },
      needsInvitation: false,
    });
    const open = await f.handle.db
      .select()
      .from(invitations)
      .where(and(eq(invitations.userId, guest.id), isNull(invitations.replacedAt), isNull(invitations.usedAt)));
    expect(open).toHaveLength(1);
    // L'invitation n'a pas d'adresse à elle : le worker prend celle du compte, la dernière.
    expect((await emailOf(guest.id)).email).toBe("etape2@comptoir.example.com");
  });
});

describe("T151b QA — son propre compte : trop d'essais du mot de passe", () => {
  it("après 5 mots de passe faux, même le bon est refusé (relié au champ du mot de passe) ; l'adresse ne change pas", async () => {
    const me = await secondAdmin();
    for (let i = 0; i < 5; i += 1) {
      expect(await change({ userId: me.id, email: "moi2@tevee.example.com", motDePasseActuel: `faux-${i}` })).toMatchObject({
        status: "error",
        field: "password",
      });
    }
    expect(await change({ userId: me.id, email: "moi2@tevee.example.com", motDePasseActuel: me.password })).toEqual({
      status: "error",
      message: "Trop d'essais du mot de passe\u00a0: attendez quelques minutes, puis réessayez.",
      field: "password",
    });
    expect((await emailOf(me.id)).email).toBe(me.email);
    expect(await changeAudits()).toEqual([]);
    // Le blocage ne vise que ce compte : le premier admin change toujours la sienne.
    await as("admin");
    expect(await change({ userId: f.ids.admin, email: "moi@tevee.example.com", motDePasseActuel: PASSWORDS.admin })).toMatchObject({
      status: "changed",
    });
  });

  it("essais simultanés : jamais plus de 5 vérifications ; aucun ne passe", async () => {
    const me = await secondAdmin();
    const results = await Promise.all(
      Array.from({ length: 9 }, (_, i) => change({ userId: me.id, email: `simul${i}@tevee.example.com`, motDePasseActuel: `faux-${i}` })),
    );
    expect(results.every((r) => typeof r !== "string" && r.status === "error" && r.field === "password")).toBe(true);
    const tooMany = results.filter((r) => typeof r !== "string" && r.status === "error" && r.message.startsWith("Trop d'essais"));
    expect(tooMany.length).toBeGreaterThanOrEqual(4);
    expect((await emailOf(me.id)).email).toBe(me.email);
  });

  it("mot de passe d'un AUTRE compte (celui du gérant A) pour son propre compte : refusé", async () => {
    const me = await secondAdmin();
    expect(await change({ userId: me.id, email: "moi3@tevee.example.com", motDePasseActuel: PASSWORDS.a })).toMatchObject({
      status: "error",
      field: "password",
    });
    expect(await change({ userId: me.id, email: "moi3@tevee.example.com", motDePasseActuel: PASSWORDS.admin })).toMatchObject({
      status: "error",
      field: "password",
    });
    expect((await emailOf(me.id)).email).toBe(me.email);
  });

  it("le compte d'un autre admin (identifiant forgé) : pas de mot de passe demandé, mais sa session à lui est fermée et la mienne reste", async () => {
    const me = await secondAdmin();
    const mine = state.headers;
    const theirs = await f.login("admin", nextIp());
    const result = await change({ userId: f.ids.admin, email: "autre-admin@tevee.example.com" });
    expect(result).toMatchObject({ status: "changed", own: false, needsInvitation: false });
    const { getAuthService } = await import("@/server/auth/next");
    expect(await getAuthService().getSession(theirs)).toBeNull();
    expect(await getAuthService().getSession(mine)).not.toBeNull();
    expect(state.revalidated).toEqual(["/admin", "/admin/equipe"]);
    void me;
  });
});

describe("T151b QA — aucune fuite", () => {
  it("état renvoyé : seulement les champs prévus, sans mot de passe, ni lien, ni jeton, ni ancienne adresse", async () => {
    await as("admin");
    const guest = await invited();
    const results = [
      await change({ userId: guest.id, email: "fuite1@comptoir.example.com" }),
      await change({ userId: f.ids.userA, email: "fuite2@comptoir.example.com" }),
      await change({ userId: f.ids.admin, email: "fuite3@tevee.example.com", motDePasseActuel: PASSWORDS.admin }),
      await change({ userId: f.ids.admin, email: "fuite4@tevee.example.com", motDePasseActuel: "faux-mot-de-passe-x" }),
    ];
    const tokens = (await f.handle.db.select().from(invitations)).flatMap((i) => [i.tokenHash, i.linkCiphertext ?? ""].filter((v) => v.length >= 16));
    expect(tokens.length).toBeGreaterThan(0);
    for (const r of results) {
      const dump = everything(r);
      for (const secret of [PASSWORDS.admin, PASSWORDS.a, "faux-mot-de-passe-x", guest.email, EMAILS.a, EMAILS.admin, ...tokens]) {
        if (secret.includes("@") && typeof r !== "string" && r.status === "changed" && r.email === secret) continue;
        expect(dump, secret).not.toContain(secret);
      }
      expect(dump).not.toMatch(/https?:|\/invitation|token|jeton|hash/i);
    }
    expect(Object.keys(results[1] as object).sort()).toEqual(
      ["status", "userId", "name", "email", "active", "own", "invitation", "needsInvitation", "notices"].sort(),
    );
  });

  it("HTML de la fiche et de /admin après changements : aucun lien d'invitation, aucun mot de passe", async () => {
    await as("admin");
    const guest = await invited();
    await change({ userId: guest.id, email: "html1@comptoir.example.com" });
    await change({ userId: f.ids.admin, email: "html2@tevee.example.com", motDePasseActuel: PASSWORDS.admin });
    // Empreinte du jeton et lien chiffré de chaque invitation.
    const tokens = (await f.handle.db.select().from(invitations)).flatMap((i) => [i.tokenHash, i.linkCiphertext ?? ""].filter((v) => v.length >= 16));
    expect(tokens.length).toBeGreaterThan(0);
    for (const html of [await clientPage(f.ids.A), await adminHome()]) {
      for (const secret of [PASSWORDS.admin, PASSWORDS.a, ...tokens]) expect(html).not.toContain(secret);
      expect(html).not.toMatch(/\/invitation\/[A-Za-z0-9_-]{10,}/);
    }
  });

  it("panne de la base pendant le changement de son adresse : erreur sans le mot de passe, rien d'écrit, journaux propres", async () => {
    await as("admin");
    const logs: string[] = [];
    for (const method of ["error", "warn", "log", "info"] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void logs.push(everything(args)));
    }
    const down = breakQueries(f.handle, (text) => /update "users"/i.test(text));
    let thrown: unknown = null;
    try {
      await change({ userId: f.ids.admin, email: "panne@tevee.example.com", motDePasseActuel: PASSWORDS.admin });
    } catch (error) {
      thrown = error;
    } finally {
      down.repair();
    }
    expect(down.hits).toBeGreaterThan(0);
    expect(thrown).not.toBeNull();
    expect(everything(thrown)).not.toContain(PASSWORDS.admin);
    expect(logs.join("\n")).not.toContain(PASSWORDS.admin);
    expect(await emailOf(f.ids.admin)).toEqual({ email: EMAILS.admin, active: true });
    expect(await changeAudits()).toEqual([]);
  });
});

describe("T151b QA — libellés et textes", () => {
  it("nom de compte très long ou piégé : échappé dans le bouton (lecteurs d'écran) et le formulaire, la page reste intacte", async () => {
    await as("admin");
    const trap = `<img src=x onerror=alert(1)> "Zoé" & ${"Très-long-nom-".repeat(30)}`;
    await f.handle.db.update(users).set({ name: trap }).where(eq(users.id, f.ids.userA));
    const { default: Page } = await import("./[id]/page");
    const raw = renderToStaticMarkup(
      (await Page({ params: Promise.resolve({ id: f.ids.A }), searchParams: Promise.resolve({}) } as never)) as ReactElement,
    );
    expect(raw).not.toContain("<img src=x");
    expect(raw).toContain("&lt;img src=x onerror=alert(1)&gt;");
    const buttons = [...decode(raw).matchAll(/Modifier l'adresse e-mail<span class="sr-only">([^<]*)<\/span>/g)].map((m) => m[1]!);
    const mine = buttons.find((b) => b.includes("&lt;img"));
    expect(mine).toBeDefined();
    expect(mine).toContain("Très-long-nom-".repeat(30).trim());
    // Le changement marche avec ce nom, et la réponse le rend tel quel (React l'échappe à l'affichage).
    expect(await change({ userId: f.ids.userA, email: "piege@comptoir.example.com" })).toMatchObject({ status: "changed", name: trap });
  });

  it("textes anglais de T151b : aucun mot ni signe français ; mêmes paramètres qu'en français", () => {
    const keys = Object.keys(adminEn).filter((k) => /^admin\.(emailChange|myAccount)\.|^admin\.error\.emailChange/.test(k));
    expect(keys.length).toBeGreaterThanOrEqual(25);
    const frenchy = /[àâçéèêëîïôûùœ«»]|\u00a0|\b(vous|votre|adresse|compte|le|la|les|une?|des|pour|avec|pas|est|mot de passe)\b/i;
    for (const key of keys) {
      const en = (adminEn as Record<string, string>)[key]!;
      expect(en, key).not.toMatch(frenchy);
      const fr = (adminFr as Record<string, string>)[key]!;
      expect(fr, key).toBeDefined();
      const params = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
      expect(params(en), key).toEqual(params(fr));
    }
  });

  it("/admin et fiche en anglais : aucun texte de T151b en français", async () => {
    await f.handle.db.update(users).set({ locale: "en" }).where(eq(users.id, f.ids.admin));
    await as("admin");
    const home = visible(await adminHome());
    const section = home.slice(home.indexOf("My account"));
    expect(section).toContain("Change email address");
    expect(section).not.toMatch(/Mon compte|Modifier l'adresse|Vous vous connectez/);
    const fiche = visible(await clientPage(f.ids.A));
    expect(fiche).not.toMatch(/Modifier l'adresse e-mail|Nouvelle adresse/);
    // Refus en anglais aussi pour son propre compte.
    expect(await change({ userId: f.ids.admin, email: "me@tevee.example.com", motDePasseActuel: "wrong-password-x" })).toEqual({
      status: "error",
      message: "That's not your current password: the email address was not changed.",
      field: "password",
    });
    expect(await change({ userId: "nope", email: "me@tevee.example.com" })).toMatchObject({ status: "error", field: "email" });
    const notFound = await change({ userId: "nope", email: "me@tevee.example.com" });
    expect(typeof notFound !== "string" && notFound.status === "error" ? notFound.message : "").not.toMatch(frenchWords);
  });
});
const frenchWords = /[àâçéèêëîïôûùœ«»]|\b(compte|introuvable|Rechargez)\b/i;

describe("T151b QA — messages pour toutes les combinaisons (FR et EN, de bout en bout)", () => {
  type Case = { kind: "password" | "pending" | "expired" | "own"; mail: boolean; deactivated: boolean };
  const cases: Case[] = [];
  for (const kind of ["password", "pending", "expired", "own"] as const)
    for (const mail of [true, false])
      for (const deactivated of [false, true]) if (!(kind === "own" && deactivated)) cases.push({ kind, mail, deactivated });

  it.each(cases)("$kind, envoi réglé=$mail, désactivé=$deactivated : réponse cohérente avec la base, et message sans promesse d'e-mail quand l'envoi n'est pas réglé", async (c) => {
    await as("admin");
    let userId: string = f.ids.userA;
    if (c.kind === "pending" || c.kind === "expired") {
      userId = (await invited()).id;
      if (c.kind === "expired") await expire(userId);
    }
    if (c.kind === "own") userId = f.ids.admin;
    if (c.deactivated) await f.handle.db.update(users).set({ active: false }).where(eq(users.id, userId));
    await smtp(c.mail);
    const result = await change({
      userId,
      email: `combo-${(n += 1)}@example.com`,
      ...(c.kind === "own" ? { motDePasseActuel: PASSWORDS.admin } : {}),
    });
    if (typeof result === "string" || result.status !== "changed") throw new Error(JSON.stringify(result));
    expect(result.own).toBe(c.kind === "own");
    expect(result.active).toBe(!c.deactivated);
    expect(result.needsInvitation).toBe(c.kind === "expired");
    expect(result.invitation).toEqual(c.kind === "pending" ? { emailSending: c.mail } : null);
    expect(result.notices).toBe(c.mail ? "queued" : "emailOff");
    // Ce qui a été mis en file correspond à ce que dit la réponse.
    const queued = await f.handle.db.select().from(emailChangeNotices).where(eq(emailChangeNotices.userId, userId));
    expect(queued.map((q) => q.kind).sort()).toEqual(!c.mail ? [] : c.kind === "pending" ? ["old"] : ["new", "old"]);

    const { emailChangeLines } = await import("./adresse-email");
    const lines = emailChangeLines(result);
    for (const locale of ["fr", "en"] as const) {
      const t = adminTranslator(locale);
      const textOf = lines.map((k) => t(k)).join(" ");
      expect(textOf.length, locale).toBeGreaterThan(20);
      if (locale === "en") expect(textOf).not.toMatch(/[àâçéèêëîïôûùœ«»\u00a0]/);
      if (!c.mail) {
        // Envoi pas réglé : jamais « un e-mail part / a été envoyé ».
        // (« une nouvelle invitation part vers… » alors qu'elle attend en file serait faux aussi.)
        expect(textOf).not.toMatch(/e-mail d'information part|information email (also )?goes|invitation part vers|invitation goes to/i);
        expect(textOf).toMatch(locale === "fr" ? /L'envoi d'e-mails n'est pas réglé/ : /Email sending is not set up/);
      } else {
        expect(textOf).not.toMatch(/n'est pas réglé|not set up/);
      }
      if (c.kind === "expired") {
        expect(textOf).toMatch(locale === "fr" ? /nouvelle invitation/ : /new invitation/);
        expect(textOf).not.toMatch(/a été déconnectée|has been signed out/);
      }
      if (c.kind === "own") expect(textOf).toMatch(locale === "fr" ? /Vous restez connecté ici/ : /You stay signed in here/);
      if (c.deactivated) expect(textOf).toMatch(locale === "fr" ? /reste désactivé/ : /stays deactivated/);
    }
  });
});
