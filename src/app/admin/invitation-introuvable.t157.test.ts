// T157 : « Renvoyer l'invitation » d'un compte qui n'en a aucune (créé avec un
// mot de passe initial) : l'action de l'admin affiche « Aucune invitation pour
// ce compte : rechargez la page. », en français et en anglais, pour un
// commerçant (fiche du client) et pour un membre de l'équipe Tevee. Isolation :
// le compte d'un autre client, ou un commerçant visé comme membre de l'équipe,
// reste « introuvable » avec le message habituel ; un commerçant connecté ne
// peut pas lancer l'action.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { translateAdmin } from "@/i18n/admin";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { auditLog, invitations, serviceState, sessions, users } from "@/server/db/schema";
import type { TeamMemberFormState, TeamResendState } from "./equipe/actions";
import type { ResendFormState } from "./gestion-actions";

const state = vi.hoisted(() => ({ headers: new Headers(), handle: undefined as unknown }));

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
  revalidatePath: () => undefined,
  refresh: () => undefined,
}));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

const FR = "Aucune invitation pour ce compte\u00a0: rechargez la page.";
const EN = "There is no invitation for this account: reload the page.";

let f: AuthFixture;
let storageDir: string;
let ip = 0;
let n = 0;

beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-t157-"));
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
  await db.delete(sessions);
  await db.delete(invitations);
  await db.delete(auditLog);
  await db.delete(users).where(sql`${users.id} not in (${f.ids.admin}, ${f.ids.userA}, ${f.ids.userB})`);
  await db.update(users).set({ active: true, locale: "fr" });
  await db.delete(serviceState);
  await db.insert(serviceState).values({ id: 1, emailEnabled: true });
});

async function as(who: "admin" | "a") {
  state.headers = await f.login(who, `198.51.100.${((ip += 1) % 250) + 1}`);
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
const form = (values: Record<string, string>) => {
  const data = new FormData();
  for (const [k, v] of Object.entries(values)) data.set(k, v);
  return data;
};
const english = () => f.handle.db.update(users).set({ locale: "en" }).where(eq(users.id, f.ids.admin));
const resendClientUser = async (clientId: string, userId: string) => {
  const { renvoyerInvitation } = await import("./gestion-actions");
  return act<ResendFormState>(() => renvoyerInvitation({ status: "idle" }, form({ clientId, userId })));
};
const resendMember = async (userId: string) => {
  const { renvoyerInvitationMembre } = await import("./equipe/actions");
  return act<TeamResendState>(() => renvoyerInvitationMembre({ status: "idle" }, form({ userId })));
};
/** Membre de l'équipe créé avec un mot de passe initial : aucune invitation. */
async function memberWithPassword(): Promise<string> {
  const { creerMembre } = await import("./equipe/actions");
  const email = `membre-t157-${(n += 1)}@example.com`;
  const result = await act<TeamMemberFormState>(() => creerMembre({ status: "idle" }, form({ nom: `Membre ${n}`, email })));
  if (typeof result === "string" || result.status !== "created") throw new Error(`refusé : ${JSON.stringify(result)}`);
  const [row] = await f.handle.db.select({ id: users.id }).from(users).where(eq(users.email, email));
  return row!.id;
}

describe("T157 : renvoi d'une invitation pour un compte qui n'en a aucune", () => {
  it("commerçant (fiche du client) : message dédié, en français puis en anglais ; rien n'est écrit", async () => {
    await as("admin");
    expect(await resendClientUser(f.ids.A, f.ids.userA)).toEqual({ status: "error", message: FR });
    await english();
    await as("admin");
    expect(await resendClientUser(f.ids.A, f.ids.userA)).toEqual({ status: "error", message: EN });
    expect(await f.handle.db.select().from(invitations)).toEqual([]);
  });

  it("membre de l'équipe Tevee : message dédié, en français puis en anglais ; rien n'est écrit", async () => {
    await as("admin");
    const member = await memberWithPassword();
    expect(await resendMember(member)).toEqual({ status: "error", message: FR });
    await english();
    await as("admin");
    expect(await resendMember(member)).toEqual({ status: "error", message: EN });
    expect(await f.handle.db.select().from(invitations)).toEqual([]);
  });

  it("isolation : compte d'un autre client ou commerçant visé comme membre → message « introuvable » habituel ; commerçant connecté refusé", async () => {
    await as("admin");
    expect(await resendClientUser(f.ids.A, f.ids.userB)).toEqual({
      status: "error",
      message: translateAdmin("fr", "admin.action.userNotFound"),
    });
    expect(await resendMember(f.ids.userA)).toEqual({ status: "error", message: translateAdmin("fr", "admin.team.notFound") });
    await as("a");
    for (const result of [await resendClientUser(f.ids.A, f.ids.userA), await resendMember(f.ids.admin)]) {
      expect(typeof result).toBe("string");
      expect(JSON.stringify(result)).not.toContain(FR);
    }
    expect(await f.handle.db.select().from(invitations)).toEqual([]);
  });
});
