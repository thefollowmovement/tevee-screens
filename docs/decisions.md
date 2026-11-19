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
