// T04 : `npm run create-admin` (idempotent, mot de passe faible refusé, garde-fou PostgreSQL).
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { accounts, auditLog, clients, users } from "@/server/db/schema";
import { createDatabase, type DatabaseHandle } from "@/server/db/unsafe-system";
import { createAuth } from "./better-auth";
import { createAdmin, upsertAdmin } from "./bootstrap";
import { ValidationError } from "./errors";
import { LoginRateLimiter } from "./login-rate-limit";
import { createAuthService } from "./session";

const PASSWORD = "un-mot-de-passe-solide";

describe("create-admin (upsertAdmin)", () => {
  let handle: DatabaseHandle;
  beforeEach(async () => {
    handle = createDatabase("pglite:memory");
    await handle.migrate();
  });
  afterEach(async () => {
    await handle.close();
  });

  const service = () => {
    const auth = createAuth(handle.db);
    return createAuthService({ db: handle.db, auth, limiter: new LoginRateLimiter() });
  };

  it("crée un admin qui peut se connecter ; le mot de passe est haché", async () => {
    const result = await upsertAdmin(handle.db, { email: " Mehdi@Tevee.example.com ", password: PASSWORD, name: "Mehdi" });
    expect(result).toMatchObject({ created: true, active: true });
    const [row] = await handle.db.select().from(users);
    expect(row).toMatchObject({ email: "mehdi@tevee.example.com", role: "admin", clientId: null, name: "Mehdi" });
    const [account] = await handle.db.select().from(accounts);
    expect(account?.password).not.toContain(PASSWORD);
    const login = await service().signIn({ email: "mehdi@tevee.example.com", password: PASSWORD, ip: "1" });
    expect(login.ok && login.home).toBe("/admin");
    const audit = await handle.db.select().from(auditLog);
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit)).not.toContain(PASSWORD);
  });

  it("idempotent : relancé, pas de doublon ; le nouveau mot de passe remplace l'ancien et ferme les sessions", async () => {
    const first = await upsertAdmin(handle.db, { email: "mehdi@tevee.example.com", password: PASSWORD });
    const s = service();
    const before = await s.signIn({ email: "mehdi@tevee.example.com", password: PASSWORD, ip: "1" });
    expect(before.ok).toBe(true);

    const again = await upsertAdmin(handle.db, { email: "MEHDI@tevee.example.com", password: PASSWORD });
    expect(again).toEqual({ userId: first.userId, created: false, active: true });
    const third = await upsertAdmin(handle.db, { email: "mehdi@tevee.example.com", password: "nouveau-mot-de-passe-2" });
    expect(third.userId).toBe(first.userId);

    expect(await handle.db.select().from(users)).toHaveLength(1);
    expect(await handle.db.select().from(accounts)).toHaveLength(1);
    expect((await s.signIn({ email: "mehdi@tevee.example.com", password: PASSWORD, ip: "2" })).ok).toBe(false);
    expect((await s.signIn({ email: "mehdi@tevee.example.com", password: "nouveau-mot-de-passe-2", ip: "2" })).ok).toBe(true);
  });

  it.each([
    ["trop court", "court"],
    ["11 caractères", "abcdefghijk"],
    ["répétitif", "aaaaaaaaaaaaaaaa"],
    ["espaces", "            "],
    ["trop long", "a1b2c3d4".repeat(20)],
  ])("mot de passe faible refusé (%s), rien n'est créé", async (_label, password) => {
    await expect(upsertAdmin(handle.db, { email: "mehdi@tevee.example.com", password })).rejects.toBeInstanceOf(ValidationError);
    expect(await handle.db.select().from(users)).toHaveLength(0);
  });

  it("12 caractères variés : accepté", async () => {
    await expect(upsertAdmin(handle.db, { email: "a@tevee.example.com", password: "abcdefghijkl" })).resolves.toMatchObject({ created: true });
  });

  it("e-mail invalide refusé", async () => {
    await expect(upsertAdmin(handle.db, { email: "pas-un-email", password: PASSWORD })).rejects.toBeInstanceOf(ValidationError);
  });

  it("refuse de transformer un compte client en admin", async () => {
    const [client] = await handle.db.insert(clients).values({ name: "Le Comptoir" }).returning();
    await handle.db.insert(users).values({ email: "gerant@comptoir.example.com", name: "G", role: "client", clientId: client!.id });
    await expect(
      upsertAdmin(handle.db, { email: "Gerant@Comptoir.example.com", password: PASSWORD }),
    ).rejects.toThrow(/compte client/);
    const [row] = await handle.db.select().from(users).where(eq(users.email, "gerant@comptoir.example.com"));
    expect(row?.role).toBe("client");
    expect(await handle.db.select().from(accounts)).toHaveLength(0);
  });

  it("admin désactivé : mot de passe remplacé mais le compte reste désactivé", async () => {
    const { userId } = await upsertAdmin(handle.db, { email: "a@tevee.example.com", password: PASSWORD });
    await handle.db.update(users).set({ active: false }).where(eq(users.id, userId));
    expect(await upsertAdmin(handle.db, { email: "a@tevee.example.com", password: PASSWORD })).toMatchObject({ created: false, active: false });
    expect((await service().signIn({ email: "a@tevee.example.com", password: PASSWORD, ip: "1" })).ok).toBe(false);
  });
});

describe("create-admin (base de DATABASE_URL)", () => {
  let dossier: string | undefined;
  afterEach(() => {
    if (dossier) rmSync(dossier, { recursive: true, force: true });
    dossier = undefined;
  });

  it("relancé deux fois sur la même base : un seul admin", async () => {
    dossier = mkdtempSync(path.join(os.tmpdir(), "tevee-admin-"));
    const url = `pglite:${dossier}`;
    expect((await createAdmin(url, { email: "a@tevee.example.com", password: PASSWORD })).created).toBe(true);
    expect((await createAdmin(url, { email: "a@tevee.example.com", password: PASSWORD })).created).toBe(false);
    const h = createDatabase(url);
    try {
      expect(await h.db.select().from(users)).toHaveLength(1);
    } finally {
      await h.close();
    }
  }, 60_000);

  it("refuse une base PostgreSQL sans --force-postgres (sans s'y connecter)", async () => {
    await expect(
      createAdmin("postgres://u:p@127.0.0.1:1/tevee", { email: "a@tevee.example.com", password: PASSWORD }),
    ).rejects.toThrow(/--force-postgres/);
  });

  it("mot de passe faible refusé avant même d'ouvrir la base", async () => {
    await expect(
      createAdmin("postgres://u:p@127.0.0.1:1/tevee", { email: "a@tevee.example.com", password: "court" }, { forcePostgres: true }),
    ).rejects.toBeInstanceOf(ValidationError);
  });
});
