// T159 (QA) — accepter une invitation sur un navigateur où quelqu'un est déjà
// connecté, cas limites :
// - commerçant d'un AUTRE client (B) connecté sur ce navigateur : la session
//   ouverte est celle de l'invitée de A (rien de B ne passe), la session de B
//   sur cet appareil est fermée, ses autres sessions et son compte ne bougent pas ;
// - admin entré dans l'espace d'un client, lien expiré ou déjà utilisé : refus,
//   AUCUNE session ouverte ni fermée (l'admin reste dans l'espace) ;
// - admin entré dans un espace, mot de passe refusé (trop court, différent) :
//   rien ne change non plus ;
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { hashInvitationToken } from "@/server/auth/invitation-token";
import { readPasswordHash } from "@/server/auth/password-storage";
import { clients, invitations, serviceState, sessions, users } from "@/server/db/schema";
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

const PASSWORD = "Choisi-par-la-gerante-QA-42";

let f: AuthFixture;
let n = 0;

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
});
afterEach(() => vi.restoreAllMocks());

async function accept(token: string, password = PASSWORD, confirm = password): Promise<InvitationFormState | string> {
  const { accepterInvitation } = await import("./actions");
  const data = new FormData();
  for (const [k, v] of Object.entries({ jeton: token, motDePasse: password, confirmation: confirm, langue: "fr" })) data.set(k, v);
  try {
    return await accepterInvitation({ status: "idle" }, data);
  } catch (error) {
    if (error instanceof Redirected) return error.url;
    throw error;
  }
}

async function invited(expiresIn = "72 hours", usedAt: Date | null = null) {
  const token = `${"T".repeat(30)}${String((n += 1)).padStart(13, "0")}`;
  const [user] = await f.handle.db
    .insert(users)
    .values({ email: `t159qa-invitee-${n}@example.com`, name: `Invitée ${n}`, role: "client", clientId: f.ids.A })
    .returning();
  await f.handle.db.insert(invitations).values({
    userId: user!.id,
    clientId: f.ids.A,
    emailStatus: "sent",
    tokenHash: hashInvitationToken(token),
    expiresAt: sql`now() + ${sql.raw(`interval '${expiresIn}'`)}` as never,
    usedAt,
  });
  return { token, user: user! };
}

describe("T159 QA — commerçant d'un autre client connecté sur ce navigateur", () => {
  it("B connecté ici et ailleurs, accepte l'invitation de A : session de l'invitée (client A), session de B ici fermée, l'autre intacte", async () => {
    const elsewhere = await f.login("b", "203.0.113.81");
    const elsewhereSession = (await f.service.getSession(elsewhere))!;
    const here = await f.login("b", "203.0.113.82");
    const hereSession = (await f.service.getSession(here))!;
    const [bBefore] = await f.handle.db.select().from(users).where(eq(users.id, f.ids.userB));
    const a = await invited();
    state.headers = new Headers(here);
    state.headers.set("x-forwarded-for", "203.0.113.82");

    expect(await accept(a.token)).toBe("/ecrans");

    const mine = await f.handle.db.select().from(sessions).where(eq(sessions.userId, a.user.id));
    expect(mine).toHaveLength(1);
    expect(mine[0]!.actingAsClientId).toBeNull();
    expect(await f.handle.db.select().from(sessions).where(eq(sessions.id, hereSession.sessionId))).toEqual([]);
    expect(await f.service.getSession(here)).toBeNull();
    expect(await f.service.getSession(elsewhere)).toMatchObject({ sessionId: elsewhereSession.sessionId });
    const [bAfter] = await f.handle.db.select().from(users).where(eq(users.id, f.ids.userB));
    expect(bAfter).toEqual(bBefore);

    // La session ouverte est celle de l'invitée : client A, jamais B ; B n'a plus aucune session ici.
    const [invitee] = await f.handle.db.select().from(users).where(eq(users.id, a.user.id));
    expect(invitee).toMatchObject({ role: "client", clientId: f.ids.A, active: true });
    const bSessions = await f.handle.db.select().from(sessions).where(eq(sessions.userId, f.ids.userB));
    expect(bSessions.map((s) => s.id)).toEqual([elsewhereSession.sessionId]);
  });
});

describe("T159 QA — admin dans l'espace d'un client, acceptation refusée : rien ne bouge", () => {
  it.each([
    ["lien expiré", () => invited("-1 minute")],
    ["lien déjà utilisé", () => invited("72 hours", new Date(Date.now() - 60_000))],
  ] as const)("%s : refus du lien, l'admin reste connecté dans l'espace, aucune session créée", async (_label, make) => {
    const here = await f.login("admin", "203.0.113.91");
    const hereSession = (await f.service.getSession(here))!;
    await f.service.openClientSpace(hereSession, f.ids.B);
    const a = await make();
    const sessionsBefore = await f.handle.db.select().from(sessions);
    state.headers = new Headers(here);
    state.headers.set("x-forwarded-for", "203.0.113.91");

    const result = await accept(a.token);
    expect(result).toMatchObject({ status: "lien" });
    expect(await f.handle.db.select().from(sessions)).toEqual(sessionsBefore);
    expect(await f.service.getSession(here)).toMatchObject({ actingAs: true });
    expect(await readPasswordHash(f.handle.db, a.user.id)).toBeNull();
  });

  it.each([
    ["mot de passe trop court", "court", "court"],
    ["confirmation différente", PASSWORD, `${PASSWORD}-x`],
  ])("%s : refus du mot de passe, l'admin reste dans l'espace, le lien reste valable", async (_label, password, confirm) => {
    const here = await f.login("admin", "203.0.113.92");
    const hereSession = (await f.service.getSession(here))!;
    await f.service.openClientSpace(hereSession, f.ids.A);
    const a = await invited();
    const sessionsBefore = await f.handle.db.select().from(sessions);
    state.headers = new Headers(here);
    state.headers.set("x-forwarded-for", "203.0.113.92");

    expect(await accept(a.token, password, confirm)).toMatchObject({ status: "password" });
    expect(await f.handle.db.select().from(sessions)).toEqual(sessionsBefore);
    expect(await f.service.getSession(here)).toMatchObject({ actingAs: true });
    const [row] = await f.handle.db.select().from(invitations).where(eq(invitations.userId, a.user.id));
    expect(row!.usedAt).toBeNull();
    // Et le bon mot de passe passe ensuite.
    expect(await accept(a.token)).toBe("/ecrans");
  });
});
