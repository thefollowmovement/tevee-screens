// QA T52 — cas limites du nouveau mot de passe initial : identifiants forgés,
// demandes répétées ou croisées, compte gérant, autres comptes intacts, panne
// sans fuite du mot de passe, limite de tentatives. Connexions better-auth
// réelles, sur une base PGlite jetable par test.
import { inspect } from "node:util";
import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { accounts, auditLog, clients, restaurants, sessions, userRestaurants, users } from "@/server/db/schema";
import { createDataAccess, type AccessContext } from "./index";
import { createAuthFixture, EMAILS, PASSWORDS, requestHeadersFrom, type AuthFixture } from "./auth-test-helpers";
import { AccessDeniedError, NotFoundError, ValidationError } from "./errors";
import { generateInitialPassword, hashPassword } from "./passwords";

let f: AuthFixture;
let admin: AccessContext;
let ip = 0;

beforeEach(async () => {
  f = await createAuthFixture();
  admin = { userId: f.ids.admin, role: "admin", clientId: null };
});
afterEach(async () => {
  vi.restoreAllMocks();
  await f.close();
});

const nextIp = () => `203.0.113.${(ip += 1) % 250}`;
const signIn = (email: string, password: string) => f.service.signIn({ email, password, ip: nextIp() });
const reset = (clientId: unknown, userId: unknown, ctx = admin) => f.service.resetClientUserPassword(ctx, { clientId, userId });
/** Appareil connecté : en-têtes d'une requête avec son cookie. */
async function device(email: string, password: string): Promise<Headers> {
  const result = await signIn(email, password);
  if (!result.ok) throw new Error(`connexion refusée : ${email}`);
  return requestHeadersFrom(result.headers);
}
async function state() {
  const { db } = f.handle;
  return {
    users: await db.select().from(users).orderBy(users.id),
    accounts: await db.select().from(accounts).orderBy(accounts.id),
    sessions: await db.select({ id: sessions.id, u: sessions.userId }).from(sessions).orderBy(sessions.id),
    audit: await db.select({ id: auditLog.id, action: auditLog.action }).from(auditLog).orderBy(auditLog.id),
  };
}

describe("QA T52 — identifiants forgés", () => {
  it("ni proche, ni vide, ni trop long, ni d'un autre type : introuvable, aucune ligne de la base ne bouge", async () => {
    await f.login("a");
    const before = await state();
    const { A, userA } = f.ids;
    const forged: unknown[] = [
      "",
      " ",
      "%",
      "_",
      "*",
      "' or '1'='1",
      ` ${userA}`,
      `${userA} `,
      `${userA}\n`,
      userA.slice(0, -1),
      "x".repeat(100_000),
      EMAILS.a,
      "\ud800",
      [userA],
      [userA, f.ids.userB],
      null,
      undefined,
      0,
      true,
    ];
    for (const userId of forged) {
      const error = await reset(A, userId).catch((e: unknown) => e);
      expect(error, inspect(userId).slice(0, 60)).toBeInstanceOf(NotFoundError);
    }
    for (const clientId of ["", " ", "%", `${A} `, "x".repeat(100_000), [A], null, undefined, f.ids.B, "Le Comptoir"]) {
      const error = await reset(clientId, userA).catch((e: unknown) => e);
      expect(error, inspect(clientId).slice(0, 60)).toBeInstanceOf(NotFoundError);
    }
    expect(await state()).toEqual(before);
  });

  it("compte de l'équipe Tevee désactivé, ou compte désactivé d'un autre client : « introuvable », sans dire qu'il existe", async () => {
    const { db } = f.handle;
    const [old] = await db
      .insert(users)
      .values({ email: "ancien@tevee.example.com", name: "Ancien", role: "admin", active: false })
      .returning();
    await db.update(users).set({ active: false }).where(eq(users.id, f.ids.userB));
    const before = await state();
    for (const userId of [old!.id, f.ids.userB]) {
      await expect(reset(f.ids.A, userId)).rejects.toBeInstanceOf(NotFoundError);
    }
    expect(await state()).toEqual(before);
  });

  it("un autre client, un gérant ou l'équipe Tevee dans un espace : refusé même pour son propre compte", async () => {
    const before = await state();
    const { A, B, userA, userB } = f.ids;
    const refused: AccessContext[] = [
      { userId: userB, role: "client", clientId: B },
      { userId: userA, role: "client", clientId: A, restaurantIds: [] },
      { userId: f.ids.admin, role: "admin", clientId: null, actingAsClientId: A },
    ];
    for (const ctx of refused) {
      for (const [c, u] of [[A, userA], [B, userB], ["", ""], [A, f.ids.admin]]) {
        await expect(reset(c, u, ctx)).rejects.toBeInstanceOf(AccessDeniedError);
      }
    }
    expect(await state()).toEqual(before);
  });
});

describe("QA T52 — qui est touché, qui ne l'est pas", () => {
  it("seuls le mot de passe, les sessions et le journal de CET utilisateur changent ; les autres comptes sont identiques", async () => {
    const colleague = await f.service.createClientUser(admin, { clientId: f.ids.A, email: "lea@example.com", name: "Léa" });
    const phone = await f.login("a");
    const computer = await device(EMAILS.a, PASSWORDS.a);
    const others = [
      [await device("lea@example.com", colleague.initialPassword), colleague.user.id],
      [await f.login("b"), f.ids.userB],
      [await f.login("admin"), f.ids.admin],
    ] as const;
    const before = await state();

    const { initialPassword } = await reset(f.ids.A, f.ids.userA);

    const after = await state();
    expect(after.users).toEqual(before.users);
    const without = (s: typeof before) => ({
      accounts: s.accounts.filter((a) => a.userId !== f.ids.userA),
      sessions: s.sessions.filter((x) => x.u !== f.ids.userA),
    });
    expect(without(after)).toEqual(without(before));
    expect(before.sessions.filter((s) => s.u === f.ids.userA)).toHaveLength(2);
    expect(after.sessions.filter((s) => s.u === f.ids.userA)).toHaveLength(0);
    expect(after.audit).toHaveLength(before.audit.length + 1);
    for (const headers of [phone, computer]) expect(await f.service.getSession(headers)).toBeNull();
    for (const [headers, id] of others) expect((await f.service.getSession(headers))?.user.id).toBe(id);
    expect(await signIn("lea@example.com", colleague.initialPassword)).toMatchObject({ ok: true });
    expect(await signIn("lea@example.com", initialPassword)).toMatchObject({ ok: false });
  });

  it("compte gérant : reconnecté avec le nouveau mot de passe, il a exactement les mêmes restaurants", async () => {
    const { db } = f.handle;
    const [second] = await db.insert(restaurants).values({ clientId: f.ids.A, name: "Annexe" }).returning();
    const manager = await f.service.createClientUser(admin, {
      clientId: f.ids.A,
      email: "gerante@example.com",
      name: "Gérante",
      restaurantIds: [second!.id],
    });
    const before = await db.select().from(userRestaurants);
    const { initialPassword } = await reset(f.ids.A, manager.user.id);
    expect(await db.select().from(userRestaurants)).toEqual(before);
    const session = await f.service.getSession(await device("gerante@example.com", initialPassword));
    expect(session?.ctx).toEqual({ userId: manager.user.id, role: "client", clientId: f.ids.A, restaurantIds: [second!.id] });
    const visible = await createDataAccess(db).restaurants.list(session!.ctx, {});
    expect(visible.map((r) => r.name)).toEqual(["Annexe"]);
    // Elle ne peut pas non plus utiliser la fonction sur elle-même.
    await expect(reset(f.ids.A, manager.user.id, session!.ctx)).rejects.toBeInstanceOf(AccessDeniedError);
  });

  it("compte sans moyen de connexion (créé à la main) : le mot de passe donné marche", async () => {
    await f.handle.db.delete(accounts).where(eq(accounts.userId, f.ids.userA));
    const { initialPassword } = await reset(f.ids.A, f.ids.userA);
    expect(await signIn(EMAILS.a, initialPassword)).toMatchObject({ ok: true });
    expect(await f.handle.db.select().from(accounts).where(eq(accounts.userId, f.ids.userA))).toHaveLength(1);
  });
});

describe("QA T52 — demandes répétées ou croisées", () => {
  it("l'une après l'autre : seul le dernier mot de passe marche, l'appareil connecté avec le premier est déconnecté", async () => {
    const first = await reset(f.ids.A, f.ids.userA);
    const phone = await device(EMAILS.a, first.initialPassword);
    expect(await f.service.getSession(phone)).not.toBeNull();
    const second = await reset(f.ids.A, f.ids.userA);
    expect(await f.service.getSession(phone)).toBeNull();
    for (const [password, ok] of [
      [PASSWORDS.a, false],
      [first.initialPassword, false],
      [second.initialPassword, true],
    ] as const) {
      expect((await signIn(EMAILS.a, password)).ok).toBe(ok);
    }
    expect(await f.handle.db.select().from(accounts).where(eq(accounts.userId, f.ids.userA))).toHaveLength(1);
  });

  it("cinq en même temps : un seul mot de passe marche, c'est le dernier rendu, un seul moyen de connexion", async () => {
    const order: string[] = [];
    const answers = await Promise.all(
      Array.from({ length: 5 }, async () => {
        const r = await reset(f.ids.A, f.ids.userA);
        order.push(r.initialPassword);
        return r.initialPassword;
      }),
    );
    expect(new Set(answers).size).toBe(5);
    const working = [];
    for (const password of answers) if ((await signIn(EMAILS.a, password)).ok) working.push(password);
    expect(working).toEqual([order.at(-1)]);
    expect(await f.handle.db.select().from(accounts).where(eq(accounts.userId, f.ids.userA))).toHaveLength(1);
  });

  it("deux utilisateurs en même temps : chacun reçoit le sien", async () => {
    const [a, b] = await Promise.all([reset(f.ids.A, f.ids.userA), reset(f.ids.B, f.ids.userB)]);
    expect(await signIn(EMAILS.a, a.initialPassword)).toMatchObject({ ok: true, userId: f.ids.userA });
    expect(await signIn(EMAILS.b, b.initialPassword)).toMatchObject({ ok: true, userId: f.ids.userB });
    expect(await signIn(EMAILS.a, b.initialPassword)).toMatchObject({ ok: false });
    expect(await signIn(EMAILS.b, a.initialPassword)).toMatchObject({ ok: false });
  });

  it("désactivé en même temps : le compte finit désactivé, l'appareil est déconnecté, et aucun mot de passe n'ouvre rien", async () => {
    const phone = await f.login("a");
    const data = createDataAccess(f.handle.db);
    const [changed, off] = await Promise.allSettled([
      reset(f.ids.A, f.ids.userA),
      data.users.update(admin, f.ids.userA, { active: false }),
    ]);
    expect(off.status).toBe("fulfilled");
    const passwords: string[] = [PASSWORDS.a];
    if (changed.status === "fulfilled") passwords.push(changed.value.initialPassword);
    else expect(changed.reason).toBeInstanceOf(ValidationError);
    for (const password of passwords) expect(await signIn(EMAILS.a, password)).toMatchObject({ ok: false });
    // Refus : la session d'un compte désactivé est supprimée à la requête suivante (décision T06b).
    expect(await f.service.getSession(phone)).toBeNull();
    expect(await f.handle.db.select().from(sessions).where(eq(sessions.userId, f.ids.userA))).toEqual([]);
  });

  it("client ou utilisateur désactivé puis réactivé : refus, puis la demande suivante marche", async () => {
    const { db } = f.handle;
    for (const table of [users, clients] as const) {
      await db.update(table).set({ active: false });
      await expect(reset(f.ids.A, f.ids.userA)).rejects.toBeInstanceOf(ValidationError);
      await db.update(table).set({ active: true });
      const { initialPassword } = await reset(f.ids.A, f.ids.userA);
      expect(await signIn(EMAILS.a, initialPassword)).toMatchObject({ ok: true });
    }
  });
});

describe("QA T52 — le mot de passe en clair", () => {
  it("panne de la base pendant le changement : l'erreur ne contient pas le mot de passe, tout est comme avant", async () => {
    const { db } = f.handle;
    const phone = await f.login("a");
    const before = await state();
    // Mot de passe généré, relevé au moment où better-auth le hache.
    const ctx = await f.auth.$context;
    const seen: string[] = [];
    const realHash = ctx.password.hash;
    vi.spyOn(ctx.password, "hash").mockImplementation((password) => {
      seen.push(password);
      return realHash(password);
    });
    await db.execute(sql.raw(`create function t52_qa() returns trigger language plpgsql as $$ begin raise exception 'panne'; end $$`));
    await db.execute(sql.raw("create trigger t52_qa after update on accounts for each row execute function t52_qa()"));
    const error = await reset(f.ids.A, f.ids.userA).catch((e: unknown) => e);
    await db.execute(sql.raw("drop trigger t52_qa on accounts"));
    expect(error).toBeInstanceOf(Error);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatch(/^\w{5}(-\w{5}){3}$/);
    expect(inspect(error, { depth: 10, showHidden: true })).not.toContain(seen[0]);
    expect(await state()).toEqual(before);
    expect(await f.service.getSession(phone)).not.toBeNull();
  });

  it("mots de passe : sans caractère ambigu, jamais deux fois le même, haché avec un sel différent", async () => {
    const many = Array.from({ length: 500 }, generateInitialPassword);
    expect(new Set(many).size).toBe(500);
    for (const p of many) expect(p).toMatch(/^[a-hjkmnp-zA-HJ-NP-Z2-9]{5}(-[a-hjkmnp-zA-HJ-NP-Z2-9]{5}){3}$/);
    expect(await hashPassword(f.auth, many[0]!)).not.toBe(await hashPassword(f.auth, many[0]!));
  });
});

describe("QA T52 — limite de tentatives (décision T52)", () => {
  it("après cinq erreurs, le nouveau mot de passe attend 15 minutes, puis marche", async () => {
    const at = "198.51.100.7";
    const attempt = (password: string) => f.service.signIn({ email: EMAILS.a, password, ip: at });
    for (let i = 0; i < 5; i++) await attempt("mauvais-mot-de-passe");
    const { initialPassword } = await reset(f.ids.A, f.ids.userA);
    expect(await attempt(initialPassword)).toMatchObject({ ok: false, reason: "rate_limited" });
    f.clock.now += 15 * 60_000 + 1;
    expect(await attempt(initialPassword)).toMatchObject({ ok: true, userId: f.ids.userA });
  });
});
