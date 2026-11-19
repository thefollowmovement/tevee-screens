# Journal des sessions

Entrées les plus récentes en haut. Format défini dans `CLAUDE.md`.

## 2026-11-19 21:00 — Session lancée à la main (T02 et T03 en parallèle)
- Tickets fusionnés : T02 — client Xibo et Xibo simulé ; T03 — base de données et isolation des clients. Les deux ont demandé 2 tours : au 1er tour, le relecteur et le testeur ont refusé avec des preuves, au 2e tour tout était corrigé. 710 tests au total, tous verts.
- Ce que les contrôles ont attrapé avant la fusion :
  - T02 : l'app aurait pu créer des doublons dans Xibo (dossiers, médias, campagnes) quand Xibo répond lentement ; une réponse vide aurait pu être prise pour un succès ; le mot de passe API pouvait apparaître dans les journaux ; les grosses vidéos auraient échoué au bout de 15 s.
  - T03 : un écran passé d'un client à un autre gardait les médias et campagnes de l'ancien client ; une campagne à heures fixes pouvait être enregistrée sans heures ; un client pouvait marquer lui-même une diffusion comme « active ».
- Décisions prises : l'app ne renvoie jamais une création ou une suppression à Xibo si Xibo a pu la recevoir, elle signale « à vérifier » ; un écran encore utilisé dans des campagnes ne peut pas changer de client ; les reprises des revues sont réparties dans les tickets T04, T05, T06, T07, T10 et T14 du backlog.
- À vérifier par Mehdi sur le vrai Xibo (rien d'urgent, l'app n'y est pas encore branchée) : la liste complète est dans `docs/xibo-api.md`, section « À vérifier ». Les plus importants : l'adresse `XIBO_URL` doit être l'adresse finale en https (toute redirection est refusée) ; est-ce qu'un objet existe quand même dans Xibo après une erreur ou un délai dépassé ?
- Prochain ticket : T04 — connexion et rôles (puis T05 « Mes écrans » et T07 « Médiathèque », qui pourront avancer en parallèle).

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
