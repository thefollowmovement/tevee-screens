// Jeton du lien d'invitation (T107a), partagé par l'app et le worker.
//
// - Jeton : 32 octets aléatoires (`crypto.randomBytes`), en base64url (43 caractères).
// - En base : seulement son SHA-256 (`token_hash`), jamais le jeton en clair.
// - Pour que le worker puisse écrire l'e-mail, le jeton est gardé CHIFFRÉ
//   (AES-256-GCM, clé tirée de BETTER_AUTH_SECRET par HKDF, identifiant de
//   l'invitation en données associées) jusqu'à l'envoi réussi, puis effacé.
//   Une sauvegarde de la base ne contient donc jamais un lien utilisable sans
//   le secret de l'app. Voir docs/decisions.md (2026-12-25 — T107a).
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";

/** Octets aléatoires du jeton. */
export const INVITATION_TOKEN_BYTES = 32;
/** Durée de validité d'un lien. */
export const INVITATION_VALIDITY_HOURS = 72;

const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const KEY_INFO = "tevee-screens/invitation-link/v1";
const VERSION = "v1";

export function generateInvitationToken(): string {
  return randomBytes(INVITATION_TOKEN_BYTES).toString("base64url");
}

/** Forme d'un jeton que nous aurions pu émettre (sinon : lien inconnu, sans lecture en base). */
export function isInvitationTokenShape(token: unknown): token is string {
  return typeof token === "string" && TOKEN_RE.test(token);
}

export function hashInvitationToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function key(secret: string): Buffer {
  return Buffer.from(hkdfSync("sha256", Buffer.from(secret, "utf8"), Buffer.alloc(0), KEY_INFO, 32));
}

/** Chiffre le jeton pour CETTE invitation (le texte chiffré ne sert pas pour une autre). */
export function sealInvitationToken(secret: string, invitationId: string, token: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(secret), iv);
  cipher.setAAD(Buffer.from(invitationId, "utf8"));
  const data = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
  return [VERSION, iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), data.toString("base64url")].join(".");
}

/** Jeton d'origine, ou null si le texte est illisible avec ce secret (secret différent, texte abîmé). */
export function openInvitationToken(secret: string, invitationId: string, sealed: string): string | null {
  const parts = sealed.split(".");
  if (parts.length !== 4 || parts[0] !== VERSION) return null;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key(secret), Buffer.from(parts[1]!, "base64url"));
    decipher.setAAD(Buffer.from(invitationId, "utf8"));
    decipher.setAuthTag(Buffer.from(parts[2]!, "base64url"));
    const token = Buffer.concat([decipher.update(Buffer.from(parts[3]!, "base64url")), decipher.final()]).toString("utf8");
    return isInvitationTokenShape(token) ? token : null;
  } catch {
    return null;
  }
}

/**
 * Lien de l'invitation : `<adresse publique de l'app>/invitation#<jeton>`
 * (T107b2). Le jeton est dans le fragment `#` : le navigateur ne l'envoie
 * jamais au serveur dans l'adresse (ni journaux d'accès, ni Referer) ; la
 * page le lit et l'envoie en POST. L'ancienne forme `/invitation/<jeton>`
 * (e-mails déjà partis) marche toujours. Voir docs/decisions.md (T107b2).
 */
export function invitationLink(appUrl: string, token: string): string {
  return `${appUrl.replace(/\/+$/, "")}${INVITATION_PATH}#${token}`;
}

/** Chemin de la page publique du lien (T107b2). */
export const INVITATION_PATH = "/invitation";
