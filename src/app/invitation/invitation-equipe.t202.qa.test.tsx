// T202 (QA) : page du lien d'invitation, vue envoyée au navigateur et textes.
// - Un membre de l'équipe : `team: true` SEULEMENT quand le lien est valide ;
//   lien expiré, déjà servi, remplacé, compte désactivé : l'état seul, rien de plus.
// - Un commerçant : exactement les mêmes clés qu'avant, en FR comme en EN.
// - Parcours : lien ouvert (texte de l'équipe) → create-admin (`upsertAdmin`,
//   le code de la commande) → lien relu « remplacée », formulaire envoyé quand
//   même → « remplacée » ; texte clair FR/EN, jamais « vos écrans ».
// - Texte de l'équipe : insécable seulement avant « : » en FR, aucune en EN.
// Aucune date fixe (règle T38 sans objet : décalages relatifs à `now()`).
import { eq, sql } from "drizzle-orm";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { translate, type Locale } from "@/i18n";
import { en } from "@/i18n/en";
import { fr } from "@/i18n/fr";
import { createAuthFixture, visible, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { upsertAdmin } from "@/server/auth/bootstrap";
import { hashInvitationToken } from "@/server/auth/invitation-token";
import { clients, invitations, users } from "@/server/db/schema";
import { InvitationPanel, type InvitationDisplay } from "./invitation-client";
import type { InvitationFormState } from "./actions";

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
const CLI_PASSWORD = "Pose-par-create-admin-QA-page-77";
const PAGE_PASSWORD = "Choisi-sur-la-page-QA-page-42";
const REPLACED = {
  fr: {
    title: "Ce lien ne marche plus",
    text: "Un lien plus récent vous a été envoyé, ou l'équipe Tevee vous a donné un mot de passe. Utilisez le dernier e-mail reçu, ou demandez de l'aide à l'équipe Tevee.",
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

type Kind = "team" | "shop";
/** Invitation au jeton connu ; `values` : retouches de la ligne (expirée, servie, remplacée…). */
async function invited(kind: Kind, values: Partial<typeof invitations.$inferInsert> = {}, user: Partial<typeof users.$inferInsert> = {}) {
  const token = `${"R".repeat(30)}${String((n += 1)).padStart(13, "0")}`;
  const team = kind === "team";
  const [u] = await f.handle.db
    .insert(users)
    .values({ email: `qa-${n}@example.com`, name: "Nina", role: team ? "admin" : "client", clientId: team ? null : f.ids.A, ...user })
    .returning();
  await f.handle.db.insert(invitations).values({
    userId: u!.id,
    clientId: team ? null : f.ids.A,
    userRole: team ? "admin" : "client",
    emailStatus: "sent",
    tokenHash: hashInvitationToken(token),
    expiresAt: sql`now() + interval '72 hours'` as never,
    ...values,
  });
  return { token, email: u!.email, userId: u!.id };
}

const panel = (locale: Locale, view: InvitationDisplay, form: InvitationFormState = { status: "idle" }) =>
  renderToStaticMarkup(<InvitationPanel locale={locale} minLength={12} view={view} state={form} token="" pending={false} action={() => undefined} />);
const text = (html: string) => visible(html.replace(/&#x27;/g, "'").replace(/&quot;/g, '"'));

describe("T202 QA — vue du lien envoyée au navigateur", () => {
  it("membre de l'équipe : lien expiré, déjà servi, remplacé, compte désactivé → l'état seul, jamais `team`", async () => {
    const { lireInvitation } = await import("./actions");
    const cases: [string, Promise<{ token: string }>, string][] = [
      ["expiré", invited("team", { expiresAt: sql`now() - interval '1 minute'` as never }), "expiree"],
      ["déjà servi", invited("team", { usedAt: sql`now()` as never }), "utilisee"],
      ["remplacé", invited("team", { replacedAt: sql`now()` as never }), "remplacee"],
      ["compte désactivé", invited("team", {}, { active: false }), "inconnue"],
    ];
    for (const [label, pending, expected] of cases) {
      const view = await lireInvitation((await pending).token);
      expect({ label, view }).toEqual({ label, view: { state: expected } });
    }
  });

  it("commerçant (FR et EN) : exactement les clés d'avant, aucune trace de `team` dans ce qui est envoyé", async () => {
    const { lireInvitation } = await import("./actions");
    for (const locale of ["fr", "en"] as const) {
      const shop = await invited("shop", {}, { locale });
      const view = await lireInvitation(shop.token);
      expect(JSON.stringify(view)).toBe(JSON.stringify({ state: "valide", name: "Nina", email: shop.email, locale }));
      expect(JSON.stringify(view)).not.toContain("team");
    }
  });

  it("commerçant d'un commerce désactivé : « inconnue », rien de plus", async () => {
    const { lireInvitation } = await import("./actions");
    const [closed] = await f.handle.db.insert(clients).values({ name: "Fermé", city: "Nantes", active: false }).returning();
    const token = `${"S".repeat(30)}${String((n += 1)).padStart(13, "0")}`;
    const [u] = await f.handle.db.insert(users).values({ email: `qa-${n}@example.com`, name: "Nina", role: "client", clientId: closed!.id }).returning();
    await f.handle.db.insert(invitations).values({
      userId: u!.id,
      clientId: closed!.id,
      userRole: "client",
      emailStatus: "sent",
      tokenHash: hashInvitationToken(token),
      expiresAt: sql`now() + interval '72 hours'` as never,
    });
    expect(await lireInvitation(token)).toEqual({ state: "inconnue" });
  });

  it("membre de l'équipe en anglais : `team: true` et `locale: \"en\"`, texte anglais exact", async () => {
    const { lireInvitation } = await import("./actions");
    const member = await invited("team", {}, { locale: "en" });
    const view = await lireInvitation(member.token);
    expect(view).toEqual({ state: "valide", name: "Nina", email: member.email, locale: "en", team: true });
    expect(text(panel("en", view))).toContain("Hello Nina, you are joining the Tevee team: choose your password to access the Tevee Screens administration.");
  });
});

describe("T202 QA — parcours : lien ouvert, create-admin, formulaire envoyé", () => {
  it("le lien ouvert avant create-admin montre le texte de l'équipe ; après, « remplacée » (relu et au formulaire), texte clair", async () => {
    const { lireInvitation, accepterInvitation } = await import("./actions");
    const member = await invited("team", { emailStatus: "pending", linkCiphertext: "lien-chiffre-factice" });
    const opened = await lireInvitation(member.token);
    expect(opened).toMatchObject({ state: "valide", team: true });
    expect(text(panel("fr", opened))).toContain(`vous rejoignez l'équipe Tevee${NBSP}: choisissez votre mot de passe`);

    await upsertAdmin(f.handle.db, { email: member.email, password: CLI_PASSWORD });
    const [row] = await f.handle.db.select().from(invitations).where(eq(invitations.userId, member.userId));
    expect(row!.replacedAt).not.toBeNull();
    expect(row!.linkCiphertext).toBeNull();

    // Page rechargée : « remplacée ».
    const reread = await lireInvitation(member.token);
    expect(reread).toEqual({ state: "remplacee" });
    const html = panel("fr", reread);
    expect(html).toContain('data-etat="remplacee"');
    expect(text(html)).toContain(`${REPLACED.fr.title} ${REPLACED.fr.text}`);
    expect(text(html)).not.toContain("vos écrans");
    expect(html).not.toContain("<form");

    // Page restée ouverte : le formulaire envoyé quand même → « remplacée », mot de passe de create-admin gardé.
    const form = new FormData();
    form.set("jeton", member.token);
    form.set("motDePasse", PAGE_PASSWORD);
    form.set("confirmation", PAGE_PASSWORD);
    form.set("langue", "fr");
    const answer = await accepterInvitation({ status: "idle" }, form);
    expect(answer).toEqual({ status: "lien", reason: "remplacee" });
    for (const locale of ["fr", "en"] as const) {
      const shown = text(panel(locale, opened, answer));
      expect(shown).toContain(`${translate(locale, "invitation.replaced.title")} ${translate(locale, "invitation.replaced.text")}`);
      expect(shown).not.toContain(translate(locale, "invitation.helloTeam", { name: "Nina" }));
    }
    expect(await f.service.signIn({ email: member.email, password: CLI_PASSWORD, ip: "192.0.2.40", headers: new Headers(), locale: "fr" })).toMatchObject({
      ok: true,
      home: "/admin",
    });
    expect(await f.service.signIn({ email: member.email, password: PAGE_PASSWORD, ip: "192.0.2.41", headers: new Headers(), locale: "fr" })).toMatchObject({
      ok: false,
    });
  });
});

describe("T202 QA — textes de l'équipe", () => {
  it("FR : une seule insécable, juste avant « : » ; EN : aucune ; un seul {name} ; « vos écrans » / « your screens » absents", () => {
    const frText = fr["invitation.helloTeam"];
    const enText = en["invitation.helloTeam"];
    expect(frText.split(NBSP).length - 1).toBe(1);
    expect(frText).toContain(`Tevee${NBSP}:`);
    expect(frText).not.toMatch(/ :/);
    expect(enText).not.toContain(NBSP);
    for (const t of [frText, enText]) expect(t.split("{name}").length - 1).toBe(1);
    expect(frText).not.toContain("vos écrans");
    expect(enText).not.toContain("your screens");
    // Le texte du commerçant n'a pas changé.
    expect(fr["invitation.hello"]).toBe("Bonjour {name}, choisissez votre mot de passe pour accéder à vos écrans.");
    expect(en["invitation.hello"]).toBe("Hello {name}, choose your password to access your screens.");
  });

  it("nom avec balises ou caractères spéciaux : échappé dans le texte de l'équipe, jamais interprété", () => {
    const html = panel("fr", { state: "valide", name: "<b>Zoé & Cie</b>", email: "zoe@example.com", locale: "fr", team: true });
    expect(html).not.toContain("<b>");
    expect(html).toContain("&lt;b&gt;Zoé &amp; Cie&lt;/b&gt;");
  });

  it("vue sans `team` (commerçant) ou `team` absent d'une vue venue d'avant : texte du commerçant", () => {
    const html = panel("fr", { state: "valide", name: "Nina", email: "nina@example.com", locale: "fr" });
    expect(text(html)).toContain("Bonjour Nina, choisissez votre mot de passe pour accéder à vos écrans.");
    expect(text(html)).not.toContain("Tevee Screens");
  });
});
