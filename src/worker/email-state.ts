// État des e-mails d'alerte (T66), écrit en base par le worker : c'est lui qui
// envoie, l'application ne fait que lire. Une écriture ratée est journalisée et
// n'arrête rien. Les textes d'erreur reçus ici sont déjà masqués
// (`safeEmailError`, ./notify.ts).
import { sql } from "drizzle-orm";
import type { AlertEmailConfig } from "@/server/alerts/email-config";
import { serviceState } from "@/server/db/schema";
import type { WorkerDeps } from "./deps";
import { logNamedError } from "./log-text";

type Deps = Pick<WorkerDeps, "db" | "logger">;

/** Réglage vu par ce worker. Lève si l'écriture échoue (à refaire). */
export async function recordEmailConfig(deps: Pick<WorkerDeps, "db">, config: AlertEmailConfig): Promise<void> {
  const set = { emailEnabled: config.enabled, emailDisabledReason: config.enabled ? null : config.reason };
  await deps.db
    .insert(serviceState)
    .values({ id: 1, ...set })
    .onConflictDoUpdate({ target: serviceState.id, set });
}

/** Un e-mail (alerte ou essai) vient d'être accepté par le serveur d'e-mail. */
export async function recordEmailSuccess(deps: Deps, at: Date): Promise<void> {
  const set = { emailLastOkAt: at, emailFailingSince: null, emailLastError: null };
  await write(deps, () =>
    deps.db.insert(serviceState).values({ id: 1, ...set }).onConflictDoUpdate({ target: serviceState.id, set }),
  );
}

/** Un envoi vient d'échouer : la date du premier échec de la série est gardée. */
export async function recordEmailFailure(deps: Deps, at: Date, safeError: string): Promise<void> {
  await write(deps, () =>
    deps.db
      .insert(serviceState)
      .values({ id: 1, emailFailingSince: at, emailLastError: safeError })
      .onConflictDoUpdate({
        target: serviceState.id,
        set: {
          emailFailingSince: sql`coalesce(${serviceState.emailFailingSince}, excluded.email_failing_since)`,
          emailLastError: safeError,
        },
      }),
  );
}

async function write(deps: Deps, query: () => PromiseLike<unknown>): Promise<void> {
  try {
    await query();
  } catch (error) {
    deps.logger.error(`État des e-mails non enregistré\u00a0: ${logNamedError(error)}`);
  }
}
