// Tests de bout en bout uniquement (lancé par playwright.config.ts après
// `npm run db:seed`) : ouvre des alertes comme l'aurait fait le worker
// (« Terrasse » hors ligne, deux envois de média en échec chez Le Comptoir,
// un écran introuvable réservé à l'équipe Tevee). Refuse toute base qui n'est pas PGlite.
import { alerts } from "@/server/db/schema";
import { createDatabase, resolveDatabaseTarget } from "@/server/db/unsafe-system";

const COMPTOIR = "demo-client-comptoir";
const TERRASSE = "demo-screen-comptoir-terrasse";
const VITRINE = "demo-screen-comptoir-vitrine";
const CAFE = "00000000-0000-4000-8000-000000000003";

async function main() {
  const url = process.env.DATABASE_URL;
  if (resolveDatabaseTarget(url).kind !== "pglite") throw new Error("Refusé\u00a0: base PGlite uniquement.");
  const handle = createDatabase(url);
  try {
    await handle.db.insert(alerts).values([
      {
        clientId: COMPTOIR,
        type: "screen_offline",
        message: "L'écran « Terrasse » (Xibo) ne répond plus.",
        targetType: "screen",
        targetId: TERRASSE,
        episode: `${COMPTOIR}:e2e`,
        details: { screenId: TERRASSE },
      },
      // Une par projet Playwright (ordinateur, téléphone) : chacun en marque une comme traitée.
      ...[1, 2].map((n) => ({
        clientId: COMPTOIR,
        type: "job_failed",
        // Ancien format du message (avant T42, nom interne de tâche) gardé exprès : il exerce la réécriture à l'affichage.
        message: `[tâche e2e-${n}] Tâche « upload_media » en échec : Xibo a répondu 500 sur POST /api/library`,
        targetType: "job",
        targetId: `e2e-job-${n}`,
        details: { jobId: `e2e-job-${n}`, jobType: "upload_media", mediaId: CAFE },
      })),
      {
        clientId: COMPTOIR,
        type: "screen_missing",
        adminOnly: true,
        message: "L'écran « Vitrine » est introuvable dans Xibo.",
        targetType: "screen",
        targetId: VITRINE,
        details: { screenId: VITRINE },
      },
    ]);
  } finally {
    await handle.close();
  }
  console.log("Alertes de démonstration ouvertes.");
}

main().catch((error: unknown) => {
  console.error("Échec\u00a0:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
