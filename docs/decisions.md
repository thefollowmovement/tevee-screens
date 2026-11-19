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
