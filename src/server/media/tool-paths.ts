// Chemins de ffmpeg / ffprobe (T14e) : SEUL endroit qui lit FFMPEG_PATH et
// FFPROBE_PATH (serveur, worker et tests média). Par défaut, `ffmpeg` et
// `ffprobe` cherchés dans le PATH (comportement d'avant T14e).
// Module pur (aucun programme lancé ici) : appelé aussi au démarrage du
// serveur et du worker pour refuser une valeur invalide avec un message clair.

export class MediaToolPathError extends Error {
  override name = "MediaToolPathError";
}

export interface MediaToolPaths {
  ffmpeg: string;
  ffprobe: string;
}

/** Caractères de contrôle (C0, DEL, C1) : jamais dans un chemin de programme. */
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;

function readOne(env: Record<string, string | undefined>, name: "FFMPEG_PATH" | "FFPROBE_PATH", fallback: string): string {
  const raw = env[name];
  // Absente ou vide (ligne `FFMPEG_PATH=` d'un .env) : valeur par défaut.
  if (raw === undefined || raw === "") return fallback;
  if (CONTROL_CHARS.test(raw)) {
    throw new MediaToolPathError(`${name} contient un caractère de contrôle (retour à la ligne, tabulation…)\u00a0: indiquez seulement le chemin du programme.`);
  }
  const value = raw.trim();
  if (value === "") {
    throw new MediaToolPathError(`${name} ne contient que des espaces\u00a0: indiquez le chemin du programme (ex. /usr/bin/${fallback}) ou retirez la ligne.`);
  }
  return value;
}

/**
 * Commandes ffmpeg / ffprobe à lancer. Lève `MediaToolPathError` si une
 * variable est renseignée mais invalide (que des espaces, caractère de contrôle).
 */
export function readMediaToolPaths(env: Record<string, string | undefined> = process.env): MediaToolPaths {
  return { ffmpeg: readOne(env, "FFMPEG_PATH", "ffmpeg"), ffprobe: readOne(env, "FFPROBE_PATH", "ffprobe") };
}
