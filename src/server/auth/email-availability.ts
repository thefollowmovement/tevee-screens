// L'envoi d'e-mails est-il réglé (T107b1, sorti de ./invitations.ts par T207) ?
//
// Lu par le service des invitations (./invitations.ts), par les comptes de
// l'équipe Tevee (./team.ts et ./repositories/team.ts) et par le changement
// d'adresse (./email-change.ts). Module à part pour qu'un dépôt ne dépende pas
// d'un service. La valeur vient du worker (`service_state.email_enabled`, T66).
import "server-only";
import { eq } from "drizzle-orm";
import { serviceState } from "@/server/db/schema";
import type { Executor } from "./context";
import { ValidationError } from "./errors";

/** L'envoi des invitations est-il possible (réglage SMTP vu par le worker, T12) ? */
export type InvitationEmailAvailability =
  | { canSend: true }
  | { canSend: false; reason: "off" | "unknown"; message: string };

/** Textes pour l'équipe Tevee (T107b les affiche ; l'ancienne création reste proposée). */
export const INVITATION_EMAIL_OFF =
  "L'envoi d'e-mails n'est pas réglé sur le serveur\u00a0: l'invitation ne peut pas partir. Créez le compte avec un mot de passe initial.";
export const INVITATION_EMAIL_UNKNOWN =
  "Le programme de fond n'a pas encore indiqué si l'envoi d'e-mails est réglé\u00a0: l'invitation ne peut pas partir pour l'instant. Créez le compte avec un mot de passe initial.";

/** Réglage SMTP noté par le worker (`service_state.email_enabled`, T66). Lisible aussi dans une transaction (T159). */
export async function readEmailAvailability(db: Executor): Promise<InvitationEmailAvailability> {
  const [row] = await db.select({ enabled: serviceState.emailEnabled }).from(serviceState).where(eq(serviceState.id, 1));
  if (row?.enabled === true) return { canSend: true };
  if (row?.enabled === false) return { canSend: false, reason: "off", message: INVITATION_EMAIL_OFF };
  return { canSend: false, reason: "unknown", message: INVITATION_EMAIL_UNKNOWN };
}

/**
 * T107b1 : SMTP non réglé (ou pas encore vu par le worker) → refus, à appeler
 * AVANT toute écriture (aussi pour l'équipe, T152a). Pour un renvoi (T159) :
 * après les contrôles d'état (compte, invitation, déjà acceptée, mot de passe
 * posé), dans la transaction, pour que l'admin lise la vraie raison du refus.
 */
export async function requireEmailSending(db: Executor): Promise<void> {
  const availability = await readEmailAvailability(db);
  if (!availability.canSend) {
    throw new ValidationError({
      key: availability.reason === "off" ? "admin.error.invitationEmailOff" : "admin.error.invitationEmailUnknown",
    });
  }
}
