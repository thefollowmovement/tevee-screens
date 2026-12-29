// T159 (QA, tour 2) — parcours complet contre la vraie base (PGlite), vraie
// session better-auth, vraie règle de langue : un admin réglé en anglais est
// entré dans l'espace d'un client sur ce navigateur ; le cookie de langue dit
// « fr » (choix fait sur la page du lien) ; l'invitation est en anglais.
// - titre de l'onglet de la page du lien : français (le cookie fait foi sur
//   cette page), alors que la langue de la requête reste l'anglais de l'admin
//   (les autres pages ne changent pas) ;
// - acceptation avec la langue de la page (fr) : message de mot de passe en
//   français ; puis acceptée → accueil du commerçant ;
// - langue enregistrée de l'invitée (en) et de l'admin (en) inchangées ;
// - page suivante, session de l'invitée + cookie « fr » : langue de son compte
//   (en), le cookie ne la remplace pas ; seule la page du lien suit le cookie.
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { translate } from "@/i18n";
import { createAuthFixture, requestHeadersFrom, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { hashInvitationToken } from "@/server/auth/invitation-token";
import { clients, invitations, serviceState, sessions, users } from "@/server/db/schema";
import type { InvitationFormState } from "./actions";

const state = vi.hoisted(() => ({ headers: new Headers(), handle: undefined as unknown, cookie: undefined as string | undefined }));

class Redirected extends Error {
  constructor(readonly url: string) {
    super(`redirect ${url}`);
  }
}
vi.mock("next/headers", () => ({
  headers: async () => state.headers,
  cookies: async () => ({
    get: (name: string) => (name === "tevee.langue" && state.cookie !== undefined ? { name, value: state.cookie } : undefined),
    set: () => undefined,
    delete: () => undefined,
  }),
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

const PASSWORD = "Choisi-par-la-gerante-QA2-42";
let f: AuthFixture;

beforeAll(async () => {
  f = await createAuthFixture();
  state.handle = f.handle;
});
afterAll(async () => {
  await f.close();
});
beforeEach(async () => {
  await f.handle.db.delete(invitations);
  await f.handle.db.delete(sessions);
  await f.handle.db.delete(serviceState);
  await f.handle.db.insert(serviceState).values({ id: 1, emailEnabled: true });
  await f.handle.db.update(clients).set({ active: true });
  state.cookie = undefined;
});

async function accept(token: string, langue: string, password = PASSWORD, confirm = password): Promise<InvitationFormState | string> {
  const { accepterInvitation } = await import("./actions");
  const data = new FormData();
  for (const [k, v] of Object.entries({ jeton: token, motDePasse: password, confirmation: confirm, langue })) data.set(k, v);
  try {
    return await accepterInvitation({ status: "idle" }, data);
  } catch (error) {
    if (error instanceof Redirected) return error.url;
    throw error;
  }
}

describe("T159 QA2 — admin anglais dans l'espace d'un client, cookie « fr », invitation anglaise", () => {
  it.each(["A", "B"] as const)("espace %s : page du lien en français, compte et pages suivantes dans la langue des comptes", async (space) => {
    const { getRequestLocale } = await import("@/server/i18n/request");
    const { invitationMetadata } = await import("./screen");
    const [adminOriginal] = await f.handle.db.select().from(users).where(eq(users.id, f.ids.admin));
    await f.handle.db.update(users).set({ locale: "en" }).where(eq(users.id, f.ids.admin));
    const here = await f.login("admin", "203.0.113.121");
    await f.service.openClientSpace((await f.service.getSession(here))!, f.ids[space]);
    state.headers = new Headers(here);
    state.headers.set("x-forwarded-for", "203.0.113.121");
    state.cookie = "fr";

    const token = `${"Q".repeat(30)}${space === "A" ? "0000000000001" : "0000000000002"}`;
    const [invitee] = await f.handle.db
      .insert(users)
      .values({ email: `t159qa2-${space.toLowerCase()}@example.com`, name: "Ann", role: "client", clientId: f.ids.A, locale: "en" })
      .returning();
    await f.handle.db.insert(invitations).values({
      userId: invitee!.id,
      clientId: f.ids.A,
      emailStatus: "sent",
      tokenHash: hashInvitationToken(token),
      expiresAt: sql`now() + interval '72 hours'` as never,
    });
    const [adminBefore] = await f.handle.db.select().from(users).where(eq(users.id, f.ids.admin));

    // Page du lien : le cookie fait foi ; la langue de la requête reste celle de l'admin.
    expect((await invitationMetadata()).title).toBe(translate("fr", "meta.invitation"));
    expect(await getRequestLocale()).toBe("en");
    const { lireInvitation } = await import("./actions");
    expect(await lireInvitation(token)).toMatchObject({ state: "valide", locale: "en" });

    // Langue envoyée par la page : « fr ». Message de refus en français.
    expect(await accept(token, "fr", "court", "court")).toEqual({
      status: "password",
      field: "new",
      message: translate("fr", "error.password.tooShort", { min: 12 }),
    });
    expect(await accept(token, "fr", PASSWORD, `${PASSWORD}-x`)).toMatchObject({
      status: "password",
      field: "confirm",
      message: translate("fr", "error.password.confirmMismatch"),
    });
    expect(await accept(token, "fr")).toBe("/ecrans");

    // Comptes : langue enregistrée de l'invitée (celle de l'invitation) et de l'admin inchangées.
    const [inviteeAfter] = await f.handle.db.select().from(users).where(eq(users.id, invitee!.id));
    expect(inviteeAfter!.locale).toBe("en");
    const [adminAfter] = await f.handle.db.select().from(users).where(eq(users.id, f.ids.admin));
    expect(adminAfter).toEqual(adminBefore);
    // La session de l'admin sur ce navigateur est fermée (une session par appareil).
    expect(await f.service.getSession(here)).toBeNull();

    // Page suivante, session de l'invitée sur ce navigateur, cookie toujours « fr » :
    // langue de son compte. Seule la page du lien suit le cookie.
    const signedIn = await f.service.signIn({ email: inviteeAfter!.email, password: PASSWORD, ip: "203.0.113.121" });
    if (!signedIn.ok) throw new Error("connexion de l'invitée refusée");
    state.headers = requestHeadersFrom(signedIn.headers);
    expect((await f.service.getSession(state.headers))?.user.id).toBe(invitee!.id);
    expect(await getRequestLocale()).toBe("en");
    expect((await invitationMetadata()).title).toBe(translate("fr", "meta.invitation"));
    state.cookie = undefined;
    expect((await invitationMetadata()).title).toBe(translate("en", "meta.invitation"));

    await f.handle.db.update(users).set({ locale: adminOriginal!.locale }).where(eq(users.id, f.ids.admin));
  });
});
