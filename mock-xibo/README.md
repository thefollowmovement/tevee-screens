# Xibo simulé

Imitation locale du CMS Xibo 4.0.x (état en mémoire) pour le développement et les tests. **Ce n'est pas le vrai Xibo** : seuls les endpoints utilisés par `src/server/xibo/` sont implémentés, avec les mêmes routes et noms de paramètres que `docs/xibo/swagger.json` (vérifié par `mock-xibo/server.test.ts`).

- Lancer : `npm run mock:xibo` → `http://127.0.0.1:4010` (port modifiable avec `MOCK_XIBO_PORT`). Identifiants acceptés : ceux de `.env.example` (`exemple` / `exemple`).
- Dans les tests : `const mock = await startMockXibo({ port: 0 })` → `{ url, state, control, reset, requests, stop }`.
- Données de départ : 3 écrans (1 en ligne et à jour, 2 hors ligne, 3 en téléchargement), dossier racine, dayparts « Custom » (id 1) et « Always » (id 2), résolution 1920×1080.
- Comportements : `collectNow` fait passer un écran en ligne à « à jour » après un court délai (redemandé entre-temps : le délai repart de la dernière demande, T84b) ; une capture demandée sur un écran en ligne devient disponible après ce délai.

## Lectures ajoutées en T06a (préparation des écrans)

- `GET /api/displaygroup` (`displayGroupId`, `displayGroup`, `displayId`, `isDisplaySpecific`, `folderId`), `GET /api/playlist` (`playlistId`, `name`, `folderId`, `embed`), `GET /api/layout` (`layoutId`, `layout`, `campaignId`, `publishedStatusId`, `retired`, `folderId`), `GET /api/campaign` (`campaignId`, `name`, `isLayoutSpecific`, `folderId`), `GET /api/schedule` (`displayGroupIds[]`, `campaignId`, `eventTypeId`) : listes paginées (`start`/`length`, en-tête `X-Total-Count`), mode strict.
- Comme le `LIKE` de Xibo, les filtres de **nom** sont partiels et insensibles à la casse : l'appelant compare toujours le nom exact.
- `GET /api/playlist` ne renvoie les widgets qu'avec `embed=widgets`.
- `GET /api/schedule` renvoie la liste brute des événements (récurrences non déroulées) avec `displayGroups` (id + nom) ; filtre `displayGroupIds[]` = événements qui visent au moins un de ces groupes.

## Écritures ajoutées en T06a, tour 2

- `PUT /api/displaygroup/{displayGroupId}` (`displayGroup`, `description`, `tags`, `isDynamic`, `folderId`) : 409 si le nom est pris par un autre groupe ; description et tags non envoyés remis à vide (comme Xibo, à notre connaissance).
- `POST /api/displaygroup/{displayGroupId}/display/unassign` (`displayId[]`).
- `PUT /api/playlist/{playlistId}` (`name`, `tags`, `isDynamic`, `folderId`).
- `GET /api/playlist/usage/layouts/{playlistId}` : liste des layouts qui diffusent la playlist (layouts plein écran créés depuis elle), avec `X-Total-Count`. Aucun layout : réponse exacte du vrai Xibo 4.5.6 (`200`, `X-Total-Count: 0`, `{"data":"Specified Playlist item is not in use."}`, T17). **Format quand des layouts l'utilisent : choisi par le mock, à vérifier sur le vrai Xibo.**
- `PUT /api/layout/{layoutId}` (`name`, `folderId`… ) : renomme le layout (et donc sa campagne propre).
- `DELETE /api/layout/{layoutId}` : supprime le layout, sa campagne propre et les événements de cette campagne (à vérifier sur le vrai Xibo).
- `DELETE /api/playlist/{playlistId}` (T22) : supprime la playlist et ses widgets ; un layout qui la diffusait reste en place, vide (à vérifier sur le vrai Xibo ; le worker supprime toujours le layout avant).
- `GET /api/library/usage/layouts/{mediaId}` (T22) : layouts qui utilisent le média (directement, ou par une playlist diffusée), même forme que le rapport des playlists ; non utilisé → `{"data":"Specified Media item is not in use."}` avec `X-Total-Count: 0` (texte supposé).
- Zones des layouts (T22) : `GET /api/layout?embed=regions` renvoie `regions` (`regionId`, `width`, `height`, `top`, `left`, `zIndex`). `POST /layout/fullscreen` avec `type=playlist` crée une zone pleine page ; avec `type=media`, une zone à la taille propre du média (défaut 1280×720), centrée — reproduit le « en petit au centre » constaté sur le vrai Xibo 4.5.6.
- Layouts plein écran cachés (T23, comme le vrai Xibo 4.5.6) : `GET /api/layout` ne renvoie **jamais** un layout créé par `POST /layout/fullscreen`, quel que soit le filtre (`layoutId`, nom, campagne…). Seuls les rapports d'utilisation (playlist, média) et `GET /api/layout/status/{layoutId}` le voient. `state.hideFullscreenLayouts = false` (pilotage de test seulement) les rend de nouveau visibles, pour simuler un layout créé à la main dans Xibo.
- `GET /api/layout/status/{layoutId}` (T23) : `200` avec le layout s'il existe (y compris plein écran), `404` sinon. Corps du vrai Xibo non relevé : le client ne lit que le code HTTP.
- `GET /api/schedule` (T23) : le paramètre `eventId` (absent du swagger) est **accepté mais ignoré**, comme sur le vrai Xibo 4.5.6 qui renvoie alors tous les événements du CMS (route marquée `ignoredParams` ; tout autre paramètre inconnu reste refusé en mode strict). `state.scheduleFiltersIgnored = true` (pilotage de test) : pire cas, tous les filtres ignorés, pour prouver que le worker refiltre localement.

## Routes propres au mock (n'existent pas sur le vrai Xibo)

- `GET /api/display/screenshot/{displayId}` : dernière capture (PNG). Absente du swagger, mais existe sur le vrai Xibo 4.5.6 (qui renvoie un JPEG, T18).
- `PUT /api/display/requestscreenshot/{displayId}` : répond `200` avec le corps `[]`, comme le vrai Xibo 4.5.6 (T18).
- API de contrôle, sans authentification :
  - `POST /__control/reset` : remet les données de départ.
  - `POST /__control/fault` avec un JSON :
    - `{"type":"http","path":"/api/display","status":500,"times":2}` : erreur 500 sur une route (préfixe possible : `"/api/playlist*"`), `delayMs` pour un délai, `network: true` pour couper la connexion ;
    - options de la panne `http` (ajoutées par la QA) : `body` (+ `contentType`, défaut `text/html`, et `headers`, ex. `{"Location": "…"}` pour une redirection) pour renvoyer un corps brut (page HTML, JSON malformé, `""`) ; `truncateBody: true` pour couper la connexion au milieu de la réponse ; `afterHandler: true` pour exécuter d'abord la requête pour de vrai, puis appliquer la panne (« Xibo a fait l'action mais la réponse s'est perdue ») ;
    - option `skip` (ajoutée par la QA T05a) : laisse passer normalement les N premières requêtes correspondantes avant d'appliquer la panne (ex. `{"type":"http","path":"/api/display","status":500,"skip":1,"times":1}` = la 2e page d'une liste paginée échoue) ;
    - `{"type":"screenshotImage","displayId":1,"base64":"…"}` (ajouté par la QA T05a) : image envoyée par l'écran à ses prochaines captures (taille ou format au choix ; une image JPEG est servie en `image/jpeg`, ajouté par la QA T18) ;
    - `{"type":"expireTokens"}` : tous les tokens deviennent invalides ;
    - `{"type":"displayOffline","displayId":1}` / `{"type":"displayOnline","displayId":1}` ;
    - `{"type":"mediaInventoryStatus","displayId":1,"status":2,"hold":true}` (T08a) : force l'état de téléchargement d'un écran (1 = à jour, 2 = téléchargement, 3 = pas à jour) ; `hold: true` le fige (un `collectNow` ne le fait plus passer à « à jour »), `hold: false` rend le comportement normal.
    - `{"type":"mediaConversion","ms":2000}` (T20) : les médias envoyés ensuite restent « en cours de conversion » (`released: 0` dans `GET /library`) pendant ce délai, comme Xibo 4.5 qui les traite après l'envoi ; pendant ce temps `POST /layout/fullscreen` et `PUT /layout/publish/{layoutId}` répondent 422 « … is pending conversion ». Défaut 0 (prêts tout de suite) ; réglable aussi au démarrage (`mediaConversionMs`).
    - `{"type":"mediaReleased","mediaId":5,"released":2}` (T20) : force l'état d'un média (0 = en cours de conversion, 1 = prêt, 2 = image trop grande : 422 « … is too large … ») ; `releaseAfterMs` (avec 0) : prêt tout seul après ce délai.
  - `DELETE /__control/fault` : retire les pannes.
  - `GET /__control/requests` : journal des requêtes reçues ; `GET /__control/state` : état courant.

## Simplifications connues

- Mode strict : un paramètre inconnu renvoie 400 (le vrai Xibo l'ignore). Un corps qui n'est ni urlencoded ni multipart (JSON…) est refusé en 415.
- `GET /schedule/data/events` ne déroule pas les récurrences (une entrée par événement).
- `DELETE /schedulerecurrence/{eventId}` supprime toute la série.
- Les vidéos ont une durée fixe de 30 s ; leur vignette est une image fixe.
- `POST /layout/fullscreen` nomme le layout comme sa playlist (ou son média) et le range dans le dossier de cette source ; sa campagne propre porte le même nom. **Choix du mock, à vérifier sur le vrai Xibo** (la préparation des écrans s'en sert pour retrouver un layout dont la réponse de création s'est perdue).
- Un nom de display group déjà pris renvoie 409 ; les playlists et les dossiers acceptent les doublons de nom (comme Xibo, à notre connaissance).
- `GET /display` renvoie le drapeau « autorisé » sous le nom `licensed` (comme le swagger) ; le filtre de la requête s'appelle `authorised`. Un écran connecté (`loggedIn = 1`) voit son `lastAccessed` remis à « maintenant » à chaque lecture.
- Une capture demandée remet `screenShotRequested` à 0 quand l'image est prête (après `collectDelayMs`), seulement si l'écran est toujours connecté. Redemandée entre-temps : chaque demande envoie son image, mais seule la dernière remet `screenShotRequested` à 0 (T85b) ; une dernière demande faite hors ligne reste donc en attente.
