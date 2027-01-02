// Création (ou remise à zéro du mot de passe) d'un compte admin par le script
// `npm run create-admin`. Accès système à la base : réservé aux scripts.
import "server-only";
import { and, eq, getTableColumns, isNull, sql } from "drizzle-orm";
import type { Database } from "@/server/db";
import { invitations, users } from "@/server/db/schema";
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
  /**
   * T200 : adresse enregistrée du compte existant AVANT sa remise en forme
   * (minuscules, espaces autour enlevés). Absente si elle n'a pas changé.
   */
  previousEmail?: string;
}

/** Message de `npm run create-admin` quand l'adresse est refusée (T153, T200). */
export const ADMIN_EMAIL_REFUSED =
  "Adresse e-mail invalide\u00a0: on ne pourrait pas se connecter avec elle. Tapez une adresse simple, sans accent, espace ni caractère spécial, par exemple prenom.nom@example.com.";

/** Refus quand plusieurs comptes ont la même adresse à la casse ou aux espaces près (T154, T200). */
export const ADMIN_EMAIL_DUPLICATE =
  "Plusieurs comptes ont déjà cette adresse (aux majuscules ou aux espaces près)\u00a0: rien n'a été changé. Supprimez ou renommez l'un de ces comptes dans la base, puis relancez la commande.";

/**
 * T200 : caractères enlevés autour d'une adresse enregistrée en base avant de
 * la comparer. Ce sont exactement ceux qu'enlève `String.prototype.trim`, déjà
 * appliqué à l'adresse tapée (`parseUserEmail`) : espace, tabulation, retour à
 * la ligne, espace insécable, etc. (vérifié par un test).
 */
export const STORED_EMAIL_TRIM_CHARS =
  "\t\n\u000b\u000c\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";

/**
 * Vérifie l'adresse seule ; renvoie l'adresse normalisée. Même règle que la
 * connexion et la création de compte (`parseUserEmail`, T153) : un admin créé
 * ici peut toujours se connecter. Appelée par le script juste après la saisie
 * de l'adresse, avant les questions du mot de passe (T200).
 */
export function checkAdminEmail(value: string): string {
  try {
    return parseUserEmail(value);
  } catch (error) {
    if (error instanceof ValidationError) throw new ValidationError(ADMIN_EMAIL_REFUSED);
    throw error;
  }
}

/** Vérifie l'e-mail et la force du mot de passe ; renvoie l'e-mail normalisé. */
export function validateAdminInput(input: CreateAdminInput): string {
  const email = checkAdminEmail(input.email);
  assertStrongPassword(input.password);
  return email;
}

/**
 * Phrase du script quand l'adresse enregistrée d'un compte existant a été
 * remise en forme (T200). Ne contient jamais le mot de passe.
 */
export function describeEmailFix(previousEmail: string, email: string): string {
  const trimmed = previousEmail.trim();
  const spaces = trimmed !== previousEmail;
  const lowercased = trimmed !== email;
  const how =
    spaces && lowercased ? "en minuscules et sans espaces" : spaces ? "sans espaces" : lowercased ? "en minuscules" : "en forme";
  const around = spaces ? ", avec des espaces autour" : "";
  return `L'adresse enregistrée pour ce compte était «\u00a0${trimmed}\u00a0»${around}\u00a0: elle a été remise ${how} (${email}) pour que la connexion marche.`;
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
    // T200 : une adresse retouchée à la main avec des espaces autour est
    // retrouvée aussi (`btrim` avec les caractères de `trim`). L'index unique
    // `lower(email)` empêche deux comptes à la casse près, pas aux espaces
    // près ; s'il y en a plusieurs, on refuse plutôt que d'en choisir un.
    // Tout compte que la remise en forme heurterait dans l'index
    // (`lower(email)` égal à l'adresse propre) est trouvé ici aussi.
    // Pas d'index sur `lower(btrim(...))` : toute la table est lue, ce qui
    // reste acceptable pour une commande rare lancée à la main.
    // `storedHex` : octets exacts de l'adresse en base. La lecture de PGlite
    // enlève un U+FEFF de tête de la valeur texte relue ; sans ces octets, une
    // adresse « \ufeff » + adresse propre paraîtrait déjà propre et ne serait
    // jamais corrigée (constat QA T200).
    const found = await tx
      .select({ ...getTableColumns(users), storedHex: sql<string>`encode(convert_to(${users.email}, 'UTF8'), 'hex')` })
      .from(users)
      .where(eq(sql`lower(btrim(${users.email}, ${STORED_EMAIL_TRIM_CHARS}))`, email))
      .limit(2)
      .for("update");
    if (found.length > 1) throw new ValidationError(ADMIN_EMAIL_DUPLICATE);
    const [existing] = found;
    if (existing) {
      if (existing.role !== "admin") {
        throw new ValidationError("Cet e-mail appartient déjà à un compte client\u00a0: choisissez une autre adresse.");
      }
      // T154, T200 : better-auth cherche l'adresse tapée, mise en minuscules,
      // telle quelle. Une adresse gardée en majuscules ou avec des espaces
      // autour (retouche à la main de la base) empêcherait la connexion : on
      // remet celle de CE compte en forme (seul compte trouvé, donc aucun
      // conflit avec l'index unique).
      const storedEmail = Buffer.from(existing.storedHex, "hex").toString("utf8");
      const reformatted = storedEmail !== email;
      if (reformatted) await tx.update(users).set({ email }).where(eq(users.id, existing.id));
      await storePasswordHash(tx, existing.id, hash);
      // T202 : une invitation encore ouverte de CE compte (ni acceptée, ni
      // remplacée) est fermée dans la même transaction, comme les autres
      // remplacements (renvoi, mot de passe initial) : le worker ne l'envoie
      // plus et ne la passe plus en « échec » à son expiration. La page Équipe
      // la montre « annulée » (dernière invitation remplacée, `summarizeInvitations`).
      await tx
        .update(invitations)
        .set({ replacedAt: sql`now()`, linkCiphertext: null })
        .where(and(eq(invitations.userId, existing.id), isNull(invitations.usedAt), isNull(invitations.replacedAt)));
      await writeAudit(tx, { userId: existing.id, role: "admin", clientId: null }, {
        action: "user.password_reset",
        targetType: "user",
        targetId: existing.id,
        clientId: null,
        details: reformatted ? { via: "create-admin", previousEmail: storedEmail, email } : { via: "create-admin" },
      });
      const result: CreateAdminResult = { userId: existing.id, created: false, active: existing.active };
      if (reformatted) result.previousEmail = storedEmail;
      return result;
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
