// T202 — page du lien d'invitation : un membre de l'équipe Tevee (compte admin
// sans client) lit un texte à lui, pas « pour accéder à vos écrans » ; rien ne
// change pour un commerçant. Textes exacts FR + EN ; la vue envoyée au
// navigateur n'ajoute que `team: true`, et seulement pour l'équipe.
// Aucune date fixe (règle T38 sans objet).
import { sql } from "drizzle-orm";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { translate, type Locale } from "@/i18n";
import { createAuthFixture, visible, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { hashInvitationToken } from "@/server/auth/invitation-token";
import { invitations, users } from "@/server/db/schema";
import { InvitationPanel, type InvitationDisplay } from "./invitation-client";

const state = vi.hoisted(() => ({ handle: undefined as unknown }));
vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined, set: () => undefined, delete: () => undefined }),
}));
vi.mock("next/navigation", () => ({
  redirect: () => {
    throw new Error("redirect");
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

const NBSP = String.fromCharCode(0xa0);
const EXPECTED = {
  team: {
    fr: `Bonjour Nina, vous rejoignez l'équipe Tevee${NBSP}: choisissez votre mot de passe pour accéder à l'administration de Tevee Screens.`,
    en: "Hello Nina, you are joining the Tevee team: choose your password to access the Tevee Screens administration.",
  },
  shop: {
    fr: "Bonjour Nina, choisissez votre mot de passe pour accéder à vos écrans.",
    en: "Hello Nina, choose your password to access your screens.",
  },
} as const;

let f: AuthFixture;
let n = 0;

beforeAll(async () => {
  f = await createAuthFixture();
  state.handle = f.handle;
});
afterAll(async () => {
  await f.close();
});

/** Invitation valide, jeton connu : membre de l'équipe (aucun client) ou commerçant de A. */
async function invited(kind: "team" | "shop") {
  const token = `${"Q".repeat(30)}${String((n += 1)).padStart(13, "0")}`;
  const team = kind === "team";
  const [user] = await f.handle.db
    .insert(users)
    .values({ email: `nina-${n}@example.com`, name: "Nina", role: team ? "admin" : "client", clientId: team ? null : f.ids.A })
    .returning();
  await f.handle.db.insert(invitations).values({
    userId: user!.id,
    clientId: team ? null : f.ids.A,
    userRole: team ? "admin" : "client",
    emailStatus: "sent",
    tokenHash: hashInvitationToken(token),
    expiresAt: sql`now() + interval '72 hours'` as never,
  });
  return { token, email: user!.email };
}

const panel = (locale: Locale, view: InvitationDisplay) =>
  renderToStaticMarkup(<InvitationPanel locale={locale} minLength={12} view={view} state={{ status: "idle" }} token="" pending={false} action={() => undefined} />);
const text = (html: string) => visible(html.replace(/&#x27;/g, "'").replace(/&quot;/g, '"'));
/** Le paragraphe d'accueil, tel qu'affiché. */
const hello = (html: string) => text(/<p class="text-prune\/75">(.*?)<\/p>/.exec(html)![1]!);

describe("T202 — texte d'accueil de la page du lien", () => {
  it("la vue du lien : `team: true` pour un membre de l'équipe, rien de plus ; inchangée pour un commerçant", async () => {
    const { lireInvitation } = await import("./actions");
    const team = await invited("team");
    const shop = await invited("shop");
    expect(await lireInvitation(team.token)).toEqual({ state: "valide", name: "Nina", email: team.email, locale: "fr", team: true });
    const shopView = await lireInvitation(shop.token);
    expect(shopView).toEqual({ state: "valide", name: "Nina", email: shop.email, locale: "fr" });
    expect(Object.keys(shopView).sort()).toEqual(["email", "locale", "name", "state"]);
  });

  for (const locale of ["fr", "en"] as const) {
    it(`${locale} : membre de l'équipe → texte de l'équipe, exact ; jamais « vos écrans »`, async () => {
      const { lireInvitation } = await import("./actions");
      const view = await lireInvitation((await invited("team")).token);
      const html = panel(locale, view);
      expect(hello(html)).toBe(EXPECTED.team[locale]);
      expect(translate(locale, "invitation.helloTeam", { name: "Nina" })).toBe(EXPECTED.team[locale]);
      expect(text(html)).not.toContain(locale === "fr" ? "vos écrans" : "your screens");
    });

    it(`${locale} : commerçant → texte d'avant, exact`, async () => {
      const { lireInvitation } = await import("./actions");
      const view = await lireInvitation((await invited("shop")).token);
      const html = panel(locale, view);
      expect(hello(html)).toBe(EXPECTED.shop[locale]);
      expect(text(html)).not.toContain("Tevee Screens");
    });
  }
});
