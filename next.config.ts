import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // `cacheComponents` (et `partialPrefetching`, qui en dépend) sont désactivés
  // depuis T04 : avec eux, Next envoie la page en « 200 » avant que la session
  // soit vérifiée, donc un client sur /admin recevait une page 404 avec un
  // code HTTP 200, et les redirections passaient par JavaScript. Sans eux, les
  // pages protégées répondent 307 (redirection) ou 404 dès le serveur.
  // Voir docs/decisions.md (T04).
  // PGlite charge un fichier wasm à l'exécution : on le laisse hors du bundle
  // serveur (chargé tel quel depuis node_modules).
  serverExternalPackages: ["@electric-sql/pglite"],
  // T113 (décision de Mehdi du 2026-12-25) : pas d'en-tête « X-Powered-By »,
  // qui annonce Next.js à qui regarde les réponses. Autorisé dans la liste
  // blanche verrouillée (T06e) pour cette seule clé et la seule valeur false.
  poweredByHeader: false,
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
