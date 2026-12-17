# Tevee Screens — règles du projet

Ce fichier est lu automatiquement par chaque session Claude qui travaille sur ce dépôt. Il fait foi.

## Le produit en une phrase

Une interface web **ultra simple, multi-clients**, qui permet à chaque commerçant client de Tevee (tevee.fr) de gérer **ses propres écrans** (médias, playlists, campagnes, diffusion express, planning) sans jamais toucher à Xibo, et qui donne à l'admin Tevee (Mehdi) une vue sur tous les clients avec la possibilité d'entrer dans l'espace de n'importe lequel.

- Spécification fonctionnelle : `docs/produit.md`
- Notes API Xibo (version 4.0.13 du client) : `docs/xibo-api.md` — le contrat exact est `docs/xibo/swagger.json`
- Backlog ordonné : `docs/backlog.md`
- Journal des sessions : `docs/journal.md`
- Sessions programmées (toutes les 3 h) : `docs/MODE-AUTONOME.md` (verrou, reprise, leçons pratiques)
- Décisions d'architecture : `docs/decisions.md`

## Architecture (ne pas dévier sans écrire une décision dans `docs/decisions.md`)

```
Navigateur client ──► App Next.js (serveur) + base PostgreSQL ──► API Xibo (OAuth2 client_credentials) ──► écrans
                                   ▲
                    worker (synchro états, jobs de publication, alertes)
```

- **Le navigateur ne parle JAMAIS à Xibo.** Tous les appels Xibo passent par `src/server/xibo/` côté serveur.
- **Notre base est la source de vérité** de « qui possède quoi » et « ce que le client a demandé ». Xibo exécute.
- **Isolation des clients** : toute lecture/écriture passe par une garde centralisée (`src/server/auth/`) qui filtre par `clientId`. Un utilisateur client ne peut JAMAIS voir ou modifier l'écran, le média ou la campagne d'un autre client. Chaque route a un test d'isolation.
- Rôles : `admin` (équipe Tevee, voit tout, peut « ouvrir l'espace » d'un client avec un bandeau visible) et `client` (gérant/employé d'un commerce).
- Chaque écran attribué à un client possède dans Xibo : un display group dédié, une playlist dédiée, un layout plein écran qui contient cette playlist, et un événement « toujours » planifié. Le client ne modifie que la playlist ; les campagnes et diffusions express sont des événements planifiés supplémentaires.
- Les actions longues (publier, envoyer une vidéo, créer une campagne) sont des **jobs** persistés en base, avec étapes, retries et état visible dans l'UI. Jamais de faux « c'est publié ».

## Stack

- Next.js (App Router) + TypeScript strict + Tailwind CSS
- Drizzle ORM ; PostgreSQL en production, **PGlite** (Postgres embarqué) en dev et en tests — même schéma
- Auth : better-auth (email + mot de passe), rôles dans notre base
- Tests : Vitest (unitaires + intégration contre le Xibo simulé) ; Playwright pour quelques parcours de bout en bout si les navigateurs s'installent, sinon on s'en passe et on le note au journal
- Xibo simulé : `mock-xibo/` — petit serveur Node avec état en mémoire qui implémente les endpoints utilisés, avec les mêmes noms de paramètres que `docs/xibo/swagger.json` (un test vérifie cette correspondance)
- Fuseau horaire métier : `Europe/Paris`. Tester explicitement les changements d'heure (dernier dimanche de mars et d'octobre).
- UI : en français, design de la maquette (voir `docs/produit.md`) — couleurs Tevee : noir prune `#0D060B`, prune `#23131E`, rose `#FF488B` (texte foncé dessus), crème `#FBF4E8`, fond `#F8F3F5` ; police Albert Sans. Zones cliquables ≥ 44 px, vrais `<button>`/`<a>`/`<label>`.

## Interdits absolus

1. **Ne jamais pousser sur `main`.** `main` est réservé à Mehdi après test sur le vrai Xibo. On travaille sur des branches `feat/Txx-...` et on fusionne dans `develop`.
2. **Ne jamais appeler un vrai serveur Xibo.** Les sessions automatiques n'ont que le Xibo simulé. Aucune URL de Xibo réel dans le code ou les tests.
3. **Aucun secret dans le dépôt** (identifiants Xibo, mots de passe, clés). Seulement `.env.example` avec des valeurs factices.
4. Ne pas réécrire l'historique de `develop` (pas de force-push), ne pas supprimer de branche d'un autre.
5. Pas de nouvelle dépendance lourde sans une ligne de justification dans `docs/decisions.md`.
6. Ne pas déployer quoi que ce soit.

## L'équipe et la hiérarchie

La **session principale joue le Chef de projet**. Elle ne code pas elle-même : elle planifie, délègue, arbitre et fusionne. Elle délègue avec l'outil Agent aux sous-agents définis dans `.claude/agents/` :

| Rôle | Fichier | Responsabilité |
|---|---|---|
| Chef de projet | (session principale) | Choisit le ticket, écrit le brief, enchaîne les étapes, décide de fusionner, tient le backlog et le journal |
| Développeur | `developpeur` | Implémente le ticket + ses tests, sur la branche du ticket |
| Relecteur | `relecteur` | Revue de code indépendante : critères d'acceptation, sécurité, isolation des clients, lisibilité |
| Testeur QA | `testeur-qa` | Lance toute la suite, ajoute des tests de cas limites, vérifie les parcours contre le Xibo simulé |

### Le cycle d'un ticket (auto-validation)

1. **Chef** : `git fetch` + se placer sur `develop` à jour. Lire `docs/backlog.md` et la fin de `docs/journal.md`. Prendre le premier ticket « À faire » dont les dépendances sont « Fait ». S'il est trop gros pour une session, le découper dans le backlog et prendre la première partie.
2. **Chef** : créer la branche `feat/Txx-slug` depuis `develop`, écrire le brief (contexte, fichiers concernés, critères d'acceptation repris du backlog) et le confier au **Développeur**.
3. **Développeur** : implémente, écrit les tests, lance `npm run check` (lint + typecheck + tests), commit sur la branche.
4. **Relecteur** (contexte neuf, ne voit que le brief et le diff) : rend `APPROUVÉ` ou `CHANGEMENTS DEMANDÉS` avec une liste précise.
5. **Testeur QA** (contexte neuf) : rend `VALIDÉ` ou `REFUSÉ` avec les tests ajoutés et les problèmes trouvés.
6. S'il y a des demandes : retour au Développeur avec la liste exacte, puis nouvelle relecture/QA. **Maximum 3 tours.**
7. **Fusion** uniquement si : Relecteur `APPROUVÉ` + QA `VALIDÉ` + `npm run check` vert sur la branche après rebase sur `develop`. Le Chef fait `git merge --no-ff` dans `develop` et pousse `develop`.
8. Après 3 tours sans accord : pousser la branche telle quelle, marquer le ticket « Bloqué » avec la raison, passer au suivant.
9. **Chef** : mettre à jour `docs/backlog.md` (statut) et ajouter une entrée en haut de `docs/journal.md` (format ci-dessous), commit sur `develop`, push.

Enchaîner les tickets tant que la session a du temps ; en garder une marge pour finir proprement le journal. Un ticket à moitié fait ne se fusionne jamais : on pousse la branche et on l'écrit au journal.

### Format d'une entrée de journal

```
## AAAA-MM-JJ HH:MM — Session automatique
- Tickets fusionnés : T03 (lien commit), …
- Tickets bloqués : T05 — raison
- Décisions prises : …
- À vérifier par Mehdi sur le vrai Xibo : … (liste concrète, pas à pas)
- Prochain ticket : …
```

Écrire le journal en français simple : Mehdi n'est pas développeur de métier et lit ça le matin.

## Commandes

- `npm run dev` — app en local (avec le Xibo simulé)
- `npm run mock:xibo` — lance le Xibo simulé seul
- `npm run check` — lint + typecheck + tests (doit être vert avant toute fusion)

(À créer par le ticket T01 si absentes.)
