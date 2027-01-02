// Remplace le paquet "server-only" pendant les tests Vitest (voir
// vitest.config.mts) : en dehors de Next.js, ce paquet lève volontairement une
// erreur à l'import. Dans l'application, il empêche d'embarquer les modules
// serveur (base, garde d'accès) dans le code envoyé au navigateur.
export {};
