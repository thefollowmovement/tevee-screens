// T81 — ce que la connexion a le droit d'écrire dans le journal du serveur.
//
// L'erreur de Drizzle contient la requête et ses valeurs : jeton de session,
// adresse e-mail, empreinte du mot de passe. better-auth la passe telle quelle
// à son journal quand la base tombe. Ici, on n'écrit que des textes connus
// d'avance, le code (ou le nom) de l'erreur et, sans code, l'endroit du bug :
// jamais son message, le reste de sa pile ni l'objet lui-même.
import "server-only";
import { errorCode, errorField } from "@/server/db/migration-state";

/** Caractères admis dans un chemin recopié : ni « @ », ni guillemet, ni retour à la ligne. */
const PATH = String.raw`[\w.()[\]~%+ /-]{1,200}`;
/** Code construit (`next build`) : tout y tient sur quelques lignes, la colonne est donc gardée. */
const COMPILED_FRAME = new RegExp(String.raw`^.*/(\.next/${PATH}\.[cm]?js:\d{1,7}:\d{1,7})\)?$`);
const SOURCE_FRAME = new RegExp(String.raw`^.*/(src/(?:app|components|i18n|server|worker)/${PATH}\.tsx?:\d{1,7}):\d{1,7}\)?$`);
/** Appels qui ne disent rien de notre code (dossiers, noms des fichiers construits par Next, et la protection de T84a, traversée par toutes les requêtes). */
const FOREIGN_FRAME = /node_modules|\[externals\]|\[turbopack\]|\/src\/server\/db\/errors-without-data\.ts:/;

/**
 * « src/server/x.ts:12 » : premier appel dans notre code, sans le début du
 * chemin (T83b). Le message ouvre la pile et peut imiter un appel sur plusieurs
 * lignes : il est d'abord retiré, mot pour mot ; s'il n'y est pas tel quel,
 * rien n'est lu.
 */
function firstUsefulFrame(error: unknown): string | null {
  try {
    if (!(error instanceof Error)) return null;
    const { message, stack } = error;
    if (typeof stack !== "string" || typeof message !== "string") return null;
    const head = `${/^[A-Za-z]{1,60}/.exec(stack)?.[0] ?? ""}${message === "" ? "" : `: ${message}`}\n`;
    if (!stack.startsWith(head)) return null;
    for (const line of stack.slice(head.length).split("\n", 100)) {
      if (!line.startsWith("    at ")) return null;
      if (FOREIGN_FRAME.test(line)) continue;
      const frame = (COMPILED_FRAME.exec(line) ?? SOURCE_FRAME.exec(line))?.[1];
      if (frame !== undefined) return frame;
    }
  } catch {
    // Erreur piégée (propriété qui lève à la lecture) : rien de plus.
  }
  return null;
}

/** `instanceof` peut lever lui aussi (Proxy). */
function isError(value: unknown): boolean {
  try {
    return value instanceof Error;
  } catch {
    return false;
  }
}

/** Nom de l'erreur (« TypeError »), à défaut « inconnue ». */
export function safeErrorName(error: unknown): string {
  const name = isError(error) ? errorField(error, "name") : undefined;
  return typeof name === "string" && /^[A-Za-z]{0,40}Error$/.test(name) ? name : "inconnue";
}

/**
 * Code de l'erreur ou de sa cause (« ECONNREFUSED », « 57P01 »), à défaut son
 * nom (« TypeError »), à défaut « inconnue ». Sans code, c'est plutôt un bug :
 * l'endroit est ajouté, « TypeError (src/server/x.ts:12) ». Ne lève jamais,
 * même si l'erreur est piégée (T84a).
 */
export function safeErrorLabel(error: unknown): string {
  const code = errorCode(error);
  if (code !== null) return code;
  const label = safeErrorName(error);
  const frame = firstUsefulFrame(error);
  return frame === null ? label : `${label} (${frame})`;
}

/** Erreur à lever à la place de `error` quand Next va l'écrire au journal : ni message, ni pile, ni cause d'origine (T83b). */
export function safeFailure(what: string, error: unknown): Error {
  return new Error(`${what} impossible\u00a0: ${safeErrorLabel(error)}.`);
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
  const error = [message, ...args].find(isError);
  const line = `Connexion (better-auth, ${level})\u00a0: ${text}${error === undefined ? "" : ` — cause\u00a0: ${safeErrorLabel(error)}`}`;
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
}
