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
- Nouvelles tentatives (2 par défaut, backoff 300 ms → 600 ms), jamais sur 4xx ni sur redirection (3xx) :
  - GET et PUT : sur erreur réseau, délai dépassé, réponse coupée et 5xx ;
  - POST et DELETE : **uniquement** si la connexion n'a pas pu s'établir (ECONNREFUSED, ENOTFOUND, EAI_AGAIN, UND_ERR_CONNECT_TIMEOUT : la requête n'a sûrement pas atteint Xibo). Jamais après un délai dépassé, une coupure après envoi ou un 5xx reçu : Xibo a pu exécuter l'action, la rejouer créerait un doublon (constaté par la QA : événement planifié et média en double) ;
  - la demande de token reste toujours réessayable (elle ne modifie rien) ;
  - option `idempotent` par appel pour déroger à la règle ; `publishLayout` est marqué non idempotent (republier un layout déjà publié échoue).
  - Dans les cas incertains, l'erreur porte `resultatIncertain: true` et un message « l'opération a peut-être été faite, vérifier avant de recommencer ». Les jobs (T06, T07…) doivent alors vérifier l'état dans Xibo avant de recréer.
- Délai maximal : 15 s par appel, 10 min pour un envoi de fichier (`uploadTimeoutMs`), le délai couvre aussi la lecture de la réponse. `redirect: "manual"` partout : une redirection devient une erreur claire (« corrigez XIBO_URL ») au lieu d'être suivie.
- Le secret et le token vivent dans des champs privés (`#…`) : ils n'apparaissent ni dans `console.log`/`inspect` ni dans `JSON.stringify` du client. Tout texte renvoyé par Xibo est nettoyé du secret et du token avant d'entrer dans une erreur.
- Chaque réponse est contrôlée (objet attendu, identifiant entier positif pour une création) : une réponse vide n'est jamais prise pour un succès.
- Listes : si le total annoncé (`X-Total-Count`) change pendant la lecture, on relit depuis le début (2 fois au plus) ; une page identique à la précédente lève une erreur (pagination ignorée par le serveur).
- Xibo simulé écrit en TypeScript et lancé par `tsx` (devDependency, déjà présent via drizzle-kit, ~1 Mo, aucune dépendance à l'exécution de l'app) : on garde un seul langage et le typecheck couvre le mock. Serveur `node:http` natif, multipart lu avec `Request.formData()` de Node (aucune dépendance).
- Le mock est en « mode strict » : un paramètre inconnu de la route renvoie 400 (le vrai Xibo l'ignorerait). Cela attrape les fautes de frappe dans les noms de paramètres. Un corps qui n'est pas un formulaire (JSON…) est refusé en 415.
- `vitest.config.mts` : `testTimeout` de 20 s (les tests PGlite dépassent 5 s quand la machine est chargée).

## 2026-11-19 — T03 : base de données et garde d'isolation des clients
- **Une seule porte vers les données métier : `src/server/auth/`.** Chaque dépôt (`clients`, `users`, `screens`, `screenItems`, `media`, `campaigns`, `expressBroadcasts`, `jobs`, `alerts`, `auditLog`) prend le contexte (`AccessContext`) en premier argument et filtre par client. Une ressource d'un autre client renvoie `NotFoundError` (on ne révèle pas son existence) ; une action interdite par le rôle renvoie `AccessDeniedError`. Les associations (média sur un écran, écran ou média dans une campagne ou une diffusion express) exigent que les deux appartiennent au **même** client, y compris pour l'admin global.
- **Le client Drizzle brut n'est exporté que par `src/server/db/unsafe-system.ts`**, réservé à la garde, au worker (`src/worker/`), aux scripts système et aux tests. Une règle ESLint `no-restricted-imports` bloque son import (et celui des pilotes `postgres`, `@electric-sql/pglite`, `drizzle-orm/pglite`…) partout ailleurs dans `src/` ; un test vérifie la règle. `@/server/db` n'expose plus que le schéma et les types.
- **Admin « en tant que »** : `actingAsClientId` limite l'admin à ce client ; chaque écriture faite via la garde ajoute une ligne au journal d'audit avec l'admin réel (`actor_user_id`), le client ouvert (`acting_as_client_id`) et le client concerné (`client_id`), dans la même transaction.
- **Identifiants Xibo** (display group, playlist, media id, widget id, événements) et **vignette** d'un média (`thumbnailPath`) : écrits seulement par l'équipe Tevee ou le worker, jamais par un client (sinon un client pourrait viser un objet Xibo ou un fichier d'un autre client).
- **Statut d'une diffusion express** : un client la crée toujours « en attente » et peut seulement l'annuler ; les autres statuts reflètent ce que Xibo a fait et sont écrits par le worker ou l'équipe Tevee.
- **Réattribution d'un écran** (`screens.assign`, admin global) : refusée tant que l'écran est visé par une campagne ou une diffusion express de son client actuel ; sinon la liste de ce qui passe sur l'écran est vidée dans la même transaction, et le journal reçoit une ligne par client concerné (« écran retiré » / « écran attribué ») sans l'identifiant de l'autre client. Côté Xibo, la playlist de l'écran devra aussi être vidée par le job de préparation (T06).
- **Suppression d'une ligne encore liée à Xibo** refusée (`ValidationError`) : média avec `xiboMediaId`, diffusion express avec `xiboEventId`, écran avec display group / playlist / layout / campagne Xibo ; campagne avec événements Xibo (clé étrangère RESTRICT). Exception : retirer un élément de la playlist d'un écran reste permis même s'il a un widget Xibo, car c'est une modification du brouillon que la publication (T08) répercute dans Xibo.
- **Jobs** : `type` pris dans une liste fermée (`JOB_TYPES` dans le schéma + contrainte `CHECK` en base). Un client crée ses jobs mais n'écrit jamais leurs étapes ni leur statut. **Le payload et les étapes d'un job sont des données non fiables ; le worker relit chaque identifiant via la garde avec un contexte limité à `job.clientId`.**
- **Défense en profondeur** : dans chaque modification ou suppression, la lecture de contrôle et l'écriture sont dans la même transaction, et l'`UPDATE`/`DELETE` porte lui-même la condition de périmètre client dans son `WHERE`.
- **E-mails** uniques sans tenir compte de la casse (index unique sur `lower(email)`, e-mails enregistrés en minuscules). Display group, playlist et layout Xibo uniques par écran.
- **`npm run db:seed`** refuse toute base qui n'est pas PGlite, sauf avec `npm run db:seed -- --force-postgres`.
- **Suppression** : clients et utilisateurs se désactivent (`active = false`) ; les clés étrangères vers eux sont en `RESTRICT`. Un média utilisé, un écran visé par une campagne ou une campagne qui a encore des événements Xibo ne peuvent pas être supprimés (`RESTRICT`) : il faut d'abord nettoyer côté Xibo. Les éléments d'une playlist, les médias/écrans d'une campagne suivent leur parent (`CASCADE`). Jobs et alertes suivent leur client (`CASCADE`).
- **Dates** : les instants sont en `timestamptz`. Les dates et heures « de calendrier » d'une campagne (`start_date`, `end_date` de type `date`, `start_time`/`end_time` en texte `HH:MM`, `24:00` accepté en fin) sont stockées telles que saisies et s'interprètent en `Europe/Paris` : la conversion en instants (avec les changements d'heure) se fait à la création des événements Xibo (T09).
- **Identifiants** en texte (UUID générés par l'app), compatibles avec better-auth pour `users.id`.
- **`"use cache"` : jamais sur une lecture de données client sans `clientId` en argument explicite** (la clé de cache dépend des arguments : sans `clientId`, deux clients pourraient recevoir la même réponse). En pratique, préférer ne pas mettre en cache les lectures faites via la garde.
- `import "server-only"` dans `src/server/db/` (sauf `schema.ts`, lu par drizzle-kit hors de Next) et `src/server/auth/` ; en test, Vitest remplace ce paquet par un module vide (`src/test-utils/server-only-vide.ts`).
- `serverExternalPackages: ["@electric-sql/pglite"]` dans `next.config.ts` (PGlite charge son wasm à l'exécution).
- Le dossier des migrations est résolu à partir de l'emplacement de `src/server/db/client.ts` (plus de `process.cwd()`), avec un forçage possible par `MIGRATIONS_DIR` si l'app est un jour empaquetée ailleurs. Ne pas écrire `new URL("…", import.meta.url)` pour un dossier : Turbopack le prend pour un fichier à embarquer et le build échoue (vérifié) ; on utilise `path.resolve(path.dirname(fileURLToPath(import.meta.url)), …)`.
- Dépendances ajoutées : `server-only` (quelques octets, recommandé par Next.js) ; `tsx` (dev) pour lancer les scripts TypeScript (`npm run db:seed`) avec les alias `@/` et la condition `react-server`.
