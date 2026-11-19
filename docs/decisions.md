# Décisions d'architecture

Une entrée par décision : date, décision, raison, alternatives écartées.

## 2026-11-19 — Xibo reste le moteur, notre app est la seule interface
- Les clients n'ont pas de compte Xibo. Un seul compte API (client_credentials) côté serveur.
- Raison : interface simple, isolation des clients maîtrisée, Xibo déjà en place et fiable pour la diffusion.

## 2026-11-19 — Le client modifie une playlist, pas des layouts
- Chaque écran a une playlist dédiée dans un layout plein écran planifié « toujours ». Les modifications du client portent sur la playlist.
- Raison : l'édition de layouts via l'API (checkout/publish) est fragile ; une playlist modifiée est prise en compte sans republier le layout.

## 2026-11-19 — Les sessions automatiques n'ont accès qu'à un Xibo simulé
- Raison : sécurité des écrans des clients ; les sessions cloud ne peuvent de toute façon pas joindre le serveur Xibo. Les vérifications réelles sont faites par Mehdi (liste dans `docs/xibo-api.md`).

## 2026-11-19 — Drizzle + PGlite (dev/tests) / PostgreSQL (prod)
- Raison : même schéma partout, tests rapides sans serveur de base de données à installer.

## 2026-11-19 — T01 : socle technique et dépendances
- Next.js 16 (App Router, `src/`), React 19, Tailwind CSS 4 (configuration dans `src/app/globals.css` via `@theme`, plus de `tailwind.config`), ESLint 9, TypeScript 5 strict. Build par défaut avec Turbopack (réglage généré par create-next-app). Les options `cacheComponents` et `partialPrefetching` du gabarit sont conservées.
- Base : `drizzle-orm` + `@electric-sql/pglite` (dev/tests) + `postgres` (pilote PostgreSQL de production, léger, sans dépendance native). `drizzle-kit` (dev) génère les migrations SQL dans `drizzle/`, appliquées par `createDatabase().migrate()`.
- Tests : `vitest` (environnement node, `TZ=Europe/Paris`).
- Police : pile CSS `"Albert Sans", …polices système`. `next/font/google` est écarté car le téléchargement depuis Google Fonts échoue dans l'environnement des agents (403) et fait échouer le build. Alternative possible plus tard : auto-héberger la police (paquet `@fontsource-variable/albert-sans` ou fichier dans `next/font/local`).
- `typecheck` = `next typegen && tsc --noEmit` pour que les types générés par Next (ex. `LayoutProps`) existent sur un dépôt fraîchement cloné.
- `AGENTS.md` (bloc géré par Next.js, recréé par `next dev`) est commité : il rappelle aux agents de lire la doc de Next 16 fournie dans `node_modules/next/dist/docs/`.
- `npm audit` signale 4 alertes « moderate » venant de `drizzle-kit` (esbuild ancien, outil de dev uniquement, pas dans l'app) : acceptées.

## 2026-11-19 — T02 : client Xibo et Xibo simulé
- Client Xibo en `fetch` natif, sans bibliothèque HTTP ni OAuth. Un seul point d'entrée `src/server/xibo/index.ts`, protégé par `import "server-only"` (paquet officiel React/Next, quelques octets) ; dans Vitest, `server-only` est remplacé par son module vide via un alias dans `vitest.config.mts`.
- Les nouvelles tentatives (2 par défaut, backoff 300 ms → 600 ms) s'appliquent à toutes les méthodes sur erreur réseau / 5xx / délai dépassé, jamais sur 4xx. Conséquence à garder en tête pour les jobs (T06, T07) : un POST qui a expiré côté client a pu être exécuté par Xibo ; les jobs doivent vérifier l'existence avant de recréer (idempotence).
- Xibo simulé écrit en TypeScript et lancé par `tsx` (devDependency, déjà présent via drizzle-kit, ~1 Mo, aucune dépendance à l'exécution de l'app) : on garde un seul langage et le typecheck couvre le mock. Serveur `node:http` natif, multipart lu avec `Request.formData()` de Node (aucune dépendance).
- Le mock est en « mode strict » : un paramètre inconnu de la route renvoie 400 (le vrai Xibo l'ignorerait). Cela attrape les fautes de frappe dans les noms de paramètres.
