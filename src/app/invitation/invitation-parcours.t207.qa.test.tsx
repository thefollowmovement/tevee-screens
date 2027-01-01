// @vitest-environment jsdom
// T207 (QA) — parcours de bout en bout de la page du lien d'invitation avec un
// cookie de langue illisible : vraie base (PGlite), vraie lecture du lien
// (`lireInvitation` → service des invitations), vraie session (cookie de
// session better-auth dans le même en-tête `Cookie`), vraie langue de la
// requête, vrai lecteur de cookies de Next, vraie acceptation. Rien de Xibo
// n'est touché par ce parcours.
import { RequestCookies } from "next/dist/compiled/@edge-runtime/cookies";
import { act, cleanup, render, screen } from "@testing-library/react";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { translate, type Locale } from "@/i18n";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { openInvitationToken } from "@/server/auth/invitation-token";
import { createInvitationService, type InvitationService } from "@/server/auth/invitations";
import { invitations, serviceState, sessions, users } from "@/server/db/schema";
import type { default as HashPageType } from "./page";

const state = vi.hoisted(() => ({ header: "", handle: undefined as unknown }));

class Redirected extends Error {
  constructor(readonly url: string) {
    super(`redirect ${url}`);
  }
}
function requestHeaders(): Headers {
  const h = new Headers({ "x-forwarded-for": "198.51.100.77" });
  if (state.header !== "") h.set("cookie", state.header);
  return h;
}
vi.mock("next/headers", () => ({
  headers: async () => requestHeaders(),
  cookies: async () => {
    const jar = new RequestCookies(requestHeaders());
    return { get: (name: string) => jar.get(name), getAll: () => jar.getAll(), has: (name: string) => jar.has(name), set: () => undefined };
  },
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Redirected(url);
  },
  notFound: () => {
    throw new Error("404");
  },
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined, refresh: () => undefined }));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

const SECRET = "secret-t207-qa-parcours-0123456789abcdef-abcdef";
const PASSWORD = "Choisi-par-l-invitee-42";

let f: AuthFixture;
let service: InvitationService;
let n = 0;
const admin = () => ({ userId: f.ids.admin, role: "admin" as const, clientId: null });

beforeAll(async () => {
  f = await createAuthFixture();
  state.handle = f.handle;
  service = createInvitationService({ db: f.handle.db, auth: f.auth, secret: SECRET });
  await f.handle.db.insert(serviceState).values({ id: 1, emailEnabled: true });
});
afterAll(async () => {
  await f.close();
});

let HashPage: typeof HashPageType;
beforeEach(async () => {
  vi.resetModules();
  ({ default: HashPage } = await import("./page"));
  state.header = "";
  await f.handle.db.delete(sessions);
});
afterEach(() => {
  cleanup();
});

async function invite(locale: Locale) {
  const { user } = await service.createInvitation(admin(), {
    clientId: f.ids.A,
    email: `t207-parcours-${(n += 1)}@comptoir.example.com`,
    name: `Ann ${n}`,
    locale,
  });
  const rows = await f.handle.db.select().from(invitations).where(eq(invitations.userId, user.id));
  const open = rows.find((r) => r.linkCiphertext !== null)!;
  return { user, token: openInvitationToken(SECRET, open.id, open.linkCiphertext!)!, invitationId: open.id };
}

function pressedIn(root: ParentNode): string[] {
  const switcher = root.querySelector('[data-testid="choix-langue"]');
  if (!switcher) return [];
  return [...switcher.querySelectorAll("button")].filter((b) => b.getAttribute("aria-pressed") === "true").map((b) => b.value);
}

async function open(token: string) {
  const { getRequestLocale } = await import("@/server/i18n/request");
  const layout = await getRequestLocale();
  document.documentElement.lang = layout;
  window.history.replaceState(null, "", `/invitation#${token}`);
  const view = render(await HashPage());
  // La lecture du lien passe par la vraie base : on attend qu'elle réponde.
  for (let i = 0; i < 200 && view.container.querySelector('[role="status"]'); i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
  }
  return { view, layout };
}

/** Envoie le formulaire affiché à la vraie action (champs tels que la page les a remplis). */
async function acceptFromPage(view: ReturnType<typeof render>) {
  const form = view.container.querySelector('[data-etat="valide"] form') as HTMLFormElement;
  const data = new FormData(form);
  data.set("motDePasse", PASSWORD);
  data.set("confirmation", PASSWORD);
  const { accepterInvitation } = await import("./actions");
  try {
    return await accepterInvitation({ status: "idle" }, data);
  } catch (error) {
    if (error instanceof Redirected) return error.url;
    throw error;
  }
}

describe("T207 QA — parcours réel : cookie illisible, personne connectée ou pas", () => {
  it.each([
    ["« de »", "tevee.langue=de"],
    ["vide", "tevee.langue="],
    ["« EN »", "tevee.langue=EN"],
    ["« en-US »", "tevee.langue=en-US"],
    ["espace « en »", "tevee.langue= en"],
  ])("personne n'est connectée, cookie %s, invitation en : page en anglais, accueil /ecrans", async (_l, header) => {
    const { user, token } = await invite("en");
    state.header = header;
    const { view, layout } = await open(token);
    expect(layout).toBe("fr");
    expect(screen.getByText(translate("en", "invitation.heading"))).toBeTruthy();
    expect(pressedIn(view.container)).toEqual(["en"]);
    expect(document.documentElement.lang).toBe("en");
    expect(window.location.href).not.toContain(token);
    expect(await acceptFromPage(view)).toBe("/ecrans");
    const [row] = await f.handle.db.select().from(users).where(eq(users.id, user.id));
    expect(row!.locale).toBe("en");
  });

  it("commerçant du client B connecté (compte en anglais), cookie « de », invitation fr chez A : page en français ; le compte B ne change pas", async () => {
    await f.handle.db.update(users).set({ locale: "en" }).where(eq(users.id, f.ids.userB));
    const sessionB = (await f.login("b", "198.51.100.78")).get("cookie")!;
    const { user, token } = await invite("fr");
    state.header = `${sessionB}; tevee.langue=de`;
    const [bBefore] = await f.handle.db.select().from(users).where(eq(users.id, f.ids.userB));
    const { view, layout } = await open(token);
    expect(layout).toBe("en");
    expect(screen.getByText(translate("fr", "invitation.heading"))).toBeTruthy();
    expect(pressedIn(view.container)).toEqual(["fr"]);
    expect(document.documentElement.lang).toBe("fr");
    // L'invitée est créée chez A, en français ; rien du compte B ne lui passe, et B ne change pas.
    expect(await acceptFromPage(view)).toBe("/ecrans");
    const [invitee] = await f.handle.db.select().from(users).where(eq(users.id, user.id));
    expect(invitee).toMatchObject({ locale: "fr", clientId: f.ids.A, role: "client" });
    const [bAfter] = await f.handle.db.select().from(users).where(eq(users.id, f.ids.userB));
    expect(bAfter).toEqual(bBefore);
    view.unmount();
    expect(document.documentElement.lang).toBe("en");
  });

  it("admin (compte en anglais) entré dans l'espace du client B, cookie « EN », invitation fr chez A : page en français", async () => {
    await f.handle.db.update(users).set({ locale: "en" }).where(eq(users.id, f.ids.admin));
    const here = await f.login("admin", "198.51.100.79");
    await f.service.openClientSpace((await f.service.getSession(here))!, f.ids.B);
    const { token } = await invite("fr");
    state.header = `${here.get("cookie")!}; tevee.langue=EN`;
    const { view, layout } = await open(token);
    expect(layout).toBe("en");
    expect(pressedIn(view.container)).toEqual(["fr"]);
    expect(screen.getByText(translate("fr", "invitation.heading"))).toBeTruthy();
    expect(document.documentElement.lang).toBe("fr");
    await f.handle.db.update(users).set({ locale: "fr" }).where(eq(users.id, f.ids.admin));
  });

  // La langue du compte reste celle choisie à l'invitation (décision T107a) ; la page ne sert qu'à l'affichage et aux messages.
  it("cookie lisible « fr » contre une invitation en : la page suit le cookie, le compte garde la langue de l'invitation (inchangé)", async () => {
    const { user, token } = await invite("en");
    state.header = "tevee.langue=fr";
    const { view } = await open(token);
    expect(pressedIn(view.container)).toEqual(["fr"]);
    expect(screen.getByText(translate("fr", "invitation.heading"))).toBeTruthy();
    expect((view.container.querySelector('input[name="langue"]') as HTMLInputElement).value).toBe("fr");
    expect(await acceptFromPage(view)).toBe("/ecrans");
    const [row] = await f.handle.db.select().from(users).where(eq(users.id, user.id));
    expect(row!.locale).toBe("en");
  });
});

describe("T207 QA — parcours réel : lien expiré, déjà utilisé, remplacé, inconnu, cookie illisible", () => {
  const TITLES = {
    expiree: "invitation.expired.title",
    utilisee: "invitation.used.title",
    remplacee: "invitation.replaced.title",
    inconnue: "invitation.unknown.title",
  } as const;

  async function linkIn(s: keyof typeof TITLES): Promise<string> {
    const { user, token, invitationId } = await invite("en");
    if (s === "expiree") {
      await f.handle.db
        .update(invitations)
        .set({ expiresAt: sql`now() - interval '1 hour'` as never })
        .where(eq(invitations.id, invitationId));
    } else if (s === "utilisee") {
      expect(await service.acceptInvitation({ token, password: PASSWORD, confirm: PASSWORD })).toMatchObject({ ok: true });
    } else if (s === "remplacee") {
      await service.resendInvitation(admin(), { clientId: f.ids.A, userId: user.id });
    } else {
      return "Inconnu_T207_QA-parcours".padEnd(43, "x");
    }
    return token;
  }

  it.each(
    (["expiree", "utilisee", "remplacee", "inconnue"] as const).flatMap((s) =>
      [
        ["« de »", "tevee.langue=de"],
        ["vide", "tevee.langue="],
        ["« EN »", "tevee.langue=EN"],
      ].map(([label, header]) => [s, label, header] as const),
    ),
  )("lien %s, cookie %s, invitation en : langue de la requête (français), jamais celle de l'invitation", async (s, _label, header) => {
    const token = await linkIn(s);
    state.header = header;
    const { view } = await open(token);
    expect(view.container.querySelector(`[data-etat="${s}"] h1`)?.textContent).toBe(translate("fr", TITLES[s]));
    expect(pressedIn(view.container)).toEqual(["fr"]);
    expect(document.documentElement.lang).toBe("fr");
  });
});
