// Valeurs venues de Xibo écrites dans le journal technique du worker (T31d,
// T14y). Une réponse de Xibo démesurée ou piégée (saut de ligne, séquence de
// terminal, inversion d'affichage…) ne doit jamais produire une ligne de
// journal démesurée, coupée en plusieurs lignes ou trompeuse. Affichage
// seulement : aucune décision ne dépend de ce texte.

// Découpe en graphèmes partagée (T14n) : un seul endroit du code la construit.
import { splitGraphemes } from "./text";

/** Longueur affichée d'une valeur (unités UTF-16, hors « … » final). */
export const LOG_VALUE_MAX_LENGTH = 100;
/**
 * Longueur affichée d'un message d'erreur de Xibo : plus longue, le message
 * commence par l'opération (« Réponse inattendue de Xibo pour GET … ») et
 * c'est le seul indice pour comprendre le problème.
 */
export const LOG_ERROR_MAX_LENGTH = 300;

/**
 * Caractères échappés en `\uXXXX` : caractères de contrôle (C0, DEL, C1),
 * séparateurs de ligne Unicode, moitiés d'emoji isolées et caractères de mise
 * en forme bidirectionnelle (qui retourneraient l'affichage de la fin de la
 * ligne dans un terminal : U+061C, U+200E, U+200F, U+202A à U+202E, U+2066 à
 * U+2069). Testé sur UN point de code à la fois.
 */
const UNSAFE_LOG_CHARACTER = /^[\p{Cc}\u2028\u2029\uD800-\uDFFF\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]$/u;
const SHORT_ESCAPES: Record<string, string> = { "\n": "\\n", "\r": "\\r", "\t": "\\t" };

/** Séquence d'échappement déjà écrite par `JSON.stringify` (`\n`, `\"`, `\\`, `\u001b`…) : insécable. */
const JSON_ESCAPE = /(\\u[0-9a-fA-F]{4}|\\[^])/u;

/**
 * Forme du texte à écrire :
 * - `raw` : texte brut (la barre oblique inverse est doublée, pour qu'un `\n`
 *   littéral venu de Xibo ne ressemble pas à un saut de ligne échappé) ;
 * - `quoted` : texte brut écrit entre guillemets (guillemet intérieur → `\"`) ;
 * - `json` : texte produit par `JSON.stringify`, dont les barres obliques
 *   sont déjà des échappements (jamais doublées, jamais coupées).
 */
type Form = "raw" | "quoted" | "json";

/** Un point de code, échappé si besoin. */
function escapeCodePoint(ch: string, form: Form): string {
  if (form !== "json" && ch === "\\") return "\\\\";
  if (form === "quoted" && ch === '"') return '\\"';
  if (!UNSAFE_LOG_CHARACTER.test(ch)) return ch;
  return SHORT_ESCAPES[ch] ?? `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`;
}

/**
 * Morceaux insécables du texte affiché : un graphème (emoji, drapeau, lettre
 * et ses accents…) ou une séquence d'échappement, chacun donné point de code
 * par point de code (déjà échappés) pour le seul cas d'un graphème démesuré.
 * Produits un à un : la découpe s'arrête dès que la limite est atteinte.
 */
function* pieces(text: string, form: Form): Generator<string[], void, undefined> {
  const parts = form === "json" ? text.split(JSON_ESCAPE) : [text];
  for (const [index, part] of parts.entries()) {
    // Avec `split` et un groupe capturant, les indices impairs sont les séquences d'échappement.
    if (form === "json" && index % 2 === 1) {
      yield [part];
      continue;
    }
    for (const segment of splitGraphemes(part)) {
      yield Array.from(segment, (ch) => escapeCodePoint(ch, form));
    }
  }
}

/**
 * Assemble les morceaux en `max` unités au plus, suivies de « … » si la valeur
 * est coupée. La coupe se fait toujours entre deux morceaux entiers : jamais un
 * emoji coupé, jamais une séquence d'échappement coupée (`\u0…`, `\` orphelin).
 * Seule exception : un premier graphème qui dépasse à lui seul la limite (une
 * lettre suivie de centaines d'accents) est coupé entre deux points de code
 * (échappés entiers). Texte vide : résultat vide, sans « … », même avec une
 * limite négative (texte non vide et limite nulle ou négative : « … » seul).
 */
function fit(parts: Iterable<string[]>, max: number, ellipsis = "…"): string {
  let out = "";
  for (const codePoints of parts) {
    const piece = codePoints.join("");
    if (out.length + piece.length <= max) {
      out += piece;
      continue;
    }
    // Premier morceau qui ne tient pas : la valeur est coupée, on s'arrête là.
    if (out === "") {
      for (const ch of codePoints) {
        if (out.length + ch.length > max) break;
        out += ch;
      }
    }
    return `${out}${ellipsis}`;
  }
  return out;
}

/**
 * Limite demandée, ou `fallback` si elle n'est pas un nombre fini (T14zb) :
 * `NaN`, `Infinity` ou `-Infinity` (calcul de longueur raté chez l'appelant)
 * ne doivent ni tout couper ni tout garder. Limites finies (0 et négatives
 * comprises) : inchangées.
 */
function finiteLimit(max: number, fallback: number): number {
  return Number.isFinite(max) ? max : fallback;
}

/** Morceaux d'un texte écrit entre guillemets. */
function* quoted(text: string): Generator<string[], void, undefined> {
  yield ['"'];
  yield* pieces(text, "quoted");
  yield ['"'];
}

/**
 * Texte d'une valeur, sans jamais lever d'exception (objet sans prototype,
 * `toString` qui n'est pas une fonction, objet circulaire, getter qui lève,
 * symbole, BigInt…). Objet (hors tableau) : forme JSON, lisible, plutôt que
 * « [object Object] » ; le reste : `String`.
 */
function readable(value: unknown): { text: string; form: Form } {
  try {
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      const json = JSON.stringify(value);
      if (typeof json === "string") return { text: json, form: "json" };
    }
    return { text: String(value), form: "raw" };
  } catch {
    // Valeur que `String` (ou `JSON.stringify`) ne sait pas écrire : essai suivant.
  }
  try {
    const json = JSON.stringify(value);
    if (typeof json === "string") return { text: json, form: "json" };
  } catch {
    // Objet circulaire, getter ou `toJSON` qui lève… : texte fixe ci-dessous.
  }
  return { text: "(valeur illisible)", form: "raw" };
}

/**
 * Valeur venue de Xibo pour le journal du worker : d'un seul tenant (contrôles,
 * séparateurs, moitiés d'emoji et caractères bidirectionnels échappés, barre
 * oblique inverse doublée), au plus `max` unités suivies de « … ».
 */
export function logValue(value: unknown, max: number = LOG_VALUE_MAX_LENGTH): string {
  const { text, form } = readable(value);
  return fit(pieces(text, form), finiteLimit(max, LOG_VALUE_MAX_LENGTH));
}

/**
 * Comme `logValue`, en gardant la forme JSON de la valeur brute : texte entre
 * guillemets (« "2" », distinct du nombre 2), tableau en JSON (« ["2"] »,
 * distinct de 2). Pour une valeur dont le TYPE compte (ex. `eventTypeId`).
 */
export function logJsonValue(value: unknown, max: number = LOG_VALUE_MAX_LENGTH): string {
  max = finiteLimit(max, LOG_VALUE_MAX_LENGTH);
  if (typeof value === "string") return fit(quoted(value), max);
  try {
    // `Array.isArray` lève lui-même sur un proxy révoqué : dans le `try`.
    if (Array.isArray(value)) {
      const json = JSON.stringify(value);
      if (typeof json === "string") return fit(pieces(json, "json"), max);
    }
  } catch {
    // Proxy révoqué, tableau circulaire, trop profond… : comme `logValue` ci-dessous.
  }
  return logValue(value, max);
}

/** Texte de repli d'une erreur dont le message (ou le nom) ne se lit pas. */
export const UNREADABLE_ERROR = "(erreur illisible)";

/**
 * Texte brut d'une erreur, sans jamais lever : `message` (précédé de `name`
 * si demandé) d'une `Error`, sinon la valeur elle-même. Accesseur `message` ou
 * `name` qui lève, proxy révoqué (`instanceof` lève), `toString` qui lève… :
 * texte de repli fixe.
 */
function errorText(error: unknown, withName: boolean): unknown {
  try {
    if (!(error instanceof Error)) return foreignErrorText(error, withName) ?? error;
    const message: unknown = error.message;
    return withName ? `${String(error.name)}: ${String(message)}` : message;
  } catch {
    return UNREADABLE_ERROR;
  }
}

/**
 * Erreur venue d'un autre contexte JavaScript (module `vm`, autre « realm » :
 * `instanceof Error` faux) : « Nom: message » (ou le message seul) au lieu de
 * sa forme JSON `{}` (T14za). Reconnue à son étiquette interne
 * (`Object.prototype.toString` : `[object Error]`), qui lit
 * `Symbol.toStringTag` (peut être un accesseur ou un piège de proxy : une
 * exception est rattrapée par l'appelant, `errorText`). `name` et `message`
 * ne sont lus que comme propriétés de données (propres à l'objet ou héritées),
 * jamais par un accesseur. Nom non textuel : « Error ». Message nombre,
 * booléen, BigInt ou `null` : écrit avec `String` ; autre type : vide. Autre
 * valeur qu'une erreur : `undefined`.
 */
function foreignErrorText(error: unknown, withName: boolean): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  if (Object.prototype.toString.call(error) !== "[object Error]") return undefined;
  const raw = dataProperty(error, "message");
  const message = typeof raw === "string" ? raw : isPrintablePrimitive(raw) ? String(raw) : "";
  if (!withName) return message;
  const name = dataProperty(error, "name");
  return `${typeof name === "string" ? name : "Error"}: ${message}`;
}

/** Valeur que `String` écrit sans rien exécuter ni lever. */
function isPrintablePrimitive(value: unknown): value is number | boolean | bigint | null {
  return value === null || typeof value === "number" || typeof value === "boolean" || typeof value === "bigint";
}

/** Valeur d'une propriété de données (propre ou héritée) ; accesseur ou absente : `undefined`. */
function dataProperty(object: object, key: "name" | "message"): unknown {
  let current: object | null = object;
  // Chaîne de prototypes bornée : un proxy peut en simuler une sans fin.
  for (let depth = 0; current !== null && depth < 32; depth++) {
    const descriptor = Object.getOwnPropertyDescriptor(current, key);
    if (descriptor) return "value" in descriptor ? (descriptor.value as unknown) : undefined;
    current = Object.getPrototypeOf(current) as object | null;
  }
  return undefined;
}

/**
 * Message d'erreur (de Xibo, le plus souvent) pour le journal du worker, borné
 * à `LOG_ERROR_MAX_LENGTH`. Ne lève jamais, quel que soit l'argument.
 */
export function logError(error: unknown): string {
  return logValue(errorText(error, false), LOG_ERROR_MAX_LENGTH);
}

/**
 * Comme `logError`, précédé du nom de l'erreur (« TypeError: … »,
 * « XiboValidationError: … ») : même texte que `errorMessage` (`../deps`),
 * échappé et borné à `LOG_ERROR_MAX_LENGTH` en tout. Ne lève jamais.
 */
export function logNamedError(error: unknown): string {
  return logValue(errorText(error, true), LOG_ERROR_MAX_LENGTH);
}

/**
 * Texte brut (non échappé, non borné) d'une erreur : « Nom: message », comme
 * `errorMessage` (`./deps`), y compris pour une erreur d'un autre contexte
 * JavaScript. Ne lève jamais. Pour un journal qui fait lui-même sa coupe et
 * son masquage (e-mail d'alerte, `notify.ts`).
 */
export function namedErrorText(error: unknown): string {
  const text = errorText(error, true);
  if (typeof text === "string") return text;
  try {
    return String(text);
  } catch {
    return readable(text).text;
  }
}

/**
 * Texte brut pour un journal qui fait lui-même son masquage (e-mail d'alerte,
 * `notify.ts`, T14zb) : échappé comme `logValue` (contrôles, ESC, caractères
 * bidirectionnels, moitiés d'emoji isolées, barre oblique doublée), puis passé
 * ENTIER à `redact` une fois échappé (un identifiant que l'échappement aurait
 * fait apparaître est masqué lui aussi), puis coupé à `max` unités au plus,
 * SANS « … », entre deux morceaux entiers (jamais un emoji ni une séquence
 * d'échappement coupés, même là où `redact` a remplacé du texte). Le masquage
 * du texte brut, AVANT l'échappement, reste à la charge de l'appelant : une
 * barre oblique doublée ne doit pas cacher un identifiant au masquage.
 * Limite non finie (`NaN`, `Infinity`…) : `LOG_ERROR_MAX_LENGTH`, comme un
 * message d'erreur ailleurs dans le journal ; limites finies inchangées.
 */
export function logRedactedText(text: string, max: number, redact: (escaped: string) => string): string {
  const escaped = redact(fit(pieces(text, "raw"), Number.POSITIVE_INFINITY));
  // Texte déjà échappé : la forme JSON garde chaque séquence `\…` insécable sans la doubler.
  return fit(pieces(escaped, "json"), finiteLimit(max, LOG_ERROR_MAX_LENGTH), "");
}

/**
 * Marge lue avant les `max` dernières unités d'un texte démesuré : un
 * caractère n'en donne jamais moins d'une à l'affichage, la coupe se fait donc
 * toujours dans les unités lues, sans jamais atteindre le début (peut-être
 * coupé) de la partie lue.
 */
const TAIL_MARGIN = 64;

/**
 * Comme `logValue`, en gardant la FIN du texte (T14za) : sortie d'erreur de
 * ffmpeg / ffprobe, dont les lignes utiles sont les dernières. Au plus `max`
 * unités, précédées de « … » si le texte est coupé ; mêmes échappements, même
 * coupe insécable (jamais un emoji ni une séquence d'échappement coupés ;
 * seule exception : un dernier graphème démesuré, coupé entre deux points de
 * code). Texte vide : résultat vide. Ne lève jamais.
 */
export function logTail(value: unknown, max: number = LOG_ERROR_MAX_LENGTH): string {
  max = finiteLimit(max, LOG_ERROR_MAX_LENGTH);
  const { text, form } = readable(value);
  const start = alignTailStart(text, Math.max(0, text.length - Math.max(0, max) - TAIL_MARGIN), form);
  return fitEnd(Array.from(pieces(text.slice(start), form)), max, start > 0);
}

const BACKSLASH = 0x5c;

/** Indicateur régional (lettre d'un drapeau, U+1F1E6 à U+1F1FF) qui commence à `at`. */
function isRegionalIndicatorAt(text: string, at: number): boolean {
  if (text.charCodeAt(at) !== 0xd83c) return false;
  const low = text.charCodeAt(at + 1);
  return low >= 0xdde6 && low <= 0xddff;
}

/** Nombre de barres obliques inverses qui se suivent juste avant `at`. */
function backslashesBefore(text: string, at: number): number {
  let count = 0;
  while (at - count - 1 >= 0 && text.charCodeAt(at - count - 1) === BACKSLASH) count++;
  return count;
}

/**
 * Début de la partie lue par `logTail`, placé pour que la découpe de cette
 * partie donne les mêmes morceaux que la découpe du texte entier (T14za) :
 * - jamais une moitié basse d'emoji en tête ;
 * - forme JSON : jamais au milieu d'une séquence d'échappement (`\\`, `\n`,
 *   `\u001b`…) ; la parité des barres obliques qui précèdent dit si l'une
 *   d'elles commence une séquence ;
 * - drapeaux : les indicateurs régionaux s'apparient deux à deux depuis le
 *   début de leur suite ; la parité de ceux qui précèdent dit si la tête est
 *   la seconde moitié d'un drapeau (alors sautée).
 * Les remontées ne lisent que des codes de caractères (rapide, même sur une
 * suite de plusieurs Mo).
 */
function alignTailStart(text: string, from: number, form: Form): number {
  if (from <= 0) return 0;
  let start = from;
  const head = text.charCodeAt(start);
  if (head >= 0xdc00 && head <= 0xdfff) start += 1;
  if (form === "json") {
    // Tête juste après une barre qui commence une séquence (nombre impair de barres avant).
    if (backslashesBefore(text, start) % 2 === 1) start += text.charCodeAt(start) === 0x75 ? 5 : 1;
    else {
      // Tête dans les chiffres d'un `\uXXXX`.
      for (let at = start - 2; at >= start - 5 && at >= 0; at--) {
        if (text.charCodeAt(at) === BACKSLASH && text.charCodeAt(at + 1) === 0x75 && backslashesBefore(text, at) % 2 === 0) {
          start = at + 6;
          break;
        }
      }
    }
  }
  if (isRegionalIndicatorAt(text, start)) {
    let before = 0;
    while (start - 2 * (before + 1) >= 0 && isRegionalIndicatorAt(text, start - 2 * (before + 1))) before++;
    if (before % 2 === 1) start += 2;
  }
  return Math.min(start, text.length);
}

/** `fit` à rebours : les derniers morceaux entiers qui tiennent, « … » en tête si coupé. */
function fitEnd(parts: string[][], max: number, cut: boolean): string {
  let out = "";
  for (let index = parts.length - 1; index >= 0; index--) {
    const codePoints = parts[index]!;
    const piece = codePoints.join("");
    if (out.length + piece.length <= max) {
      out = piece + out;
      continue;
    }
    if (out === "") {
      for (let at = codePoints.length - 1; at >= 0; at--) {
        if (out.length + codePoints[at]!.length > max) break;
        out = codePoints[at]! + out;
      }
    }
    return `…${out}`;
  }
  return cut ? `…${out}` : out;
}
