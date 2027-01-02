// T200 : `npm run create-admin` vérifie l'adresse juste après sa saisie,
// dit quand l'adresse enregistrée d'un compte a été remise en forme, et
// retrouve une adresse enregistrée avec des espaces autour (retouche à la
// main de la base). Adresses en `example.com` ; les caractères invisibles
// sont écrits en séquences d'échappement, jamais en caractères bruts.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { asc, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { accounts, auditLog, clients, users } from "@/server/db/schema";
import { createDatabase, type DatabaseHandle } from "@/server/db/unsafe-system";
import { createAuth } from "./better-auth";
import {
  ADMIN_EMAIL_DUPLICATE,
  ADMIN_EMAIL_REFUSED,
  checkAdminEmail,
  describeEmailFix,
  STORED_EMAIL_TRIM_CHARS,
  upsertAdmin,
  validateAdminInput,
} from "./bootstrap";
import { ValidationError } from "./errors";
import { LoginRateLimiter } from "./login-rate-limit";
import { createAuthService } from "./session";

const PASSWORD = "un-mot-de-passe-solide";
const CLEAN = "mehdi.admin@example.com";

describe("T200 — textes", () => {
  it("refus de l'adresse : cite accent, espace et caractère spécial, garde l'exemple", () => {
    expect(ADMIN_EMAIL_REFUSED).toBe(
      "Adresse e-mail invalide\u00a0: on ne pourrait pas se connecter avec elle. Tapez une adresse simple, sans accent, espace ni caractère spécial, par exemple prenom.nom@example.com.",
    );
  });

  it("plusieurs comptes : dit de supprimer ou renommer l'un d'eux, et que rien n'a changé", () => {
    expect(ADMIN_EMAIL_DUPLICATE).toBe(
      "Plusieurs comptes ont déjà cette adresse (aux majuscules ou aux espaces près)\u00a0: rien n'a été changé. Supprimez ou renommez l'un de ces comptes dans la base, puis relancez la commande.",
    );
  });

  it.each([
    ["majuscules", "Mehdi.Admin@Example.com", "L'adresse enregistrée pour ce compte était «\u00a0Mehdi.Admin@Example.com\u00a0»\u00a0: elle a été remise en minuscules (mehdi.admin@example.com) pour que la connexion marche."],
    ["espaces", `  ${CLEAN}\t`, "L'adresse enregistrée pour ce compte était «\u00a0mehdi.admin@example.com\u00a0», avec des espaces autour\u00a0: elle a été remise sans espaces (mehdi.admin@example.com) pour que la connexion marche."],
    ["les deux", " Mehdi.Admin@Example.com\n", "L'adresse enregistrée pour ce compte était «\u00a0Mehdi.Admin@Example.com\u00a0», avec des espaces autour\u00a0: elle a été remise en minuscules et sans espaces (mehdi.admin@example.com) pour que la connexion marche."],
  ])("phrase « remise en forme » (%s)", (_label, previous, phrase) => {
    expect(describeEmailFix(previous, CLEAN)).toBe(phrase);
  });

  it("les caractères enlevés autour d'une adresse enregistrée sont exactement ceux de String.prototype.trim", () => {
    const trimmed: string[] = [];
    for (let code = 0; code <= 0xffff; code++) {
      const c = String.fromCharCode(code);
      if (c.trim() === "") trimmed.push(c);
    }
    expect([...STORED_EMAIL_TRIM_CHARS].sort()).toEqual(trimmed.sort());
    // Le caractère invisible U+200B n'en fait pas partie (il reste refusé à la saisie, T153).
    expect(STORED_EMAIL_TRIM_CHARS).not.toContain("\u200b");
  });
});

describe("T200 — checkAdminEmail : l'adresse seule, même règle que validateAdminInput", () => {
  it.each([
    "mehdi..admin@example.com",
    "<mehdi@example.com>",
    "\u00e9lodie@example.com",
    "mehdi@example.com\u200b",
    "mehdi admin@example.com",
    "",
  ])("refuse %j avec ADMIN_EMAIL_REFUSED", (email) => {
    expect(() => checkAdminEmail(email)).toThrow(new ValidationError(ADMIN_EMAIL_REFUSED));
    expect(() => validateAdminInput({ email, password: PASSWORD })).toThrow(new ValidationError(ADMIN_EMAIL_REFUSED));
  });

  it("adresse valide : renvoie la forme propre, sans regarder le mot de passe", () => {
    expect(checkAdminEmail("  Mehdi.Admin@Example.COM \t")).toBe(CLEAN);
    expect(() => validateAdminInput({ email: CLEAN, password: "court" })).toThrow(ValidationError);
  });
});

describe("T200 — upsertAdmin sur une adresse enregistrée avec des espaces autour", () => {
  let handle: DatabaseHandle;
  beforeEach(async () => {
    handle = createDatabase("pglite:memory");
    await handle.migrate();
  });
  afterEach(async () => {
    await handle.close();
  });

  let ipCounter = 0;
  const login = (email: string, password: string) =>
    createAuthService({ db: handle.db, auth: createAuth(handle.db), limiter: new LoginRateLimiter() }).signIn({
      email,
      password,
      ip: `192.0.2.${(++ipCounter % 200) + 1}`,
    });

  async function insertAdmin(email: string, name = "Mehdi") {
    const [row] = await handle.db.insert(users).values({ email, name, role: "admin" }).returning();
    return row!;
  }

  it.each([
    ["espaces ordinaires", `  ${CLEAN}  `],
    ["tabulation et retour à la ligne", `\t${CLEAN}\r\n`],
    ["espace insécable", `\u00a0${CLEAN}`],
    ["majuscules et espaces", " Mehdi.Admin@Example.com "],
    // PGlite enlève un U+FEFF de tête à la relecture : l'adresse est relue par ses octets.
    ["un seul U+FEFF devant, reste propre", `\ufeff${CLEAN}`],
    ["un seul U+FEFF devant, majuscules", "\ufeffMehdi.Admin@Example.com"],
  ])("%s : même compte retrouvé, adresse remise propre, connexion réussie, audit avec l'ancienne adresse", async (_label, stored) => {
    const legacy = await insertAdmin(stored);
    const result = await upsertAdmin(handle.db, { email: "Mehdi.Admin@Example.com", password: PASSWORD });
    expect(result).toEqual({ userId: legacy.id, created: false, active: true, previousEmail: stored });
    const rows = await handle.db.select().from(users);
    expect(rows.map((r) => [r.id, r.email])).toEqual([[legacy.id, CLEAN]]);
    expect(rows[0]).toEqual({ ...legacy, email: CLEAN, updatedAt: rows[0]!.updatedAt });
    const ok = await login(CLEAN, PASSWORD);
    expect(ok.ok && ok.userId).toBe(legacy.id);
    expect(ok.ok && ok.home).toBe("/admin");
    const audit = await handle.db.select().from(auditLog);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      action: "user.password_reset",
      targetId: legacy.id,
      details: { via: "create-admin", previousEmail: stored, email: CLEAN },
    });
    expect(JSON.stringify(audit)).not.toContain(PASSWORD);
  });

  it("U+FEFF devant : la phrase dit « sans espaces » (et « en minuscules » s'il y a des majuscules)", async () => {
    const plain = await insertAdmin(`\ufeff${CLEAN}`);
    const fixed = await upsertAdmin(handle.db, { email: CLEAN, password: PASSWORD });
    expect(fixed.userId).toBe(plain.id);
    expect(describeEmailFix(fixed.previousEmail!, CLEAN)).toBe(
      `L'adresse enregistrée pour ce compte était «\u00a0${CLEAN}\u00a0», avec des espaces autour\u00a0: elle a été remise sans espaces (${CLEAN}) pour que la connexion marche.`,
    );
    expect(describeEmailFix("\ufeffMehdi.Admin@Example.com", CLEAN)).toBe(
      `L'adresse enregistrée pour ce compte était «\u00a0Mehdi.Admin@Example.com\u00a0», avec des espaces autour\u00a0: elle a été remise en minuscules et sans espaces (${CLEAN}) pour que la connexion marche.`,
    );
  });

  it("adresse déjà propre, ou compte créé : pas d'ancienne adresse dans le résultat", async () => {
    const created = await upsertAdmin(handle.db, { email: CLEAN, password: PASSWORD });
    expect(created).not.toHaveProperty("previousEmail");
    const again = await upsertAdmin(handle.db, { email: " MEHDI.ADMIN@example.com ", password: PASSWORD });
    expect(again).not.toHaveProperty("previousEmail");
    expect(again).toEqual({ userId: created.userId, created: false, active: true });
  });

  it("seuls les bords comptent : un espace au milieu ou U+200B autour ne sont pas enlevés, l'ancienne ligne n'est pas touchée", async () => {
    const inner = await insertAdmin("mehdi .admin@example.com", "Milieu");
    const zw = await insertAdmin(`\u200b${CLEAN}`, "Invisible");
    const result = await upsertAdmin(handle.db, { email: CLEAN, password: PASSWORD });
    expect(result.created).toBe(true);
    const rows = await handle.db.select().from(users).orderBy(asc(users.createdAt));
    expect(rows.find((r) => r.id === inner.id)).toEqual(inner);
    expect(rows.find((r) => r.id === zw.id)).toEqual(zw);
    expect(rows.find((r) => r.id === result.userId)?.email).toBe(CLEAN);
  });

  it.each([
    ["espaces seulement", [CLEAN, ` ${CLEAN}`]],
    ["espaces et majuscules", ["Mehdi.Admin@Example.com ", CLEAN]],
    ["deux versions avec espaces", [`\t${CLEAN}`, `${CLEAN}\n`]],
  ])("doublons (%s) : refus clair, rien n'est changé", async (_label, emails) => {
    // L'index unique `lower(email)` accepte ces lignes : elles diffèrent par les espaces.
    const twins = await handle.db
      .insert(users)
      .values(emails.map((email, i) => ({ email, name: `Compte ${i}`, role: "admin" as const })))
      .returning();
    await expect(upsertAdmin(handle.db, { email: CLEAN, password: PASSWORD })).rejects.toThrow(
      new ValidationError(ADMIN_EMAIL_DUPLICATE),
    );
    expect(await handle.db.select().from(users).orderBy(asc(users.name))).toEqual(twins);
    expect(await handle.db.select().from(accounts)).toHaveLength(0);
    expect(await handle.db.select().from(auditLog)).toHaveLength(0);
  });

  it("un compte admin avec espaces et un compte client à l'adresse propre : refus « plusieurs comptes », rien n'est changé", async () => {
    const [client] = await handle.db.insert(clients).values({ name: "Le Comptoir" }).returning();
    const admin = await insertAdmin(` ${CLEAN} `);
    const [gerant] = await handle.db
      .insert(users)
      .values({ email: CLEAN, name: "Gérant", role: "client", clientId: client!.id })
      .returning();
    await expect(upsertAdmin(handle.db, { email: CLEAN, password: PASSWORD })).rejects.toThrow(ADMIN_EMAIL_DUPLICATE);
    const rows = await handle.db.select().from(users);
    expect(rows.find((r) => r.id === admin.id)).toEqual(admin);
    expect(rows.find((r) => r.id === gerant!.id)).toEqual(gerant);
    expect(await handle.db.select().from(accounts)).toHaveLength(0);
    expect(await handle.db.select().from(auditLog)).toHaveLength(0);
  });

  it("compte client enregistré avec des espaces : même refus qu'aujourd'hui, son adresse n'est pas touchée", async () => {
    const [client] = await handle.db.insert(clients).values({ name: "Le Comptoir" }).returning();
    const [gerant] = await handle.db
      .insert(users)
      .values({ email: " Gerant@Comptoir.Example.com\t", name: "G", role: "client", clientId: client!.id })
      .returning();
    await expect(upsertAdmin(handle.db, { email: "gerant@comptoir.example.com", password: PASSWORD })).rejects.toThrow(
      new ValidationError("Cet e-mail appartient déjà à un compte client\u00a0: choisissez une autre adresse."),
    );
    const [row] = await handle.db.select().from(users).where(eq(users.id, gerant!.id));
    expect(row).toEqual(gerant);
    expect(await handle.db.select().from(users)).toHaveLength(1);
    expect(await handle.db.select().from(accounts)).toHaveLength(0);
    expect(await handle.db.select().from(auditLog)).toHaveLength(0);
  });
});

describe("T200 — npm run create-admin (script réel, entrée redirigée)", () => {
  const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
  const TSX = path.join(ROOT, "node_modules/.bin/tsx");
  const TIMEOUT = 240_000;
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "tevee-t200-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function run(databaseUrl: string, args: string[], input = "") {
    const r = spawnSync(TSX, ["--conditions=react-server", "scripts/create-admin.ts", ...args], {
      cwd: ROOT,
      env: { ...process.env, NODE_ENV: "development", DATABASE_URL: databaseUrl },
      encoding: "utf8",
      input,
      timeout: TIMEOUT / 3,
    });
    return { status: r.status, stdout: r.stdout, out: `${r.stdout}\n${r.stderr}` };
  }

  function expectRefusedBeforePassword(r: { status: number | null; out: string }) {
    expect(r.status).toBe(1);
    expect(r.out).toContain(`\u00c9chec\u00a0: ${ADMIN_EMAIL_REFUSED}`);
    expect(r.out).not.toContain("Mot de passe");
    expect(r.out).not.toContain("Confirmez");
    expect(r.out).not.toContain("Entrée terminée");
    expect(r.out).not.toMatch(/^\s+at /m);
    expect(r.out).not.toContain(PASSWORD);
  }

  it(
    "adresse refusée, à l'invite puis avec --email : refus tout de suite, aucune question de mot de passe, aucune base créée",
    () => {
      const base = path.join(dir, "refus", "base");
      const asked = run(`pglite:${base}`, [], `mehdi..admin@example.com\n${PASSWORD}\n${PASSWORD}\n`);
      expect(asked.stdout).toContain("E-mail de l'admin\u00a0: ");
      expectRefusedBeforePassword(asked);

      // Sans --password ni entrée : s'il demandait le mot de passe, il échouerait sur « Entrée terminée ».
      const flagged = run(`pglite:${base}`, ["--email", "<mehdi@example.com>"]);
      expect(flagged.stdout).not.toContain("E-mail de l'admin");
      expectRefusedBeforePassword(flagged);
      expect(existsSync(path.join(dir, "refus"))).toBe(false);
    },
    TIMEOUT,
  );

  it(
    "adresse valide à l'invite : déroulé inchangé ; adresse retouchée avec espaces et majuscules : une phrase l'explique, puis plus rien",
    async () => {
      const url = `pglite:${path.join(dir, "base")}`;
      const first = run(url, [], `  Mehdi.Admin@Example.com \n${PASSWORD}\n${PASSWORD}\n`);
      expect(first.status).toBe(0);
      expect(first.stdout).toContain(
        "E-mail de l'admin\u00a0: Mot de passe (12 caractères minimum)\u00a0: \nConfirmez le mot de passe\u00a0: \n",
      );
      expect(first.stdout).toContain(`Compte admin créé pour ${CLEAN}.`);
      expect(first.out).not.toContain("L'adresse enregistrée");
      expect(first.out).not.toContain(PASSWORD);

      // Retouche à la main de la base.
      const retouched = " Mehdi.Admin@Example.com\t";
      let h = createDatabase(url);
      try {
        await h.db.update(users).set({ email: retouched });
      } finally {
        await h.close();
      }

      const second = run(url, ["--email", CLEAN, "--password", PASSWORD]);
      expect(second.status).toBe(0);
      expect(second.stdout).toContain(
        `Le compte ${CLEAN} existait déjà\u00a0: son mot de passe a été remplacé et ses sessions fermées.\n${describeEmailFix(retouched, CLEAN)}\n`,
      );
      expect(second.out).not.toContain(PASSWORD);

      const third = run(url, ["--email", CLEAN, "--password", PASSWORD]);
      expect(third.status).toBe(0);
      expect(third.stdout).toContain("existait déjà");
      expect(third.out).not.toContain("L'adresse enregistrée");

      h = createDatabase(url);
      try {
        const rows = await h.db.select().from(users);
        expect(rows.map((u) => u.email)).toEqual([CLEAN]);
        const s = createAuthService({ db: h.db, auth: createAuth(h.db), limiter: new LoginRateLimiter() });
        const ok = await s.signIn({ email: CLEAN, password: PASSWORD, ip: "192.0.2.90" });
        expect(ok.ok && ok.home).toBe("/admin");
      } finally {
        await h.close();
      }
    },
    TIMEOUT,
  );
});
