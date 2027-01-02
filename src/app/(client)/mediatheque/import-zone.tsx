"use client";
// Import de fichiers : glisser-déposer ou bouton « Choisir des fichiers »
// (vrai <label> + <input type="file" multiple>, utilisable au clavier ; sur
// téléphone, le sélecteur propose la galerie). Chaque fichier est envoyé seul
// à `POST /api/medias` (corps = le fichier brut) avec une barre de
// progression ; une erreur sur un fichier n'arrête pas les autres.
//
// Les contrôles faits ici (type, taille, fichier vide) évitent seulement
// d'envoyer pour rien : le serveur refait tous les contrôles, et reconnaît le
// format au contenu du fichier.
import { useRouter } from "next/navigation";
import { useCallback, useId, useMemo, useRef, useState, type DragEvent } from "react";
import { translate, translator, type Locale } from "@/i18n";
import {
  EMPTY_FILE,
  FORMAT_NOT_SUPPORTED,
  MAX_IMAGE_BYTES,
  MAX_VIDEO_BYTES,
  TOO_LARGE_IMAGE,
  TOO_LARGE_VIDEO,
} from "@/server/media/formats";

/** Types proposés par le sélecteur (MOV : vidéos d'iPhone, converties sur le serveur). */
export const ACCEPT = "image/jpeg,image/png,image/webp,video/mp4,video/quicktime,.jpg,.jpeg,.png,.webp,.mp4,.mov";

const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
const VIDEO_TYPES = new Set(["video/mp4", "video/quicktime"]);
const IMAGE_EXT = /\.(jpe?g|png|webp)$/i;
const VIDEO_EXT = /\.(mp4|m4v|mov)$/i;

/** Contrôle rapide avant envoi (le serveur décide) : message d'erreur ou null. */
export function precheck(file: { name: string; type: string; size: number }, locale: Locale = "fr"): string | null {
  // Français : constantes historiques ; autre langue : même message par sa clé (T16b1).
  const say = (french: string, key: "mediaError.emptyFile" | "mediaError.formatNotSupported" | "mediaError.imageTooLarge" | "mediaError.videoTooLarge") =>
    locale === "fr" ? french : translate(locale, key);
  if (file.size === 0) return say(EMPTY_FILE, "mediaError.emptyFile");
  const isImage = IMAGE_TYPES.has(file.type) || IMAGE_EXT.test(file.name);
  const isVideo = !isImage && (VIDEO_TYPES.has(file.type) || VIDEO_EXT.test(file.name));
  if (!isImage && !isVideo) return say(FORMAT_NOT_SUPPORTED, "mediaError.formatNotSupported");
  if (isImage && file.size > MAX_IMAGE_BYTES) return say(TOO_LARGE_IMAGE, "mediaError.imageTooLarge");
  if (isVideo && file.size > MAX_VIDEO_BYTES) return say(TOO_LARGE_VIDEO, "mediaError.videoTooLarge");
  return null;
}

type UploadStatus = "waiting" | "sending" | "done" | "error";
interface Upload {
  key: string;
  name: string;
  status: UploadStatus;
  /** 0 à 100. */
  progress: number;
  error?: string;
}



/** Résultat de l'envoi d'un fichier à la médiathèque. */
export type UploadResult = { ok: true; mediaId: string; name: string } | { ok: false; error: string };

type UploadBody = { error?: unknown; media?: { id?: unknown; name?: unknown } } | null;

function readBody(text: string): UploadBody {
  try {
    return JSON.parse(text) as UploadBody;
  } catch {
    // Réponse illisible (proxy, page d'erreur) : message générique.
    return null;
  }
}

/**
 * Envoie un fichier à la médiathèque (`POST /api/medias`, même route pour la
 * médiathèque et pour le dépôt sur la page d'un écran).
 */

export function uploadFile(
  file: File,
  clientId: string,
  onProgress: (percent: number) => void,
  locale: Locale = "fr",
): Promise<UploadResult> {
  const SAVE_FAILED = translate(locale, "import.saveFailed");
  const NOT_SIGNED_IN = translate(locale, "import.notSignedIn");
  const INTERRUPTED = translate(locale, "import.interrupted");
  return new Promise((resolve) => {
    const fail = (error: string) => resolve({ ok: false, error });
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `/api/medias?nom=${encodeURIComponent(file.name)}`);
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.setRequestHeader("X-Espace-Client", clientId);
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) onProgress(Math.round((event.loaded / event.total) * 100));
    };
    xhr.onload = () => {
      const body = readBody(xhr.responseText);
      if (xhr.status >= 200 && xhr.status < 300) {
        const id = body?.media?.id;
        const name = body?.media?.name;
        // Réponse inattendue (pas d'identifiant) : on ne prétend pas que c'est enregistré.
        if (typeof id !== "string" || id === "") return fail(SAVE_FAILED);
        return resolve({ ok: true, mediaId: id, name: typeof name === "string" ? name : file.name });
      }
      if (xhr.status === 401) return fail(NOT_SIGNED_IN);
      if (typeof body?.error === "string" && body.error) return fail(body.error);
      fail(SAVE_FAILED);
    };
    xhr.onerror = () => fail(INTERRUPTED);
    xhr.onabort = () => fail(INTERRUPTED);
    xhr.send(file);
  });
}

/** Envoie un fichier ; renvoie null si c'est bon, sinon le message d'erreur. */
async function send(
  file: File,
  clientId: string,
  onProgress: (percent: number) => void,
  locale: Locale,
): Promise<string | null> {
  const result = await uploadFile(file, clientId, onProgress, locale);
  return result.ok ? null : result.error;
}

export function ImportZone({ clientId, locale = "fr" }: { clientId: string; locale?: Locale }) {
  const t = useMemo(() => translator(locale), [locale]);
  const router = useRouter();
  const inputId = useId();
  const hintId = useId();
  const [uploads, setUploads] = useState<Upload[]>([]);
  const [dragging, setDragging] = useState(false);
  const queue = useRef<Promise<void>>(Promise.resolve());
  const counter = useRef(0);

  const update = (key: string, patch: Partial<Upload>) =>
    setUploads((list) => list.map((u) => (u.key === key ? { ...u, ...patch } : u)));

  const addFiles = useCallback(
    (files: FileList | File[] | null) => {
      if (!files || files.length === 0) return;
      const items = Array.from(files).map((file) => {
        counter.current += 1;
        const error = precheck(file, locale);
        const upload: Upload = {
          key: `${counter.current}`,
          name: file.name || t("drop.unnamed"),
          status: error ? "error" : "waiting",
          progress: 0,
          ...(error ? { error } : {}),
        };
        return { file, upload };
      });
      setUploads((list) => [...items.map((i) => i.upload), ...list]);
      // Un fichier à la fois (connexion des téléphones), dans l'ordre choisi.
      for (const { file, upload } of items) {
        if (upload.status === "error") continue;
        queue.current = queue.current.then(async () => {
          update(upload.key, { status: "sending" });
          const error = await send(file, clientId, (progress) => update(upload.key, { progress }), locale);
          update(upload.key, error ? { status: "error", error } : { status: "done", progress: 100 });
          if (!error) router.refresh();
        });
      }
    },
    [clientId, router, locale, t],
  );

  const onDrop = (event: DragEvent<HTMLElement>) => {
    event.preventDefault();
    setDragging(false);
    addFiles(event.dataTransfer.files);
  };

  return (
    <section aria-label={t("import.label")} className="flex flex-col gap-3">
      <div
        onDragOver={(event) => {
          event.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={onDrop}
        data-testid="zone-depot"
        className={`flex flex-col items-center justify-center gap-3 rounded-2xl border-2 border-dashed px-5 py-6 text-center transition-colors focus-within:border-prune-noir ${
          dragging ? "border-rose bg-rose/10" : "border-prune/30 bg-white"
        }`}
      >
        <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="text-prune/70">
          <path d="M12 16V4M7 9l5-5 5 5M4 16v4h16v-4" />
        </svg>
        <p id={hintId} className="text-prune/80">
          {t("import.hint")}
        </p>
        {/* Vrai <input type="file"> rendu invisible mais focalisable : Tab puis Entrée ou Espace. */}
        <input
          id={inputId}
          type="file"
          multiple
          accept={ACCEPT}
          aria-describedby={hintId}
          className="peer sr-only"
          onChange={(event) => {
            addFiles(event.currentTarget.files);
            event.currentTarget.value = "";
          }}
        />
        <label
          htmlFor={inputId}
          className="inline-flex min-h-11 cursor-pointer items-center rounded-lg bg-rose px-5 font-bold text-prune-noir hover:bg-rose/90 peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-prune-noir"
        >
          {t("import.choose")}
        </label>
      </div>

      {uploads.length > 0 && (
        <ul aria-label={t("import.listLabel")} aria-live="polite" className="flex flex-col gap-2">
          {uploads.map((u) => (
            <li key={u.key} className="flex flex-col gap-1 rounded-xl bg-white px-4 py-3 shadow-sm">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <span className="min-w-0 truncate font-semibold">{u.name}</span>
                <span className="text-sm text-prune/80">
                  {u.status === "waiting" && t("import.waiting")}
                  {u.status === "sending" && t("import.sending", { percent: u.progress })}
                  {u.status === "done" && t("import.done")}
                  {u.status === "error" && t("import.refused")}
                </span>
              </div>
              {(u.status === "sending" || u.status === "waiting") && (
                <progress max={100} value={u.progress} aria-label={t("import.progressLabel", { name: u.name })} className="h-2 w-full accent-rose" />
              )}
              {u.status === "error" && (
                <p role="alert" className="text-sm font-medium text-prune-noir">
                  {u.error}
                </p>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
