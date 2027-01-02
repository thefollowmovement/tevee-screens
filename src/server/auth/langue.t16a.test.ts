// T16a : langue enregistrée PAR UTILISATEUR (garde, session, connexion).
// - défaut « fr », seules valeurs « fr » / « en » (la base refuse le reste) ;
// - `users.setOwnLocale` ne change que la ligne de la personne connectée ;
// - un admin dans l'espace d'un client garde SA langue ;
// - les messages de connexion sont rendus par code dans la langue demandée.
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sessions, users } from "@/server/db/schema";
import { createAuthFixture, EMAILS, PASSWORDS, type AuthFixture } from "./auth-test-helpers";
import { AccessDeniedError, NotFoundError, ValidationError } from "./errors";
import { createDataAccess, type DataAccess } from "./index";
import { LOGIN_ERROR, RATE_LIMIT_FULL_ERROR } from "./session";

let f: AuthFixture;
let data: DataAccess;
beforeAll(async () => {
  f = await createAuthFixture();
  data = createDataAccess(f.handle.db);
});
afterAll(async () => {
  await f.close();
});
beforeEach(async () => {
  await f.handle.db.update(users).set({ locale: "fr" });
  await f.handle.db.delete(sessions);
});

async function localeOf(id: string): Promise<string> {
  const [row] = await f.handle.db.select({ locale: users.locale }).from(users).where(eq(users.id, id));
  return row!.locale;
}
async function allLocales(): Promise<Record<string, string>> {
  const rows = await f.handle.db.select({ id: users.id, locale: users.locale }).from(users);
  return Object.fromEntries(rows.map((r) => [r.id, r.locale]));
}
const ctxA = () => ({ userId: f.ids.userA, role: "client" as const, clientId: f.ids.A });
const ctxB = () => ({ userId: f.ids.userB, role: "client" as const, clientId: f.ids.B });
const ctxAdmin = () => ({ userId: f.ids.admin, role: "admin" as const, clientId: null });

describe("colonne users.locale", () => {
  it("nouveau compte sans langue : « fr »", async () => {
    const [row] = await f.handle.db
      .insert(users)
      .values({ email: "nouveau@example.com", name: "Nouveau", role: "client", clientId: f.ids.A })
      .returning();
    expect(row!.locale).toBe("fr");
    await f.handle.db.delete(users).where(eq(users.id, row!.id));
  });

  it("la base refuse toute autre valeur que fr / en", async () => {
    for (const bad of ["de", "EN", "", "en-US"]) {
      await expect(f.handle.db.update(users).set({ locale: bad }).where(eq(users.id, f.ids.userA))).rejects.toThrow();
    }
    expect(await localeOf(f.ids.userA)).toBe("fr");
  });
});

describe("users.setOwnLocale (garde)", () => {
  it("le commerçant A passe en anglais : seule SA ligne change", async () => {
    expect(await data.users.setOwnLocale(ctxA(), "en")).toBe("en");
    expect(await allLocales()).toEqual({ [f.ids.admin]: "fr", [f.ids.userA]: "en", [f.ids.userB]: "fr" });
    await data.users.setOwnLocale(ctxA(), "fr");
    expect(await localeOf(f.ids.userA)).toBe("fr");
  });

  it("valeur inconnue → refusée, rien ne change", async () => {
    for (const bad of ["de", "EN", "", null, undefined, 1, ["en"]]) {
      await expect(data.users.setOwnLocale(ctxA(), bad)).rejects.toBeInstanceOf(ValidationError);
    }
    expect(Object.values(await allLocales())).toEqual(["fr", "fr", "fr"]);
  });

  it("isolation entre clients : un contexte forgé (utilisateur de B, client A) ne change rien", async () => {
    await expect(
      data.users.setOwnLocale({ userId: f.ids.userB, role: "client", clientId: f.ids.A }, "en"),
    ).rejects.toBeInstanceOf(NotFoundError);
    // Identifiant de l'admin avec un rôle client : refusé aussi.
    await expect(
      data.users.setOwnLocale({ userId: f.ids.admin, role: "client", clientId: f.ids.A }, "en"),
    ).rejects.toBeInstanceOf(NotFoundError);
    // Client B qui se fait passer pour un admin (même identifiant) : refusé.
    await expect(
      data.users.setOwnLocale({ userId: f.ids.userB, role: "admin", clientId: null }, "en"),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(Object.values(await allLocales())).toEqual(["fr", "fr", "fr"]);
  });

  it("contexte incohérent ou absent → refus d'accès, rien ne change", async () => {
    const bad = [
      { userId: "", role: "client", clientId: f.ids.A },
      { userId: f.ids.userA, role: "client", clientId: null },
      { userId: f.ids.userA, role: "client", clientId: f.ids.A, actingAsClientId: f.ids.B },
      { userId: f.ids.admin, role: "admin", clientId: f.ids.A },
      { userId: f.ids.admin, role: "inconnu", clientId: null },
    ];
    for (const ctx of bad) {
      await expect(data.users.setOwnLocale(ctx as never, "en")).rejects.toBeInstanceOf(AccessDeniedError);
    }
    await expect(data.users.setOwnLocale(null as never, "en")).rejects.toBeInstanceOf(AccessDeniedError);
    expect(Object.values(await allLocales())).toEqual(["fr", "fr", "fr"]);
  });

  it("admin dans l'espace du client A : change SA langue, jamais celle des comptes de A", async () => {
    await data.users.setOwnLocale({ ...ctxAdmin(), actingAsClientId: f.ids.A }, "en");
    expect(await allLocales()).toEqual({ [f.ids.admin]: "en", [f.ids.userA]: "fr", [f.ids.userB]: "fr" });
  });

  it("B en anglais n'affecte pas A, et inversement", async () => {
    await data.users.setOwnLocale(ctxB(), "en");
    await data.users.setOwnLocale(ctxA(), "fr");
    expect(await localeOf(f.ids.userB)).toBe("en");
    expect(await localeOf(f.ids.userA)).toBe("fr");
  });

  it("la mise à jour générale des utilisateurs (équipe Tevee) ne peut pas changer la langue de quelqu'un", async () => {
    await expect(
      data.users.update(ctxAdmin(), f.ids.userA, { locale: "en" } as never),
    ).rejects.toThrow();
    expect(await localeOf(f.ids.userA)).toBe("fr");
  });
});

describe("session : langue relue à chaque requête", () => {
  it("getSession donne la langue enregistrée ; un changement s'applique à la requête suivante", async () => {
    const headers = await f.login("a");
    expect((await f.service.getSession(headers))!.user.locale).toBe("fr");
    await data.users.setOwnLocale(ctxA(), "en");
    expect((await f.service.getSession(headers))!.user.locale).toBe("en");
  });

  it("admin dans l'espace d'un client : sa langue à lui, pas celle du client", async () => {
    await data.users.setOwnLocale(ctxA(), "en");
    const headers = await f.login("admin");
    const session = (await f.service.getSession(headers))!;
    await f.service.openClientSpace(session, f.ids.A);
    const inSpace = (await f.service.getSession(headers))!;
    expect(inSpace.actingAs).toBe(true);
    expect(inSpace.user.locale).toBe("fr");
    await data.users.setOwnLocale(ctxAdmin(), "en");
    await data.users.setOwnLocale(ctxA(), "fr");
    expect((await f.service.getSession(headers))!.user.locale).toBe("en");
  });

  it("la connexion ne modifie jamais la langue enregistrée", async () => {
    await data.users.setOwnLocale(ctxB(), "en");
    const result = await f.service.signIn({ email: EMAILS.b, password: PASSWORDS.b, ip: "198.51.100.7", locale: "fr" });
    expect(result.ok).toBe(true);
    expect(await allLocales()).toEqual({ [f.ids.admin]: "fr", [f.ids.userA]: "fr", [f.ids.userB]: "en" });
  });
});

describe("signIn : messages rendus par code dans la langue demandée", () => {
  it("français par défaut (constantes inchangées)", async () => {
    const result = await f.service.signIn({ email: EMAILS.a, password: "mauvais", ip: "198.51.100.20" });
    expect(result).toEqual({ ok: false, reason: "invalid", message: LOGIN_ERROR });
    expect(LOGIN_ERROR).toBe("E-mail ou mot de passe incorrect.");
    expect(RATE_LIMIT_FULL_ERROR).toBe("Trop de tentatives, réessayez plus tard.");
  });

  it("anglais : mauvais mot de passe, puis trop de tentatives", async () => {
    const email = "limite-en@example.com";
    for (let i = 0; i < 5; i++) {
      expect(await f.service.signIn({ email, password: "x", ip: "198.51.100.21", locale: "en" })).toEqual({
        ok: false,
        reason: "invalid",
        message: "Incorrect email or password.",
      });
    }
    const blocked = await f.service.signIn({ email, password: "x", ip: "198.51.100.21", locale: "en" });
    expect(blocked).toMatchObject({ ok: false, reason: "rate_limited" });
    expect((blocked as { message: string }).message).toMatch(/^Too many attempts\. Try again in \d+ minutes?\.$/);
    // Même blocage, en français.
    const frBlocked = await f.service.signIn({ email, password: "x", ip: "198.51.100.21" });
    expect((frBlocked as { message: string }).message).toMatch(/^Trop de tentatives\. Réessayez dans \d+ minutes?\.$/);
  });

  it("langue inconnue passée par erreur → français", async () => {
    const result = await f.service.signIn({ email: EMAILS.a, password: "mauvais", ip: "198.51.100.22", locale: "de" as never });
    expect(result).toEqual({ ok: false, reason: "invalid", message: LOGIN_ERROR });
  });
});
