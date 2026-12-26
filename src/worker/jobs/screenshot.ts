// Job « screenshot » : demande une capture à l'écran, attend l'image (attente
// bornée), la stocke dans STORAGE_DIR sous un nom généré par le serveur, puis
// met à jour `last_screenshot_at` / `last_screenshot_path`.
// Écran hors ligne : le job passe « en attente » (pas en échec) et est
// revérifié régulièrement ; abandonné après `screenshotGiveUpAfterMs`.
import { and, eq, isNull } from "drizzle-orm";
import { screens, type JobStep } from "@/server/db/schema";
import { CAPTURE_GAVE_UP_OFFLINE, CAPTURE_TIMEOUT } from "@/server/screens/capture-errors";
import { isScreenOnline, parseXiboLastAccessed } from "@/server/screens/status";
import { detectImageType, MAX_SCREENSHOT_BYTES, removeStoredFile, storeFile } from "@/server/storage";
import type { Screen } from "@/server/auth";
import {
  XiboResponseTooLargeError,
  XiboTokenResponseTooLargeError,
  type XiboBinary,
  type XiboClient,
  type XiboDisplay,
} from "@/server/xibo";
import { JobRefusedError, JobRetryableError, type JobHandler, type JobRun } from "./runner";

/**
 * SEULE fonction qui récupère l'image d'une capture. Sur le Xibo simulé :
 * `GET /display/screenshot/{displayId}` (route propre au mock). Sur le vrai
 * Xibo, la récupération passe par une route web du CMS absente du swagger :
 * À VÉRIFIER PAR MEHDI, et à adapter ici seulement.
 */
export function fetchScreenshotImage(xibo: XiboClient, displayId: number): Promise<XiboBinary> {
  // Limite appliquée PENDANT le téléchargement (T14f) : `Content-Length` trop
  // grand refusé d'emblée, sinon lecture coupée dès 10 Mo dépassés.
  return xibo.getScreenshot(displayId, { maxBytes: MAX_SCREENSHOT_BYTES });
}

/** Écrit par le worker : image plus lourde que `MAX_SCREENSHOT_BYTES` (jamais montré tel quel au commerçant). */
export const CAPTURE_TOO_LARGE = "La capture reçue de Xibo est trop lourde (plus de 10 Mo)\u00a0: elle n'a pas été enregistrée.";

const STEP_LABELS = {
  request: "Demande de capture envoyée à l'écran",
  wait: "Réception de l'image",
  store: "Image enregistrée",
} as const;

function steps(statuses: Partial<Record<keyof typeof STEP_LABELS, JobStep["status"]>>): JobStep[] {
  return (Object.keys(STEP_LABELS) as (keyof typeof STEP_LABELS)[]).map((key) => ({
    key,
    label: STEP_LABELS[key],
    status: statuses[key] ?? "pending",
  }));
}

async function readDisplay(xibo: XiboClient, displayId: number): Promise<XiboDisplay | undefined> {
  const list = await xibo.listDisplays({ displayId });
  return list.find((d) => d.displayId === displayId);
}

/**
 * Demande une capture à un écran EN LIGNE, attend l'image (attente bornée :
 * `JobRetryableError` au-delà), la stocke et l'enregistre sur l'écran
 * (`last_screenshot_at` = maintenant). Partagée par la tâche « screenshot » et
 * par l'étape 3 de la publication (T08a). `xibo` peut être le client gardé
 * (screen-guard) : la demande de capture est alors une écriture vérifiée.
 */
export async function captureAndStore(
  deps: JobRun["deps"],
  xibo: XiboClient,
  screen: Pick<Screen, "id" | "clientId" | "xiboDisplayId">,
  onRequested?: () => Promise<void>,
): Promise<void> {
  const { config } = deps;
  await xibo.requestScreenshot(screen.xiboDisplayId);
  await onRequested?.();

  // Attente bornée : Xibo remet `screenShotRequested` à 0 quand l'image est arrivée.
  const deadline = deps.now().getTime() + config.screenshotWaitMs;
  for (;;) {
    await deps.sleep(config.screenshotPollMs);
    const current = await readDisplay(xibo, screen.xiboDisplayId);
    if (current && Number(current.screenShotRequested ?? 0) === 0) break;
    if (deps.now().getTime() >= deadline) {
      throw new JobRetryableError(CAPTURE_TIMEOUT);
    }
  }

  let image: XiboBinary;
  try {
    image = await fetchScreenshotImage(xibo, screen.xiboDisplayId);
  } catch (error) {
    // Seule l'image trop lourde devient « capture trop lourde » ; un token trop
    // lourd reçu juste avant (T14s) garde son message et la règle habituelle
    // des erreurs Xibo (réessayable).
    if (error instanceof XiboResponseTooLargeError && !(error instanceof XiboTokenResponseTooLargeError)) {
      throw new JobRetryableError(CAPTURE_TOO_LARGE);
    }
    throw error;
  }
  // Seconde barrière (client Xibo de remplacement qui ignorerait la limite).
  if (image.data.length > MAX_SCREENSHOT_BYTES) throw new JobRetryableError(CAPTURE_TOO_LARGE);
  const type = detectImageType(image.data);
  if (!type) throw new JobRetryableError("L'image reçue de Xibo n'est pas une capture lisible.");
  const path = await storeFile(config.storageDir, "screenshots", type.extension, image.data);

  // Ancien chemin lu et nouveau chemin écrit dans la même transaction (ligne
  // verrouillée) : deux captures qui se croisent ne laissent pas de fichier
  // orphelin. L'écran a pu être réattribué entre-temps : on n'écrit que s'il
  // appartient toujours au même client.
  let previousPath: string | null;
  try {
    previousPath = await deps.db.transaction(async (tx) => {
      const [locked] = await tx
        .select({ lastScreenshotPath: screens.lastScreenshotPath })
        .from(screens)
        .where(
          and(
            eq(screens.id, screen.id),
            screen.clientId === null ? isNull(screens.clientId) : eq(screens.clientId, screen.clientId),
          ),
        )
        .for("update");
      if (!locked) throw new JobRefusedError("Écran introuvable.");
      await tx
        .update(screens)
        .set({ lastScreenshotAt: deps.now(), lastScreenshotPath: path })
        .where(eq(screens.id, screen.id));
      return locked.lastScreenshotPath;
    });
  } catch (error) {
    await removeStoredFile(config.storageDir, path);
    throw error;
  }
  // Ne supprime que les chemins au format généré par le serveur.
  await removeStoredFile(config.storageDir, previousPath);
}

export const screenshotHandler: JobHandler = {
  // Demander une capture et lire l'image peuvent être refaits sans risque.
  verifyUncertain: async () => "retry",

  async run(run: JobRun) {
    const { job, access, data, deps } = run;
    const { xibo, config } = deps;
    const screenId = job.payload.screenId;
    if (typeof screenId !== "string" || screenId === "") {
      throw new JobRefusedError("Demande de capture invalide\u00a0: écran non précisé.");
    }
    // Relecture via la garde, limitée au client du job (payload non fiable).
    const screen = await data.screens.get(access, screenId);
    if (screen.clientId !== job.clientId) throw new JobRefusedError("Écran introuvable.");

    // État frais, lu dans Xibo (la base peut avoir jusqu'à une minute de retard).
    const display = await readDisplay(xibo, screen.xiboDisplayId);
    const online =
      display !== undefined &&
      isScreenOnline(
        { loggedIn: Number(display.loggedIn) === 1, lastSeenAt: parseXiboLastAccessed(display.lastAccessed) },
        deps.now(),
        config.offlineAfterMinutes,
      );
    if (!online) {
      if (deps.now().getTime() - job.createdAt.getTime() > config.screenshotGiveUpAfterMs) {
        return {
          status: "failed",
          message: CAPTURE_GAVE_UP_OFFLINE,
        };
      }
      await run.setSteps(steps({ request: "waiting" }), "request");
      return {
        status: "waiting",
        message: "L'écran est hors ligne\u00a0: la capture sera prise dès qu'il se reconnecte.",
      };
    }

    await run.setSteps(steps({ request: "running" }), "request");
    await captureAndStore(deps, xibo, screen, () =>
      run.setSteps(steps({ request: "succeeded", wait: "running" }), "wait"),
    );
    await run.setSteps(steps({ request: "succeeded", wait: "succeeded", store: "succeeded" }), null);
    return { status: "succeeded" };
  },
};
