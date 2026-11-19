# Journal des sessions

Entrées les plus récentes en haut. Format défini dans `CLAUDE.md`.

## 2026-11-19 19:05 — Session lancée à la main (premier cycle de l'équipe)
- Tickets fusionnés : T01 — projet initialisé (Next.js 16, Tailwind 4, Drizzle + PGlite, Vitest, Node 22). Relecteur : APPROUVÉ sans changement. Testeur QA : VALIDÉ, 48 tests de cas limites ajoutés (53 au total), aucun bug trouvé.
- Tickets bloqués : aucun.
- Décisions prises : police Albert Sans pas encore embarquée (téléchargement bloqué dans l'environnement de travail) → à intégrer au plus tard avec T04 ; options Next `cacheComponents` gardées, avec une règle d'isolation à écrire en T03 ; reprises de la revue ajoutées aux tickets T03, T04 et T14.
- À vérifier par Mehdi sur le vrai Xibo : rien pour ce ticket (il ne touche pas Xibo). Optionnel : sur GitHub, onglet « Actions », vérifier que la CI est verte sur `develop`.
- Prochain ticket : T02 — Client Xibo + Xibo simulé (puis T03, qui peut avancer en parallèle).

## 2026-11-19 — Mise en place
- Création du dépôt, des règles (`CLAUDE.md`), de la spécification (`docs/produit.md`), des notes API Xibo 4.0 (`docs/xibo-api.md`, d'après le swagger du CMS du client), du backlog T01 → T14 et de l'équipe d'agents (Chef de projet, Développeur, Relecteur, Testeur QA).
- Branches : `main` (réservée à Mehdi) et `develop` (intégration automatique).
- Prochain ticket : T01 — Initialiser le projet.
