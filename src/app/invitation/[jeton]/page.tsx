import { InvitationScreen, invitationMetadata } from "../screen";

export const generateMetadata = invitationMetadata;

/**
 * Ancienne forme du lien, `/invitation/<jeton>` (e-mails envoyés avant
 * T107b2) : même page. Les nouveaux e-mails mettent le jeton dans le fragment `#`.
 */
export default async function AncienLienInvitationPage({ params }: { params: Promise<{ jeton: string }> }) {
  const { jeton } = await params;
  return <InvitationScreen pathToken={jeton} />;
}
