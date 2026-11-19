# Tevee Screens

Interface simple et multi-clients pour piloter les écrans d'affichage dynamique Tevee, branchée sur Xibo.

- Ce que fait l'app : `docs/produit.md`
- Où en est le projet : `docs/journal.md` (lire l'entrée du haut) et `docs/backlog.md`
- Règles de l'équipe d'agents : `CLAUDE.md`

## Branches

- `develop` : le travail des agents, fusionné automatiquement après relecture et tests.
- `main` : version validée par Mehdi sur le vrai Xibo. Pour y passer `develop` : ouvrir une pull request `develop → main` sur GitHub, vérifier, fusionner.

## Lancer en local

Prérequis : Node.js 22 ou plus.

```bash
npm ci                      # installe les dépendances
cp .env.example .env.local  # valeurs factices : base PGlite en mémoire, Xibo simulé
npm run dev                 # ouvre l'app sur http://localhost:3000
```

Autres commandes : `npm run check` (lint + types + tests), `npm run build`, `npm run mock:xibo` (Xibo simulé), `npm run db:generate` (génère une migration SQL après un changement de `src/server/db/schema.ts`), `npm run db:seed` (données de démonstration : 2 clients, 1 admin, écrans, médias, campagnes ; à lancer avec `DATABASE_URL=pglite:./.pglite/dev` pour les garder ; refuse une base PostgreSQL sauf avec `-- --force-postgres`).

## Lancer le worker (synchro des écrans, captures, tâches)

Le worker est un processus à part : toutes les minutes il lit l'état des écrans dans Xibo et met la base à jour, et entre deux synchros il exécute les tâches en attente (captures d'écran…). Avec le Xibo simulé, dans deux terminaux :

```bash
npm run mock:xibo   # terminal 1 : Xibo simulé sur http://127.0.0.1:4010
npm run worker      # terminal 2 : lit .env.local (copie de .env.example), puis tourne en boucle
```

Ctrl+C arrête le worker proprement (la tâche en cours se termine d'abord ; un deuxième Ctrl+C force l'arrêt). Réglages dans `.env.example` : `WORKER_SYNC_INTERVAL_MS`, `WORKER_JOB_POLL_MS`, `SCREEN_OFFLINE_AFTER_MIN`, `STORAGE_DIR`.

En service (systemd, Docker…), lancer directement `npx tsx --conditions=react-server src/worker/index.ts` (avec les variables d'environnement du service) plutôt que `npm run worker` : `npm run` ne transmet pas toujours SIGTERM au worker, qui ne pourrait alors pas s'arrêter proprement.

Attention : une base PGlite n'est utilisable que par un seul processus. Avec `DATABASE_URL=pglite:…`, le worker a sa propre base, séparée de celle de `npm run dev`. Pour que l'app et le worker partagent les données, utiliser une base PostgreSQL (`DATABASE_URL=postgres://…`).
