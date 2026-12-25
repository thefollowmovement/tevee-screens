import { InvitationScreen, invitationMetadata } from "./screen";

export const generateMetadata = invitationMetadata;

/** Lien d'invitation : `/invitation#<jeton>` (T107b2). */
export default function InvitationPage() {
  return <InvitationScreen />;
}
