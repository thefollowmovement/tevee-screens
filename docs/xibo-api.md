# Notes API Xibo (CMS 4.0.13 du client)

Contrat exact : `docs/xibo/swagger.json` (Swagger 2.0, version API « 4.0 », `basePath: /api`, 165 routes). **Toujours vérifier un nom de paramètre dans ce fichier avant de l'utiliser.**

## Généralités

- Base : `${XIBO_URL}/api`
- Authentification : OAuth2. Le swagger ne décrit que le flux `accessCode`, mais le CMS accepte aussi **`client_credentials`** sur `POST /api/authorize/access_token` (`grant_type=client_credentials`, `client_id`, `client_secret`) — c'est ce qu'on utilise (application créée dans Xibo : Applications → Ajouter, « client credentials »). Le token expire (≈ 1 h) : le mettre en cache et le renouveler automatiquement sur 401.
- Corps des requêtes : **formulaire**. `POST` en `multipart/form-data` (upload) ou `application/x-www-form-urlencoded` ; **tous les `PUT` exigent `Content-Type: application/x-www-form-urlencoded`**.
- Listes : paramètres `start` et `length` pour paginer ; tableaux en `nom[]=…` (ex. `displayGroupIds[]`). **Précision (T02)** : `start` et `length` ne figurent dans aucune route du swagger (ce sont des paramètres globaux des listes du CMS) ; le total est attendu dans l'en-tête `X-Total-Count`. Le test de conformité les autorise explicitement sur les `GET` de liste.
- Le compte API doit être un utilisateur Xibo dédié, avec seulement les droits nécessaires, et nos objets rangés dans un dossier Xibo dédié (`/folders`).

## Endpoints utilisés, par fonctionnalité

### États des écrans
- `GET /display` — filtres utiles : `displayId`, `displayGroupId`, `authorised`, `loggedIn`, `mediaInventoryStatus`, `folderId`, `embed`. Champs utiles dans la réponse : `displayId`, `display`, `loggedIn`, `lastAccessed`, `mediaInventoryStatus` (1 = à jour, 2 = en téléchargement, 3 = pas à jour), `clientType`, `clientVersion`, `displayGroupId`.
- `GET /display/status/{id}` — statut détaillé d'un écran.
- `PUT /display/requestscreenshot/{displayId}` — **déclenche** une capture ; ne renvoie pas l'image. **Observé sur le vrai Xibo 4.5.6 (T18, Mehdi, 2026-12-01)** : `HTTP/1.1 200 OK`, `Content-Type: application/json`, `Content-Length: 2`, corps `[]` (pas l'écran). Le client prend le statut 2xx pour le succès et accepte un corps `[]`, un objet ou vide ; toute autre forme est une erreur.
- `GET /display/screenshot/{displayId}` — image de la dernière capture. Absente du swagger, mais **confirmée sur le vrai Xibo 4.5.6** (T18 : `200`, `Content-Type: image/jpeg`). Le Xibo simulé renvoie un PNG ; le worker accepte PNG et JPEG.
- `POST /displaygroup/{displayGroupId}/action/collectNow` — force l'écran à se synchroniser tout de suite (via XMR ; l'écran doit être en ligne).

### Préparer un écran attribué à un client (fait une seule fois)
1. `POST /folders` (`text`, `parentId`) — un dossier par client.
2. `POST /displaygroup` (`displayGroup`, `isDynamic` — **obligatoire**, on envoie 0 —, `description`, `folderId`, …) puis `POST /displaygroup/{id}/display/assign` (`displayId[]`).
3. `POST /playlist` (`name`, `isDynamic` — **obligatoire**, on envoie 0 —, `folderId`) — playlist dédiée.
4. `POST /layout/fullscreen` (`id`, `type`, `resolutionId`, `backgroundColor`, `layoutDuration`) — layout plein écran à partir de la playlist (`type=playlist`) ; vérifier dans le swagger les valeurs acceptées de `type`. Publier si nécessaire : `PUT /layout/publish/{layoutId}` (`publishNow=1`).
5. `POST /schedule` — événement « toujours » : `eventTypeId` (layout/campagne), `campaignId` du layout, `displayGroupIds[]`, `dayPartId` = daypart « Always », `isPriority=0`, `displayOrder`.

**Implémentation (T06a)** : job `prepare_screen` (`src/worker/jobs/prepare-screen.ts`). Noms stables : dossier `tevee-client-<clientId>`, display group et playlist `tevee-ecran-<screenId>`. À chaque étape, l'objet est d'abord **cherché** (identifiant enregistré en base, sinon nom exact) avec `GET /folders` (`gridView=1`, `folderName`), `GET /displaygroup` (`displayGroupId` / `displayGroup`), `GET /display` (`displayGroupId`, pour savoir si l'écran est déjà dans le groupe), `GET /playlist` (`playlistId` / `name`, `embed=widgets`), `GET /layout` (`layoutId` / `layout`), `GET /schedule` (`displayGroupIds[]`) ; il n'est créé que s'il manque. Réattribution / libération : `DELETE /playlist/widget/{widgetId}` pour chaque widget qui n'appartient pas au client actuel, `DELETE /schedule/{eventId}` pour chaque événement du groupe qui n'est ni l'événement « toujours » de l'écran ni un événement enregistré pour le client actuel. `GET /campaign` est disponible dans le client (non utilisé par le job).

**Tour 2 (T06a)** : un objet retrouvé par son identifiant est gardé même renommé, et renommé au nom stable : `PUT /displaygroup/{displayGroupId}` (`displayGroup`, `description`, `folderId`, `isDynamic=0`), `PUT /playlist/{playlistId}` (`name`, `folderId`, `isDynamic=0`), `PUT /layout/{layoutId}` (`name`, `folderId`). Autres écrans retirés du groupe dédié : `POST /displaygroup/{displayGroupId}/display/unassign` (`displayId[]`). Le layout doit diffuser la playlist : `GET /playlist/usage/layouts/{playlistId}` (formats de réponse : voir ci-dessous) ; sinon nouveau layout puis `DELETE /layout/{layoutId}` de l'ancien (après vérification par `GET /schedule?campaignId=` qu'il n'est plus planifié nulle part).

**`GET /playlist/usage/layouts/{playlistId}` — réponses (T17)** :
- Playlist utilisée par **aucun** layout, **observé sur le vrai Xibo 4.5.6** (Mehdi, curl, playlist 604) :
  ```
  HTTP/1.1 200 OK
  X-Total-Count: 0
  Content-Type: application/json

  {"data":"Specified Playlist item is not in use."}
  ```
  Le client la comprend comme « aucun layout » seulement si `data` est un texte **et** `X-Total-Count` vaut `0` (le texte du message n'est pas comparé). Le Xibo simulé renvoie exactement cette réponse.
- Playlist **utilisée** : format **encore à vérifier** sur le vrai Xibo. Le client accepte une liste d'objets ou `{ "data": [ … ] }`, avec un `layoutId` entier sur chaque ligne ; le Xibo simulé renvoie une liste avec `X-Total-Count` = nombre de layouts.

### Médiathèque
- `POST /library` (multipart : `files`, `name`, `folderId`, `tags`, éventuellement `playlistId`, `widgetFromDt`, `widgetToDt`) — upload.
- `GET /library`, `GET /library/thumbnail/{mediaId}`, `PUT /library/{mediaId}`, `DELETE /library/{mediaId}` (`forceDelete`), `GET /library/{mediaId}/isused/`.

### « Publier » la playlist d'un écran
- `POST /playlist/library/assign/{playlistId}` (`media[]`, `duration`, `useDuration`, `displayOrder`) — ajoute des médias (crée des widgets).
- `DELETE /playlist/widget/{widgetId}` — retire un élément.
- `PUT /playlist/widget/{id}` (`useDuration`, `duration`, `name`) — durée.
- `PUT /playlist/widget/{widgetId}/expiry` (`fromDt`, `toDt`, `deleteOnExpiry`) — période d'affichage d'un élément.
- `POST /playlist/order/{playlistId}` (`widgets` = ordre) — réordonner.
- Puis `collectNow` sur le display group, puis surveillance `mediaInventoryStatus` et capture.
- Une playlist modifiée est prise en compte sans republier le layout qui la contient (piège connu évité : l'édition de layouts via l'API — checkout/publish — génère des erreurs ; on ne l'utilise que pour la préparation initiale).

### Campagnes et diffusion express
- Contenu d'une campagne : un layout plein écran par média (`POST /layout/fullscreen`, `type=media`) ou une playlist dédiée à la campagne ; plusieurs designs → `POST /campaign` (`name`, `folderId`, `layoutIds[]`) pour les enchaîner.
- `POST /schedule` : `eventTypeId`, `campaignId`, `displayGroupIds[]`, `fromDt`, `toDt`, `dayPartId`, `isPriority`, `displayOrder`, `syncTimezone`, `recurrenceType` (`Minute|Hour|Day|Week|Month|Year`), `recurrenceDetail` (intervalle), `recurrenceRange` (date de fin de répétition), `recurrenceRepeatsOn` (jours de la semaine pour `Week`, 1 = lundi … 7 = dimanche — **à vérifier**).
- Correspondance avec notre formulaire :
  - Une seule fois → `fromDt`/`toDt`, pas de récurrence.
  - Tous les jours de 18:00 à 20:00 → `fromDt` = 1er jour 18:00, `toDt` = 1er jour 20:00, `recurrenceType=Day`, `recurrenceDetail=1`, `recurrenceRange` = date de fin ou vide.
  - Certains jours → `recurrenceType=Week`, `recurrenceDetail=1`, `recurrenceRepeatsOn` = jours cochés.
  - Remplacer → `isPriority` > priorité du contenu habituel (on réserve : 0 = habituel, 1 = campagnes « Remplace », 10 = diffusion express). Ajouter à la rotation → `isPriority=0`.
- `PUT /schedule/{eventId}`, `DELETE /schedule/{eventId}`, `DELETE /schedulerecurrence/{eventId}`.
- Lecture : `GET /schedule/data/events` (`displayGroupIds[]`, `from`, `to`) pour le planning, ou reconstruire depuis notre base (préféré : notre base fait foi, Xibo sert à la réconciliation).
- Diffusion express : `POST /schedule` avec `isPriority=10`, `fromDt` = maintenant, `toDt` = fin choisie, puis `collectNow`. Alternative instantanée à étudier : `POST /displaygroup/{id}/action/changeLayout` (`layoutId`, `duration`, `changeMode`) suivi de `revertToSchedule`.

### Divers
- `GET /clock` — heure du CMS (contrôle de dérive / fuseau).
- `GET /about` — version du CMS (vérifier au démarrage qu'on est bien en 4.0.x, sinon alerte admin).
- `GET /daypart` — retrouver l'id du daypart « Always ».

## À vérifier sur le vrai Xibo (liste tenue par l'équipe, à cocher par Mehdi)

- [ ] `client_credentials` fonctionne avec l'application créée (token obtenu, `GET /about` OK)
- [ ] Format exact des dates attendu par `POST /schedule` (`Y-m-d H:i:s` ?) et fuseau appliqué
- [ ] Numérotation de `recurrenceRepeatsOn` : on envoie 1 = lundi … 7 = dimanche (T09a). Test : campagne « certains jours » cochée samedi seulement → vérifier dans le calendrier de Xibo qu'elle tombe bien le samedi
- [ ] Sens de `recurrenceRange` (T09a) : on envoie la date de fin à 23:59:59. Vérifier qu'une campagne « tous les jours de 18:00 à 20:00 » finissant le 31 passe bien le 31, qu'une campagne « tous les jours, toute la journée » finissant le 31 passe le 31 mais **pas** le 1er du mois suivant, et qu'une plage « 22:00 → 24:00 » passe bien le 31 en entier (si Xibo comparait la **fin** du créneau à cette date, le dernier créneau serait perdu)
- [ ] Première occurrence d'une récurrence `Week` (T09a) : on pose `fromDt` sur le premier jour coché. Vérifier qu'aucun créneau n'apparaît un jour non coché, et que les semaines suivantes tombent bien sur les jours cochés
- [ ] Événement unique le 25/10/2026 à 02:30:00 (heure qui existe deux fois) (T09a) : on envoie « 2026-10-25 02:30:00 » ; vérifier dans le calendrier que Xibo le place à la **première** 02:30 (heure d'été, 00:30 UTC), comme notre application
- [ ] Date de début en janvier 2038 (T09a) : une campagne « une seule fois » le 31/12/2037 jusqu'à 24:00 envoie `toDt` = « 2038-01-01 00:00:00 » ; vérifier que Xibo l'accepte (limite 32 bits le 19/01/2038)
- [ ] « Une seule fois » du samedi 22:00 au dimanche 06:00 sur un week-end de changement d'heure (T09a) : vérifier que Xibo le fait durer 7 h fin mars (27→28/03/2027) et 9 h fin octobre (24→25/10/2026), comme notre application
- [ ] Récurrence et changement d'heure (T09a) : campagne « tous les jours 18:00–20:00 » avec `syncTimezone=0` créée en mars → vérifier dans le calendrier qu'elle passe toujours à 18:00 (heure de Paris) après le dernier dimanche de mars et d'octobre
- [ ] Valeurs acceptées de `type` pour `POST /layout/fullscreen`
- [x] Récupération de l'image de capture d'écran : `GET /display/screenshot/{displayId}` existe sur le vrai Xibo 4.5.6 (200, `image/jpeg`) — T18
- [ ] `collectNow` fonctionne sur les players LG (webOS), Samsung (Tizen) et Android
- [ ] Délai réel entre publication et `mediaInventoryStatus = 1`
- [ ] Pagination : `start`/`length` acceptés sur `GET /display`, `/library`, `/folders` (avec `gridView=1`), `/daypart`, et présence de l'en-tête `X-Total-Count`
- [ ] Réponse de `POST /library` : format `{"files":[{"mediaId":…, "name":…, "error":…}]}` (code 200 même quand le fichier est refusé)
- [ ] `POST /playlist/order/{playlistId}` : format `widgets[<widgetId>]=<position>` (positions à partir de 1)
- [ ] `DELETE /library/{mediaId}` : `forceDelete` bien lu dans le corps du DELETE (x-www-form-urlencoded)
- [ ] `GET /library/{mediaId}/isused/` renvoie `{"isUsed": true|false}`
- [ ] `GET /schedule/data/events` : liste brute (swagger) ou `{"result": [...]}` (le client accepte les deux)
- [ ] `dayPartId` : le swagger parle d'« overrides 0 (custom) et 1 (always) » ; on envoie l'id réel du daypart « Always » lu dans `GET /daypart` — vérifier qu'un événement « toujours » est bien créé
- [ ] Un layout créé par `POST /layout/fullscreen` est-il déjà publié ? (le mock le crée en brouillon et refuse de republier un layout publié)
- [ ] `DELETE /schedulerecurrence/{eventId}` : supprime-t-il toute la série ou une seule occurrence ? (le mock supprime la série)
- [ ] Campagnes (T09b) — création : créer une campagne « tous les jours 17:00–19:00 » avec 2 designs (une image, une vidéo) sur 2 écrans. Dans Xibo : 2 layouts `tevee-campagne-<id>-…-1` et `-2` publiés dans le dossier `tevee-client-<id>`, 1 campagne `tevee-campagne-<id>-…` qui les contient dans l'ordre, 2 événements (un par écran) de type « Campagne », 17:00–19:00, répétés chaque jour. Vérifier que l'image dure 10 s et la vidéo sa durée réelle (on n'envoie pas `layoutDuration`, que le swagger déclare booléen)
- [ ] Campagnes (T09b) — `POST /campaign` : `type=list` et `layoutIds` (sans crochets) sont-ils acceptés, et les layouts sont-ils bien affectés dans l'ordre ? Sinon il faudra `POST /campaign/layout/assign/{campaignId}` layout par layout
- [ ] Campagnes (T09b) — événement sans `dayPartId` : on n'envoie pas de daypart pour une campagne (horaires personnalisés). Vérifier que Xibo l'accepte (sinon il faudra envoyer l'id du daypart « Custom » lu dans `GET /daypart`)
- [ ] Campagnes (T09b) — modification : changer l'horaire en 18:00–20:00 → le **même** événement (même numéro dans Xibo) a ses nouvelles heures ; retirer un écran → son événement disparaît, l'autre reste
- [ ] Campagnes (T09b) — changement de designs : remplacer les designs → nouvelle campagne Xibo, les événements existants (mêmes numéros) la diffusent, l'ancienne campagne et ses layouts sont supprimés
- [ ] Campagnes (T09b) — `DELETE /campaign/{campaignId}` : les layouts de la campagne restent-ils (on les supprime ensuite nous-mêmes) ? Les événements qui visent encore cette campagne sont-ils supprimés avec elle, ou la suppression est-elle refusée ? (on retire toujours les événements avant, y compris ceux qui ne sont pas enregistrés chez nous ; le Xibo simulé les supprime avec la campagne). Test : créer à la main un événement sur une campagne `tevee-campagne-…`, supprimer la campagne dans Xibo, regarder le calendrier
- [ ] Campagnes (T09b) — `GET /schedule` filtré par `campaignId` (et `eventTypeId=5`) **sans** `fromDt`/`toDt` : renvoie-t-il **tous** les événements de la campagne, y compris les répétés (« tous les jours ») et ceux qui commencent dans plusieurs mois ? On s'en sert pour retrouver et retirer les événements créés dont la réponse s'est perdue. Test : une campagne avec un événement répété et une autre qui commence dans 3 mois, appeler `GET /schedule?campaignId=<id>&eventTypeId=5` et vérifier que les deux sont listés
- [ ] Campagnes (T09b) — `PUT /schedule/{eventId}` qui passe une campagne de « certains jours » (récurrence `Week`) à « une seule fois » (`recurrenceType` vide) : la récurrence est-elle bien effacée, en gardant le **même** numéro d'événement ? Vérifier dans le calendrier qu'il ne reste qu'un seul passage
- [ ] Campagnes (T09b) — un layout créé par `POST /layout/fullscreen` à partir d'un **média** : quel nom lui donne Xibo (le mock : le nom du média) ? On le renomme aussitôt en `tevee-campagne-…`
- [ ] Campagnes (T09b) — pause puis reprise : en pause, plus aucun événement de la campagne dans le calendrier, la campagne et ses layouts restent ; à la reprise, les événements reviennent. Suppression : plus rien `tevee-campagne-<id>-…` dans Xibo
- [ ] Diffusion express (T10a) — pas à pas : 1) sur un écran de test préparé, lancer une diffusion express d'une image pour 30 min ; 2) dans Xibo : un layout `tevee-express-<id>` publié dans le dossier `tevee-client-<id>`, **un** événement de type « Layout », priorité 10, du moment du lancement à la fin choisie (heure de Paris), sur le groupe `tevee-ecran-…` ; l'écran affiche l'image en moins d'une minute (collectNow) ; 3) annuler : l'événement et le layout disparaissent, l'écran reprend son contenu habituel ; 4) relancer une diffusion de 5 min et attendre la fin : l'écran revient seul à son contenu, puis l'événement et le layout sont supprimés par le worker (statut « terminée »)
- [ ] Diffusion express (T10a) — priorité 10 : passe-t-elle bien devant une campagne « Remplace » (priorité 1) en cours sur le même écran ? Un événement de type layout (`eventTypeId=1`) avec la campagne propre du layout est-il accepté avec `isPriority=10` ?
- [ ] Diffusion express (T10a) — un événement qui vise **plusieurs** groupes d'écrans (`displayGroupIds[]` répété) est-il bien créé en un seul événement ? Et `GET /schedule?campaignId=<campagne du layout>&eventTypeId=1` le retrouve-t-il (sert à éviter un doublon après une réponse perdue) ?
- [ ] Diffusion express (T10a) — fin dans l'heure qui existe deux fois (25/10/2026 02:30) : laquelle Xibo retient-il ? (le début, lui, est envoyé 2 h plus tôt dans ce cas)
- [ ] Forme de la réponse de `GET /display/status/{id}` (le swagger annonce une liste de textes)
- [ ] Événement « toujours » (`dayPartId` = Always) créé **sans `fromDt`** (le swagger le marque obligatoire ; on ne l'envoie pas) : accepté par Xibo ?
- [ ] `layoutDuration` de `POST /layout/fullscreen` est typé **booléen** dans le swagger alors que la description parle d'une durée : on envoie un nombre de secondes, vérifier qu'il est pris en compte
- [ ] Après un 5xx ou un délai dépassé sur un POST (ex. `POST /schedule`, `POST /library`), l'objet existe-t-il quand même dans Xibo ? (le client ne rejoue pas et signale « résultat incertain » ; savoir si c'est fréquent)
- [ ] Dates au changement d'heure : comment Xibo comprend « 2026-03-29 02:30:00 » (heure qui n'existe pas à Paris) et « 2026-10-25 02:30:00 » (heure qui existe deux fois) ; le client ne produit jamais la première à partir d'une vraie date, mais la seconde est ambiguë
- [ ] Réponse de Xibo à une date impossible (ex. « 2026-02-30 10:00:00 ») : le client la refuse avant l'envoi, vérifier que Xibo la refuserait aussi
- [ ] Durée de vie réelle du token (`expires_in`) renvoyée par Xibo pour une application « client credentials »
- [ ] Xibo renvoie-t-il parfois une réponse 200 **vide** ou une page **HTML** (page de connexion, maintenance, proxy) à la place du JSON ? (le client lève alors une erreur « réponse inattendue »)
- [x] `PUT /display/requestscreenshot/{displayId}` : le vrai Xibo 4.5.6 renvoie `200` avec le corps `[]` (pas l'écran) ; le client l'accepte depuis T18
- [ ] (T05a) `GET /display` : `lastAccessed` est-il un horodatage Unix en secondes (swagger : entier « in CMS time ») ou un texte « AAAA-MM-JJ HH:MM:SS » ? (le worker accepte les deux, le texte étant lu en heure de Paris)
- [ ] (T05a) `GET /display` : le drapeau « écran autorisé » s'appelle bien `licensed` dans la réponse (1 = autorisé) — sinon les nouveaux écrans ne seront jamais détectés
- [ ] (T05a) Après une demande de capture, Xibo remet-il `screenShotRequested` à 0 quand le player a envoyé l'image ? (le worker attend ce passage à 0, 30 s au plus) ; délai réel sur LG, Samsung et Android
- [ ] (T06a) Nom donné par Xibo au layout créé par `POST /layout/fullscreen` (`type=playlist`) : le mock reprend le nom de la playlist (`tevee-ecran-<id de l'écran>`). Si Xibo le nomme autrement, adapter `fullscreenLayoutName` (`src/worker/jobs/prepare-screen.ts`) — sinon, après une réponse perdue à la création du layout, un second layout pourrait être créé (sans conséquence pour la diffusion, mais à nettoyer à la main). Noter aussi dans quel dossier il est rangé.
- [ ] (T06a) Après `PUT /layout/publish/{layoutId}` d'un layout neuf, l'identifiant du layout et de sa campagne restent-ils les mêmes ? (le job enregistre ceux renvoyés par la publication)
- [ ] (T06a) Filtres de nom de `GET /displaygroup` (`displayGroup`), `GET /playlist` (`name`), `GET /layout` (`layout`), `GET /folders` (`folderName`) : recherche partielle ? (le job compare toujours le nom exact, donc les deux marchent) ; et `GET /playlist?embed=widgets` renvoie-t-il bien la liste `widgets` avec `widgetId` ?
- [ ] (T06a) `GET /schedule?displayGroupIds[]=…` (grille des événements) : renvoie-t-il **tous** les événements du groupe, y compris « toujours » et récurrents, sans dates `fromDt`/`toDt` ? Chaque événement porte-t-il `displayGroups` (liste avec `displayGroupId`) ? Pagination `start`/`length` acceptée ?
- [ ] (T06a) Longueur maximale des noms : display group et playlist `tevee-ecran-` + identifiant de 36 caractères = 48 caractères ; dossier `tevee-client-` + 36 = 49 caractères. Vérifier que Xibo les accepte (certains champs sont limités à 50).
- [ ] (T06a) `POST /folders` sans `parentId` crée-t-il bien le dossier sous la racine ? Le compte API a-t-il le droit de créer des dossiers ?
- [ ] (T06a) Pas à pas sur le vrai Xibo, avec un écran de test : 1) l'attribuer à un client de test ; 2) dans Xibo, vérifier qu'il existe un dossier `tevee-client-…`, un groupe `tevee-ecran-…` contenant l'écran, une playlist `tevee-ecran-…`, un layout publié qui contient cette playlist et un événement « toujours » sur le groupe ; 3) ajouter à la main un média dans la playlist et un événement sur le groupe ; 4) réattribuer l'écran à un autre client : la playlist doit être vide, l'événement ajouté supprimé, l'événement « toujours » conservé, aucun doublon (groupe, playlist, layout) ; 5) libérer l'écran : même nettoyage.
- [ ] (T06a) À la réattribution, les objets de l'écran (groupe, playlist, layout) **restent dans le dossier du premier client** (pas de déplacement : les routes `…/selectfolder` du swagger ont un nom de paramètre incohérent, `{id}` dans le chemin et `displayGroupId`/`playlistId` dans la description). Dire si c'est gênant dans l'interface Xibo.
- [ ] (T06a tour 2, T17) `GET /playlist/usage/layouts/{playlistId}` : réponse « aucun layout » relevée sur le vrai Xibo 4.5.6 (voir plus haut, gérée depuis T17). **Reste à relever** le format quand la playlist **est** utilisée (liste d'objets avec `layoutId` ? ou `{ data: [...] }` ?) : refaire `curl` sur `GET /api/playlist/usage/layouts/<playlist de l'écran>` une fois le layout créé, et vérifier la présence du layout plein écran créé par `POST /layout/fullscreen` (`type=playlist`) dans ce rapport. **Important** : si ce rapport ne liste pas ce layout, chaque préparation recréerait le layout de l'écran (le client accepte une liste ou `{ data }`, et échoue si une ligne n'a pas de `layoutId`).
- [ ] (T06a tour 2) `PUT /displaygroup/{id}`, `PUT /playlist/{id}`, `PUT /layout/{id}` : un champ non envoyé (description, tags, dossier) est-il remis à vide ? Le renommage d'un layout **publié** est-il accepté (sans checkout) ? Renommer le layout renomme-t-il sa campagne propre ? (un refus est sans gravité : journalisé, la préparation continue)
- [ ] (T06a tour 2) `DELETE /layout/{layoutId}` : supprime-t-il aussi sa campagne propre et les événements de cette campagne ? (le mock le fait ; le job supprime de toute façon l'événement de l'écran avant)
- [ ] (T06a tour 2) `POST /displaygroup/{id}/display/unassign` avec `displayId[]` : retire bien les écrans listés (et seulement eux) ?
- [ ] (T06a tour 2) Pas à pas : 1) préparer un écran de test ; 2) dans Xibo, renommer sa playlist et son groupe, ajouter un second écran dans son groupe ; 3) relancer la préparation (réattribuer au même client) : mêmes objets (mêmes numéros), noms `tevee-ecran-…` remis, le second écran retiré du groupe, aucun nouveau layout ; 4) supprimer la playlist dans Xibo, relancer : nouvelle playlist, nouveau layout qui la contient, ancien layout supprimé, un seul événement « toujours » ; 5) créer un événement qui vise ce groupe ET un autre écran, réattribuer à un autre client : la tâche doit échouer avec « l'équipe Tevee doit intervenir », sans rien supprimer, et une alerte admin doit donner le numéro de l'événement.
- [x] (T05a) Comment récupérer l'image de la capture par l'API : `GET /display/screenshot/{displayId}` (route devinée, confirmée sur le vrai Xibo 4.5.6), format JPEG — T18
- [ ] (T07a) `GET /library?media=<nom>` : recherche partielle par nom (le code ne garde que le nom exact `tevee-media-<id>`) ; vérifier qu'un média tout juste envoyé apparaît tout de suite dans la liste
- [ ] (T07a) Xibo refuse-t-il deux médias du même nom (« Media you own already has this name ») ? Si oui, un renvoi après réponse perdue serait refusé au lieu de créer un doublon (le code cherche de toute façon le nom avant d'envoyer)
- [ ] (T07a) Un envoi de grosse vidéo qui dépasse le délai : Xibo garde-t-il le fichier une fois reçu ? (le worker le recherche par son nom avant de renvoyer)
- [ ] (T07a) `POST /folders` puis `GET /folders?gridView=1&folderName=…` : le dossier `tevee-client-<id>` est créé à la racine et retrouvé par son nom ; le compte API a le droit d'y ranger des médias
- [ ] (T07a) Les vidéos recompressées (H.264/AAC, 1080p, faststart) et les images WebP passent bien sur les players LG, Samsung et Android
- [ ] (T08a) `GET /playlist?playlistId=…&embed=widgets` : chaque widget porte-t-il `mediaIds` (liste des médias) ? **Indispensable** : sans lui, la publication ne retrouve pas le widget d'un élément après une réponse perdue (elle en recréerait un) et ne sait pas qu'un widget enregistré porte le bon média.
- [ ] (T08a) `POST /playlist/library/assign/{playlistId}` : la réponse contient-elle la playlist **avec ses widgets** ? (sinon le code relit la playlist, sans problème). Avec `useDuration=0` pour une vidéo, Xibo prend-il bien la durée réelle de la vidéo ?
- [ ] (T08a) `PUT /playlist/widget/{id}` avec `useDuration=0` (sans `duration`) : accepté ? et `useDuration=1&duration=10` sur une image ?
- [ ] (T08a) `PUT /playlist/widget/{widgetId}/expiry` : dates lues en heure de Paris ? `fromDt` et `toDt` **vides** suppriment-ils bien la période (élément de nouveau affiché tout le temps) ? Comment Xibo renvoie-t-il ensuite `fromDt`/`toDt` dans `GET /playlist?embed=widgets` (secondes Unix ? 0 et 2147483647 pour « sans limite » ? texte ?) — le code relit la date en secondes Unix, la remet en heure de Paris « AAAA-MM-JJ HH:MM:SS » et la compare à ce qu'il envoie ; il renvoie la période s'il ne sait pas lire.
- [ ] (T08a) **Heure ambiguë du dernier dimanche d'octobre** (ex. 25/10/2026, 02:00 → 02:59 existe deux fois) : nous envoyons « 2026-10-25 02:30:00 » sans préciser l'occurrence ; Xibo choisit l'une des deux (le simulé prend la 2e, heure d'hiver). Une période qui commence ou finit dans cette heure-là peut donc être décalée d'**une heure** dans Xibo par rapport à la demande du commerçant (la publication ne la renvoie pas en boucle : elle compare les dates sous la forme envoyée). Vérifier laquelle Xibo retient (afficher l'élément dans Xibo après publication), et noter si c'est gênant.
- [ ] (T08a) Dates de période limitées au **31 décembre 2037** à la saisie (Xibo stocke les dates des widgets en secondes sur 32 bits, limite 2147483647 = 19/01/2038) : confirmer la limite réelle (colonne `fromDt`/`toDt` de `widget`).
- [ ] (T08a) `POST /playlist/order/{playlistId}` (`widgets[<widgetId>]=<position>`) : faut-il vraiment envoyer **tous** les widgets ?
- [ ] (T08a) Après `collectNow`, `mediaInventoryStatus` passe-t-il bien à 2 puis 1 ? Risque : s'il reste à 1 (ancienne valeur) quelques secondes avant que l'écran ne se manifeste, l'étape « Téléchargée par l'écran » serait validée trop tôt (la capture de l'étape 3 reste la vraie preuve). Noter le délai réel sur LG, Samsung, Android.
- [ ] (T08a) Une playlist modifiée est-elle prise en compte par l'écran **sans republier** le layout qui la contient ? (hypothèse de toute la publication)
- [ ] (T08a) Pas à pas : 1) sur un écran de test préparé, ajouter une image et une vidéo, publier ; 2) dans Xibo, la playlist `tevee-ecran-…` contient 2 éléments dans le bon ordre, image 10 s, vidéo « durée de la vidéo » ; 3) changer la durée de l'image, republier : seule la durée change (pas de nouvel élément) ; 4) mettre une période (ex. demain 18:00 → 20:00) : vérifier les heures affichées dans Xibo ; 5) débrancher l'écran, publier : la publication reste « en attente », reprend seule au rebranchement ; 6) vérifier que la capture finale montre le nouveau contenu.
- [ ] (T13a, réconciliation, lecture seule) `GET /schedule?displayGroupIds[]=<groupe dédié>` **sans dates** renvoie-t-il bien **tous** les événements du groupe (y compris l'événement « toujours », les campagnes futures et une diffusion express en cours), chacun avec `displayGroups` ? Si Xibo limite aux événements à venir ou d'une période, la réconciliation signalerait à tort des événements manquants.
- [ ] (T13a) `GET /display?displayGroupId=<groupe dédié>` liste-t-il bien les écrans membres d'un groupe **statique** ? (sinon fausse alerte « écran sorti de son groupe dédié »)
- [ ] (T13a) `GET /playlist?playlistId=…&embed=widgets` : chaque widget d'image / vidéo porte-t-il bien `mediaIds` ? (sinon chaque widget serait signalé « en trop » et chaque média « manquant »)
- [ ] (T13a) Pas à pas : 1) sur un écran de test préparé et publié, attendre une vérification (15 min au plus, ou `RECONCILE_INTERVAL_MS` plus court sur le serveur de test) : aucune alerte « Écart avec Xibo » ; 2) dans Xibo, supprimer un élément de la playlist `tevee-ecran-…` : à la vérification suivante, une alerte admin « Écart avec Xibo » nomme l'écran, le client et le média manquant ; 3) republier l'écran : l'alerte se ferme à la vérification suivante ; 4) ajouter à la main un événement sur le groupe `tevee-ecran-…` : alerte « événement inconnu » ; le supprimer : alerte fermée ; 5) vérifier qu'aucune de ces alertes n'apparaît dans l'espace du commerçant.
