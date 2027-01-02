// Types de jobs pris en charge par le worker. T06 à T10 ajoutent les leurs ici.
import { syncScreens } from "../sync";
import { deleteScreenHandler } from "./delete-screen";
import { prepareScreenHandler } from "./prepare-screen";
import { JobRetryableError, type JobHandler, type JobHandlers } from "./runner";
import { createDeleteMediaHandler, createUploadMediaHandler } from "./media";
import { publishHandler } from "./publish";
import { reconcileHandler } from "./reconcile";
import { syncCampaignHandler } from "./campaign";
import { syncExpressHandler } from "./express";
import { screenshotHandler } from "./screenshot";

/** Synchro immédiate des états (réservée à l'équipe Tevee : SYSTEM_JOB_TYPES). */
const syncHandler: JobHandler = {
  verifyUncertain: async () => "retry",
  async run({ deps }) {
    const result = await syncScreens(deps);
    if (!result.ok) throw new JobRetryableError("Xibo est injoignable\u00a0: synchronisation impossible pour le moment.");
    return { status: "succeeded" };
  },
};

export const JOB_HANDLERS: JobHandlers = {
  prepare_screen: prepareScreenHandler,
  screenshot: screenshotHandler,
  sync: syncHandler,
  upload_media: createUploadMediaHandler(),
  delete_media: createDeleteMediaHandler(),
  publish: publishHandler,
  sync_campaign: syncCampaignHandler,
  sync_express: syncExpressHandler,
  reconcile: reconcileHandler,
  delete_screen: deleteScreenHandler,
};
