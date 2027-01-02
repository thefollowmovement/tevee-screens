// Formats acceptés dans la médiathèque, reconnus par leur CONTENU (premiers
// octets), jamais par l'extension du nom ni par le type annoncé par le
// navigateur. Module pur (sans accès disque ni base) : testable seul.

import { translate } from "@/i18n";
import { removeLoneSurrogates, truncateGraphemes } from "@/server/text";
export type MediaKind = "image" | "video";

export interface MediaFormat {
  kind: MediaKind;
  mimeType: "image/jpeg" | "image/png" | "image/webp" | "video/mp4";
  extension: "jpg" | "png" | "webp" | "mp4";
}

export const MB = 1024 * 1024;

/** Limites de taille (docs/produit.md, Médiathèque). */
export const MAX_IMAGE_BYTES = 20 * MB;
export const MAX_VIDEO_BYTES = 300 * MB;
/** Nombre d'octets nécessaires pour reconnaître un format. */
export const SNIFF_BYTES = 16;
/** Longueur maximale (en caractères) du nom affiché d'un média. */
export const MAX_DISPLAY_NAME_LENGTH = 120;

// Messages (français) fabriqués à partir du dictionnaire (T16b1) : traduits par clé à l'affichage.
export const FORMAT_NOT_SUPPORTED = translate("fr", "mediaError.formatNotSupported");
export const EMPTY_FILE = translate("fr", "mediaError.emptyFile");
export const TOO_LARGE_IMAGE = translate("fr", "mediaError.imageTooLarge");
export const TOO_LARGE_VIDEO = translate("fr", "mediaError.videoTooLarge");
export const ANIMATED_IMAGE = translate("fr", "mediaError.animatedImage");
/** Dimensions maximales d'une vidéo à l'import (paysage ; l'équivalent portrait est accepté). */
export const MAX_VIDEO_LONG_SIDE = 4096;
export const MAX_VIDEO_SHORT_SIDE = 2304;
export const VIDEO_TOO_LARGE_DIMENSIONS = translate("fr", "mediaError.videoDimensions");
export const MOV_NEEDS_CONVERSION = translate("fr", "mediaError.movNeedsConversion");
/** Programme de traitement (ffmpeg/ffprobe) en panne ou trop lent : ce n'est pas la faute du fichier. */
export const SERVER_PROCESSING_ERROR = translate("fr", "mediaError.processing");
/** Disque du serveur plein (T66) : à l'envoi d'un fichier ; pendant la préparation d'une vidéo par le worker. */
export const SERVER_FULL = translate("fr", "mediaError.serverFull");
export const SERVER_FULL_VIDEO = translate("fr", "mediaError.serverFullVideo");

const FORMATS: Record<MediaFormat["mimeType"], MediaFormat> = {
  "image/jpeg": { kind: "image", mimeType: "image/jpeg", extension: "jpg" },
  "image/png": { kind: "image", mimeType: "image/png", extension: "png" },
  "image/webp": { kind: "image", mimeType: "image/webp", extension: "webp" },
  "video/mp4": { kind: "video", mimeType: "video/mp4", extension: "mp4" },
};

/** Format d'un type MIME enregistré en base (null si ce n'est pas un format accepté). */
export function formatForMime(mimeType: string): MediaFormat | null {
  return Object.hasOwn(FORMATS, mimeType) ? FORMATS[mimeType as MediaFormat["mimeType"]] : null;
}

/**
 * Marques « ftyp » (major brand) des fichiers MP4 acceptés. Les autres
 * conteneurs de la même famille sont refusés : QuickTime (`qt  `, les .mov
 * des iPhone), audio seul (`M4A `), images HEIC/AVIF (`heic`, `mif1`, `avif`…).
 */
const MP4_BRANDS = new Set([
  "isom",
  "iso2",
  "iso4",
  "iso5",
  "iso6",
  "mp41",
  "mp42",
  "mp71",
  "avc1",
  "M4V ",
  "dash",
  "MSNV",
  "mmp4",
  "f4v ",
]);

const ascii = (data: Uint8Array, start: number, end: number) =>
  String.fromCharCode(...data.subarray(start, end));

/**
 * Format reconnu à partir des premiers octets (au moins `SNIFF_BYTES`), ou null.
 * - JPEG : FF D8 FF ;
 * - PNG : signature complète sur 8 octets ;
 * - WebP : « RIFF » …. « WEBP » ;
 * - MP4 : boîte « ftyp » en tête avec une marque MP4 connue.
 */
export function detectMediaFormat(head: Uint8Array): MediaFormat | null {
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return FORMATS["image/jpeg"];
  const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (head.length >= 8 && png.every((byte, i) => head[i] === byte)) return FORMATS["image/png"];
  if (head.length >= 12 && ascii(head, 0, 4) === "RIFF" && ascii(head, 8, 12) === "WEBP") return FORMATS["image/webp"];
  if (head.length >= 12 && ascii(head, 4, 8) === "ftyp") {
    const boxSize = ((head[0]! << 24) | (head[1]! << 16) | (head[2]! << 8) | head[3]!) >>> 0;
    if (boxSize >= 16 && boxSize <= 4096 && MP4_BRANDS.has(ascii(head, 8, 12))) return FORMATS["video/mp4"];
  }
  return null;
}

/**
 * Vidéo QuickTime (`.mov` des iPhone : boîte « ftyp » de marque `qt  `).
 * Acceptée seulement si le serveur peut la convertir en MP4 (ffmpeg).
 */
export function isQuickTimeMovie(head: Uint8Array): boolean {
  if (head.length < 12 || ascii(head, 4, 8) !== "ftyp") return false;
  const boxSize = ((head[0]! << 24) | (head[1]! << 16) | (head[2]! << 8) | head[3]!) >>> 0;
  return boxSize >= 16 && boxSize <= 4096 && ascii(head, 8, 12) === "qt  ";
}

/** WebP animé : en-tête étendu « VP8X » avec le drapeau d'animation (il faut 21 octets). */
export function isAnimatedWebp(head: Uint8Array): boolean {
  return (
    head.length >= 21 &&
    ascii(head, 0, 4) === "RIFF" &&
    ascii(head, 8, 12) === "WEBP" &&
    ascii(head, 12, 16) === "VP8X" &&
    (head[20]! & 0x02) !== 0
  );
}

/** Longueur maximale d'un bloc PNG (norme : 2^31 - 1 octets). */
const PNG_MAX_CHUNK_LENGTH = 0x7fffffff;
/** Garde-fou : nombre de blocs parcourus au plus (un vrai PNG en a bien moins). */
export const PNG_MAX_CHUNKS = 1_000_000;

/**
 * Fin du bloc IEND d'un PNG (nombre d'octets de l'image proprement dite), ou
 * `null` si le fichier est coupé ou mal formé : signature absente, bloc qui
 * annonce plus d'octets qu'il n'en reste, pas de bloc IEND, trop de blocs.
 * Parcourt seulement les en-têtes des blocs (longueur sur 4 octets, type,
 * données, CRC sur 4 octets). Le CRC n'est vérifié ni ici, ni par ffmpeg.
 */
export function pngEndOffset(bytes: Uint8Array): number | null {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (bytes.length < signature.length || signature.some((b, i) => bytes[i] !== b)) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = signature.length;
  for (let chunks = 0; chunks < PNG_MAX_CHUNKS; chunks++) {
    if (bytes.length - offset < 12) return null;
    const length = view.getUint32(offset);
    if (length > PNG_MAX_CHUNK_LENGTH || length > bytes.length - offset - 12) return null;
    const type = ascii(bytes, offset + 4, offset + 8);
    offset += 12 + length;
    if (type === "IEND") return offset;
  }
  return null;
}

/**
 * Fin d'un WebP selon son en-tête RIFF (T163) : « RIFF », taille sur 4 octets
 * petit-boutiste (tout ce qui suit ces 8 octets), « WEBP ». Taille impaire :
 * complétée d'un octet, comme le veut la norme RIFF et comme le lit ffmpeg
 * (essai avec ffmpeg 6.1 : une taille impaire sans cet octet ne se décode pas).
 * `null` si le fichier est coupé ou mal formé : en-tête de moins de 12 octets,
 * taille annoncée de moins de 4 octets (« WEBP » lui-même), fin annoncée
 * au-delà du fichier, ou en-tête « RIFF ….WEBP » qui commence avant cette fin
 * (WebP coupé suivi d'un autre WebP : ses octets complètent le premier et
 * ffmpeg ne voit rien).
 */
export function webpEndOffset(bytes: Uint8Array): number | null {
  if (bytes.length < 12 || ascii(bytes, 0, 4) !== "RIFF" || ascii(bytes, 8, 12) !== "WEBP") return null;
  const size = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(4, true);
  if (size < 4) return null;
  const end = 8 + size + (size & 1);
  if (end > bytes.length) return null;
  const R = 0x52;
  for (let at = bytes.indexOf(R, 1); at !== -1 && at < end; at = bytes.indexOf(R, at + 1)) {
    if (at + 12 <= bytes.length && ascii(bytes, at, at + 4) === "RIFF" && ascii(bytes, at + 8, at + 12) === "WEBP") return null;
  }
  return end;
}

export function maxBytesFor(kind: MediaKind): number {
  return kind === "image" ? MAX_IMAGE_BYTES : MAX_VIDEO_BYTES;
}

export function tooLargeMessage(kind: MediaKind): string {
  return kind === "image" ? TOO_LARGE_IMAGE : TOO_LARGE_VIDEO;
}

/** Liants des emojis composés et des écritures : sans chasse (U+200D) et anti-liant (U+200C). */
const JOINERS = /[\u200c\u200d]+/gu;
/** Contrôles, mise en forme invisible (sauf les deux liants) et séparateurs de ligne ou de paragraphe. */
const INVISIBLE = /[\p{Cc}\p{Zl}\p{Zp}]|(?![\u200c\u200d])\p{Cf}/gu;
/**
 * Caractères visibles pour Unicode mais qui s'affichent vides (T14zc) :
 * liant de graphèmes U+034F, remplissages hangeul U+115F, U+1160, U+3164,
 * U+FFA0, voyelles inhérentes khmères U+17B4–U+17B5, sélecteurs de variante
 * mongols U+180B–U+180D et U+180F, braille vide U+2800, sélecteurs de
 * variante U+FE00–U+FE0F et U+E0100–U+E01EF, tête de note nulle U+1D159
 * (U+180F et U+1D159 ajoutés au tour 2). Jamais retirés du nom (U+FE0F fait
 * partie d'un emoji, U+2800 peut être voulu) : ils servent seulement à
 * reconnaître un nom qui ne montrerait rien.
 */
const BLANK_FILLERS =
  /[\u034f\u115f\u1160\u17b4\u17b5\u180b-\u180d\u180f\u2800\u3164\ufe00-\ufe0f\uffa0\u{1d159}\u{e0100}-\u{e01ef}]/gu;
/** Espace insécable (U+00A0) et espace fine insécable (U+202F) de la typographie française. */
const NO_BREAK_SPACES_ONLY = /^[\u00a0\u202f]+$/u;

/**
 * Liants gardés seulement entre deux caractères visibles (👨‍👩‍👧) : en début,
 * en fin ou à côté d'une espace, ils ne lient rien et sont retirés.
 */
function dropLooseJoiners(text: string): string {
  return text.replace(JOINERS, (run: string, offset: number) => {
    const before = text[offset - 1];
    const after = text[offset + run.length];
    return before !== undefined && after !== undefined && !/\s/u.test(before) && !/\s/u.test(after) ? run : "";
  });
}

/**
 * Nom d'origine nettoyé, gardé pour l'affichage seulement (jamais utilisé
 * comme chemin) : sans dossier (`../`, `C:\…`), sans caractères de contrôle ni
 * de mise en forme invisibles (NUL, retours à la ligne, inversion du sens
 * d'écriture, U+200B, U+FEFF…), espaces regroupés, longueur bornée sans couper
 * un emoji. Gardés (T14u) : liants U+200C et U+200D entre deux caractères
 * visibles (emojis composés), espaces insécables U+00A0 et U+202F. Une suite
 * d'espaces devient une seule espace : insécable (la première de la suite) si
 * la suite n'est faite que d'insécables, ordinaire sinon. Règle écrite dans
 * docs/decisions.md (2026-12-02 — T14u). Le nom rendu passe toujours le
 * contrôle partagé `hasForbiddenCharacters` ; jamais vide ni invisible. T14zc :
 * gardé en NFC même après le retrait des invisibles ; un nom fait uniquement
 * de remplissages qui s'affichent vides (`BLANK_FILLERS`) devient « Sans nom ».
 */
export function cleanDisplayName(fileName: unknown): string {
  let name = typeof fileName === "string" ? fileName : "";
  name = name.normalize("NFC");
  name = name.split(/[/\\]/).pop() ?? "";
  // Moitiés d'emoji isolées aussi (T14t) : le nom gardé passe le contrôle partagé `hasForbiddenCharacters`.
  name = removeLoneSurrogates(name).replace(INVISIBLE, "");
  // De nouveau en NFC (T14zc) : un invisible retiré entre une lettre et son accent les laisse séparés.
  name = name.normalize("NFC");
  name = dropLooseJoiners(name);
  name = name.replace(/\s+/gu, (run: string) => (NO_BREAK_SPACES_ONLY.test(run) ? run[0]! : " ")).trim();
  // Coupe sur une frontière de graphème (un emoji composé n'est jamais coupé), en caractères.
  name = truncateGraphemes(name, MAX_DISPLAY_NAME_LENGTH, "codePoint");
  // Après la coupe : un liant resté en fin, une espace en fin.
  name = dropLooseJoiners(name).trim();
  // Pas de nom fait uniquement de points (« .. »), même liés par U+200D ; ni
  // (T14zc) de nom fait uniquement de remplissages qui s'affichent vides, avec
  // au plus des liants et des espaces, ou des liants et des points.
  const shown = name.replace(JOINERS, "").replace(BLANK_FILLERS, "");
  if (/^\.*$/.test(shown) || /^\s*$/u.test(shown)) name = "";
  return name || "Sans nom";
}
