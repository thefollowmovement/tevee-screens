// T159 — tests manquants de la page du lien (reprises T107b2) :
// - accepter une invitation avec le cookie d'un admin entré dans l'espace d'un
//   client : la session ouverte est celle de l'invitée (sans espace client
//   repris), le compte de l'admin n'est pas changé ; sa session sur CET
//   appareil est fermée (règle « une session par appareil » du `signIn`
//   existant, espace refermé et noté dans l'audit), ses autres sessions ne
//   bougent pas ;
// - juste après `accepterInvitation`, la ligne de session de l'invitée existe
//   en base (utilisateur = invitée).
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthFixture, EMAILS, PASSWORDS, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { hashInvitationToken } from "@/server/auth/invitation-token";
import { readPasswordHash } from "@/server/auth/password-storage";
import { auditLog, clients, invitations, serviceState, sessions, users } from "@/server/db/schema";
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

const PASSWORD = "Choisi-par-la-gerante-42";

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
  state.headers = new Headers({ "x-forwarded-for": `198.51.102.${(ip += 1) % 250}` });
  await f.handle.db.delete(invitations);
  await f.handle.db.delete(sessions);
  await f.handle.db.delete(serviceState);
  await f.handle.db.insert(serviceState).values({ id: 1, emailEnabled: true });
  await f.handle.db.update(clients).set({ active: true });
});
afterEach(() => vi.restoreAllMocks());

async function accept(token: string): Promise<InvitationFormState | string> {
  const { accepterInvitation } = await import("./actions");
  const data = new FormData();
  for (const [k, v] of Object.entries({ jeton: token, motDePasse: PASSWORD, confirmation: PASSWORD, langue: "fr" })) data.set(k, v);
  try {
    return await accepterInvitation({ status: "idle" }, data);
  } catch (error) {
    if (error instanceof Redirected) return error.url;
    throw error;
  }
}

/** Invitation chez A, jeton connu (posé directement : le moteur est testé par T107a). */
async function invited() {
  const token = `${"S".repeat(30)}${String((n += 1)).padStart(13, "0")}`;
  const [user] = await f.handle.db
    .insert(users)
    .values({ email: `t159-invitee-${n}@comptoir.example.com`, name: `Invitée ${n}`, role: "client", clientId: f.ids.A })
    .returning();
  await f.handle.db.insert(invitations).values({
    userId: user!.id,
    clientId: f.ids.A,
    emailStatus: "sent",
    tokenHash: hashInvitationToken(token),
    expiresAt: sql`now() + interval '72 hours'` as never,
  });
  return { token, user: user! };
}

describe("T159 — juste après l'acceptation, la session de l'invitée existe en base", () => {
  it("navigateur sans session : une seule ligne de session, utilisateur = invitée, valable, sans espace client", async () => {
    const a = await invited();
    expect(await f.handle.db.select().from(sessions)).toEqual([]);
    expect(await accept(a.token)).toBe("/ecrans");
    const all = await f.handle.db.select().from(sessions);
    expect(all).toHaveLength(1);
    expect(all[0]!.userId).toBe(a.user.id);
    expect(all[0]!.actingAsClientId).toBeNull();
    expect(all[0]!.expiresAt.getTime()).toBeGreaterThan(Date.now());
  });
});

describe("T159 — accepter avec le cookie d'un admin entré dans l'espace d'un client", () => {
  it.each([
    ["espace du client de l'invitée (A)", "A"],
    ["espace d'un autre client (B)", "B"],
  ] as const)("%s : session de l'invitée ouverte, rien de l'admin ne passe à l'invitée, compte admin inchangé", async (_label, space) => {
    // Admin connecté sur un autre appareil (hors espace) : cette session ne doit pas bouger.
    const elsewhere = await f.login("admin", "203.0.113.71");
    const elsewhereSession = (await f.service.getSession(elsewhere))!;
    // Admin connecté sur CE navigateur, entré dans l'espace d'un client.
    const here = await f.login("admin", "203.0.113.72");
    const hereSession = (await f.service.getSession(here))!;
    await f.service.openClientSpace(hereSession, f.ids[space]);
    expect((await f.service.getSession(here))?.actingAs).toBe(true);
    const [adminBefore] = await f.handle.db.select().from(users).where(eq(users.id, f.ids.admin));
    const adminHashBefore = await readPasswordHash(f.handle.db, f.ids.admin);
    const [elsewhereBefore] = await f.handle.db.select().from(sessions).where(eq(sessions.id, elsewhereSession.sessionId));

    const a = await invited();
    state.headers = new Headers(here);
    state.headers.set("x-forwarded-for", "203.0.113.72");
    // Accueil du commerçant (pas /admin) : c'est la session de l'invitée qui s'ouvre.
    expect(await accept(a.token)).toBe("/ecrans");

    // La session de l'invitée existe, sans aucun espace client repris de l'admin.
    const mine = await f.handle.db.select().from(sessions).where(eq(sessions.userId, a.user.id));
    expect(mine).toHaveLength(1);
    expect(mine[0]!.actingAsClientId).toBeNull();
    const [invitee] = await f.handle.db.select().from(users).where(eq(users.id, a.user.id));
    expect(invitee).toMatchObject({ role: "client", clientId: f.ids.A });

    // Compte de l'admin inchangé (rôle, client, état, langue, mot de passe).
    const [adminAfter] = await f.handle.db.select().from(users).where(eq(users.id, f.ids.admin));
    expect(adminAfter).toEqual(adminBefore);
    expect(await readPasswordHash(f.handle.db, f.ids.admin)).toBe(adminHashBefore);
    const signIn = await f.service.signIn({ email: EMAILS.admin, password: PASSWORDS.admin, ip: "203.0.113.73" });
    expect(signIn).toMatchObject({ ok: true, home: "/admin" });

    // Une session par appareil : celle de l'admin sur CE navigateur est fermée
    // (espace refermé, noté dans l'audit) ; celle de l'autre appareil n'a pas bougé.
    expect(await f.handle.db.select().from(sessions).where(eq(sessions.id, hereSession.sessionId))).toEqual([]);
    expect(await f.service.getSession(here)).toBeNull();
    const [elsewhereAfter] = await f.handle.db.select().from(sessions).where(eq(sessions.id, elsewhereSession.sessionId));
    expect(elsewhereAfter).toEqual(elsewhereBefore);
    const closes = (await f.handle.db.select().from(auditLog)).filter((l) => l.action === "space.close");
    expect(closes.at(-1)).toMatchObject({ actorUserId: f.ids.admin, targetId: f.ids[space], details: { reason: "nouvelle connexion" } });
  });
});
