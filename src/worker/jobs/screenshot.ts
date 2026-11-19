// Job « screenshot » : demande une capture à l'écran, attend l'image (attente
// bornée), la stocke dans STORAGE_DIR sous un nom généré par le serveur, puis
// met à jour `last_screenshot_at` / `last_screenshot_path`.
// Écran hors ligne : le job passe « en attente » (pas en échec) et est
// revérifié régulièrement ; abandonné après `screenshotGiveUpAfterMs`.
import { and, eq, isNull } from "drizzle-orm";
import { screens, type JobStep } from "@/server/db/schema";
import { isScreenOnline, parseXiboLastAccessed } from "@/server/screens/status";
import { detectImageType, removeStoredFile, storeFile } from "@/server/storage";
import type { XiboBinary, XiboClient, XiboDisplay } from "@/server/xibo";
import { JobRefusedError, JobRetryableError, type JobHandler, type JobRun } from "./runner";

/**
 * SEULE fonction qui récupère l'image d'une capture. Sur le Xibo simulé :
 * `GET /display/screenshot/{displayId}` (route propre au mock). Sur le vrai
 * Xibo, la récupération passe par une route web du CMS absente du swagger :
 * À VÉRIFIER PAR MEHDI, et à adapter ici seulement.
 */
export function fetchScreenshotImage(xibo: XiboClient, displayId: number): Promise<XiboBinary> {
  return xibo.getScreenshot(displayId);
}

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

export const screenshotHandler: JobHandler = {
  // Demander une capture et lire l'image peuvent être refaits sans risque.
  verifyUncertain: async () => "retry",

  async run(run: JobRun) {
    const { job, access, data, deps } = run;
    const { xibo, config } = deps;
    const screenId = job.payload.screenId;
    if (typeof screenId !== "string" || screenId === "") {
      throw new JobRefusedError("Demande de capture invalide : écran non précisé.");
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
          message: "L'écran est resté hors ligne trop longtemps : la demande de capture est abandonnée.",
        };
      }
      await run.setSteps(steps({ request: "waiting" }), "request");
      return {
        status: "waiting",
        message: "L'écran est hors ligne : la capture sera prise dès qu'il se reconnecte.",
      };
    }

    await run.setSteps(steps({ request: "running" }), "request");
    await xibo.requestScreenshot(screen.xiboDisplayId);
    await run.setSteps(steps({ request: "succeeded", wait: "running" }), "wait");

    // Attente bornée : Xibo remet `screenShotRequested` à 0 quand l'image est arrivée.
    const deadline = deps.now().getTime() + config.screenshotWaitMs;
    for (;;) {
      await deps.sleep(config.screenshotPollMs);
      const current = await readDisplay(xibo, screen.xiboDisplayId);
      if (current && Number(current.screenShotRequested ?? 0) === 0) break;
      if (deps.now().getTime() >= deadline) {
        throw new JobRetryableError("L'écran n'a pas envoyé sa capture à temps ; nouvel essai prévu.");
      }
    }

    const image = await fetchScreenshotImage(xibo, screen.xiboDisplayId);
    const type = detectImageType(image.data);
    if (!type) throw new JobRetryableError("L'image reçue de Xibo n'est pas une capture lisible.");
    const path = await storeFile(config.storageDir, "screenshots", type.extension, image.data);

    // L'écran a pu être réattribué pendant ce temps : on n'écrit que s'il appartient toujours au même client.
    const updated = await deps.db
      .update(screens)
      .set({ lastScreenshotAt: deps.now(), lastScreenshotPath: path })
      .where(
        and(
          eq(screens.id, screen.id),
          screen.clientId === null ? isNull(screens.clientId) : eq(screens.clientId, screen.clientId),
        ),
      )
      .returning({ id: screens.id });
    if (updated.length === 0) {
      await removeStoredFile(config.storageDir, path);
      throw new JobRefusedError("Écran introuvable.");
    }
    await removeStoredFile(config.storageDir, screen.lastScreenshotPath);
    await run.setSteps(steps({ request: "succeeded", wait: "succeeded", store: "succeeded" }), null);
    return { status: "succeeded" };
  },
};
