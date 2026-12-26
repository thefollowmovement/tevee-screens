import { invitationMetadata, invitationScreen } from "./screen";

export const generateMetadata = invitationMetadata;

/** Lien d'invitation : `/invitation#<jeton>` (T107b2). */
export default async function InvitationPage() {
  return invitationScreen();
}
