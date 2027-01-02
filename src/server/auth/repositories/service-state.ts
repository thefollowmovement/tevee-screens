import "server-only";
import { randomUUID } from "node:crypto";
import type { Database } from "@/server/db";
import { serviceState } from "@/server/db/schema";
import { SERVICE_DOWN_AFTER_MS, serviceStatus } from "@/server/health/rules";
import { emailTestRefusal, type EmailTestRefusal, type ServiceState } from "@/server/health/service-state";
import { writeAudit } from "../audit";
import { requireGlobalAdmin, resolveScope, type AccessContext } from "../context";
import { readServiceHeartbeat } from "./service-heartbeat";

/** État du service (T66) : équipe Tevee hors de l'espace d'un client seulement, sauf `alertEmailsWork` (oui ou non). */
export function serviceStateRepository(db: Database) {
  return {
    /** Nul si le worker n'a encore rien écrit. */
    async get(ctx: AccessContext): Promise<ServiceState | null> {
      requireGlobalAdmin(ctx);
      const [row] = await db.select().from(serviceState).limit(1);
      return row ?? null;
    },

    /**
     * Les e-mails d'alerte partent-ils, d'après le worker (réglés, pas en
     * échec) ? Seule lecture ouverte aux commerçants (T73) : un oui ou un non,
     * pour ne dire « L'équipe Tevee est prévenue » d'un écran hors ligne que si
     * c'est vrai (publication ratée : `alerts.jobAlertEmailed`, T75b). Non si
     * le worker n'a encore rien écrit.
     */
    async alertEmailsWork(ctx: AccessContext): Promise<boolean> {
      resolveScope(ctx);
      const [row] = await db
        .select({ enabled: serviceState.emailEnabled, failingSince: serviceState.emailFailingSince })
        .from(serviceState)
        .limit(1);
      return row?.enabled === true && row.failingSince === null;
    },

    /**
     * Demande un e-mail d'essai, que le worker enverra aux destinataires
     * réglés. Renvoie la raison d'un refus, ou nul. Ligne verrouillée : deux
     * demandes en même temps n'en font qu'une. Tracé dans l'audit.
     */
    async requestEmailTest(ctx: AccessContext, now: Date = new Date()): Promise<EmailTestRefusal | null> {
      requireGlobalAdmin(ctx);
      return db.transaction(async (tx) => {
        const [row] = await tx.select().from(serviceState).limit(1).for("update");
        const service = serviceStatus(await readServiceHeartbeat(tx), now, SERVICE_DOWN_AFTER_MS);
        const refusal = emailTestRefusal(row ?? null, service, now);
        if (refusal) return refusal;
        await tx.update(serviceState).set({
          emailTestId: randomUUID(),
          emailTestRequestedAt: now,
          emailTestStatus: "pending",
          emailTestFinishedAt: null,
          emailTestError: null,
        });
        await writeAudit(tx, ctx, { action: "email.test", targetType: "service", targetId: null, clientId: null });
        return null;
      });
    },
  };
}
