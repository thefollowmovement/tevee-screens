// Route de santé (T65), sans connexion, pour un service de surveillance
// extérieur : 200 si l'application, la base, le worker et Xibo vont bien, 503
// sinon. Le corps ne dit rien de plus, volontairement : ni quelle pièce est en
// panne, ni date, ni version, ni erreur.
import { isServiceHealthy } from "@/server/health/check";

export const dynamic = "force-dynamic";

export async function GET(): Promise<Response> {
  const ok = await isServiceHealthy();
  return Response.json({ ok }, { status: ok ? 200 : 503, headers: { "Cache-Control": "no-store" } });
}
