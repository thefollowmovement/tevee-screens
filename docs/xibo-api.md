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
- `PUT /display/requestscreenshot/{displayId}` — **déclenche** une capture ; ne renvoie pas l'image. Récupération de l'image : route web du CMS (pas dans le swagger) — **à vérifier par Mehdi sur le vrai Xibo** ; en attendant, le client du mock expose `GET /display/screenshot/{displayId}`.
- `POST /displaygroup/{displayGroupId}/action/collectNow` — force l'écran à se synchroniser tout de suite (via XMR ; l'écran doit être en ligne).

### Préparer un écran attribué à un client (fait une seule fois)
1. `POST /folders` (`text`, `parentId`) — un dossier par client.
2. `POST /displaygroup` (`displayGroup`, `isDynamic` — **obligatoire**, on envoie 0 —, `description`, `folderId`, …) puis `POST /displaygroup/{id}/display/assign` (`displayId[]`).
3. `POST /playlist` (`name`, `isDynamic` — **obligatoire**, on envoie 0 —, `folderId`) — playlist dédiée.
4. `POST /layout/fullscreen` (`id`, `type`, `resolutionId`, `backgroundColor`, `layoutDuration`) — layout plein écran à partir de la playlist (`type=playlist`) ; vérifier dans le swagger les valeurs acceptées de `type`. Publier si nécessaire : `PUT /layout/publish/{layoutId}` (`publishNow=1`).
5. `POST /schedule` — événement « toujours » : `eventTypeId` (layout/campagne), `campaignId` du layout, `displayGroupIds[]`, `dayPartId` = daypart « Always », `isPriority=0`, `displayOrder`.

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
- [ ] Numérotation de `recurrenceRepeatsOn`
- [ ] Valeurs acceptées de `type` pour `POST /layout/fullscreen`
- [ ] Récupération de l'image de capture d'écran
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
- [ ] Forme de la réponse de `GET /display/status/{id}` (le swagger annonce une liste de textes)
- [ ] Événement « toujours » (`dayPartId` = Always) créé **sans `fromDt`** (le swagger le marque obligatoire ; on ne l'envoie pas) : accepté par Xibo ?
- [ ] `layoutDuration` de `POST /layout/fullscreen` est typé **booléen** dans le swagger alors que la description parle d'une durée : on envoie un nombre de secondes, vérifier qu'il est pris en compte
- [ ] Après un 5xx ou un délai dépassé sur un POST (ex. `POST /schedule`, `POST /library`), l'objet existe-t-il quand même dans Xibo ? (le client ne rejoue pas et signale « résultat incertain » ; savoir si c'est fréquent)
- [ ] Dates au changement d'heure : comment Xibo comprend « 2026-03-29 02:30:00 » (heure qui n'existe pas à Paris) et « 2026-10-25 02:30:00 » (heure qui existe deux fois) ; le client ne produit jamais la première à partir d'une vraie date, mais la seconde est ambiguë
- [ ] Réponse de Xibo à une date impossible (ex. « 2026-02-30 10:00:00 ») : le client la refuse avant l'envoi, vérifier que Xibo la refuserait aussi
- [ ] Durée de vie réelle du token (`expires_in`) renvoyée par Xibo pour une application « client credentials »
- [ ] Xibo renvoie-t-il parfois une réponse 200 **vide** ou une page **HTML** (page de connexion, maintenance, proxy) à la place du JSON ? (le client lève alors une erreur « réponse inattendue »)
- [ ] `PUT /display/requestscreenshot/{displayId}` renvoie bien l'écran (objet avec `displayId`) et non une réponse vide (le client exige l'objet)
- [ ] (T05a) `GET /display` : `lastAccessed` est-il un horodatage Unix en secondes (swagger : entier « in CMS time ») ou un texte « AAAA-MM-JJ HH:MM:SS » ? (le worker accepte les deux, le texte étant lu en heure de Paris)
- [ ] (T05a) `GET /display` : le drapeau « écran autorisé » s'appelle bien `licensed` dans la réponse (1 = autorisé) — sinon les nouveaux écrans ne seront jamais détectés
- [ ] (T05a) Après une demande de capture, Xibo remet-il `screenShotRequested` à 0 quand le player a envoyé l'image ? (le worker attend ce passage à 0, 30 s au plus) ; délai réel sur LG, Samsung et Android
- [ ] (T05a) Comment récupérer l'image de la capture par l'API (à adapter dans `fetchScreenshotImage`, `src/worker/jobs/screenshot.ts`) et son format (PNG ou JPEG)
- [ ] (T07a) `GET /library?media=<nom>` : recherche partielle par nom (le code ne garde que le nom exact `tevee-media-<id>`) ; vérifier qu'un média tout juste envoyé apparaît tout de suite dans la liste
- [ ] (T07a) Xibo refuse-t-il deux médias du même nom (« Media you own already has this name ») ? Si oui, un renvoi après réponse perdue serait refusé au lieu de créer un doublon (le code cherche de toute façon le nom avant d'envoyer)
- [ ] (T07a) Un envoi de grosse vidéo qui dépasse le délai : Xibo garde-t-il le fichier une fois reçu ? (le worker le recherche par son nom avant de renvoyer)
- [ ] (T07a) `POST /folders` puis `GET /folders?gridView=1&folderName=…` : le dossier `tevee-client-<id>` est créé à la racine et retrouvé par son nom ; le compte API a le droit d'y ranger des médias
- [ ] (T07a) Les vidéos recompressées (H.264/AAC, 1080p, faststart) et les images WebP passent bien sur les players LG, Samsung et Android
