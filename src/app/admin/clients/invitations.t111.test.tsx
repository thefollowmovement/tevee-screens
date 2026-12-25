// T111 — fiche du client : « Nouveau mot de passe initial » rafraîchit la
// fiche ; « Renvoyer l'invitation » sur une invitation annulée par un mot de
// passe initial donne un message dédié (FR + EN) ; essai d'envoi raté dont le
// nouvel essai a plus de 15 minutes de retard : alerte, sans « nouvel essai
// prévu ». Isolation entre clients.
import { eq, sql } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthFixture, visible, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { auditLog, clients, invitations, serviceState, users } from "@/server/db/schema";
import type { InviteFormState, ResendFormState, UserFormState } from "../gestion-actions";

const state = vi.hoisted(() => ({ headers: new Headers(), handle: undefined as unknown, revalidated: [] as string[] }));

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
  revalidatePath: (path: string) => void state.revalidated.push(path),
  refresh: () => undefined,
}));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

const CLOSED_FR =
  "Cette invitation a été annulée par un mot de passe initial\u00a0: il n'y a plus d'invitation à renvoyer. La personne se connecte avec ce mot de passe.";
const CLOSED_EN =
  "This invitation was cancelled by an initial password: there is no invitation left to send again. This person signs in with that password.";

let f: AuthFixture;
let ip = 0;
let n = 0;

beforeAll(async () => {
  f = await createAuthFixture();
  state.handle = f.handle;
});
afterAll(async () => {
  await f.close();
});
beforeEach(async () => {
  const { db } = f.handle;
  state.headers = new Headers();
  state.revalidated = [];
  await db.delete(invitations);
  await db.delete(serviceState);
  await db.delete(auditLog);
  await db.update(clients).set({ active: true });
  await db.update(users).set({ active: true, locale: "fr" });
  await db.insert(serviceState).values({ id: 1, emailEnabled: true });
});

async function as(who: "admin" | "a" | "admin dans l'espace de A") {
  state.headers = await f.login(who === "a" ? "a" : "admin", `198.51.100.${(ip += 1) % 250}`);
  if (who !== "admin dans l'espace de A") return;
  const { getAuthService } = await import("@/server/auth/next");
  await getAuthService().openClientSpace((await getAuthService().getSession(state.headers))!, f.ids.A);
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
  for (const [k, v] of Object.entries(values)) data.append(k, v);
  return data;
};
const actions = () => import("../gestion-actions");
const resend = async (clientId: string, userId: string) => {
  const { renvoyerInvitation } = await actions();
  return act<ResendFormState>(() => renvoyerInvitation({ status: "idle" }, form({ clientId, userId })));
};
const resetPassword = async (clientId: string, userId: string) => {
  const { renouvelerMotDePasse } = await actions();
  return act<UserFormState>(() => renouvelerMotDePasse({ status: "idle" }, form({ clientId, userId })));
};
async function page(id: string): Promise<string> {
  const { default: Page } = await import("./[id]/page");
  return renderToStaticMarkup(
    (await Page({ params: Promise.resolve({ id }), searchParams: Promise.resolve({}) } as never)) as ReactElement,
  );
}
const text = async (id: string) => visible((await page(id)).replace(/&#x27;/g, "'").replace(/&quot;/g, '"'));
const english = () => f.handle.db.update(users).set({ locale: "en" }).where(eq(users.id, f.ids.admin));
const rowsOf = (userId: string) => f.handle.db.select().from(invitations).where(eq(invitations.userId, userId));

async function invited(clientId: string) {
  await as("admin");
  const address = `t111-page-${(n += 1)}@comptoir.example.com`;
  const { inviterUtilisateur } = await actions();
  const result = await act<InviteFormState>(() => inviterUtilisateur({ status: "idle" }, form({ clientId, nom: `Invitée T111 ${n}`, email: address })));
  if (typeof result === "string" || result.status !== "invited") throw new Error(`refusé : ${JSON.stringify(result)}`);
  const [user] = await f.handle.db.select().from(users).where(eq(users.email, address));
  return user!;
}

describe("T111 — « Nouveau mot de passe initial » sur un invité", () => {
  it("la fiche du client (et elle seule) est rafraîchie ; elle montre « annulée » sans « Renvoyer »", async () => {
    const user = await invited(f.ids.A);
    state.revalidated = [];
    expect(await resetPassword(f.ids.A, user.id)).toMatchObject({ status: "created" });
    expect(state.revalidated).toEqual([`/admin/clients/${f.ids.A}`]);
    const shown = await text(f.ids.A);
    expect(shown).toContain("Invitation annulée par un mot de passe initial");
    expect(shown).not.toContain("Renvoyer l'invitation");
  });

  it("refusé (compte d'un autre client, ou pas admin hors espace) : rien n'est rafraîchi", async () => {
    const userA = await invited(f.ids.A);
    state.revalidated = [];
    expect(await resetPassword(f.ids.B, userA.id)).toMatchObject({ status: "error" });
    for (const who of ["a", "admin dans l'espace de A"] as const) {
      await as(who);
      const out = await resetPassword(f.ids.A, userA.id);
      expect(typeof out === "string" || out.status !== "created").toBe(true);
    }
    expect(state.revalidated).toEqual([]);
  });
});

describe("T111 — renvoi d'une invitation annulée par un mot de passe initial (fiche affichée avant le rafraîchissement)", () => {
  it("français : message dédié, pas « déjà acceptée », rien n'est écrit ni rafraîchi", async () => {
    const user = await invited(f.ids.A);
    await resetPassword(f.ids.A, user.id);
    const before = await rowsOf(user.id);
    const audit = (await f.handle.db.select().from(auditLog)).length;
    state.revalidated = [];
    expect(await resend(f.ids.A, user.id)).toEqual({ status: "error", message: CLOSED_FR });
    expect(await rowsOf(user.id)).toEqual(before);
    expect(await f.handle.db.select().from(auditLog)).toHaveLength(audit);
    expect(state.revalidated).toEqual([]);
  });

  it("anglais : message dédié en anglais", async () => {
    const user = await invited(f.ids.A);
    await resetPassword(f.ids.A, user.id);
    await english();
    expect(await resend(f.ids.A, user.id)).toEqual({ status: "error", message: CLOSED_EN });
  });

  it("invitation réellement acceptée : « déjà acceptée » inchangé", async () => {
    const user = await invited(f.ids.A);
    await f.handle.db.update(invitations).set({ usedAt: new Date() }).where(eq(invitations.userId, user.id));
    await resetPassword(f.ids.A, user.id);
    expect(await resend(f.ids.A, user.id)).toEqual({
      status: "error",
      message: "Cette invitation a déjà été acceptée\u00a0: le compte a son mot de passe.",
    });
  });

  it("isolation : invité de B annulé, renvoi depuis la fiche de A → introuvable (pas le message dédié), et 404 pour le client A ou l'admin dans l'espace de A", async () => {
    const userB = await invited(f.ids.B);
    await resetPassword(f.ids.B, userB.id);
    const out = await resend(f.ids.A, userB.id);
    expect(out).toMatchObject({ status: "error" });
    expect(JSON.stringify(out)).not.toContain("annulée");
    for (const who of ["a", "admin dans l'espace de A"] as const) {
      await as(who);
      expect(await resend(f.ids.B, userB.id)).toBe("404");
    }
  });
});

describe("T111 — essai raté et nouvel essai en retard (fiche du client)", () => {
  async function retrying(userId: string, lateMinutes: number) {
    await f.handle.db
      .update(invitations)
      .set({
        emailAttempts: 1,
        emailLastError: "Error: 421 occupé",
        createdAt: sql`now() - interval '3 hours'` as never,
        emailNextAttemptAt: sql`now() - ${sql.raw(`interval '${lateMinutes} minutes'`)}` as never,
      })
      .where(eq(invitations.userId, userId));
  }

  it("retard de plus de 15 min : « Dernier essai échoué : … » sans « nouvel essai prévu », et l'alerte de retard", async () => {
    const user = await invited(f.ids.A);
    await retrying(user.id, 20);
    const html = await page(f.ids.A);
    const shown = await text(f.ids.A);
    expect(shown).toContain("Dernier essai échoué\u00a0: Error: 421 occupé.");
    expect(shown).not.toContain("nouvel essai prévu");
    expect(shown).toContain(
      "Le nouvel essai d'envoi a plus de 15\u00a0minutes de retard\u00a0: vérifiez que le programme de fond tourne (voir le guide d'installation).",
    );
    expect(shown).not.toContain("En attente depuis plus de");
    expect(html).toContain('data-testid="invitation-en-attente-longue"');
  });

  it("retard de moins de 15 min : « … ; nouvel essai prévu. », sans alerte", async () => {
    const user = await invited(f.ids.A);
    await retrying(user.id, 5);
    const html = await page(f.ids.A);
    expect(await text(f.ids.A)).toContain("Dernier essai échoué\u00a0: Error: 421 occupé\u00a0; nouvel essai prévu.");
    expect(html).not.toContain('data-testid="invitation-en-attente-longue"');
  });

  it("en anglais : « Last attempt failed: … . » et l'alerte de retard, sans « another attempt is scheduled »", async () => {
    const user = await invited(f.ids.A);
    await retrying(user.id, 20);
    await english();
    const shown = await text(f.ids.A);
    expect(shown).toContain("Last attempt failed: Error: 421 occupé.");
    expect(shown).not.toContain("another attempt is scheduled");
    expect(shown).toContain(
      "The new sending attempt is more than 15 minutes late: check that the background program is running (see the installation guide).",
    );
    expect(shown).not.toContain("Dernier essai");
  });

  it("isolation : le retard d'un invité de A n'apparaît pas sur la fiche de B", async () => {
    const userA = await invited(f.ids.A);
    await invited(f.ids.B);
    await retrying(userA.id, 20);
    const shownB = await text(f.ids.B);
    expect(shownB).not.toContain("421 occupé");
    expect(shownB).not.toContain("de retard");
  });
});
