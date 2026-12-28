// Création (ou remise à zéro du mot de passe) d'un compte admin par le script
// `npm run create-admin`. Accès système à la base : réservé aux scripts.
import "server-only";
import { eq, sql } from "drizzle-orm";
import type { Database } from "@/server/db";
import { users } from "@/server/db/schema";
import { ensurePgliteParentDir } from "@/server/db/pglite-dir";
import { checkPersistentDatabaseUrl, DatabaseConfigError } from "@/server/db/database-url";
import { lateDatabaseMessage, readPostgresMigrationState } from "@/server/db/migration-state";
import { createDatabase, resolveDatabaseTarget, type DatabaseTarget } from "@/server/db/unsafe-system";
import { writeAudit } from "./audit";
import { createAuth } from "./better-auth";
import { ValidationError } from "./errors";
import { assertStrongPassword, hashPassword, storePasswordHash } from "./passwords";
import { parseUserEmail } from "./session";

export interface CreateAdminInput {
  email: string;
  password: string;
  name?: string;
}

export interface CreateAdminOptions {
  /** Autorise une base PostgreSQL (drapeau `--force-postgres`), comme `db:seed`. */
  forcePostgres?: boolean;
}

export interface CreateAdminResult {
  userId: string;
  /** false : le compte existait déjà, seul son mot de passe a été remplacé. */
  created: boolean;
  active: boolean;
}

/** Message de `npm run create-admin` quand l'adresse est refusée (T153). */
export const ADMIN_EMAIL_REFUSED =
  "Adresse e-mail invalide\u00a0: on ne pourrait pas se connecter avec elle. Tapez une adresse simple, sans accent ni espace, par exemple prenom.nom@example.com.";

/**
 * Vérifie l'e-mail et la force du mot de passe ; renvoie l'e-mail normalisé.
 * L'adresse suit la même règle que la connexion et la création de compte
 * (`parseUserEmail`, T153) : un admin créé ici peut toujours se connecter.
 */
export function validateAdminInput(input: CreateAdminInput): string {
  let email: string;
  try {
    email = parseUserEmail(input.email);
  } catch (error) {
    if (error instanceof ValidationError) throw new ValidationError(ADMIN_EMAIL_REFUSED);
    throw error;
  }
  assertStrongPassword(input.password);
  return email;
}

/** Base où le compte sera gardé ; refuse une base en mémoire, ou PostgreSQL sans `forcePostgres`. Sans connexion. */
function adminDatabaseTarget(url: string | undefined, options: CreateAdminOptions): DatabaseTarget {
  const target = resolveDatabaseTarget(checkPersistentDatabaseUrl(url));
  if (target.kind === "postgres" && !options.forcePostgres) {
    throw new DatabaseConfigError(
      "Refusé\u00a0: DATABASE_URL ne désigne pas une base PGlite. Pour créer un admin dans une vraie base, ajoutez le drapeau --force-postgres.",
    );
  }
  return target;
}

/** Base PostgreSQL en retard : refusée (T63), jamais mise à jour en douce. */
async function assertUpToDate(target: DatabaseTarget): Promise<void> {
  if (target.kind !== "postgres") return;
  const state = await readPostgresMigrationState(target.url);
  if (state.status === "late") throw new DatabaseConfigError(lateDatabaseMessage(state.missing));
}

/** À appeler AVANT de demander le mot de passe : lève si l'admin ne pourrait pas être créé dans cette base. */
export async function checkAdminDatabase(url: string | undefined, options: CreateAdminOptions = {}): Promise<void> {
  await assertUpToDate(adminDatabaseTarget(url, options));
}

export async function createAdmin(
  url: string | undefined,
  input: CreateAdminInput,
  options: CreateAdminOptions = {},
): Promise<CreateAdminResult> {
  const target = adminDatabaseTarget(url, options);
  validateAdminInput(input);
  await assertUpToDate(target);
  ensurePgliteParentDir(url);
  const handle = createDatabase(url);
  try {
    if (target.kind === "pglite") await handle.migrate();
    return await upsertAdmin(handle.db, input);
  } finally {
    await handle.close();
  }
}

/** Crée l'admin, ou remplace son mot de passe s'il existe déjà (idempotent). */
export async function upsertAdmin(db: Database, input: CreateAdminInput): Promise<CreateAdminResult> {
  const email = validateAdminInput(input);
  const name = input.name?.trim() || "Admin Tevee";
  const hash = await hashPassword(createAuth(db), input.password);
  return db.transaction(async (tx) => {
    // L'index unique `lower(email)` empêche deux comptes à la casse près ; si
    // une base en avait quand même deux, on refuse plutôt que d'en choisir un.
    const found = await tx.select().from(users).where(eq(sql`lower(${users.email})`, email)).limit(2).for("update");
    if (found.length > 1) {
      throw new ValidationError(
        "Plusieurs comptes ont déjà cette adresse (en majuscules ou minuscules)\u00a0: rien n'a été changé. Corrigez la base avant de relancer.",
      );
    }
    const [existing] = found;
    if (existing) {
      if (existing.role !== "admin") {
        throw new ValidationError("Cet e-mail appartient déjà à un compte client\u00a0: choisissez une autre adresse.");
      }
      // T154 : better-auth cherche l'adresse tapée, mise en minuscules, telle
      // quelle. Une adresse gardée en majuscules (retouche à la main de la
      // base) empêcherait la connexion : on remet celle de CE compte en
      // minuscules (même compte pour l'index unique, donc aucun conflit).
      const lowercased = existing.email !== email;
      if (lowercased) await tx.update(users).set({ email }).where(eq(users.id, existing.id));
      await storePasswordHash(tx, existing.id, hash);
      await writeAudit(tx, { userId: existing.id, role: "admin", clientId: null }, {
        action: "user.password_reset",
        targetType: "user",
        targetId: existing.id,
        clientId: null,
        details: lowercased ? { via: "create-admin", previousEmail: existing.email, email } : { via: "create-admin" },
      });
      return { userId: existing.id, created: false, active: existing.active };
    }
    const [row] = await tx.insert(users).values({ email, name, role: "admin" }).returning();
    await storePasswordHash(tx, row!.id, hash);
    await writeAudit(tx, { userId: row!.id, role: "admin", clientId: null }, {
      action: "user.create",
      targetType: "user",
      targetId: row!.id,
      clientId: null,
      details: { email, role: "admin", via: "create-admin" },
    });
    return { userId: row!.id, created: true, active: true };
  });
}
