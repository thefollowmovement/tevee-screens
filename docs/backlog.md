# Backlog

Tenu par le Chef de projet. Statuts : **À faire** · **En cours** · **Fait** · **Bloqué** (avec raison).
Un ticket = une branche `feat/Txx-slug` = une fusion dans `develop`. Trop gros pour une session → le découper ici (T05a, T05b…).

| # | Ticket | Dépend de | Statut |
|---|---|---|---|
| T01 | Initialiser le projet | — | Fait (2026-11-19) |
| T02 | Client Xibo + Xibo simulé | T01 | Fait (2026-11-19, 2 tours) |
| T03 | Base de données et isolation des clients | T01 | Fait (2026-11-19, 2 tours) |
| T04 | Connexion et rôles | T03 | Fait (2026-11-20, 3 tours) |
| T05a | Worker : synchro des états des écrans + capture | T02, T03 | Fait (2026-11-19, 2 tours) |
| T05b | Page « Mes écrans » (lecture seule) | T05a, T04 | Fait (2026-11-20, 3 tours) |
| T06a | Attribution d'un écran : job de préparation Xibo (moteur) | T05a | Fusionné avec T06f le 2026-11-23 (avait été bloqué, 3 tours) : verrou ESLint contournable par import dynamique ou réexport hors de `src/app/` ; branche poussée `feat/T06a-preparation-ecran` |
| T06c | Verrou d'import du module d'attribution interne (suite de T06a, fusionnée avec lui) | T06a | Fusionné avec T06f le 2026-11-23 (avait été bloqué, 3 tours) : le verrou par règles ESLint sur le texte des imports reste contournable (gabarit échappé dans `import()`, route Next dans un dossier `test-utils`, antislash) ; branche poussée `feat/T06c-verrou-attribution` |
| T06d | Verrou d'import par résolution TypeScript (test d'architecture) — reprend T06a + T06c | T06c | Fusionné avec T06f le 2026-11-23 (avait été bloqué, 3 tours) : relecteur APPROUVÉ, QA REFUSÉ — 3 contournements prouvés par build via `next.config.ts` (`turbopack.rules` avec chargeur maison ou `as: "*.js"`, clé calculée) ; branche poussée `feat/T06d-verrou-resolution` |
| T06e | Configuration Next verrouillée par liste blanche exacte (suite de T06d) | T06d | Fusionné avec T06f le 2026-11-23 (avait été bloqué, 3 tours) : régression CSS (faux commentaire dans une chaîne masquant un `@plugin`) et `import.meta.glob` non vu ; branche poussée `feat/T06e-config-next` |
| T06f | Clôture du verrou (décision de Mehdi : couper court) — fusionne T06a → T06f ensemble | T06e | Fait (2026-11-23, 3 tours, fusion par exception décidée par Mehdi : 2 trous connus en T14) |
| T06b | Admin : vue d'ensemble, clients, attribution (interface) | T06f, T04 | Fait (2026-11-24, 2 tours) |
| T07a | Médiathèque : envoi, contrôles, job d'envoi vers Xibo (moteur) | T05a | Fait (2026-11-20, 3 tours) |
| T07b | Médiathèque : interface | T07a, T04 | Fait (2026-11-20, 1 tour) |
| T08a | Publier : tâche de synchronisation de la playlist + suivi en 3 étapes (moteur) | T06b, T07b | Fait (2026-11-24, 3 tours) |
| T08b | Modifier un écran : interface (liste réordonnable, durées, périodes, ajout depuis la médiathèque, Annuler/Publier, suivi en 3 étapes, capture) | T08a | Fait (2026-11-24, 3 tours) |
| T08c | Reprises T08a/T08b (test fragile, saisie refusée conservée, messages, dates, étapes remises à zéro, raison d'un refus) + colonne admin « Dernière publication » | T08b | Fait (2026-11-24, 1 tour) |
| T08d | Dépôt d'un fichier depuis l'ordinateur/téléphone directement sur la page « Modifier un écran » + reprises restantes (équité de la file, glisser au doigt, e2e « refus puis Annuler ») | T08c | Fait (2026-11-24, 2 tours) |
| T09a | Campagnes : règles de diffusion (validation du formulaire, conversion en événements Xibo, occurrences en heure de Paris, état « En diffusion / Prochaine / Terminée », phrase « En clair ») — fonctions pures | T08d | Fait (2026-11-25, 2 tours) |
| T09b | Campagnes : service (créer, modifier, pause, reprise, dupliquer, supprimer, avec la garde) + tâche `sync_campaign` (contenu et événements dans Xibo, mise à jour des événements existants) + Xibo simulé | T09a | En cours (tour 3 : développeur — événement perdu sur un ancien contenu en pause + décisions à jour) — branche `feat/T09b-service-campagnes` |
| T09c | Campagnes : interface — liste à onglets, actions Modifier · Pause/Reprendre · Dupliquer · Supprimer, formulaire créer/modifier avec phrase « En clair », état de la mise à jour sur les écrans | T09b | En cours (tour 2 : développeur — message de la dernière action d'une ligne) — branche `feat/T09c-interface-campagnes` |
| T09d | Campagnes : aperçu de la semaine dans le panneau « En clair » + reprises T09a pour l'interface (année dans « Prochaine », message « déjà terminée » visible, 24:00/minuit, emojis composés selon la réponse de Mehdi) | T09c | À faire |
| T10 | Diffusion express | T09d | À faire |
| T11 | Planning semaine | T09d | À faire |
| T12 | Alertes + journal d'audit | T05 | Fait (2026-11-20, 3 tours) |
| T13 | Réconciliation base ↔ Xibo | T09c | À faire |
| T14 | Durcissement (sécurité, fuseaux, mobile) | T10, T11 | À faire |

---

## T01 — Initialiser le projet
- Next.js (App Router) + TypeScript strict + Tailwind + ESLint, police Albert Sans, couleurs Tevee en variables (voir `CLAUDE.md`).
- Drizzle + PGlite pour dev/tests, configuration Postgres pour la prod via `DATABASE_URL`.
- Vitest configuré. Scripts : `dev`, `build`, `lint`, `typecheck`, `test`, `check` (= lint + typecheck + test), `mock:xibo`.
- `.env.example` complet (valeurs factices). README : comment lancer en local en 3 commandes.
- **Critères** : `npm run check` vert ; la CI GitHub (`.github/workflows/ci.yml`) passe ; page d'accueil qui affiche « Tevee Screens » aux couleurs Tevee.

## T02 — Client Xibo + Xibo simulé
- `src/server/xibo/` : client typé (fetch), OAuth2 `client_credentials` avec cache et renouvellement du token, encodage formulaire (PUT en `x-www-form-urlencoded`), pagination, retries avec backoff sur 5xx/réseau (pas sur 4xx), erreurs typées avec message lisible.
- Fonctions pour les endpoints de `docs/xibo-api.md` (au minimum : about, display, displaygroup + collectNow + assign, playlist + assign/order/widget, library upload/list/delete, layout/fullscreen + publish, schedule CRUD, daypart, folders, requestscreenshot).
- `mock-xibo/` : serveur Node avec état en mémoire, mêmes routes, injection de pannes pilotable (500, délai, token expiré, écran hors ligne), jeu de données de départ (3 écrans dont 1 hors ligne).
- Test qui vérifie que chaque route et chaque nom de paramètre envoyé par le client existe dans `docs/xibo/swagger.json`.
- **Critères** : tests d'intégration client ↔ mock verts ; renouvellement du token testé ; aucun secret ni URL réelle.

## T03 — Base de données et isolation des clients
- Tables : `clients`, `users` (rôle admin/client, client_id), `screens` (client_id, nom affiché, xibo display_id, display_group_id, playlist_id, layout_id, campaign_id, dernier état), `media` (client_id, xibo media_id, type, taille, vignette), `screen_items` (écran, média, ordre, durée, période), `campaigns` (+ règles de récurrence, mode, état, ids d'événements Xibo), `jobs` (type, étapes, statut, erreur, tentatives), `alerts`, `audit_log`.
- Garde d'accès centralisée : toute requête de données passe par une fonction qui exige le contexte utilisateur et filtre par client (l'admin voit tout).
- **Critères** : migrations ; tests prouvant qu'un client ne peut lire/modifier aucune ligne d'un autre client, sur chaque table.
- Reprises de la revue T01 : `import "server-only"` dans `src/server/db/` ; règle écrite dans `docs/decisions.md` : jamais de `"use cache"` sur une lecture de données client sans `clientId` en argument explicite (sinon fuite entre clients) ; `serverExternalPackages: ["@electric-sql/pglite"]` dans `next.config.ts` si le wasm de PGlite pose problème ; dossier des migrations résolu sans dépendre de `process.cwd()`.

## T04 — Connexion et rôles
- better-auth email + mot de passe ; création du premier admin par script (`npm run create-admin`).
- Admin : « Ouvrir l'espace » d'un client → bandeau permanent « Vous êtes dans l'espace de X — Quitter », actions tracées dans l'audit avec l'admin réel.
- **Critères** : pages protégées ; un client non connecté est redirigé ; tests des rôles ; bandeau testé.
- Exigé par la revue T01 : police Albert Sans **auto-hébergée** (`@fontsource-variable/albert-sans` ou woff2 + `next/font/local`), plus de police système de secours visible.
- Reprises T03 : la construction du contexte d'accès vérifie que l'utilisateur et son client sont **encore actifs** en base, et qu'un `actingAsClientId` désigne un client existant et actif (sinon refus) ; better-auth écrit dans `users` en respectant l'index unique `lower(email)`.


## T05 — Synchro des états + « Mes écrans » (découpé en T05a worker / T05b page)
- Worker (`src/worker/`) : toutes les 60 s, `GET /display` → met à jour l'état des écrans en base (en ligne/à jour, téléchargement, hors ligne si dernier contact > 10 min).
- Page « Mes écrans » conforme à la maquette (cartes, voyants, alerte hors ligne, bouton capture qui déclenche `requestscreenshot`).
- **Critères** : états corrects contre le mock (dont écran hors ligne) ; un client ne voit que ses écrans ; responsive téléphone.
- Reprises T02/T03 : ne jamais déclarer un écran disparu sur une seule lecture de la liste Xibo ; le worker n'exécute les jobs `prepare_screen`, `sync`, `reconcile` que s'ils ont été créés par l'admin ou le système ; il relit chaque identifiant du payload via la garde avec un contexte limité à `job.clientId`.

## T06 — Admin : clients, attribution d'un écran
- Vue d'ensemble admin (chiffres clés, tableau clients) ; création de client et d'utilisateurs.
- « Nouvel écran détecté » : displays autorisés non attribués → attribution à un client → job qui prépare l'écran dans Xibo (dossier, display group, playlist, layout plein écran, événement toujours), avec étapes visibles et reprise sur échec.
- **Critères** : job idempotent (relancé après une panne au milieu, il ne crée pas de doublons) ; testé avec pannes injectées.
- Reprises T02/T03 : ajouter au client Xibo les lectures `GET /displaygroup`, `/playlist`, `/layout`, `/campaign` ; sur une erreur `resultatIncertain`, retrouver l'objet dans Xibo (nom/dossier) avant de recréer (tester avec la panne `afterHandler` du mock) ; à la réattribution d'un écran, vider aussi sa playlist **dans Xibo**, remettre à zéro son nom affiché et sa dernière capture, verrouiller la ligne (`SELECT … FOR UPDATE`).

- Reprises T06b (à faire plus tard) : **invitation par e-mail** d'un nouvel utilisateur (lien de choix du mot de passe) avec le réglage SMTP de T12, à la place du mot de passe initial affiché une fois à l'admin ; changement de mot de passe par l'utilisateur lui-même ; colonne « Dernière publication » du tableau des clients à remplir avec T08 ; page « Tous les écrans » filtrable (aujourd'hui : écrans par client, et écrans non attribués sur la vue d'ensemble) ; bouton admin « Nouveau mot de passe initial » pour un utilisateur (en attendant l'invitation par e-mail) ; confirmation avant « Désactiver le client » et avant « Désactiver » un utilisateur ; anti double envoi côté serveur pour « Créer le client » (aujourd'hui seul le bouton est désactivé pendant l'envoi) ; dans `failure()` des actions admin, remplacer le test `error.message.startsWith("Client")` par un marqueur dédié sur l'erreur ; envelopper l'erreur base de `createClientUserWithPasswordHash` (l'empreinte du mot de passe pourrait apparaître dans les journaux).

## T07 — Médiathèque
- Import glisser-déposer, validation type/taille, recompression vidéo (ffmpeg) si disponible, upload vers Xibo (`POST /library`) dans le dossier du client, vignettes, suppression protégée si utilisé.
- **Critères** : fichiers refusés avec message clair ; isolation testée ; upload en échec → job en échec visible.
- Reprise T03 : `thumbnailPath` généré uniquement côté serveur.

## T07b — reprises de la revue T07a
- Retirer ou rendre interne `data.media.markDeleting` (plus utilisé, un client bloquerait son média sans tâche).
- Afficher « suppression en cours / en échec » avec un bouton « Réessayer la suppression » ; pour l'admin, un bouton qui appelle `unmarkDeleting` après vérification dans Xibo.
- En-tête `X-Content-Type-Options: nosniff` sur les fichiers servis ; suggestions non bloquantes de la revue (métadonnées vidéo, vidéos très courtes, sortie d'erreur ffmpeg non vide sur de vraies vidéos de téléphone, PNG/WebP coupés, `MOV_NEEDS_CONVERSION`).
- T13 : détecter un écran relié à un média que Xibo n'a plus (limite connue du DELETE retardé par le réseau).

## T08 — Modifier un écran + Publier avec suivi (découpé en T08a moteur / T08b interface)
- Découpage (2026-11-24) : **T08a** = modèle « contenu demandé » d'un écran en base (éléments, ordre, durées, périodes) écrit par la garde, tâche `publish` (diff minimal vers la playlist Xibo → collectNow → attente `mediaInventoryStatus=1` avec délai → capture), écran hors ligne → « en attente » ; **T08b** = page « Modifier un écran » de la maquette (glisser-déposer accessible au clavier, ajout depuis la médiathèque, brouillon, barre « N modifications pas encore publiées », suivi en 3 étapes).
- Découpage (2026-11-24, session du soir) : **T08b** = la page elle-même (liste, ordre au clavier et à la souris, durées, périodes, retrait, ajout depuis la mini médiathèque, barre « N modifications » avec Annuler et Publier, suivi en 3 étapes, capture « À l'écran en ce moment ») ; **T08c** = les « Reprises T08a » ci-dessous, l'import d'un fichier depuis l'ordinateur/téléphone directement dans la zone de dépôt, et la colonne admin « Dernière publication ».
- Page conforme à la maquette : liste réordonnable (glisser-déposer accessible au clavier), durées, périodes, ajout depuis la médiathèque, brouillon local, bouton Publier.
- Publier = job : synchroniser la playlist Xibo (ajouts, retraits, durées, ordre, expirations) → collectNow → attendre `mediaInventoryStatus=1` (timeout) → demander une capture. Les 3 étapes de suivi affichées.
- **Critères** : diff minimal envoyé à Xibo ; échec à chaque étape testé ; écran hors ligne → « en attente », pas d'échec.

- Découpage (2026-11-24, 22 h) : T08c trop gros pour une session → **T08c** = le test fragile, toutes les « Reprises T08a » sauf l'équité de la file, les « Reprises T08b » sauf le glisser-déposer au doigt et l'e2e « refus puis Annuler », et la colonne admin « Dernière publication » ; **T08d** = le dépôt d'un fichier directement sur la page, l'équité de la file, le glisser-déposer au doigt, l'e2e « refus puis Annuler ». La question à Mehdi (publication en attente qui part avec la liste la plus récente) reste ouverte : on ne change pas ce comportement sans sa réponse.
- T08d (2026-11-24) : faits = dépôt d'un fichier sur la page + test « refus puis Annuler » ; **l'équité de la file des tâches et le glisser-déposer au doigt passent en T14** (sur téléphone, les boutons Monter/Descendre suffisent).
- T08d (2026-11-24, tour 2) — reprises non bloquantes de la relecture à faire au passage ou en T14 : remettre le commentaire « Condition « l'élément est sur un écran du périmètre » » au-dessus de `itemInScope` (`src/server/auth/repositories/screen-items.ts`) ; `assertIdentifier(screenId, "écran")` au début de `addOnce` ; `mediaStateById` pourrait filtrer les types de tâches dans la requête ; déplacer `SAVE_FAILED` au-dessus du commentaire de `uploadFile` (`import-zone.tsx`) ; test QA dédié manquant : `addOnce` refuse un média en suppression ou d'un autre client, `add` volontaire en double possible ; le verrou anti-doublon (`SELECT … FOR UPDATE`) n'est prouvé que sur PGlite (une seule connexion). Si le commerçant quitte la page pendant la préparation, le média reste dans la médiathèque sans être ajouté à l'écran (à arbitrer : « ajout en attente » enregistré en base ?).
- Reprises T08b (revue et QA, à faire en T08c) :
  - **Test fragile à corriger en premier** : `src/app/(client)/ecrans/[id]/modifier-ecran.test.tsx` (vers la ligne 311) vérifie que le HTML de la page ne contient pas « 500 » ; un identifiant tiré au hasard (ex. `…-35005c…`) ou une heure en `.500Z` le fait échouer de temps en temps (vu une fois au contrôle final du 2026-11-24). Le contrôle doit porter sur le texte visible, pas sur les attributs.
  - Une saisie refusée dans « Modifier la durée et la période » est oubliée dès qu'on déplace un élément ou qu'une publication se termine (la version de l'élément change) : le commerçant doit retaper sa correction (pas de perte de données). Faire porter la version seulement sur les réglages visibles.
  - Moteur T08a (`src/worker/jobs/publish.ts`, `publishOnce`) : pendant qu'une publication attend un écran hors ligne, chaque nouvel essai renvoie la liste **actuelle** ; une modification faite pendant l'attente part donc sans clic sur « Publier » et le compteur retombe à 0. À confirmer comme voulu (sinon corriger) — question pour Mehdi.
  - Avertir quand la fin d'une période est déjà passée (l'élément ne passera jamais) ; seule la première 02:30 du 25 octobre peut être choisie dans le formulaire ; une durée « 1e3 » passe le contrôle du navigateur mais est refusée par le serveur (message lisible) ; le message « date pas valide » mentionne l'an 2000 même pour un 30 février ; texte d'avertissement d'« Annuler » trop prudent quand la publication n'a pas encore démarré ; le rafraîchissement automatique s'arrête après 20 min même si une publication attend un écran hors ligne ; glisser-déposer seulement à la souris (sur téléphone : boutons Monter/Descendre) ; ajouter un test de bout en bout « refus puis Annuler » sur un écran déjà publié.
- Reprises T08a (revue et QA, à faire avec T08b ou T14) : remettre à zéro les étapes affichées quand une publication repasse « à faire » ; afficher au commerçant la raison précise d'un refus du worker (média passé « en suppression ») au lieu de « n'a pas pu être envoyé » ; colonne « Dernière publication » de l'admin à remplir avec `screens.published_at` ; refuser les dates de période avant 2000 (un début au 01/01/1970 01:00 est renvoyé à chaque publication) et aligner le message « au plus tard le 31 décembre 2037 » (le 01/01/2038 00:00 est accepté) ; `runner.ts` : documenter qu'une valeur conditionnelle de `onlyIfPayload` ne doit jamais être un JSON `null` ; une tâche remise « à faire » passe devant les tâches plus récentes (équité de la file si un commerçant republie sans arrêt) ; `getScreenContent` lit toute la médiathèque au lieu des seuls médias de l'écran ; message « écran pas encore prêt » en double (worker et dépôt).

## T09 — Campagnes
- Formulaire et liste conformes à la maquette ; conversion des règles (une fois / tous les jours / certains jours, plage, période, remplacer/rotation) en événements Xibo (voir `docs/xibo-api.md`) ; pause (suppression des événements, conservation en base), reprise, duplication, suppression.
- Phrase « En clair » générée.
- **Critères** : tests de conversion couvrant chaque cas, dont changement d'heure ; isolation ; édition = mise à jour des événements existants.
- **Découpage (2026-11-25, 2e)** : T09c (interface) trop gros pour une session → T09c = liste + actions + formulaire avec phrase « En clair » ; T09d = aperçu de la semaine + reprises T09a pour l'interface.
- **Découpage (2026-11-25)** : T09a = règles pures (module `src/server/campaigns/`, réutilisé par T09b, T09c et le planning T11) ; T09b = service + tâche Xibo ; T09c = interface.
- Reprises T09a pour T09b : le service ne passe aux fonctions de `src/server/campaigns/` que des règles validées (`parisInstant` lève une erreur pour une date avant 2000 venant de la base) ; nom de campagne envoyé à Xibo : vérifier qu'un emoji ou une espace insécable passe.
- **État de T09b au 2026-11-25 (fin de session)** : tour 1 → relecteur CHANGEMENTS DEMANDÉS, QA REFUSÉ. Tour 2 du développeur fait et poussé (dernier commit a3c6f70) : (1) événements Xibo non enregistrés en base supprimés en pause, après synchro et à la suppression (`removeUnrecordedEvents`) ; (2) recliquer « Pause »/« Reprendre » relance la synchro même si le statut est déjà le bon ; (3) message d'échec sans « Nouvel essai automatique » ; (4) `jobs.create` refuse `sync_campaign` pour un client, `findActiveCampaignJob` filtre par client, migration 0009 régénérée (index par client) ; (5) média en cours de suppression refusé à la modification et à la reprise. **Prochaine étape : relecture + QA du tour 2.** Avant : relancer `npx vitest run src/server/auth mock-xibo` (pas relancés en entier après les derniers commits), et faire vérifier par le relecteur la modification de 2 tests « contexte nul / indéfini » de `src/server/auth/isolation.qa.test.ts` (ne doivent pas être affaiblis). À écrire dans `docs/decisions.md` (section T09b) : index par client, refus de `sync_campaign` dans `jobs.create` pour un client, nouveau clic Pause/Reprendre qui relance la synchro.
- Reprises T09b (backlog, non bloquant) : méthodes génériques `create`/`update`/`delete`/`setMedia`/`setScreens` de la garde des campagnes encore ouvertes sans tâche (T09c ne doit utiliser que le service ; à restreindre) ; `ensureContent` réutilise une campagne Xibo trouvée par son nom sans recontrôler ses layouts ; même faiblesse d'isolation que (4) pour `publish` (`findActivePublishJob`, `jobs_publish_active_idx`, et `jobs.create` générique ouvert aux clients pour les autres types) → ticket à part en T14 ; écran réattribué alors qu'une campagne le vise : `data.screens.get` lève NotFound (message non maîtrisé) ; retirer un écran d'une campagne efface le lien en base avant que l'événement Xibo soit supprimé (sans fuite : la préparation de l'écran pour l'autre client le retire) ; petite duplication (`Steps`, lecture médias/écrans).
- Reprises T09a pour T09c (interface) : afficher l'année dans « Prochaine : … » quand elle diffère de l'année en cours (sinon « jeu. 25 nov. » se lit comme aujourd'hui) ; le message « Cette campagne serait déjà terminée. » est rattaché au champ date de fin même quand il est vide → l'afficher à un endroit visible ; **décision à prendre** : les emojis composés (👨‍👩‍👧, 👩‍🍳, 🏳️‍🌈, drapeau de l'Écosse) sont refusés dans le nom (« caractère non autorisé ») à cause du caractère de liaison invisible — proposition : l'accepter entre deux emojis seulement ; phrase « En clair » d'une campagne « une seule fois » sur plusieurs jours qui finit à 24:00 (« jeudi à 24:00 ») à rendre cohérente avec « minuit ».
- Reprises T09a pour T14 : normaliser le nom en NFC (comme les médias) ; refuser les noms qui s'affichent vides (U+3164, U+2800, accent combinant seul, usage privé) et les demi-caractères isolés (`isWellFormed`) ; `campaignState` avec une date « maintenant » invalide rend « Terminée » au lieu d'une erreur ; `vitest.config.ts` impose `TZ=Europe/Paris`, donc `TZ=… npx vitest` ne teste jamais un autre fuseau : ajouter, comme pour les campagnes, un test qui change le fuseau à chaud pour `src/server/publish/period.ts` et les autres modules de dates.

## T10 — Diffusion express
- Parcours en 3 étapes de la maquette ; événement prioritaire max avec fin ; collectNow ; retour automatique ; annulation possible.
- **Critères** : publiée en moins de 3 actions depuis l'accueil ; écrans hors ligne non cochés par défaut ; testée sur mobile.
- Reprise T03 : annuler une diffusion lance le job qui retire l'événement Xibo ; une diffusion déjà terminée ou en échec ne peut pas être « annulée ».

## T11 — Planning semaine
- Vue semaine depuis notre base, filtre par écran, ligne maintenant, navigation semaines.
- **Critères** : cohérent avec les campagnes (mêmes règles de récurrence), testé autour d'un changement d'heure.

## T12 — Alertes + journal d'audit
- Alerte quand un écran est hors ligne > 10 min, quand un job échoue ; affichage client et admin ; e-mail à l'admin (fournisseur SMTP configurable, désactivé si non configuré).
- Journal d'audit consultable par l'admin.
- Reprise T05b : une fois l'alerte « écran hors ligne » réellement envoyée à l'équipe Tevee, remettre « L'équipe Tevee est prévenue. » dans le bandeau hors ligne de « Mes écrans » (`OfflineAlert`, `src/app/(client)/ecrans/page.tsx`) et purger les vieilles tâches `screenshot` (la page les relit toutes).

## T13 — Réconciliation base ↔ Xibo
- Job périodique qui compare ce que notre base attend et ce que Xibo contient (playlists, événements) et signale les écarts à l'admin (pas de correction automatique en V1).

## T14 — Durcissement
- **EN PREMIER (exception de fusion T06f, Mehdi 2026-11-23)** : n'accepter `import.meta.url` qu'en 2e argument de `new URL(...)` / `URL.parse(...)` avec le `URL` global, et `fileURLToPath(import.meta.url)` seulement si `fileURLToPath` est importé de `node:url` ; repasser en `it` les 4 `it.fails` correspondants (`src/architecture/cloture-verrou.t06f*.test.ts`). Relire aussi la liste exacte `EXACT_IMPORT_EXCEPTIONS` (4 tests de `src/app` vers `mock-xibo/server.ts`).
- Reprises T12 : arrêt du worker — attendre ou abandonner les envois d'e-mail en cours avant de fermer la base (sinon un e-mail peut repartir une fois) ; doublon d'e-mail possible si le serveur SMTP reçoit le message mais ne confirme pas avant 4 min (limite du protocole, à documenter) ; corriger dans la décision T12 la marge d'horloge tolérée entre workers (1 min, pas 4) ; verrou « un seul worker » (`pg_try_advisory_lock`) ; alertes `job_failed` des tâches sans écran ni média (campagnes, diffusions) à fermer automatiquement en T09/T10 ; `e2e/mediatheque.spec.ts` sensible à la charge de la machine (délai de 5 s sur la fenêtre de confirmation).
- Reprises T06b (revue et QA) : `ouvrirEspace` (`src/app/admin/actions.ts`) → `openClientSpace` interroge la base sans `assertIdentifier` : un identifiant avec caractère nul donnerait probablement une erreur PostgreSQL au lieu d'un refus (à confirmer par un test) ; `users.update` ne contrôle pas les caractères de contrôle de `email`/`name` (à faire quand une interface permettra de les modifier) ; messages d'erreur de `createClientUser` écrits en double (service et garde) → constantes partagées.
- Environnement de test : sur certaines machines, un second `ffmpeg` dans `/usr/local/bin` (même version affichée) fait échouer 7 tests médias (T07a) ; ils passent avec `/usr/bin/ffmpeg` en tête du `PATH` (`PATH=/usr/bin:$PATH npm run check`). À rendre robuste : chemin de ffmpeg/ffprobe réglable, et tests qui vérifient l'outil utilisé.
- Reprises T07b : `isSameOrigin` ne doit lire `X-Forwarded-Host` que si `TRUSTED_PROXY_HOPS > 0` ; après « Débloquer », la carte du client doit repasser à « Prêt » ; borner la lecture des tâches d'envoi/suppression (`listLibrary`) et de capture ; lire la taille d'un fichier servi après l'avoir ouvert ; limite d'envois simultanés et d'espace disque par client ; nettoyage des fichiers `.part` laissés par un arrêt brutal ; importer les constantes de messages du worker au lieu de les recopier ; pas de lecture par plages (`Range`) pour les vidéos (à prévoir en T08 si l'on y lit des vidéos).
- Reprises T05b : le test « recompression lente, bail court » (`src/worker/media-tour2.qa.test.ts`) échoue quand la machine est très chargée (délais de 250 ms) — à rendre indépendant de la charge ; une tâche de capture active de plus de 7 jours n'est plus affichée mais bloque encore l'anti-rebond (lié au worker arrêté, voir T12) ; règle `Symbol.for("tevee." + x)` (concaténation) et `Symbol["for"]` non vues par ESLint (le test d'architecture de T06d devra aussi couvrir `src/server/db/process-singleton.ts`) ; effacer le message du bouton de capture aussi après un échec.
- Revue sécurité complète (isolation, uploads, CSRF, limites de débit), tests fuseaux, revue mobile, performance des listes, messages d'erreur relus.
- Reprises T05a : `pg_try_advisory_lock` pour garantir un seul worker de synchro ; couper la lecture d'une image Xibo au-delà de 10 Mo (aujourd'hui vérifiée après téléchargement) ; retirer les caractères de contrôle du nom d'écran venu de Xibo et alerter l'admin si l'écriture d'un même écran échoue plusieurs tours ; dédoublonnage des alertes par `details.jobId`.
- Reprises T02/T03 : refuser au démarrage un `XIBO_CLIENT_SECRET` trop court ; clé `Symbol.for("tevee.systemDb")` sur `globalThis` pour survivre au rechargement de `next dev` (fait en T05b) ; accélérer la suite de tests (jeux de données partagés).
- Reprises T04 : ne pas appliquer la limite de connexion par adresse IP quand l'IP est « inconnue » (proxy mal réglé) — aujourd'hui tous les visiteurs partageraient alors le même compteur de 30 essais / 15 min.
- Reprises T01 : refuser de démarrer en production si `DATABASE_URL` est absent (sinon base en mémoire perdue au redémarrage) ; n'accepter que `postgres://`/`postgresql://` ou `pglite:` avec un message d'erreur clair ; ajouter `npm run build` à la CI.
