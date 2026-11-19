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

## Connexion

### Comptes de démonstration (en local uniquement)

```bash
DATABASE_URL=pglite:./.pglite/dev npm run db:seed
DATABASE_URL=pglite:./.pglite/dev npm run dev
```

Mot de passe de tous les comptes de démo : `demo-tevee-2026`

| Compte | Rôle |
|---|---|
| `admin@example.com` | admin (équipe Tevee) |
| `gerant@lecomptoir.example.com` | client « Le Comptoir » |
| `contact@boulangerie-martin.example.com` | client « Boulangerie Martin » |

Ce mot de passe n'est posé que dans une base PGlite locale, jamais dans une base PostgreSQL.

### Créer un admin

```bash
npm run create-admin                    # demande l'e-mail et le mot de passe (12 caractères minimum)
npm run create-admin -- --email mehdi@exemple.fr --name "Mehdi"
```

Relancé avec le même e-mail, il remplace le mot de passe (et déconnecte les appareils de ce compte). Pour une base PostgreSQL, ajouter `-- --force-postgres`. En production (l'app refuse de démarrer sinon) : `BETTER_AUTH_SECRET` = valeur aléatoire d'au moins 32 caractères, `BETTER_AUTH_URL` = adresse publique en `https://`. Derrière un proxy (nginx, Caddy…), mettre `TRUSTED_PROXY_HOPS=1` pour que la limitation des tentatives voie la vraie adresse IP des visiteurs (voir `.env.example`).

### Parcours de bout en bout (Playwright)

```bash
npm run build
npx playwright install chromium         # ou, si le téléchargement échoue :
PLAYWRIGHT_CHROME_PATH=/usr/bin/google-chrome npm run e2e
```

Le serveur de test démarre sur le port 3106 (`E2E_PORT=… npm run e2e` pour en changer).

