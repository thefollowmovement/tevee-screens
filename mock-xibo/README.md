# Xibo simulé

Imitation locale du CMS Xibo 4.0.x (état en mémoire) pour le développement et les tests. **Ce n'est pas le vrai Xibo** : seuls les endpoints utilisés par `src/server/xibo/` sont implémentés, avec les mêmes routes et noms de paramètres que `docs/xibo/swagger.json` (vérifié par `mock-xibo/server.test.ts`).

- Lancer : `npm run mock:xibo` → `http://127.0.0.1:4010` (port modifiable avec `MOCK_XIBO_PORT`). Identifiants acceptés : ceux de `.env.example` (`exemple` / `exemple`).
- Dans les tests : `const mock = await startMockXibo({ port: 0 })` → `{ url, state, control, reset, requests, stop }`.
- Données de départ : 3 écrans (1 en ligne et à jour, 2 hors ligne, 3 en téléchargement), dossier racine, dayparts « Custom » (id 1) et « Always » (id 2), résolution 1920×1080.
- Comportements : `collectNow` fait passer un écran en ligne à « à jour » après un court délai ; une capture demandée sur un écran en ligne devient disponible après ce délai.

## Routes propres au mock (n'existent pas sur le vrai Xibo)

- `GET /api/display/screenshot/{displayId}` : dernière capture (PNG).
- API de contrôle, sans authentification :
  - `POST /__control/reset` : remet les données de départ.
  - `POST /__control/fault` avec un JSON :
    - `{"type":"http","path":"/api/display","status":500,"times":2}` : erreur 500 sur une route (préfixe possible : `"/api/playlist*"`), `delayMs` pour un délai, `network: true` pour couper la connexion ;
    - options de la panne `http` (ajoutées par la QA) : `body` (+ `contentType`, défaut `text/html`, et `headers`, ex. `{"Location": "…"}` pour une redirection) pour renvoyer un corps brut (page HTML, JSON malformé, `""`) ; `truncateBody: true` pour couper la connexion au milieu de la réponse ; `afterHandler: true` pour exécuter d'abord la requête pour de vrai, puis appliquer la panne (« Xibo a fait l'action mais la réponse s'est perdue ») ;
    - option `skip` (ajoutée par la QA T05a) : laisse passer normalement les N premières requêtes correspondantes avant d'appliquer la panne (ex. `{"type":"http","path":"/api/display","status":500,"skip":1,"times":1}` = la 2e page d'une liste paginée échoue) ;
    - `{"type":"screenshotImage","displayId":1,"base64":"…"}` (ajouté par la QA T05a) : image envoyée par l'écran à ses prochaines captures (taille ou format au choix) ;
    - `{"type":"expireTokens"}` : tous les tokens deviennent invalides ;
    - `{"type":"displayOffline","displayId":1}` / `{"type":"displayOnline","displayId":1}`.
  - `DELETE /__control/fault` : retire les pannes.
  - `GET /__control/requests` : journal des requêtes reçues ; `GET /__control/state` : état courant.

## Simplifications connues

- Mode strict : un paramètre inconnu renvoie 400 (le vrai Xibo l'ignore). Un corps qui n'est ni urlencoded ni multipart (JSON…) est refusé en 415.
- `GET /schedule/data/events` ne déroule pas les récurrences (une entrée par événement).
- `DELETE /schedulerecurrence/{eventId}` supprime toute la série.
- Les vidéos ont une durée fixe de 30 s ; leur vignette est une image fixe.
- `GET /display` renvoie le drapeau « autorisé » sous le nom `licensed` (comme le swagger) ; le filtre de la requête s'appelle `authorised`. Un écran connecté (`loggedIn = 1`) voit son `lastAccessed` remis à « maintenant » à chaque lecture.
- Une capture demandée remet `screenShotRequested` à 0 quand l'image est prête (après `collectDelayMs`), seulement si l'écran est toujours connecté.
