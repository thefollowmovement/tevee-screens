// Coupe de textes sans jamais casser un emoji (T14k, T14m, T14n).
// Module partagé par le serveur (client Xibo) et le worker (noms d'écran,
// messages d'alerte et d'écart, journaux) : un seul code de coupe dans le dépôt.

/**
 * Moitié d'emoji isolée (substitut UTF-16 haut ou bas sans sa paire) :
 * PostgreSQL l'écrirait « � ». Avec le drapeau `u`, une paire complète est un
 * seul point de code et n'est pas visée.
 */
const LONE_SURROGATES = /[\ud800-\udfff]/gu;

// Langue explicite : la découpe en graphèmes ne dépend pas de la langue, mais
// on ne laisse pas la langue par défaut de la machine choisir.
const graphemes = new Intl.Segmenter("fr", { granularity: "grapheme" });

/**
 * Graphèmes d'un texte (emoji, drapeau, lettre et ses accents…), dans l'ordre,
 * un à la fois : la découpe s'arrête dès que l'appelant cesse de lire (T14y,
 * journal du worker). Texte tel quel, moitiés d'emoji isolées comprises.
 */
export function* splitGraphemes(text: string): Generator<string, void, undefined> {
  for (const { segment } of graphemes.segment(text)) yield segment;
}

/**
 * Caractères refusés dans un texte saisi qui part en base (T14t) : caractères
 * de contrôle C0 (U+0000 à U+001F, dont le caractère nul que PostgreSQL
 * refuse), DEL (U+007F), contrôles C1 (U+0080 à U+009F) et moitiés d'emoji
 * isolées (PostgreSQL les écrirait « � », ou refuserait la ligne dans un
 * `jsonb`). Emojis complets, accents, espaces ordinaires et insécables :
 * acceptés. Seule fonction de contrôle des noms, e-mails, villes et
 * identifiants reçus de l'extérieur (garde et services).
 */
export function hasForbiddenCharacters(text: string): boolean {
  return /[\u0000-\u001f\u007f-\u009f]/.test(text) || !text.isWellFormed();
}

/** Retire les moitiés d'emoji isolées : le texte rendu est toujours bien formé. */
export function removeLoneSurrogates(text: string): string {
  return text.replace(LONE_SURROGATES, "");
}

/**
 * Copie d'une valeur JSON (objets simples, tableaux, textes, nombres, booléens,
 * null) dont tous les textes sont bien formés, **clés comprises** (T14s) :
 * PostgreSQL refuse une moitié d'emoji isolée dans un `jsonb` (`\ud800` →
 * erreur, toute la transaction échoue). Deux clés qui ne diffèrent que par une
 * moitié isolée se confondent : la dernière l'emporte, comme dans `JSON.parse`.
 * À appliquer à une valeur déjà passée par `JSON.parse(JSON.stringify(…))`.
 */
export function removeLoneSurrogatesDeep<T>(value: T): T {
  return mapStringsDeep(value, removeLoneSurrogates);
}

/**
 * Comme `removeLoneSurrogatesDeep`, en retirant aussi le caractère nul U+0000
 * (T14t) : PostgreSQL le refuse aussi dans un `jsonb` (« unsupported Unicode
 * escape sequence »). Valeurs et clés. Utilisé pour les détails du journal
 * d'audit : la ligne s'écrit toujours, l'action n'échoue pas.
 */
export function cleanJsonbDeep<T>(value: T): T {
  return mapStringsDeep(value, (text) => removeLoneSurrogates(text).replaceAll("\u0000", ""));
}

/** Copie de `value` où chaque texte (valeur ou clé) passe par `clean`. */
function mapStringsDeep<T>(value: T, clean: (text: string) => string): T {
  if (typeof value === "string") return clean(value) as T;
  if (Array.isArray(value)) return value.map((item: unknown) => mapStringsDeep(item, clean)) as T;
  if (value !== null && typeof value === "object") {
    const copy: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      // defineProperty : une clé « __proto__ » reste une clé ordinaire.
      Object.defineProperty(copy, clean(key), {
        value: mapStringsDeep(item, clean),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return copy as T;
  }
  return value;
}

/** Nombre de points de code (comme `Array.from(text).length`) : une paire complète compte pour un. */
function codePointLength(text: string): number {
  return text.length - (text.match(/[\ud800-\udbff][\udc00-\udfff]/g)?.length ?? 0);
}

/**
 * Texte bien formé de `max` unités au plus : moitiés d'emoji isolées
 * retirées, puis coupe sur une frontière de graphème, jamais au milieu d'un
 * emoji (drapeau, emoji composé, paire de substitution). Un emoji qui ne
 * tient pas entier est retiré entier. Seul cas où aucun graphème entier ne
 * tient (le premier dépasse à lui seul la limite, ex. une lettre suivie de
 * centaines d'accents) : coupe sur un point de code.
 *
 * Unité : unités UTF-16 par défaut (comme `String.length`) ; `"codePoint"`
 * compte les points de code (comme `Array.from(text).length`), pour le nom
 * d'origine d'un fichier (T14u).
 */
export function truncateGraphemes(text: string, max: number, unit: "utf16" | "codePoint" = "utf16"): string {
  const clean = removeLoneSurrogates(text);
  const size = unit === "utf16" ? (s: string) => s.length : codePointLength;
  if (size(clean) <= max) return clean;
  let used = 0;
  let end = 0;
  for (const { segment } of graphemes.segment(clean)) {
    const n = size(segment);
    if (used + n > max) break;
    used += n;
    end += segment.length;
  }
  if (end === 0) {
    if (unit === "codePoint") return Array.from(clean).slice(0, Math.max(0, max)).join("");
    end = Math.max(0, max);
    const high = clean.charCodeAt(end - 1);
    if (high >= 0xd800 && high <= 0xdbff) end -= 1;
  }
  return clean.slice(0, end);
}
