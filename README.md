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

Autres commandes : `npm run check` (lint + types + tests), `npm run build`, `npm run mock:xibo` (Xibo simulé, à venir avec T02), `npm run db:generate` (génère une migration SQL après un changement de `src/server/db/schema.ts`), `npm run db:seed` (données de démonstration : 2 clients, 1 admin, écrans, médias, campagnes ; à lancer avec `DATABASE_URL=pglite:./.pglite/dev` pour les garder ; refuse une base PostgreSQL sauf avec `-- --force-postgres`).
