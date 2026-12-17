# Spécification produit — Tevee Screens

Maquette validée par Mehdi (7 écrans) : https://claude.ai/artifact/XbNZMS4dSzZ6Pe7qaczYLh
Si la maquette n'est pas accessible, cette page fait foi.

## Utilisateurs

- **Client** (gérant ou employé d'un commerce) : gère uniquement les écrans de son commerce. Veut aller vite, souvent depuis son téléphone, souvent pour une promo de dernière minute.
- **Admin Tevee** (Mehdi et son équipe) : voit tous les clients, crée les clients, attribue les écrans, peut ouvrir l'espace de n'importe quel client (bandeau « Vous êtes dans l'espace de X — Quitter » toujours visible).

## Vocabulaire côté client (jamais de jargon Xibo)

| On dit | Ça correspond dans Xibo à |
|---|---|
| Écran | display (+ son display group dédié) |
| Ce qui passe sur cet écran | la playlist dédiée de l'écran |
| Média / design | média de la médiathèque |
| Campagne | événement(s) planifié(s), éventuellement récurrents |
| Diffusion express | événement prioritaire avec heure de fin |
| Publier | mise à jour playlist + collectNow + vérification |

Les mots « layout », « campagne Xibo », « display group », « widget », « daypart » n'apparaissent jamais dans l'interface client.

## Écrans de l'espace client

Menu : Mes écrans · Diffusion express · Campagnes · Planning · Médiathèque.

### 1. Mes écrans (accueil)
- En-tête : nombre d'écrans, combien à jour, combien hors ligne. Bouton principal « Diffuser une promo maintenant ».
- Bandeau d'alerte si un écran ne répond plus (« L'écran Terrasse ne répond plus depuis 2 h — vérifiez qu'il est allumé et connecté. L'équipe Tevee est prévenue. »).
- Une carte par écran : dernière capture (avec heure), nom, voyant d'état, ce qu'il diffuse, dernier contact, boutons « Modifier » et « Rafraîchir la capture ».
- Voyants : 🟢 En ligne · à jour / 🟠 Téléchargement (x/y si connu) / 🔴 Hors ligne (dernier contact > 10 min, réglable).
- Bloc « Aujourd'hui sur vos écrans » : créneaux du jour (passés, en cours, à venir).

### 2. Modifier un écran
- Liste ordonnée de ce qui passe (glisser-déposer pour réordonner) : vignette, nom, type, période d'affichage, durée modifiable, bouton retirer.
- Zone de dépôt : depuis la médiathèque ou l'ordinateur/téléphone.
- Colonne droite : « À l'écran en ce moment » (capture + bouton nouvelle capture), mini médiathèque, suivi de la dernière publication en 3 étapes : Envoyée au serveur → Téléchargée par l'écran → Affichage confirmé par capture.
- Barre du bas : « N modifications pas encore publiées » + Annuler + **Publier sur l'écran**.

### 3. Diffusion express
- Étape 1 visuel (choisir ou importer), étape 2 écrans (cases à cocher avec état ; les écrans hors ligne sont décochés par défaut), étape 3 durée (1 heure / jusqu'à une heure / jusqu'à la fermeture / dates personnalisées).
- Récapitulatif : écrans, début « Maintenant », fin. Bouton **Diffuser maintenant**. « Ensuite, chaque écran reprend automatiquement son contenu habituel. »
- Passe devant tout le reste (priorité maximale).

### 4. Mes campagnes
- Onglets Toutes / En diffusion / Programmées / Terminées.
- Ligne : vignette, nom, état (« En diffusion maintenant », « Prochaine : dim. 22 nov. 10:00 », « Terminée »), récurrence en clair, écrans, période, mode (« Remplace » / « Dans la rotation »), Modifier · Pause · Dupliquer.

### 5. Nouvelle campagne / modifier une campagne
1. Nom
2. Quels designs ? (un ou plusieurs, dans l'ordre)
3. Sur quels écrans ?
4. Quand ? — **Une seule fois** (début, fin) | **Tous les jours** | **Certains jours** (L M M J V S D) ; plage horaire (ou toute la journée) ; à partir du … jusqu'au … (ou sans date de fin)
5. Comment ? — **Remplacer le contenu habituel** (prioritaire pendant le créneau) | **Ajouter à la rotation** (passe avec le reste)
- Panneau « En clair » : phrase de résumé générée + aperçu de la semaine.
- Règle : deux campagnes « Remplace » sur le même créneau → elles alternent ; la diffusion express passe toujours devant.

### 6. Planning
- Vue semaine (08:00–24:00), filtre par écran, blocs par campagne, ligne « maintenant », légende. En dehors des créneaux, l'écran passe son contenu habituel.

### 7. Médiathèque
- Import glisser-déposer (images jpg/png/webp, vidéos mp4). Limites : image ≤ 20 Mo, vidéo ≤ 300 Mo, les vidéos sont recompressées (H.264, 1080p max) avant envoi à Xibo.
- Vignettes, recherche, suppression (refusée si le média est utilisé, avec la liste des endroits).

## Espace admin

- Vue d'ensemble : chiffres clés (clients actifs, écrans gérés, en ligne et à jour, hors ligne, non attribués), tableau des clients (écrans, état, dernière publication et par qui, « Ouvrir son espace »).
- **Nouvel écran détecté dans Xibo** : un display autorisé qui n'est attribué à aucun client apparaît ; l'admin choisit le client et le nom affiché → l'app prépare tout dans Xibo (display group, playlist, layout plein écran, événement « toujours »).
- Alertes : écrans hors ligne, publications en échec, écarts entre notre base et Xibo.
- Gestion des clients et de leurs utilisateurs (inviter, désactiver, nouveau mot de passe initial si l'ancien est perdu).
- Journal d'audit : qui a publié quoi, quand.

## Exigences transverses

- Tout en français, ton simple et rassurant.
- Utilisable sur téléphone (le gérant publie souvent depuis son mobile).
- Aucune action ne prétend avoir réussi tant que Xibo ne l'a pas confirmé.
- Temps de réponse de l'interface < 1 s hors envoi de fichiers ; les opérations Xibo se font en tâche de fond avec suivi visible.
