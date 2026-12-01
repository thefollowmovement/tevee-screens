// Exécuté une fois au démarrage du serveur Next : refuse de démarrer si la
// configuration de la connexion est dangereuse (clé de signature absente ou
// courte, adresse publique sans https, TRUSTED_PROXY_HOPS invalide ; T14c :
// DATABASE_URL absente, mal formée ou base en mémoire en production,
// XIBO_CLIENT_SECRET trop court) au lieu de le découvrir à la première
// connexion. Next se contente sinon de journaliser
// l'erreur et continue de tourner : le processus est donc arrêté.
export async function register(exit?: (code: number) => void) {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  // Pendant `next build`, l'environnement de production n'est pas encore là.
  if (process.env.NEXT_PHASE === "phase-production-build") return;
  const { exitOnInvalidConfig } = await import("./server/auth/startup");
  exitOnInvalidConfig(exit);
}
