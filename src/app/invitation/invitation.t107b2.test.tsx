// T107b2 — page publique du lien d'invitation : chaque état du lien (FR + EN),
// mot de passe refusé par les règles, acceptation puis connexion par le
// `signIn` existant, double envoi, jeton absent des journaux et de l'audit,
// en-tête `Referrer-Policy: no-referrer` (proxy), route publique, et un
// parcours complet : invitation créée par l'admin → e-mail reçu par un faux
// serveur SMTP local (127.0.0.1) → page du lien → accueil du commerçant.
import { createServer, type Server } from "node:net";
import { eq, sql } from "drizzle-orm";
import { NextRequest } from "next/server";
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { translate, type Locale } from "@/i18n";
import { readAlertEmailConfig } from "@/server/alerts/email-config";
import { createAuthFixture, visible, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { resolveSecret } from "@/server/auth/config";
import { hashInvitationToken, invitationLink, openInvitationToken } from "@/server/auth/invitation-token";
import { accounts, auditLog, clients, invitations, serviceState, users } from "@/server/db/schema";
import { createInvitationSender } from "@/worker/invitations";
import { createSmtpMailer } from "@/worker/mailer";
import { config, proxy } from "@/proxy";
import type { InvitationFormState } from "./actions";
import { InvitationPanel, type InvitationDisplay } from "./invitation-client";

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
  state.headers = new Headers({ "x-forwarded-for": `198.51.100.${(ip += 1) % 250}` });
  printed.length = 0;
  for (const m of METHODS) vi.spyOn(console, m).mockImplementation((...args: unknown[]) => void printed.push(args.map(String).join(" ")));
  await f.handle.db.delete(invitations);
  await f.handle.db.delete(serviceState);
  await f.handle.db.insert(serviceState).values({ id: 1, emailEnabled: true });
  await f.handle.db.update(clients).set({ active: true });
});
afterEach(() => vi.restoreAllMocks());

const actions = () => import("./actions");
const form = (values: Record<string, string>) => {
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
const accept = async (token: string, password = PASSWORD, confirm = password, langue: Locale = "fr") => {
  const { accepterInvitation } = await actions();
  return act<InvitationFormState>(() =>
    accepterInvitation({ status: "idle" }, form({ jeton: token, motDePasse: password, confirmation: confirm, langue })),
  );
};

/** Invitation chez A, jeton connu (posé directement : le moteur est testé par T107a). */
async function invited(locale: Locale = "fr") {
  const token = `${"T".repeat(30)}${String((n += 1)).padStart(13, "0")}`;
  const [user] = await f.handle.db
    .insert(users)
    .values({ email: `invitee-${n}@comptoir.example.com`, name: "Inès Nouvelle", role: "client", clientId: f.ids.A, locale })
    .returning();
  const [inv] = await f.handle.db
    .insert(invitations)
    .values({
      userId: user!.id,
      clientId: f.ids.A,
      emailStatus: "sent",
      tokenHash: hashInvitationToken(token),
      expiresAt: sql`now() + interval '72 hours'` as never,
    })
    .returning();
  return { token, user: user!, inv: inv! };
}

const panel = (locale: Locale, view: InvitationDisplay, s: InvitationFormState = { status: "idle" }, token = "") =>
  renderToStaticMarkup(<InvitationPanel locale={locale} minLength={12} view={view} state={s} token={token} pending={false} action={() => undefined} />);
const text = (html: string) => visible(html.replace(/&#x27;/g, "'").replace(/&quot;/g, '"'));

describe("T107b2 — affichage de chaque état du lien (FR + EN)", () => {
  const cases = [
    ["expiree", "invitation.expired.title", "invitation.expired.text"],
    ["utilisee", "invitation.used.title", "invitation.used.text"],
    ["remplacee", "invitation.replaced.title", "invitation.replaced.text"],
    ["inconnue", "invitation.unknown.title", "invitation.unknown.text"],
  ] as const;
  for (const locale of ["fr", "en"] as const) {
    it.each(cases)(`${locale} : lien %s → message clair et lien vers la connexion`, (reason, title, body) => {
      const html = panel(locale, { state: reason });
      expect(html).toContain(`data-etat="${reason}"`);
      expect(text(html)).toContain(translate(locale, title));
      expect(text(html)).toContain(translate(locale, body));
      expect(html).toContain('href="/connexion"');
      expect(html).toContain("min-h-12");
      expect(html).not.toMatch(/xibo|http|token|jeton/i);
    });
    it(`${locale} : lien valide → formulaire (vrais label, button, 44 px), nom et e-mail, jeton seulement en champ caché`, () => {
      const html = panel(locale, { state: "valide", name: "Inès", email: "ines@example.com", locale }, { status: "idle" }, "JETON-SECRET");
      expect(text(html)).toContain(translate(locale, "invitation.hello", { name: "Inès" }));
      expect(html).toContain('value="ines@example.com"');
      expect(html.match(/<label/g)).toHaveLength(3);
      expect(html).toMatch(/<button[^>]*type="submit"[^>]*min-h-12/);
      expect(html.match(/JETON-SECRET/g)).toHaveLength(1);
      expect(html).toContain('<input type="hidden" name="jeton" value="JETON-SECRET"/>');
      expect(text(html)).toContain(translate(locale, "invitation.passwordHelp", { min: 12 }));
    });
    it(`${locale} : chargement et panne lisibles`, () => {
      expect(text(panel(locale, { state: "chargement" }))).toContain(translate(locale, "invitation.loading"));
      expect(text(panel(locale, { state: "indisponible" }))).toContain(translate(locale, "invitation.unavailable"));
    });
  }
  it("le lien devenu inutilisable pendant la saisie remplace le formulaire", () => {
    const html = panel("fr", { state: "valide", name: "I", email: "i@example.com", locale: "fr" }, { status: "lien", reason: "utilisee" });
    expect(html).toContain('data-etat="utilisee"');
    expect(html).not.toContain("<form");
  });
});

describe("T107b2 — actions de la page (POST)", () => {
  it("lecture : valide, puis déjà utilisée, remplacée, expirée, inconnue (et compte désactivé = inconnue)", async () => {
    const { lireInvitation } = await actions();
    const a = await invited("en");
    expect(await lireInvitation(a.token)).toEqual({ state: "valide", name: "Inès Nouvelle", email: a.user.email, locale: "en" });
    await f.handle.db.update(invitations).set({ usedAt: sql`now()` as never }).where(eq(invitations.id, a.inv.id));
    expect(await lireInvitation(a.token)).toEqual({ state: "utilisee" });
    const b = await invited();
    await f.handle.db.update(invitations).set({ replacedAt: sql`now()` as never }).where(eq(invitations.id, b.inv.id));
    expect(await lireInvitation(b.token)).toEqual({ state: "remplacee" });
    const c = await invited();
    await f.handle.db.update(invitations).set({ expiresAt: sql`now() - interval '1 second'` as never }).where(eq(invitations.id, c.inv.id));
    expect(await lireInvitation(c.token)).toEqual({ state: "expiree" });
    expect(await lireInvitation("A".repeat(43))).toEqual({ state: "inconnue" });
    expect(await lireInvitation("pas un jeton")).toEqual({ state: "inconnue" });
    expect(await lireInvitation(undefined)).toEqual({ state: "inconnue" });
    const d = await invited();
    await f.handle.db.update(users).set({ active: false }).where(eq(users.id, d.user.id));
    expect(await lireInvitation(d.token)).toEqual({ state: "inconnue" });
  });

  it.each([
    ["fr", "court", "court", "error.password.tooShort", "new"],
    ["en", "court", "court", "error.password.tooShort", "new"],
    ["fr", "aaaaaaaaaaaaaaaa", "aaaaaaaaaaaaaaaa", "error.password.tooSimple", "new"],
    ["en", "x".repeat(200), "x".repeat(200), "error.password.tooLong", "new"],
    ["fr", PASSWORD, `${PASSWORD}!`, "error.password.confirmMismatch", "confirm"],
    ["en", PASSWORD, "", "error.password.confirmMismatch", "confirm"],
  ] as const)("%s : mot de passe refusé par les règles (%s) → message de l'app, rien d'enregistré", async (locale, password, confirm, key, field) => {
    const a = await invited();
    const result = await accept(a.token, password, confirm, locale);
    expect(result).toEqual({ status: "password", field, message: (translate as (l: Locale, k: string, p: object) => string)(locale, key, { min: 12, max: 128 }) });
    expect((await f.handle.db.select().from(invitations).where(eq(invitations.id, a.inv.id)))[0]!.usedAt).toBeNull();
    expect(await f.handle.db.select().from(accounts).where(eq(accounts.userId, a.user.id))).toHaveLength(0);
  });

  it("acceptation : mot de passe enregistré, session ouverte par signIn, accueil du commerçant ; second envoi → « déjà utilisé »", async () => {
    const a = await invited();
    expect(await accept(a.token)).toBe("/ecrans");
    expect((await f.handle.db.select().from(invitations).where(eq(invitations.id, a.inv.id)))[0]!.usedAt).not.toBeNull();
    // Le mot de passe choisi ouvre bien une session (signIn existant, même chemin que la connexion).
    const { getAuthService } = await import("@/server/auth/next");
    const signed = await getAuthService().signIn({ email: a.user.email, password: PASSWORD, ip: "198.51.100.250", headers: new Headers(), locale: "fr" });
    expect(signed.ok).toBe(true);
    // Double soumission (ou lien rouvert) : refus clair, mot de passe inchangé.
    expect(await accept(a.token, "Autre-mot-de-passe-99")).toEqual({ status: "lien", reason: "utilisee" });
    const { lireInvitation } = await actions();
    expect(await lireInvitation(a.token)).toEqual({ state: "utilisee" });
  });

  it("deux envois simultanés : un seul succès", async () => {
    const a = await invited();
    const results = await Promise.all([accept(a.token), accept(a.token, "Autre-mot-de-passe-99")]);
    expect(results.filter((r) => r === "/ecrans")).toHaveLength(1);
    expect(results).toContainEqual({ status: "lien", reason: "utilisee" });
  });

  it("le jeton n'apparaît ni dans la console, ni dans l'audit, ni dans une erreur (panne comprise)", async () => {
    const { lireInvitation, accepterInvitation } = await actions();
    const a = await invited();
    await lireInvitation(a.token);
    await accept(a.token, "court", "court");
    await accept(a.token);
    await accept(a.token);
    const b = await invited();
    const { getInvitationService } = await import("@/server/auth/next");
    vi.spyOn(getInvitationService(), "readLink").mockRejectedValueOnce(new Error(`panne avec ${b.token}`));
    const error = await lireInvitation(b.token).then(
      () => null,
      (e: unknown) => e,
    );
    expect(String(error)).not.toContain(b.token);
    vi.spyOn(getInvitationService(), "acceptInvitation").mockRejectedValueOnce(new Error(`panne avec ${b.token}`));
    const error2 = await accepterInvitation({ status: "idle" }, form({ jeton: b.token, motDePasse: PASSWORD, confirmation: PASSWORD })).then(
      () => null,
      (e: unknown) => e,
    );
    expect(String(error2)).toContain("Acceptation d'une invitation impossible");
    expect(String(error2)).not.toContain(b.token);
    const audit = JSON.stringify(await f.handle.db.select().from(auditLog));
    expect(audit).toContain("invitation.accept");
    for (const token of [a.token, b.token]) {
      expect(audit).not.toContain(token);
      expect(printed.join("\n")).not.toContain(token);
    }
  });
});

describe("T107b2 — route publique et en-têtes (proxy)", () => {
  it.each(["/invitation", "/invitation/AAAA", "/%69nvitation", "/invitation/"])("%s : servie sans cookie, en-têtes T36 + Referrer-Policy: no-referrer", (path) => {
    expect(unstable_doesMiddlewareMatch({ config, url: `${APP}${path}` })).toBe(true);
    const response = proxy(new NextRequest(`${APP}${path}`));
    expect(response.headers.get("location")).toBeNull();
    expect(response.headers.get("x-middleware-next")).toBe("1");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    expect(response.headers.get("content-security-policy")).toBe("frame-ancestors 'none'");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  });
  // T159 : `/invitation/a/b` est passé dans « aucun référent » (test T159 du proxy).
  it.each(["/connexion", "/invitations", "/ecrans"])("%s : référent inchangé (same-origin)", (path) => {
    const response = proxy(new NextRequest(`${APP}${path}`, { headers: { cookie: "tevee.session_token=abc.def" } }));
    expect(response.headers.get("referrer-policy")).toBe("same-origin");
  });
  it("le lien envoyé met le jeton dans le fragment #, jamais dans le chemin", () => {
    const link = invitationLink(`${APP}/`, "B".repeat(43));
    expect(link).toBe(`${APP}/invitation#${"B".repeat(43)}`);
    expect(new URL(link).pathname).toBe("/invitation");
  });
  it("métadonnées : aucun référent (balise meta, en plus de l'en-tête)", async () => {
    const { invitationMetadata } = await import("./screen");
    expect((await invitationMetadata()).referrer).toBe("no-referrer");
  });
});

describe("T107b2 — parcours complet : invitation → e-mail (SMTP de test) → page du lien → accueil", () => {
  const servers: Server[] = [];
  afterAll(() => servers.forEach((s) => s.close()));

  /** Faux serveur SMTP local minimal : garde chaque message reçu. */
  async function fakeSmtp() {
    const received: string[] = [];
    const server = createServer((socket) => {
      socket.on("error", () => undefined);
      let buffer = "";
      let inData = false;
      socket.write("220 smtp.example.com ESMTP\r\n");
      socket.on("data", (chunk) => {
        buffer += chunk.toString("utf8");
        for (;;) {
          if (inData) {
            const end = buffer.indexOf("\r\n.\r\n");
            if (end < 0) return;
            received.push(buffer.slice(0, end));
            buffer = buffer.slice(end + 5);
            inData = false;
            socket.write("250 2.0.0 Ok\r\n");
            continue;
          }
          const nl = buffer.indexOf("\r\n");
          if (nl < 0) return;
          const line = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 2);
          if (/^(EHLO|HELO)/i.test(line)) socket.write("250-smtp.example.com\r\n250 8BITMIME\r\n");
          else if (/^DATA/i.test(line)) {
            inData = true;
            socket.write("354 go\r\n");
          } else if (/^QUIT/i.test(line)) socket.end("221 Bye\r\n");
          else socket.write("250 Ok\r\n");
        }
      });
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    return { port: (server.address() as { port: number }).port, received };
  }

  it("l'admin invite, le worker envoie, le lien ouvre la page, le mot de passe choisi mène à l'accueil", async () => {
    const smtp = await fakeSmtp();
    // 1. L'admin crée l'invitation depuis la fiche du client (action de T107b1).
    state.headers = await f.login("admin", "203.0.113.77");
    const { inviterUtilisateur } = await import("../admin/gestion-actions");
    const address = `parcours-${(n += 1)}@comptoir.example.com`;
    const created = await act(() => inviterUtilisateur({ status: "idle" }, form({ clientId: f.ids.A, nom: "Gérante Parcours", email: address })));
    expect(created).toMatchObject({ status: "invited" });
    // 2. Le worker envoie l'e-mail par le vrai nodemailer au faux SMTP.
    const config = readAlertEmailConfig({
      ALERT_SMTP_URL: `smtp://127.0.0.1:${smtp.port}`,
      ALERT_EMAIL_TO: "equipe@example.com",
      ALERT_EMAIL_FROM: "tevee-screens@example.com",
    });
    if (!config.enabled) throw new Error("configuration attendue");
    const sender = createInvitationSender({ config, mailer: createSmtpMailer(config), appUrl: APP, secret: SECRET });
    const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };
    expect(await sender.run({ db: f.handle.db, logger: silent, now: () => new Date() } as never)).toMatchObject({ sent: 1 });
    // 3. Le lien est lu dans l'e-mail reçu (coupures « quoted-printable » recollées).
    const mail = smtp.received.join("\n").replace(/=\r\n/g, "");
    const match = /http:\/\/localhost:3000\/invitation#([A-Za-z0-9_-]{43})/.exec(mail);
    expect(match).not.toBeNull();
    const token = match![1]!;
    expect(mail).not.toContain(`/invitation/${token}`);
    // 4. La personne (pas connectée) ouvre la page : le jeton part en POST.
    state.headers = new Headers({ "x-forwarded-for": "198.51.100.200" });
    const { lireInvitation } = await actions();
    expect(await lireInvitation(token)).toMatchObject({ state: "valide", email: address, name: "Gérante Parcours" });
    // 5. Elle choisit son mot de passe : session ouverte, accueil du commerçant.
    expect(await accept(token)).toBe("/ecrans");
    const [user] = await f.handle.db.select().from(users).where(eq(users.email, address));
    expect(user!.clientId).toBe(f.ids.A);
    expect(await lireInvitation(token)).toEqual({ state: "utilisee" });
    // Le lien chiffré a été effacé après l'envoi : plus rien d'utilisable en base.
    const [inv] = await f.handle.db.select().from(invitations).where(eq(invitations.userId, user!.id));
    expect(inv!.linkCiphertext).toBeNull();
    expect(openInvitationToken(SECRET, inv!.id, inv!.linkCiphertext ?? "")).toBeNull();
    expect(printed.join("\n")).not.toContain(token);
  });
});
