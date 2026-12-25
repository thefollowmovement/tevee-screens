# Tevee Screens

Interface simple et multi-clients pour piloter les écrans d'affichage dynamique Tevee, branchée sur Xibo.

- Ce que fait l'app : `docs/produit.md`
- **Installer sur un serveur et mettre à jour : `docs/installation.md`**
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

Autres commandes : `npm run check` (lint + types + tests), `npm run build`, `npm run mock:xibo` (Xibo simulé), `npm run db:generate` (génère une migration SQL après un changement de `src/server/db/schema.ts`), `npm run db:migrate` (met la base de `.env.local` à jour : indispensable avec PostgreSQL, à l'installation et à chaque nouvelle version), `npm run backup` et `npm run restore` (sauvegarde et restauration, PostgreSQL seulement : voir `docs/installation.md`), `npm run db:seed` (données de démonstration : 2 clients, 1 admin, écrans, médias, campagnes ; à lancer avec `DATABASE_URL=pglite:./.pglite/dev` pour les garder ; refuse une base PostgreSQL sauf avec `-- --force-postgres`).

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

Il lit `DATABASE_URL` dans `.env.local` et refuse une base en mémoire (le compte serait perdu). Relancé avec le même e-mail, il remplace le mot de passe (et déconnecte les appareils de ce compte). Pour une base PostgreSQL, lancer d'abord `npm run db:migrate`, puis ajouter `-- --force-postgres`. En production (l'app refuse de démarrer sinon) : `BETTER_AUTH_SECRET` = valeur aléatoire d'au moins 32 caractères, `BETTER_AUTH_URL` = adresse publique en `https://`. Derrière un proxy (nginx, Caddy…), mettre `TRUSTED_PROXY_HOPS=1` pour que la limitation des tentatives voie la vraie adresse IP des visiteurs (voir `.env.example`).

### Parcours de bout en bout (Playwright)

```bash
npm run build
npx playwright install chromium         # ou, si le téléchargement échoue :
PLAYWRIGHT_CHROME_PATH=/usr/bin/google-chrome npm run e2e
```

Le serveur de test démarre sur le port 3106 (`E2E_PORT=… npm run e2e` pour en changer).

## Lancer le worker (synchro des écrans, captures, tâches)

Le worker est un processus à part : toutes les minutes il lit l'état des écrans dans Xibo et met la base à jour, et entre deux synchros il exécute les tâches en attente (captures d'écran…), une à la fois. Les vidéos sont préparées (ffmpeg) dans une deuxième file, en parallèle, une à la fois aussi : une longue conversion ne retient ni les autres tâches ni la synchro. Avec le Xibo simulé, dans deux terminaux :

```bash
npm run mock:xibo   # terminal 1 : Xibo simulé sur http://127.0.0.1:4010
npm run worker      # terminal 2 : lit .env.local (copie de .env.example), puis tourne en boucle
```

Ctrl+C arrête le worker proprement (la tâche en cours de chaque file se termine d'abord, un e-mail d'alerte en cours d'envoi est attendu 20 s au plus ; un deuxième Ctrl+C force l'arrêt). **Un seul worker par base PostgreSQL** : un deuxième worker lancé sur la même base s'arrête tout de suite avec le message « Un autre worker tourne déjà sur cette base : arrêt. » Réglages dans `.env.example` : `WORKER_SYNC_INTERVAL_MS`, `WORKER_JOB_POLL_MS`, `SCREEN_OFFLINE_AFTER_MIN`, `STORAGE_DIR`.

**Surveillance** : l'adresse `/api/sante` de l'application (par exemple `https://ecrans.example.com/api/sante`, sans connexion) répond 200 quand l'application, la base, le worker et Xibo vont bien, 503 sinon. C'est la seule façon d'être prévenu quand le worker lui-même est arrêté (toutes les alertes viennent de lui) : la faire surveiller par la surveillance intégrée de l'hébergeur (de type adresse web, qui lit le code de réponse), une vérification toutes les 1 à 5 minutes, alerte après 2 ou 3 échecs de suite : marche à suivre dans `docs/installation.md`, étape 11. Elle ne dit pas ce qui est en panne : la page `/admin` le dit.

Stockage (`STORAGE_DIR`) : l'app et le worker doivent utiliser le **même** dossier. Le worker y fait le ménage au plus une fois par heure : fichiers d'envoi abandonnés (`media/incoming`, plus de 24 h) et, avec PostgreSQL, fichiers de médias, vignettes et captures que plus aucune ligne de la base ne référence depuis plus de 7 jours. **Un `STORAGE_DIR` pour une seule base** : deux installations (par exemple préproduction et production) qui partageraient le même dossier avec deux bases différentes s'effaceraient mutuellement leurs fichiers. Après la restauration d'une vieille sauvegarde de la base, restaurer aussi le stockage du même moment (voir `docs/decisions.md`, T35).

**Dépendances du worker** : `npm run worker`, `npm run backup` et `npm run restore` lancent Node directement avec le chargeur `tsx` (`node --conditions=react-server --env-file-if-exists=.env.local --import tsx …`, un seul processus). Depuis T104, `tsx` est une dépendance ordinaire du projet : une installation `npm ci --omit=dev` le garde. Sur la machine qui construit l'application, installer quand même avec `npm ci` complet : `npm run build` a besoin des outils de développement.

Services systemd prêts à copier : `docs/installation.md`. En service (systemd, Docker…), lancer directement `node --conditions=react-server --import tsx src/worker/index.ts` (la commande de `npm run worker`, sans npm) avec `NODE_ENV=production` et les variables d'environnement du service (ou `--env-file=.env.local`, comme les services de `docs/installation.md`) plutôt que `npm run worker` : `npm run` ne transmet pas toujours SIGTERM au worker, et l'arrêt propre serait coupé. Ne pas utiliser non plus l'exécutable `tsx` (`npx tsx …`) : il fait tourner le worker dans un processus enfant qu'il peut tuer net sur une machine chargée. Régler le délai d'arrêt du superviseur à **au moins 30 s + la durée d'une tâche longue** : Docker tue après 10 s par défaut (`stop_grace_period` dans compose, ou `docker stop -t`), systemd après 90 s (`TimeoutStopSec`). Si la connexion du verrou « un seul worker » est perdue (PostgreSQL redémarré), le worker s'arrête avec le code 1 : il doit être relancé par le superviseur (`Restart=always` pour systemd, `restart: always` pour Docker).

Attention : une base PGlite n'est utilisable que par un seul processus. Avec `DATABASE_URL=pglite:…`, le worker a sa propre base, séparée de celle de `npm run dev`. Pour que l'app et le worker partagent les données, utiliser une base PostgreSQL (`DATABASE_URL=postgres://…`).
