// T152a — la page du lien d'invitation marche pour un membre de l'équipe Tevee :
// lecture du lien, mot de passe choisi, session ouverte par le `signIn`
// existant, puis l'accueil de l'administration (/admin), jamais l'espace d'un
// commerce. Aucune date fixe (règle T38 sans objet).
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { hashInvitationToken } from "@/server/auth/invitation-token";
import { invitations, serviceState, users } from "@/server/db/schema";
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
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined, refresh: () => undefined }));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

const PASSWORD = "Choisi-par-le-membre-equipe-42";
let f: AuthFixture;
let n = 0;
let ip = 0;

beforeAll(async () => {
  f = await createAuthFixture();
  state.handle = f.handle;
});
afterAll(async () => {
  await f.close();
});
beforeEach(async () => {
  state.headers = new Headers({ "x-forwarded-for": `198.51.100.${(ip += 1) % 250}` });
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  await f.handle.db.delete(serviceState);
  await f.handle.db.insert(serviceState).values({ id: 1, emailEnabled: true });
});
afterEach(() => vi.restoreAllMocks());

const actions = () => import("./actions");
const form = (values: Record<string, string>) => {
  const data = new FormData();
  for (const [k, v] of Object.entries(values)) data.set(k, v);
  return data;
};
async function accept(token: string): Promise<InvitationFormState | string> {
  const { accepterInvitation } = await actions();
  try {
    return await accepterInvitation({ status: "idle" }, form({ jeton: token, motDePasse: PASSWORD, confirmation: PASSWORD, langue: "fr" }));
  } catch (error) {
    if (error instanceof Redirected) return error.url;
    throw error;
  }
}

/** Membre de l'équipe invité, jeton connu (le moteur est testé par equipe.t152a). */
async function invitedMember() {
  const token = `${"E".repeat(30)}${String((n += 1)).padStart(13, "0")}`;
  const [user] = await f.handle.db
    .insert(users)
    .values({ email: `membre-${n}@tevee.example.com`, name: "Nina Équipe", role: "admin", clientId: null, locale: "en" })
    .returning();
  const [inv] = await f.handle.db
    .insert(invitations)
    .values({
      userId: user!.id,
      clientId: null,
      userRole: "admin",
      emailStatus: "sent",
      tokenHash: hashInvitationToken(token),
      expiresAt: sql`now() + interval '72 hours'` as never,
    })
    .returning();
  return { token, user: user!, inv: inv! };
}

describe("T152a — page du lien pour un membre de l'équipe Tevee", () => {
  it("lien valide → mot de passe choisi → connexion → /admin ; le lien ne sert qu'une fois", async () => {
    const { lireInvitation } = await actions();
    const m = await invitedMember();
    expect(await lireInvitation(m.token)).toEqual({ state: "valide", name: "Nina Équipe", email: m.user.email, locale: "en", team: true });
    expect(await accept(m.token)).toBe("/admin");
    expect((await f.handle.db.select().from(invitations).where(eq(invitations.id, m.inv.id)))[0]!.usedAt).not.toBeNull();
    expect(await lireInvitation(m.token)).toEqual({ state: "utilisee" });
    expect(await accept(m.token)).toEqual({ status: "lien", reason: "utilisee" });
  });

  it("membre désactivé avant d'accepter : lien inconnu, rien n'est enregistré", async () => {
    const { lireInvitation } = await actions();
    const m = await invitedMember();
    await f.handle.db.update(users).set({ active: false }).where(eq(users.id, m.user.id));
    expect(await lireInvitation(m.token)).toEqual({ state: "inconnue" });
    expect(await accept(m.token)).toEqual({ status: "lien", reason: "inconnue" });
    expect((await f.handle.db.select().from(invitations).where(eq(invitations.id, m.inv.id)))[0]!.usedAt).toBeNull();
  });
});
