// T81 — ce que la connexion a le droit d'écrire dans le journal du serveur.
//
// L'erreur de Drizzle contient la requête et ses valeurs : jeton de session,
// adresse e-mail, empreinte du mot de passe. better-auth la passe telle quelle
// à son journal quand la base tombe. Ici, on n'écrit que des textes connus
// d'avance et le code (ou le nom) de l'erreur : jamais son message, sa pile ni
// l'objet lui-même.
import "server-only";
import { errorCode } from "@/server/db/migration-state";

/**
 * Code de l'erreur ou de sa cause (« ECONNREFUSED », « 57P01 »), à défaut son
 * nom (« TypeError »), à défaut « inconnue ».
 */
export function safeErrorLabel(error: unknown): string {
  const code = errorCode(error);
  if (code !== null) return code;
  const name = error instanceof Error ? error.name : "";
  return /^[A-Za-z]{0,40}Error$/.test(name) ? name : "inconnue";
}

/**
 * Textes de better-auth (1.7.26) recopiés tels quels : fixes, sans aucune
 * valeur, et possibles avec notre configuration. Tout autre texte est masqué,
 * car certains citent une valeur (adresse e-mail, URL, message de la base).
 */
const KNOWN_TEXTS: ReadonlySet<unknown> = new Set([
  "INTERNAL_SERVER_ERROR",
  "User not found",
  "Password not found",
  "Invalid password",
  "Password is too long",
  "Failed to create session",
  "Failed to read session from database",
  "Failed to delete session from database",
  "Failed to create provider logout URL",
  "[better-auth] Warning: your BETTER_AUTH_SECRET appears low-entropy. Use a randomly generated secret for production.",
]);

/** Journal donné à better-auth (option `logger.log`). `message` n'est pas toujours un texte : better-auth y met parfois l'erreur. */
export function logBetterAuth(level: "debug" | "info" | "warn" | "error", message: unknown, ...args: unknown[]): void {
  const text = KNOWN_TEXTS.has(message) ? String(message) : "message masqué (texte non prévu, il peut contenir une donnée)";
  const error = [message, ...args].find((value) => value instanceof Error);
  const line = `Connexion (better-auth, ${level}) : ${text}${error === undefined ? "" : ` — cause : ${safeErrorLabel(error)}`}`;
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
}
