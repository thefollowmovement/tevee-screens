"use client";
// Dépôt d'un fichier directement sur la page « Modifier un écran » (T08d).
// Même moteur que la médiathèque : même contrôle rapide avant envoi
// (`precheck`), même route d'envoi (`uploadFile` → `POST /api/medias`, garde
// d'accès et contrôles refaits par le serveur, même tâche d'envoi vers les
// écrans). Une fois le média prêt, l'action `ajouterMediaDepose` l'ajoute à la
// fin de la liste de l'écran (comme « Ajouter » depuis la mini médiathèque).
// Glisser-déposer à la souris ; au clavier et au téléphone : vrai
// <input type="file"> + <label> « Choisir un fichier ».
import { useCallback, useEffect, useId, useRef, useState, type DragEvent } from "react";
import { ACCEPT, precheck, uploadFile } from "../../mediatheque/import-zone";
import { ajouterMediaDepose } from "./actions";
import { DROP_TIMEOUT, EDITOR_IDLE } from "./editor-state";

type DropStatus = "waiting" | "sending" | "preparing" | "done" | "error";
interface Drop {
  key: string;
  name: string;
  status: DropStatus;
  /** 0 à 100 pendant l'envoi. */
  progress: number;
  message?: string;
}

/** Au-delà, on arrête de surveiller : le fichier reste dans la médiathèque. */
const MAX_WAIT_MS = 15 * 60_000;

const UPLOAD_UNEXPECTED = "Le fichier n'a pas pu être enregistré. Réessayez.";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function DepotFichier({
  screenId,
  espaceClientId,
  pollMs = 3_000,
}: {
  screenId: string;
  espaceClientId: string;
  /** Intervalle entre deux vérifications « le média est-il prêt ? » (réglable pour les tests). */
  pollMs?: number;
}) {
  const inputId = useId();
  const hintId = useId();
  const [drops, setDrops] = useState<Drop[]>([]);
  const [dragging, setDragging] = useState(false);
  const queue = useRef<Promise<void>>(Promise.resolve());
  const counter = useRef(0);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const update = (key: string, patch: Partial<Drop>) =>
    setDrops((list) => list.map((d) => (d.key === key ? { ...d, ...patch } : d)));

  /** Attend que le média soit prêt puis l'ajoute à l'écran (côté serveur). */
  const addWhenReady = useCallback(
    async (key: string, mediaId: string) => {
      const started = Date.now();
      while (alive.current) {
        // Onglet caché : pas de vérification (elles reprennent au retour sur la page).
        if (typeof document !== "undefined" && document.hidden) {
          if (Date.now() - started > MAX_WAIT_MS) {
            update(key, { status: "error", message: DROP_TIMEOUT });
            return;
          }
          await sleep(pollMs);
          continue;
        }
        const fd = new FormData();
        fd.set("screenId", screenId);
        fd.set("mediaId", mediaId);
        fd.set("espaceClientId", espaceClientId);
        let result;
        try {
          result = await ajouterMediaDepose(EDITOR_IDLE, fd);
        } catch {
          result = { status: "error" as const, message: "Le fichier n'a pas pu être ajouté à l'écran. Rechargez la page." };
        }
        if (!result.waiting) {
          update(key, result.status === "error" ? { status: "error", message: result.message ?? undefined } : { status: "done", message: result.message ?? undefined });
          return;
        }
        if (Date.now() - started > MAX_WAIT_MS) {
          update(key, { status: "error", message: DROP_TIMEOUT });
          return;
        }
        await sleep(pollMs);
      }
    },
    [screenId, espaceClientId, pollMs],
  );

  const addFiles = useCallback(
    (files: FileList | File[] | null) => {
      if (!files || files.length === 0) return;
      const items = Array.from(files).map((file) => {
        counter.current += 1;
        const message = precheck(file);
        const drop: Drop = {
          key: `${counter.current}`,
          name: file.name || "Sans nom",
          status: message ? "error" : "waiting",
          progress: 0,
          ...(message ? { message } : {}),
        };
        return { file, drop };
      });
      setDrops((list) => [...items.map((i) => i.drop), ...list]);
      // Un fichier à la fois (connexion des téléphones), dans l'ordre choisi ;
      // la préparation pour l'écran continue pendant l'envoi du suivant.
      for (const { file, drop } of items) {
        if (drop.status === "error") continue;
        queue.current = queue.current.then(async () => {
          // Un échec imprévu ne doit pas bloquer les fichiers suivants de la file.
          try {
            update(drop.key, { status: "sending" });
            const result = await uploadFile(file, espaceClientId, (progress) => update(drop.key, { progress }));
            if (!result.ok) return update(drop.key, { status: "error", message: result.error });
            update(drop.key, { status: "preparing", progress: 100 });
            void addWhenReady(drop.key, result.mediaId);
          } catch {
            update(drop.key, { status: "error", message: UPLOAD_UNEXPECTED });
          }
        });
      }
    },
    [espaceClientId, addWhenReady],
  );

  const onDrop = (event: DragEvent<HTMLElement>) => {
    event.preventDefault();
    setDragging(false);
    addFiles(event.dataTransfer.files);
  };

  return (
    <section aria-labelledby="titre-depot" className="flex flex-col gap-3 rounded-2xl border border-[#ECE1E6] bg-white p-4">
      <h2 id="titre-depot" className="text-lg font-bold">
        Ajouter un fichier de votre appareil
      </h2>
      <div
        onDragOver={(event) => {
          event.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={onDrop}
        data-testid="zone-depot-ecran"
        className={`flex flex-col items-center justify-center gap-3 rounded-xl border-2 border-dashed px-4 py-5 text-center transition-colors focus-within:border-prune-noir ${
          dragging ? "border-rose bg-rose/10" : "border-prune/30 bg-fond"
        }`}
      >
        <p id={hintId} className="text-sm text-prune/80">
          Glissez ici une image (JPG, PNG, WebP : 20 Mo au plus) ou une vidéo (MP4 : 300 Mo au plus). Elle sera ajoutée
          à la fin de la liste dès qu&apos;elle sera prête. Restez sur cette page jusqu&apos;à « Prêt ».
        </p>
        {/* Vrai <input type="file"> invisible mais focalisable : Tab puis Entrée ou Espace. */}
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
          Choisir un fichier
        </label>
      </div>

      {drops.length > 0 && (
        <ul aria-label="Fichiers déposés" aria-live="polite" className="flex flex-col gap-2">
          {drops.map((d) => (
            <li key={d.key} data-testid="fichier-depose" data-etat={d.status} className="flex flex-col gap-1 rounded-xl bg-fond px-3 py-2">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <span className="min-w-0 truncate text-sm font-semibold">{d.name}</span>
                <span className="text-sm text-prune/80">
                  {d.status === "waiting" && "En attente…"}
                  {d.status === "sending" && `Envoi en cours… ${d.progress} %`}
                  {d.status === "preparing" && "Préparation pour l'écran…"}
                  {d.status === "done" && "Prêt"}
                  {d.status === "error" && "Non ajouté"}
                </span>
              </div>
              {(d.status === "sending" || d.status === "waiting") && (
                <progress max={100} value={d.progress} aria-label={`Envoi de ${d.name}`} className="h-2 w-full accent-rose" />
              )}
              {d.status === "done" && d.message && <p className="text-sm text-prune/80">{d.message}</p>}
              {d.status === "error" && (
                <p role="alert" className="text-sm font-semibold text-[#A11A10]">
                  {d.message}
                </p>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
