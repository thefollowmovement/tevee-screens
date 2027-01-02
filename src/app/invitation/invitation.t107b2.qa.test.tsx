// T107b2 — QA : cas limites de la page publique du lien d'invitation.
// Jetons vides, énormes, bizarres ou d'un autre format ; mots de passe aux
// limites (FR + EN) ; compte ou commerce désactivé ; autre personne déjà
// connectée dans le navigateur ; lien remplacé puis nouveau lien ; acceptations
// simultanées ; isolation entre clients ; adresses voisines de /invitation
// (proxy) ; panne de la base sans jeton dans les journaux ni l'erreur.
import { and, eq, sql } from "drizzle-orm";
import { NextRequest } from "next/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { translate, type Locale } from "@/i18n";
import { EMAILS, PASSWORDS, breakQueries, createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { resolveSecret } from "@/server/auth/config";
import { hashInvitationToken, openInvitationToken } from "@/server/auth/invitation-token";
import { auditLog, clients, invitations, serviceState, sessions, users } from "@/server/db/schema";
import { proxy } from "@/proxy";
import type { InvitationFormState } from "./actions";

const state = vi.hoisted(() => ({ headers: new Headers(), handle: undefined as unknown }));

class Redirected extends Error {
  constructor(readonly url: string) {
    super(`redirect ${url}`);
  }
}
vi.mock("next/headers", () => ({
  headers: async () => state.headers,
  cookies: async () => ({ get: () => undefined, set: () => undefined, delete: () => undefined }),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Redirected(url);
  },
  notFound: () => {
    throw new Error("404");
  },
  usePathname: () => "/invitation",
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined, refresh: () => undefined }));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

const APP = "http://localhost:3000";
const PASSWORD = "Choisi-par-la-gerante-42";
const SECRET = resolveSecret(process.env.BETTER_AUTH_SECRET);
const METHODS = ["error", "warn", "log", "info", "debug", "trace"] as const;

let f: AuthFixture;
let n = 0;
let ip = 0;
const printed: string[] = [];

beforeAll(async () => {
  f = await createAuthFixture();
  state.handle = f.handle;
});
afterAll(async () => {
  await f.close();
});
beforeEach(async () => {
  state.headers = new Headers({ "x-forwarded-for": `198.51.101.${(ip += 1) % 250}` });
  printed.length = 0;
  for (const m of METHODS) vi.spyOn(console, m).mockImplementation((...args: unknown[]) => void printed.push(args.map(String).join(" ")));
  await f.handle.db.delete(invitations);
  await f.handle.db.delete(serviceState);
  await f.handle.db.insert(serviceState).values({ id: 1, emailEnabled: true });
  await f.handle.db.update(clients).set({ active: true });
});
afterEach(() => vi.restoreAllMocks());

const actions = () => import("./actions");
const form = (values: Record<string, string | Blob>) => {
  const data = new FormData();
  for (const [k, v] of Object.entries(values)) data.set(k, v);
  return data;
};
async function act<T>(run: () => Promise<T>): Promise<T | string> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof Redirected) return error.url;
    throw error;
  }
}
const acceptRaw = async (values: Record<string, string | Blob>) => {
  const { accepterInvitation } = await actions();
  return act<InvitationFormState>(() => accepterInvitation({ status: "idle" }, form(values)));
};
const accept = (token: string, password = PASSWORD, confirm = password, langue: Locale = "fr") =>
  acceptRaw({ jeton: token, motDePasse: password, confirmation: confirm, langue });

/** Invitation (jeton connu) chez `clientId` (A par défaut). */
async function invited(opts: { locale?: Locale; clientId?: string; userClientId?: string } = {}) {
  const token = `${"Q".repeat(30)}${String((n += 1)).padStart(13, "0")}`;
  const [user] = await f.handle.db
    .insert(users)
    .values({
      email: `qa-invitee-${n}@comptoir.example.com`,
      name: `Invitée QA ${n}`,
      role: "client",
      clientId: opts.userClientId ?? opts.clientId ?? f.ids.A,
      locale: opts.locale ?? "fr",
    })
    .returning();
  const [inv] = await f.handle.db
    .insert(invitations)
    .values({
      userId: user!.id,
      clientId: opts.clientId ?? f.ids.A,
      emailStatus: "sent",
      tokenHash: hashInvitationToken(token),
      expiresAt: sql`now() + interval '72 hours'` as never,
    })
    .returning();
  return { token, user: user!, inv: inv! };
}

/** T152a : écrit une ligne que les clés étrangères refuseraient (déclencheurs coupés pour la session de test). */
async function sansClesEtrangeres<T>(run: () => Promise<T>): Promise<T> {
  await f.handle.db.execute(sql`SET session_replication_role = replica`);
  try {
    return await run();
  } finally {
    await f.handle.db.execute(sql`SET session_replication_role = DEFAULT`);
  }
}

async function signInWorks(email: string, password: string): Promise<boolean> {
  const { getAuthService } = await import("@/server/auth/next");
  const r = await getAuthService().signIn({ email, password, ip: `203.0.113.${(ip += 1) % 250}`, headers: new Headers(), locale: "fr" });
  return r.ok;
}

const stillValid = async (token: string) => {
  const { lireInvitation } = await actions();
  return (await lireInvitation(token)).state === "valide";
};

describe("T107b2 QA — jetons vides, énormes, bizarres ou d'un autre format", () => {
  it("lecture et acceptation : « lien inconnu », rien d'écrit, la vraie invitation reste valide", async () => {
    const { lireInvitation } = await actions();
    const a = await invited();
    const weird: unknown[] = [
      "",
      " ",
      "x".repeat(5 * 1024 * 1024),
      `${a.token}${"A".repeat(3 * 1024 * 1024)}`,
      `${a.token.slice(0, 42)}\u0000`,
      `\u0000${a.token}`,
      `${a.token} `,
      ` ${a.token}`,
      `${a.token}\n`,
      `${a.token}?x=1`,
      `${a.token}&utm_source=mail`,
      `${a.token.slice(0, 42)}=`,
      `${a.token.slice(0, 42)}+`,
      `${a.token.slice(0, 42)}é`,
      a.token.toLowerCase(),
      a.token.slice(0, 42),
      hashInvitationToken(a.token),
      a.inv.id,
      "../../etc/passwd",
      "%00",
      "<script>alert(1)</script>",
      "' OR '1'='1",
      null,
      undefined,
      42,
      { token: a.token },
      [a.token],
    ];
    const started = Date.now();
    for (const token of weird) {
      expect(await lireInvitation(token)).toEqual({ state: "inconnue" });
    }
    for (const token of weird.filter((t): t is string => typeof t === "string")) {
      expect(await accept(token)).toEqual({ status: "lien", reason: "inconnue" });
    }
    // Le jeton envoyé comme fichier (formulaire forgé) : même réponse.
    expect(await acceptRaw({ jeton: new Blob([a.token]), motDePasse: PASSWORD, confirmation: PASSWORD })).toEqual({ status: "lien", reason: "inconnue" });
    expect(await acceptRaw({ motDePasse: PASSWORD, confirmation: PASSWORD })).toEqual({ status: "lien", reason: "inconnue" });
    expect(Date.now() - started).toBeLessThan(30_000);
    expect(await stillValid(a.token)).toBe(true);
    expect(await f.handle.db.select().from(auditLog).where(eq(auditLog.action, "invitation.accept"))).toHaveLength(0);
    // Rien d'un jeton tenté n'est imprimé.
    expect(printed.join("\n")).not.toContain(a.token);
  });

  it("jeton bien formé mais inconnu, avec mot de passe faible : on ne dit rien du lien avant le mot de passe, et rien n'est écrit", async () => {
    const r = await accept("Z".repeat(43), "court", "court");
    expect(r).toMatchObject({ status: "password", field: "new" });
    expect(await accept("Z".repeat(43))).toEqual({ status: "lien", reason: "inconnue" });
  });
});

describe("T107b2 QA — mots de passe aux limites (règles de passwords.ts), FR + EN", () => {
  const cases: [string, string, string, "new" | "confirm", string][] = [
    ["11 caractères", "Abcdefghij1", "Abcdefghij1", "new", "error.password.tooShort"],
    ["vide", "", "", "new", "error.password.tooShort"],
    ["129 caractères", `Ab1-${"x".repeat(125)}`, `Ab1-${"x".repeat(125)}`, "new", "error.password.tooLong"],
    ["12 fois la même lettre", "aaaaaaaaaaaa", "aaaaaaaaaaaa", "new", "error.password.tooSimple"],
    ["espaces autour (12 avec, 8 sans)", "  Ab1-xyzw  ", "  Ab1-xyzw  ", "new", "error.password.tooSimple"],
    ["seulement 3 caractères différents", "abcabcabcabc", "abcabcabcabc", "new", "error.password.tooSimple"],
    ["confirmation différente", PASSWORD, `${PASSWORD}x`, "confirm", "error.password.confirmMismatch"],
    ["confirmation vide", PASSWORD, "", "confirm", "error.password.confirmMismatch"],
  ];
  for (const locale of ["fr", "en"] as const) {
    it.each(cases)(`${locale} : %s → refusé, message dans la langue, lien toujours valide`, async (_label, password, confirm, field, key) => {
      const a = await invited();
      const r = await accept(a.token, password, confirm, locale);
      expect(r).toEqual({
        status: "password",
        field,
        message: (translate as (l: Locale, k: string, p: Record<string, number>) => string)(locale, key, { min: 12, max: 128 }),
      });
      expect(JSON.stringify(r)).not.toContain(a.token);
      if (password) expect(JSON.stringify(r)).not.toContain(password);
      expect(await stillValid(a.token)).toBe(true);
    });
  }

  it.each([
    ["exactement 12 caractères", "Ab1-cdefghij"],
    ["exactement 128 caractères", `Ab1-${"xyz".repeat(41)}q`],
    ["avec accents, espaces et emoji", "Crème brûlée 🍮 du dimanche"],
  ])("%s → accepté, puis la connexion marche avec ce mot de passe", async (_label, password) => {
    const a = await invited();
    expect(await accept(a.token, password)).toBe("/ecrans");
    expect(await signInWorks(a.user.email, password)).toBe(true);
  });
});

describe("T107b2 QA — compte ou commerce désactivé", () => {
  it("compte désactivé : lien inconnu, rien d'écrit ; réactivé : le lien remarche", async () => {
    const a = await invited();
    await f.handle.db.update(users).set({ active: false }).where(eq(users.id, a.user.id));
    expect(await accept(a.token)).toEqual({ status: "lien", reason: "inconnue" });
    const [inv] = await f.handle.db.select().from(invitations).where(eq(invitations.id, a.inv.id));
    expect(inv!.usedAt).toBeNull();
    expect(await signInWorks(a.user.email, PASSWORD)).toBe(false);
    await f.handle.db.update(users).set({ active: true }).where(eq(users.id, a.user.id));
    expect(await accept(a.token)).toBe("/ecrans");
  });

  it("commerce désactivé : lien inconnu, rien d'écrit, pas de session ouverte", async () => {
    const a = await invited();
    await f.handle.db.update(clients).set({ active: false }).where(eq(clients.id, f.ids.A));
    const { lireInvitation } = await actions();
    expect(await lireInvitation(a.token)).toEqual({ state: "inconnue" });
    expect(await accept(a.token)).toEqual({ status: "lien", reason: "inconnue" });
    expect(await f.handle.db.select().from(sessions).where(eq(sessions.userId, a.user.id))).toHaveLength(0);
    const [inv] = await f.handle.db.select().from(invitations).where(eq(invitations.id, a.inv.id));
    expect(inv!.usedAt).toBeNull();
  });

  it("commerce désactivé entre la lecture et l'acceptation (dans la transaction) : refus, rien d'écrit", async () => {
    const a = await invited();
    const { getInvitationService } = await import("@/server/auth/next");
    const service = getInvitationService();
    const realRead = service.readLink.bind(service);
    vi.spyOn(service, "readLink").mockImplementationOnce(async (t) => {
      const view = await realRead(t);
      await f.handle.db.update(clients).set({ active: false }).where(eq(clients.id, f.ids.A));
      return view;
    });
    expect(await accept(a.token)).toEqual({ status: "lien", reason: "inconnue" });
    const [inv] = await f.handle.db.select().from(invitations).where(eq(invitations.id, a.inv.id));
    expect(inv!.usedAt).toBeNull();
  });
});

describe("T107b2 QA — une autre personne est déjà connectée dans ce navigateur", () => {
  it("la gérante de B est connectée : l'invitée de A accepte, sa session à elle s'ouvre, celle de B sur cet appareil est fermée", async () => {
    state.headers = await f.login("b", "198.51.101.251");
    const before = await f.handle.db.select().from(sessions).where(eq(sessions.userId, f.ids.userB));
    expect(before.length).toBeGreaterThan(0);
    const a = await invited();
    expect(await accept(a.token)).toBe("/ecrans");
    const mine = await f.handle.db.select().from(sessions).where(eq(sessions.userId, a.user.id));
    expect(mine).toHaveLength(1);
    const after = await f.handle.db.select().from(sessions).where(eq(sessions.userId, f.ids.userB));
    expect(after.length).toBe(before.length - 1);
    // Le mot de passe de B n'a pas bougé, l'invitée est bien chez A.
    expect(await signInWorks(EMAILS.b, PASSWORDS.b)).toBe(true);
    const [user] = await f.handle.db.select().from(users).where(eq(users.id, a.user.id));
    expect(user!.clientId).toBe(f.ids.A);
  });

  it("l'admin est connecté (espace d'un client ouvert ou non) : l'acceptation ne donne aucun droit admin à l'invitée", async () => {
    state.headers = await f.login("admin", "198.51.101.252");
    const a = await invited();
    expect(await accept(a.token)).toBe("/ecrans");
    const [user] = await f.handle.db.select().from(users).where(eq(users.id, a.user.id));
    expect(user!.role).toBe("client");
  });
});

describe("T107b2 QA — lien remplacé, puis le nouveau lien", () => {
  it("l'admin renvoie l'invitation : l'ancien lien dit « remplacé », le nouveau mène à l'accueil", async () => {
    const a = await invited();
    state.headers = await f.login("admin", "203.0.113.90");
    const { renvoyerInvitation } = await import("../admin/gestion-actions");
    const resent = await act(() => renvoyerInvitation({ status: "idle" } as never, form({ clientId: f.ids.A, userId: a.user.id })));
    expect(resent).not.toMatchObject({ status: "error" });
    const rows = await f.handle.db.select().from(invitations).where(eq(invitations.userId, a.user.id));
    const fresh = rows.find((r) => r.id !== a.inv.id)!;
    expect(fresh.linkCiphertext).not.toBeNull();
    const token = openInvitationToken(SECRET, fresh.id, fresh.linkCiphertext!);
    expect(token).not.toBeNull();
    state.headers = new Headers({ "x-forwarded-for": "198.51.101.253" });
    const { lireInvitation } = await actions();
    expect(await lireInvitation(a.token)).toEqual({ state: "remplacee" });
    expect(await accept(a.token)).toEqual({ status: "lien", reason: "remplacee" });
    expect(await accept(token!)).toBe("/ecrans");
    expect(await lireInvitation(token!)).toEqual({ state: "utilisee" });
    expect(await lireInvitation(a.token)).toEqual({ state: "remplacee" });
  });

  it("lien expiré à la seconde près : refusé comme expiré", async () => {
    const a = await invited();
    await f.handle.db.update(invitations).set({ expiresAt: sql`now()` as never }).where(eq(invitations.id, a.inv.id));
    expect(await accept(a.token)).toEqual({ status: "lien", reason: "expiree" });
  });
});

describe("T107b2 QA — acceptations simultanées", () => {
  it("trois envois en même temps avec trois mots de passe : un seul succès, et c'est son mot de passe qui marche", async () => {
    const a = await invited();
    const passwords = ["Premier-mot-de-passe-1", "Deuxieme-mot-de-passe-2", "Troisieme-mot-de-passe-3"];
    const results = await Promise.all(passwords.map((p) => accept(a.token, p)));
    const winners = results.flatMap((r, i) => (r === "/ecrans" ? [i] : []));
    expect(winners).toHaveLength(1);
    for (const r of results) if (r !== "/ecrans") expect(r).toEqual({ status: "lien", reason: "utilisee" });
    for (let i = 0; i < passwords.length; i++) {
      expect(await signInWorks(a.user.email, passwords[i]!)).toBe(i === winners[0]);
    }
    expect(await f.handle.db.select().from(auditLog).where(and(eq(auditLog.action, "invitation.accept"), eq(auditLog.targetId, a.user.id)))).toHaveLength(1);
  });

  it("deux invitations de deux clients acceptées en même temps : chacune chez son client", async () => {
    const a = await invited({ clientId: f.ids.A });
    const b = await invited({ clientId: f.ids.B });
    expect(await Promise.all([accept(a.token), accept(b.token, "Mot-de-passe-de-B-77")])).toEqual(["/ecrans", "/ecrans"]);
    const rows = await f.handle.db.select({ id: users.id, clientId: users.clientId }).from(users);
    expect(rows.find((r) => r.id === a.user.id)!.clientId).toBe(f.ids.A);
    expect(rows.find((r) => r.id === b.user.id)!.clientId).toBe(f.ids.B);
  });
});

describe("T107b2 QA — isolation entre clients", () => {
  it("la page ne montre que le nom, l'e-mail et la langue de la personne invitée (rien du commerce ni d'un autre client)", async () => {
    const { lireInvitation } = await actions();
    const a = await invited();
    const view = await lireInvitation(a.token);
    expect(Object.keys(view).sort()).toEqual(["email", "locale", "name", "state"]);
    const [clientA] = await f.handle.db.select().from(clients).where(eq(clients.id, f.ids.A));
    expect(JSON.stringify(view)).not.toContain(clientA!.name);
    expect(JSON.stringify(view)).not.toContain(f.ids.A);
    expect(JSON.stringify(view)).not.toContain(a.user.id);
  });

  it("ligne incohérente (invitation de A pour une personne de B) : l'acceptation est refusée et rien n'est écrit chez B", async () => {
    // T152a : la base refuse désormais cette ligne (clé étrangère compte + client) ;
    // le contrôle de l'acceptation reste vérifié, clés étrangères coupées le temps de l'écrire.
    await expect(invited({ clientId: f.ids.A, userClientId: f.ids.B })).rejects.toMatchObject({ cause: { constraint: "invitations_user_client_fk" } });
    const x = await sansClesEtrangeres(() => invited({ clientId: f.ids.A, userClientId: f.ids.B }));
    expect(await accept(x.token)).toEqual({ status: "lien", reason: "inconnue" });
    expect(await signInWorks(x.user.email, PASSWORD)).toBe(false);
    const [inv] = await f.handle.db.select().from(invitations).where(eq(invitations.id, x.inv.id));
    expect(inv!.usedAt).toBeNull();
  });

  it("l'invitation d'un admin (rôle admin) ne s'accepte pas par la page publique", async () => {
    const a = await invited();
    // T152a : la base refuse ce changement de rôle tant qu'une invitation de commerçant vise le compte ;
    // le contrôle de l'acceptation reste vérifié, clés étrangères coupées le temps de l'écrire.
    await expect(f.handle.db.update(users).set({ role: "admin", clientId: null }).where(eq(users.id, a.user.id))).rejects.toMatchObject({
      cause: { constraint: "invitations_user_role_fk" },
    });
    await sansClesEtrangeres(() => f.handle.db.update(users).set({ role: "admin", clientId: null }).where(eq(users.id, a.user.id)));
    expect(await accept(a.token)).not.toBe("/admin");
    expect(await signInWorks(a.user.email, PASSWORD)).toBe(false);
  });

  it("l'audit de l'acceptation est rangé chez le client de l'invitation", async () => {
    const b = await invited({ clientId: f.ids.B });
    expect(await accept(b.token)).toBe("/ecrans");
    const rows = await f.handle.db.select().from(auditLog).where(and(eq(auditLog.action, "invitation.accept"), eq(auditLog.targetId, b.user.id)));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.clientId).toBe(f.ids.B);
  });
});

describe("T107b2 QA — base de données en panne", () => {
  it("lecture et acceptation : erreur sans jeton ni mot de passe, et rien d'imprimé qui les contienne", async () => {
    const { lireInvitation, accepterInvitation } = await actions();
    const a = await invited();
    const down = breakQueries(f.handle, () => true);
    try {
      const e1 = await lireInvitation(a.token).then(
        () => null,
        (e: unknown) => e,
      );
      const e2 = await accepterInvitation({ status: "idle" }, form({ jeton: a.token, motDePasse: PASSWORD, confirmation: PASSWORD })).then(
        () => null,
        (e: unknown) => e,
      );
      for (const e of [e1, e2]) {
        expect(e).not.toBeNull();
        const all = `${String(e)} ${JSON.stringify(e)} ${String((e as { cause?: unknown }).cause)}`;
        expect(all).not.toContain(a.token);
        expect(all).not.toContain(hashInvitationToken(a.token));
        expect(all).not.toContain(PASSWORD);
      }
    } finally {
      down.repair();
    }
    expect(printed.join("\n")).not.toContain(a.token);
    expect(printed.join("\n")).not.toContain(PASSWORD);
  });
});

describe("T107b2 QA — adresses voisines de /invitation (proxy)", () => {
  const TOKEN = "R".repeat(43);
  it.each([`/invitation/${TOKEN}`, `/%69nvitation/${TOKEN}`, `/invitation/${TOKEN}/`, "/%69nvitation"])(
    "%s : publique, en-têtes T36, aucun référent",
    (path) => {
      const response = proxy(new NextRequest(`${APP}${path}?utm_source=mail`));
      expect(response.headers.get("location")).toBeNull();
      expect(response.headers.get("referrer-policy")).toBe("no-referrer");
      expect(response.headers.get("x-frame-options")).toBe("DENY");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    },
  );

  // T159 : `/invitation/<jeton>/autre-chose` est passé dans « aucun référent » (test T159 du proxy).
  it.each(["/INVITATION", "/Invitation/abc", "/invitationx", "/invitation%2Fabc", "/invitation-test"])(
    "%s : pas la page du lien (Next ne la sert pas), pas de redirection ni d'en-tête affaibli",
    (path) => {
      const response = proxy(new NextRequest(`${APP}${path}`));
      expect(response.headers.get("location")).toBeNull();
      expect(response.headers.get("x-frame-options")).toBe("DENY");
      expect(response.headers.get("content-security-policy")).toBe("frame-ancestors 'none'");
      expect(response.headers.get("referrer-policy")).toBe("same-origin");
    },
  );

  it("connecté (cookie de session) : /invitation reste servie, sans redirection vers l'accueil, aucun référent", () => {
    const response = proxy(new NextRequest(`${APP}/invitation`, { headers: { cookie: "tevee.session_token=abc.def" } }));
    expect(response.headers.get("location")).toBeNull();
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  });

  it("le proxy protège toujours les pages du commerçant sans cookie (rien d'affaibli)", () => {
    for (const path of ["/ecrans", "/campagnes", "/diffusion-express"]) {
      const response = proxy(new NextRequest(`${APP}${path}`));
      expect(response.headers.get("location")).toContain("/connexion");
    }
  });
});
