// Règles communes aux tâches qui ÉCRIVENT dans Xibo pour un écran
// (prepare_screen dès T06a ; publish, sync_campaign, sync_express en T08
// à T10 doivent les utiliser aussi). Voir docs/decisions.md (T06a, tour 2).
//
// 1. L'écran doit toujours appartenir au client de la tâche : vérifié au
//    démarrage ET avant chaque écriture dans Xibo (`assertScreenStillOwned`,
//    branché automatiquement sur toutes les écritures par `guardXiboWrites`).
//    Une réattribution faite entre-temps arrête la tâche net : jamais le
//    contenu d'un client poussé sur l'écran d'un autre.
// 2. L'attribution d'un écran annule les tâches qui le touchent et ne sont pas
//    en cours d'exécution : « à faire » ou « en attente » (donc aussi une
//    publication déjà envoyée qui attend l'écran, T50). Elle refuse s'il y en a
//    une « en cours » (screens.assignWithXiboJob).
//    Exception (décision « 2026-12-08 — T33c ») : `sync_campaign` et
//    `sync_express` « à faire » ou « en attente » ne sont PAS annulées (elles visent aussi
//    les autres écrans du client ; le worker relit les écrans en base au
//    départ). Pour `sync_campaign`, par cohérence : son payload ne porte pas
//    d'écrans, le filtre ne la toucherait pas de toute façon.
import { and, eq, sql } from "drizzle-orm";
import { alerts, screens } from "@/server/db/schema";
import type { XiboClient } from "@/server/xibo";
import { logNamedError } from "../log-text";
import { ALERT_MESSAGE_MAX_LENGTH, truncateGraphemes } from "../text";
import { JobRefusedError, type JobRun } from "./runner";

/**
 * Lève `JobRefusedError` (échec définitif, aucune nouvelle tentative) si
 * l'écran n'existe plus en base ou n'appartient plus au client de la tâche
 * (`job.clientId`, `null` = écran libre pour une tâche de nettoyage).
 * Lecture système directe : la ligne la plus fraîche, sans cache.
 */
export async function assertScreenStillOwned(run: Pick<JobRun, "job" | "deps">, screenId: string): Promise<void> {
  const [row] = await run.deps.db
    .select({ clientId: screens.clientId })
    .from(screens)
    .where(eq(screens.id, screenId))
    .limit(1);
  if (!row) throw new JobRefusedError("L'écran n'existe plus\u00a0: tâche arrêtée.");
  if (row.clientId !== run.job.clientId) {
    throw new JobRefusedError(
      run.job.clientId === null
        ? "L'écran a été attribué entre-temps\u00a0: nettoyage arrêté."
        : "L'écran n'est plus attribué à ce client\u00a0: tâche arrêtée.",
    );
  }
}

/** Méthodes du client Xibo qui ne modifient rien (lectures). Toutes les autres sont des écritures. */
const READ_ONLY_METHOD = /^(list|get|is)[A-Z]/;

/**
 * Enveloppe le client Xibo : chaque appel d'une méthode d'écriture (tout ce
 * qui n'est pas `list…`, `get…`, `is…`) exécute d'abord `check`. Une méthode
 * ajoutée plus tard au client est donc protégée par défaut.
 */
export function guardXiboWrites(xibo: XiboClient, check: () => Promise<void>): XiboClient {
  return new Proxy(xibo, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target) as unknown;
      if (typeof value !== "function") return value;
      const method = value as (...args: unknown[]) => unknown;
      if (typeof prop === "string" && READ_ONLY_METHOD.test(prop)) return method.bind(target);
      return async (...args: unknown[]) => {
        await check();
        return method.apply(target, args);
      };
    },
  });
}

/**
 * Échec qui demande une intervention de l'équipe Tevee : la tâche échoue
 * avec `message` (visible du client : rester neutre, sans détail technique)
 * et une alerte admin porte `adminDetail`.
 */
export class ManualInterventionError extends JobRefusedError {
  override name = "ManualInterventionError";

  constructor(
    message: string,
    readonly adminDetail: string,
  ) {
    super(message);
  }
}

/**
 * Alerte visible de l'équipe Tevee seulement (alerte sans client). Une seule
 * alerte non résolue de ce type par tâche. Ne lève jamais d'erreur.
 */
export async function raiseAdminAlert(
  run: Pick<JobRun, "job" | "deps">,
  type: string,
  message: string,
): Promise<void> {
  const { deps, job } = run;
  const marker = `[tâche ${job.id}]`;
  try {
    const [existing] = await deps.db
      .select({ id: alerts.id })
      .from(alerts)
      .where(and(eq(alerts.type, type), eq(alerts.resolved, false), sql`strpos(${alerts.message}, ${marker}) > 0`))
      .limit(1);
    if (existing) return;
    await deps.db.insert(alerts).values({
      clientId: null,
      type,
      level: "critical",
      message: truncateGraphemes(`${marker} ${message}`, ALERT_MESSAGE_MAX_LENGTH),
    });
  } catch (error) {
    deps.logger.error(`Impossible d'enregistrer l'alerte de la tâche ${job.id}\u00a0: ${logNamedError(error)}`);
  }
}
