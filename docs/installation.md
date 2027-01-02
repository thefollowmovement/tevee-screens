# Installer et mettre à jour Tevee Screens

Ce guide s'adresse à quelqu'un qui sait copier des commandes dans un terminal Linux, sans être développeur.

**Ce qui a été essayé** : la création de la base, sa mise à jour, la création de l'admin, les refus de démarrer, le worker (avec le Xibo simulé), le démarrage de l'application construite, la sauvegarde et la restauration, sur PostgreSQL 16. **Les parties systemd (services et sauvegarde de nuit) et nginx n'ont pas pu être essayées** : avancez pas à pas et vérifiez chaque étape. L'installation se fait avec systemd, choix de Mehdi ; Docker n'est pas prévu.

**Copiez les commandes une par une**, et lisez ce qui s'affiche avant de passer à la suivante.

Les adresses et mots de passe de ce guide sont faux. Remplacez partout :

| Dans le guide | Par |
|---|---|
| `ecrans.example.com` | l'adresse publique de votre application |
| `xibo.example.com` | l'adresse de votre Xibo |
| `MOT-DE-PASSE-BASE` | le mot de passe créé à l'étape 2 |
| `ADRESSE-DU-DEPOT` | l'adresse du dépôt GitHub (bouton « Code » sur GitHub) |

## Ce qui va tourner

- **L'application** : le site que voient les commerçants et l'équipe Tevee.
- **Le worker** : un deuxième programme, sans page web. Il parle à Xibo, publie, surveille les écrans. Sans lui, rien ne part sur les écrans.
- **PostgreSQL** : la base de données, partagée par les deux.
- **nginx** : reçoit les visiteurs en https et les envoie à l'application.

## 1. Installer les programmes

Il faut une machine Linux (les commandes ci-dessous sont pour Debian ou Ubuntu), un compte qui peut utiliser `sudo`, et un nom de domaine qui pointe déjà vers cette machine.

```bash
sudo apt update
sudo apt install -y git curl postgresql ffmpeg nginx certbot python3-certbot-nginx
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs
```

Vérifiez :

```bash
node --version      # v22.9 ou plus récent dans la série 22
command -v node     # /usr/bin/node (sinon, adaptez les fichiers de l'étape 7)
ffmpeg -version     # sans ffmpeg, les vidéos partent telles quelles et sans vignette
```

Créez l'utilisateur dédié `tevee`, le dossier des fichiers envoyés (médias, captures) et celui des sauvegardes, **en dehors** du dossier du code :

```bash
sudo useradd --system --create-home --home-dir /srv/tevee --shell /bin/bash tevee
sudo install -d -o tevee -g tevee -m 750 /var/lib/tevee-screens
sudo install -d -o tevee -g tevee -m 700 /var/backups/tevee
```

## 2. Créer la base

Fabriquez un mot de passe fait seulement de lettres et de chiffres (d'autres caractères peuvent rendre l'adresse de la base illisible), et notez-le :

```bash
openssl rand -hex 24
```

Créez l'utilisateur de la base (le mot de passe est demandé deux fois), puis la base :

```bash
sudo -u postgres createuser --pwprompt tevee
sudo -u postgres createdb --owner=tevee --encoding=UTF8 --template=template0 tevee
```

## 3. Récupérer le code

```bash
sudo -iu tevee
git clone --branch develop ADRESSE-DU-DEPOT app
cd app
ls package.json    # doit répondre « package.json »
```

**Quelle version installer ?** Le dépôt a deux versions :

- `develop` : le travail en cours. C'est la seule qui contient l'application tant que Mehdi n'a pas fusionné `develop` dans `main`. À utiliser pour une **installation d'essai**, avec des clients et des écrans de test.
- `main` : la version validée par Mehdi sur le vrai Xibo. À utiliser pour de vrais clients, dès qu'elle contient l'application : remplacez alors `develop` par `main` dans la commande.

Si `ls` répond « No such file or directory », vous avez pris `main` trop tôt : tapez `git checkout develop`, puis recommencez `ls package.json`.

Si le dépôt est privé, GitHub demande un nom d'utilisateur et un jeton d'accès (pas votre mot de passe).

**Restez connecté en `tevee`, dans le dossier `/srv/tevee/app`, jusqu'à la fin de l'étape 6.** Pour y revenir plus tard : `sudo -iu tevee`, puis `cd app`.

## 4. Régler le fichier d'environnement

```bash
cp .env.example .env.local
chmod 600 .env.local        # lisible seulement par l'utilisateur tevee : il contient les mots de passe
openssl rand -base64 32     # le secret à coller dans BETTER_AUTH_SECRET
nano .env.local
```

Lignes à régler (les autres peuvent rester telles quelles ; elles sont expliquées dans `.env.example`) :

```bash
DATABASE_URL=postgres://tevee:MOT-DE-PASSE-BASE@127.0.0.1:5432/tevee
XIBO_URL=https://xibo.example.com
XIBO_CLIENT_ID=identifiant-factice
XIBO_CLIENT_SECRET=secret-factice-a-remplacer
BETTER_AUTH_SECRET=colle-ici-le-resultat-de-openssl
BETTER_AUTH_URL=https://ecrans.example.com
TRUSTED_PROXY_HOPS=1
STORAGE_DIR=/var/lib/tevee-screens
BACKUP_DIR=/var/backups/tevee
BACKUP_KEEP_DAYS=30
```

- `XIBO_CLIENT_ID` et `XIBO_CLIENT_SECRET` viennent de Xibo : menu Applications, ajouter une application de type « client credentials ». Le secret fait 16 caractères au moins.
- `BETTER_AUTH_SECRET` : 32 caractères au moins. Ne le changez plus ensuite.
- `BETTER_AUTH_URL` : l'adresse publique, obligatoirement en `https://`.
- `TRUSTED_PROXY_HOPS=1` : un seul proxy (nginx) devant l'application.
- `STORAGE_DIR` : le même dossier pour l'application et le worker, et jamais partagé avec une autre installation.
- `BACKUP_DIR` : le dossier des sauvegardes, réservé à cette installation (étape 10). `BACKUP_KEEP_DAYS` : combien de jours on les garde (et le nombre qu'on garde toujours, même plus vieilles).
- E-mails d'alerte (conseillé) : voir « Régler les e-mails d'alerte » à l'étape 9.
- `STORAGE_LOW_FREE_MB` et `STORAGE_RESERVE_MB` (facultatif, en Mo) : place libre sous laquelle l'équipe est alertée (5120, soit 5 Go), et place toujours gardée libre, les envois de fichiers étant refusés en dessous (1024, soit 1 Go). 0 éteint le contrôle. Gardez le premier plus grand que le second, pour être prévenu avant les clients. Les deux services lisent ces valeurs.
- N'ajoutez pas `NODE_ENV` dans ce fichier : les services de l'étape 7 s'en chargent.
- Évitez `$`, `#`, les guillemets et les espaces dans les valeurs.

## 5. Installer, mettre la base à jour, construire

```bash
npm ci                # jamais « npm ci --omit=dev » : npm run build a besoin des outils de développement
npm run db:migrate    # crée les tables
npm run build
```

`npm run db:migrate` répond « Base mise à jour : … migrations appliquées. » Relancée, elle répond « La base est déjà à jour. » On peut la relancer sans risque.

## 6. Créer le compte admin

```bash
npm run create-admin -- --force-postgres
```

La commande demande l'e-mail, puis le mot de passe (12 caractères au moins ; rien ne s'affiche pendant la frappe). `--force-postgres` confirme que c'est bien la vraie base. Relancée avec le même e-mail, elle remplace le mot de passe. Elle refuse une adresse avec laquelle on ne pourrait pas se connecter (accent, espace ou caractère invisible copié-collé, deux points de suite, chevrons…) et l'explique tout de suite, avant de demander le mot de passe : retapez-la à la main, par exemple `prenom.nom@example.com`. Si l'adresse d'un compte existant avait été retouchée à la main dans la base (majuscules, espaces autour), la commande retrouve ce compte, remet son adresse propre et le dit en une phrase. Si plusieurs comptes ont la même adresse à ces détails près, elle ne change rien : supprimez ou renommez l'un d'eux dans la base, puis relancez-la.

Quittez ensuite l'utilisateur `tevee` :

```bash
exit
```

## 7. Créer les deux services

Premier fichier : `sudo nano /etc/systemd/system/tevee-app.service`

```ini
[Unit]
Description=Tevee Screens - application
After=network-online.target postgresql.service
Wants=network-online.target

[Service]
User=tevee
Group=tevee
WorkingDirectory=/srv/tevee/app
Environment=NODE_ENV=production
ExecStart=/usr/bin/node node_modules/next/dist/bin/next start -H 127.0.0.1 -p 3000
Restart=always
RestartSec=10
SuccessExitStatus=143

[Install]
WantedBy=multi-user.target
```

Deuxième fichier : `sudo nano /etc/systemd/system/tevee-worker.service`

```ini
[Unit]
Description=Tevee Screens - worker
After=network-online.target postgresql.service
Wants=network-online.target

[Service]
User=tevee
Group=tevee
WorkingDirectory=/srv/tevee/app
Environment=NODE_ENV=production
ExecStart=/usr/bin/node --conditions=react-server --env-file=.env.local --import tsx src/worker/index.ts
Restart=always
RestartSec=10
KillMode=mixed
TimeoutStopSec=20min

[Install]
WantedBy=multi-user.target
```

- L'application lit `.env.local` toute seule ; le worker le lit grâce à `--env-file`. C'est la commande de `npm run worker`, lancée sans npm (npm ne transmet pas toujours l'ordre d'arrêt), à une différence près : `--env-file` au lieu de `--env-file-if-exists`, pour que le service refuse de démarrer si `.env.local` manque au lieu de tourner sans réglages.
- `-H 127.0.0.1` : l'application n'est joignable que par nginx, pas directement depuis internet.
- `TimeoutStopSec=20min` : à l'arrêt, le worker finit la tâche en cours. Préparer puis envoyer une grosse vidéo peut prendre plus d'un quart d'heure. D'habitude, l'arrêt prend quelques secondes.
- Un seul worker par base : un deuxième s'arrête tout de suite.

Démarrez les deux :

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now tevee-app tevee-worker
systemctl status tevee-app tevee-worker
```

## 8. Mettre nginx devant, en https

Créez le fichier : `sudo nano /etc/nginx/sites-available/tevee-screens`

```nginx
server {
    listen 80;
    server_name ecrans.example.com;

    # Une vidéo peut peser 300 Mo. Un peu plus ici, pour que ce soit
    # l'application qui refuse un fichier trop lourd, avec un message clair.
    client_max_body_size 310m;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_request_buffering off;
        proxy_read_timeout 300s;

        # Fichier refusé en plein envoi (serveur plein, mauvais format) : le
        # message s'affiche en 2 secondes environ, au lieu de 30 au pire. Si
        # « Envoi interrompu » s'affiche à la place du message (possible sous
        # Windows, pas vérifié), retirez cette ligne.
        lingering_time 2s;
    }
}
```

Activez-le, puis demandez le certificat https (gratuit, renouvelé tout seul) :

```bash
sudo ln -s /etc/nginx/sites-available/tevee-screens /etc/nginx/sites-enabled/
sudo nginx -t
sudo systemctl reload nginx
sudo certbot --nginx -d ecrans.example.com
```

Si certbot propose de rediriger http vers https, acceptez. Les lignes `Host`, `X-Forwarded-Host` et `X-Forwarded-For` sont nécessaires : sans elles, l'envoi de médias est refusé ou la protection contre les essais de mots de passe voit tous les visiteurs comme un seul.

## 9. Vérifier que tout marche

1. `systemctl status tevee-app tevee-worker` : les deux sont « active (running) ».
2. `sudo journalctl -u tevee-worker -n 50` : on lit « Verrou « un seul worker » pris sur la base. », puis « Démarrage : synchro toutes les 60 s… », sans ligne d'erreur ensuite.
3. `sudo journalctl -u tevee-app -n 50` : pas de ligne « Configuration invalide » ni « Le serveur ne démarre pas ».
4. Ouvrez `https://ecrans.example.com` et connectez-vous avec le compte admin.
5. Après une minute, les écrans déclarés dans Xibo apparaissent, à attribuer à un client.
6. Dans l'espace d'un client de test, envoyez une image puis une vidéo : la vignette doit apparaître.
7. Redémarrez la machine (`sudo reboot`) et vérifiez que le site revient tout seul.

### Régler les e-mails d'alerte

1. Dans `.env.local`, renseignez les trois lignes ensemble, avec les valeurs données par votre fournisseur d'e-mail :

   ```bash
   ALERT_SMTP_URL=smtps://utilisateur:motdepasse-factice@smtp.example.com:465
   ALERT_EMAIL_TO=equipe@example.com
   ALERT_EMAIL_FROM=tevee-screens@example.com
   ```

   Dans l'adresse, un `@` de l'utilisateur ou du mot de passe s'écrit `%40`.
2. `sudo systemctl restart tevee-app tevee-worker`.
3. Ouvrez la vue d'ensemble de l'espace d'administration : elle doit dire « E-mails d'alerte : actifs ». Appuyez sur « Envoyer un e-mail d'essai ».
4. « Parti » veut dire accepté par le serveur d'e-mail : vérifiez que le message est bien arrivé, et regardez aussi dans les indésirables. En cas d'échec, ouvrez « Détail technique ».

La même page montre la place libre sur le disque et la dernière sauvegarde.

## 10. Sauvegarde automatique

Chaque nuit à 3 h 30, la base **et** les fichiers sont copiés dans `/var/backups/tevee`, sans couper le site. Les sauvegardes de plus de 30 jours sont supprimées (`BACKUP_KEEP_DAYS`), seulement après une sauvegarde réussie, et il en reste toujours au moins 30. Un fichier déjà sauvegardé n'est pas recopié : seule la première sauvegarde prend autant de place que tous vos médias.

**Installation faite avec un ancien guide** : si la ligne `BACKUP_KEEP_DAYS` de `.env.local` vaut encore 14, cette valeur reste appliquée, au lieu de 30. Pour passer à 30 jours, ouvrez le fichier (`sudo -iu tevee`, `cd app`, puis `nano .env.local`), mettez 30 à la place (ou supprimez la ligne), enregistrez, refaites la copie de `.env.local` que vous gardez en lieu sûr (voir « Ce que la sauvegarde ne contient pas », plus bas), puis tapez `exit`. Ensuite, comme après tout changement de `.env.local`, redémarrez : `sudo systemctl restart tevee-app tevee-worker` (sans danger : le site est coupé un court moment). La sauvegarde suivante lit la nouvelle valeur (seule la sauvegarde lit `BACKUP_KEEP_DAYS` : le redémarrage suit simplement la règle générale).

Premier fichier : `sudo nano /etc/systemd/system/tevee-sauvegarde.service`

```ini
[Unit]
Description=Tevee Screens - sauvegarde
After=postgresql.service

[Service]
Type=oneshot
User=tevee
Group=tevee
WorkingDirectory=/srv/tevee/app
Environment=NODE_ENV=production
ExecStart=/usr/bin/node --conditions=react-server --env-file=.env.local --import tsx scripts/backup.ts
Nice=10
```

Deuxième fichier : `sudo nano /etc/systemd/system/tevee-sauvegarde.timer`

```ini
[Unit]
Description=Tevee Screens - sauvegarde chaque nuit

[Timer]
OnCalendar=*-*-* 03:30:00 Europe/Paris
Persistent=true

[Install]
WantedBy=timers.target
```

`Persistent=true` : si la machine était éteinte à 3 h 30, la sauvegarde se fait au démarrage suivant.

Activez la sauvegarde de nuit, puis faites-en une tout de suite pour vérifier (la deuxième commande attend la fin, sans rien afficher) :

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now tevee-sauvegarde.timer
sudo systemctl start tevee-sauvegarde.service
sudo journalctl -u tevee-sauvegarde -n 20 --no-pager
```

Redémarrez enfin le worker, pour qu'il connaisse `BACKUP_DIR` si vous venez de l'ajouter : `sudo systemctl restart tevee-worker`.

**Être prévenu.** Le worker regarde ce dossier au démarrage, puis toutes les 15 minutes :

- la vue d'ensemble de l'espace d'administration (`/admin`) montre la date de la dernière sauvegarde complète ;
- s'il n'y a pas eu de sauvegarde complète depuis plus de 26 heures, l'équipe Tevee reçoit une alerte « Pas de sauvegarde récente » sur cette page et par e-mail (si les e-mails d'alerte sont réglés, étape 9). Elle se ferme seule dès qu'une sauvegarde récente existe. Après un démarrage, elle attend 15 minutes, le temps que la sauvegarde manquée commence ;
- si le dossier ne contient plus la dernière sauvegarde connue (disque débranché, par exemple), `/admin` le dit et garde sa date. Les 26 heures continuent de compter. Même message après un changement de `BACKUP_DIR`, jusqu'à la première sauvegarde dans le nouveau dossier : faites-en une tout de suite.

**Si les sauvegardes sont sur un disque à part**, tapez d'abord `df -h /var/backups/tevee` avant de lancer une sauvegarde. La colonne « Monté sur » (« Mounted on ») doit montrer ce disque, pas `/`. Si elle montre `/`, le disque n'est pas branché (ou pas monté) : la sauvegarde s'écrirait sur le disque du serveur, et `/admin` redeviendrait normal à tort. La sauvegarde de nuit peut faire disparaître l'avertissement de la même façon : après un avertissement, vérifiez toujours avec `df`, même s'il a disparu.

Si toute la machine ou le worker est arrêté, cette alerte ne part pas : c'est le rôle de la surveillance extérieure (étape 11).

Pour chercher la cause, ou vérifier vous-même :

```bash
sudo journalctl -u tevee-sauvegarde -n 20 --no-pager    # « Sauvegarde terminée : … », jamais « Échec »
sudo ls /var/backups/tevee                              # un dossier « sauvegarde-DATE » par nuit
systemctl list-timers tevee-sauvegarde.timer            # la prochaine
```

« Attention : … médias de la base n'ont pas de fichier » dans ce journal : la sauvegarde est faite, mais ces fichiers manquent déjà sur le serveur. « Datée dans le futur » : l'heure du serveur était fausse (`timedatectl`) ; une telle sauvegarde ne compte pas et n'est jamais supprimée toute seule.

Un dossier qui s'appelle `sauvegarde-…` est toujours complet ; un dossier `.en-cours-…` est une sauvegarde pas finie, retiré tout seul par la suivante.

**Ce que la sauvegarde ne contient pas :**

- `.env.local` (mots de passe et secrets) : gardez-en une copie en lieu sûr, à refaire après chaque changement. Sans elle, il faut tout régler de nouveau.
- Les envois de médias en cours au moment de la copie.
- Ce qui est dans Xibo.

**Les sauvegardes restent sur ce serveur seulement** (choix de Mehdi, 2026-12-24) : aucune copie n'est faite sur une autre machine. Ce que cela veut dire : si le disque du serveur tombe en panne, ou si la machine est perdue (panne, effacement, problème chez l'hébergeur), les sauvegardes sont perdues **en même temps que la base et les fichiers**. Si les sauvegardes sont sur un disque à part (voir plus haut), une panne de ce disque-là les perd aussi ; une panne du disque du serveur, elle, les laisse. Gardées sur le disque du serveur, elles protègent seulement d'une erreur ou d'une mise à jour ratée, quand ce disque, lui, va bien. Elles contiennent les comptes et les fichiers des clients : le dossier `/var/backups/tevee` reste réservé à l'utilisateur `tevee`.

Pour faire une sauvegarde à la main à tout moment : `sudo -iu tevee`, `cd app`, `npm run backup`. Jamais avec `sudo npm run backup`.

## 11. Surveiller `/api/sante`

Toutes les alertes viennent du worker : s'il s'arrête, personne n'est prévenu. Une surveillance **extérieure** (pas sur cette machine, sinon elle s'arrête en même temps que la machine) comble ce trou. On utilise la surveillance intégrée de l'hébergeur.

L'adresse `/api/sante` s'ouvre sans connexion et ne montre rien d'un client. Elle répond avec le code **200** quand l'application, la base, le worker et Xibo vont bien, **503** quand l'un d'eux ne répond plus (depuis plus de 10 minutes pour le worker et Xibo).

Dans l'espace client de l'hébergeur, ouvrez la partie surveillance et créez une nouvelle surveillance.

**Choisissez une surveillance de type adresse web (HTTP ou HTTPS) qui lit le code de réponse.** Un simple « ping » ou un test de port ne suffit pas : il ne voit ni l'arrêt du worker ni une panne de Xibo, car le site répond quand même (avec 503). Si l'hébergeur ne propose que ça, il faudra un autre service de surveillance : prévenez Tevee.

- **Adresse** : `https://ecrans.example.com/api/sante` (avec votre nom de domaine).
- **Fréquence** : toutes les 1 à 5 minutes (choisissez la plus courte proposée).
- **Alerte** : si la réponse n'est pas 200 (ou s'il n'y a pas de réponse). Si l'hébergeur le propose : seulement après 2 ou 3 échecs de suite, et un message quand tout revient.
- **Délai d'attente** : si l'hébergeur permet de le régler, mettez 10 secondes. Sans réponse dans ce délai, la vérification compte comme un échec (l'adresse répond en 3 secondes au plus).
- **Prévenir** : par e-mail, à une adresse lue tous les jours.

Pour vérifier : `curl -i https://ecrans.example.com/api/sante` affiche `200` et `{"ok":true}`. Ensuite, arrêtez le worker (`sudo systemctl stop tevee-worker`) et attendez l'e-mail d'alerte : il peut mettre jusqu'à une demi-heure environ selon la fréquence choisie (l'adresse passe à 503 environ 10 minutes après l'arrêt, puis l'hébergeur doit voir les échecs). Ne relancez le worker (`sudo systemctl start tevee-worker`) qu'après l'alerte, ou au bout de 30 minutes sans alerte (dans ce cas, revoyez les réglages de la surveillance). Si l'hébergeur envoie un message quand tout revient, vérifiez qu'il arrive dans les minutes qui suivent.

L'adresse ne dit pas ce qui est en panne : la page `/admin` le dit. Pendant une mise à jour, le site est coupé : une alerte est normale.

## Mettre à jour

Faites les étapes **dans cet ordre**. Le site est coupé pendant l'opération.

**1. Arrêter et sauvegarder.** On arrête d'abord : rien de ce que font les commerçants n'est perdu si vous devez revenir en arrière.

La première commande peut durer **jusqu'à 20 minutes sans rien afficher** : le worker finit la tâche en cours. Laissez-la finir, n'appuyez pas sur Ctrl+C.

```bash
sudo systemctl stop tevee-app tevee-worker
sudo -iu tevee
cd app
npm run backup    # NOTEZ le dossier affiché : « Sauvegarde terminée : /var/backups/tevee/sauvegarde-… »
```

Si la commande répond « Échec de la sauvegarde », n'allez pas plus loin : corrigez ce qu'elle indique et relancez-la. Pour rouvrir le site en attendant : `exit`, puis `sudo systemctl start tevee-app tevee-worker`.

**Si l'application a été installée avant l'arrivée des sauvegardes automatiques**, `npm run backup` répond « Missing script: "backup" ». Cette fois-là seulement, prenez le nouveau code avant de sauvegarder : il ne touche ni à la base ni aux fichiers tant que `npm run db:migrate` n'est pas lancé. Tapez `exit`, puis :

```bash
sudo install -d -o tevee -g tevee -m 700 /var/backups/tevee
sudo -iu tevee
cd app
git rev-parse --short HEAD    # NOTEZ ce code : il sert pour revenir en arrière
git pull --ff-only
npm ci
nano .env.local               # ajoutez la ligne BACKUP_DIR=/var/backups/tevee
npm run backup                # NOTEZ le dossier affiché
npm run db:migrate
npm run build
exit
```

Passez ensuite directement à « 3. Redémarrer », puis à l'étape 10 pour la sauvegarde de nuit. Si vous devez revenir à ce code-là, suivez « Revenir en arrière », partie « Code d'avant l'arrivée des sauvegardes » : les commandes n'y sont pas dans le même ordre.

**2. Noter la version actuelle, puis prendre la nouvelle.**

Toujours en `tevee`, dans `/srv/tevee/app` :

```bash
git branch --show-current     # « develop » ou « main » : la version suivie
git rev-parse --short HEAD    # NOTEZ ce code : il sert pour revenir en arrière
git pull --ff-only
npm ci
npm run db:migrate
npm run build
exit
```

Si une commande affiche une erreur, arrêtez-vous là : ne lancez pas la suivante. Si `git branch --show-current` ne répond rien (après un retour en arrière), tapez `git checkout develop` ou `git checkout main` avant `git pull --ff-only`.

**3. Redémarrer.**

```bash
sudo systemctl start tevee-app tevee-worker
```

Puis refaites les vérifications 1 à 4 de l'étape 9. Regardez aussi si `.env.example` contient de nouvelles lignes à ajouter dans `.env.local`. Installation faite avec un ancien guide : vérifiez aussi la ligne `BACKUP_KEEP_DAYS` (étape 10, paragraphe « Installation faite avec un ancien guide »).

**Passer de `develop` à `main`** (quand Mehdi a validé) : faites une mise à jour normale, avec deux lignes de plus juste avant `git pull --ff-only` :

```bash
git fetch
git checkout main
```

Après le `git pull`, tapez `ls package.json`. Si ce fichier est introuvable, ou si `npm run db:migrate` annonce une base « plus récente », `main` est encore vide ou en retard sur l'essai. Revenez alors à `develop` jusqu'au bout, sinon le site reste coupé :

```bash
git checkout develop
git pull --ff-only
npm ci
npm run db:migrate
npm run build
exit
sudo systemctl start tevee-app tevee-worker
```

Pour de vrais clients, le plus propre est de repartir d'une base et d'un dossier de fichiers vides.

Si vous oubliez `npm run db:migrate`, l'application et le worker refusent de démarrer et l'écrivent dans leur journal. Si PostgreSQL ne répondait pas encore au démarrage de l'application, elle démarre quand même et revérifie la base toutes les 30 secondes : dès que la base répond, si elle est en retard, l'application s'arrête (« La base de données répond de nouveau, mais le serveur s'arrête… ») ; systemd (`Restart=always`) la relance 10 secondes plus tard, et elle refuse alors de démarrer avec le message habituel tant que `npm run db:migrate` n'a pas été lancé.

## Revenir en arrière

À faire si la nouvelle version pose problème, ou pour retrouver les données d'une sauvegarde. **Ce qui a été fait dans l'application depuis la sauvegarde disparaît du site**, et les écrans peuvent garder dans Xibo des contenus que la base restaurée ne connaît plus : vérifiez ensuite la page admin « Écarts avec Xibo ».

Rien n'est supprimé : l'ancienne base et l'ancien dossier des fichiers sont **renommés**. Il faut donc de la place pour les deux. Base et fichiers viennent toujours ensemble, de la même sauvegarde.

**1. Arrêter, puis mettre l'ancienne base et l'ancien dossier de côté.**

```bash
sudo systemctl stop tevee-app tevee-worker
JOUR=$(date +%Y%m%d_%H%M)
echo "$JOUR"    # NOTEZ cette date : elle est dans le nom de l'ancienne base et de l'ancien dossier
sudo -u postgres psql -c "ALTER DATABASE tevee RENAME TO tevee_avant_retour_$JOUR"
sudo -u postgres createdb --owner=tevee --encoding=UTF8 --template=template0 tevee
sudo mv /var/lib/tevee-screens "/var/lib/tevee-screens.avant-retour-$JOUR"
sudo install -d -o tevee -g tevee -m 750 /var/lib/tevee-screens
```

Si `psql` répond que la base est utilisée (« is being accessed by other users »), une sauvegarde ou une autre commande tourne encore : attendez une minute et relancez cette ligne avant de continuer. Si la connexion à la machine (SSH) coupe, retapez d'abord `JOUR=` suivi de la date notée, puis reprenez à la ligne où vous étiez.

**2. Remettre le code, puis la sauvegarde.** Remplacez `CODE-NOTE` par le code noté pendant la mise à jour, et `DATE-NOTEE` par la fin du nom de la sauvegarde choisie. Pour garder la version actuelle et retrouver seulement les données, sautez les lignes `git checkout`, `npm ci` et `npm run build`.

**Code d'avant l'arrivée des sauvegardes ?** À vérifier d'abord :

```shell
sudo -iu tevee
cd app
git show CODE-NOTE:package.json | grep '"restore"'
exit
```

Tapez bien `exit` avant de continuer : les blocs suivants commencent par `sudo`, que `tevee` ne peut pas utiliser. Un message « fatal: … » : `CODE-NOTE` est mal recopié, corrigez et recommencez. Une ligne « "restore": … » : passez à « Dans tous les autres cas », plus bas. Si rien ne s'affiche, l'ancien code ne connaît pas `npm run restore` : la restauration se fait avant de changer de code. Utilisez **ce bloc à la place du suivant**, puis passez à l'étape 3 :

```sh
sudo -iu tevee
cd app
ls /var/backups/tevee
npm run restore -- /var/backups/tevee/sauvegarde-DATE-NOTEE --force-postgres    # même s'il propose db:migrate, continuez à la ligne suivante
git checkout CODE-NOTE
npm ci
npm run db:migrate    # doit répondre « La base est déjà à jour. » ; « Missing script » : continuez, c'est normal
npm run build
exit
```

Cet ancien code ne sait pas non plus faire les sauvegardes de nuit ni prévenir : tant qu'il tourne, il n'y en a plus de nouvelles.

Dans tous les autres cas :

```bash
sudo -iu tevee
cd app
git checkout CODE-NOTE
npm ci
ls /var/backups/tevee
npm run restore -- /var/backups/tevee/sauvegarde-DATE-NOTEE --force-postgres
npm run db:migrate            # après « git checkout » : doit répondre « La base est déjà à jour. »
npm run build
exit
```

`npm run restore` contrôle la sauvegarde avant d'écrire : la copie de la base en entier, mais seulement le **nombre** et la **taille** des médias, pas leur contenu. Après une restauration, ouvrez donc quelques images et vidéos dans la médiathèque. La commande refuse une base ou un dossier qui contient déjà quelque chose. Si elle affiche « Échec », ne redémarrez pas : lisez le message, qui dit où en sont la base et les fichiers, corrigez, puis relancez-la s'il le demande. N'appuyez pas sur Ctrl+C pendant qu'elle travaille ; si elle s'arrête quand même sans aucun message, on ne sait pas où elle en était : refaites l'étape 1, puis relancez-la. Jamais avec `sudo npm run restore`. Le serveur PostgreSQL doit être de la même version que celui de la sauvegarde, ou plus récent.

Si vous changez de code, ne lancez jamais `npm run db:migrate` avant `git checkout` et `npm ci` : lancé avec le nouveau code, il remettrait la base à la nouvelle version, et l'ancien code n'irait plus avec elle.

**Pour abandonner et tout remettre comme avant ce retour**, sautez la suite de l'étape 2, tapez `exit`, puis (avec la date notée à la place de `DATE`) :

```bash
sudo -u postgres psql -c "ALTER DATABASE tevee RENAME TO tevee_essai_DATE"
sudo -u postgres psql -c "ALTER DATABASE tevee_avant_retour_DATE RENAME TO tevee"
sudo mv /var/lib/tevee-screens /var/lib/tevee-screens.essai-DATE
sudo mv /var/lib/tevee-screens.avant-retour-DATE /var/lib/tevee-screens
```

Si vous aviez changé de code (`git checkout CODE-NOTE`), reprenez aussi la version d'avant, en `tevee` dans `app` : `git checkout develop` (ou `main`), `npm ci`, `npm run build`.

**3. Redémarrer.**

```bash
sudo systemctl start tevee-app tevee-worker
```

Gardez l'ancienne base et l'ancien dossier plusieurs jours. Quand vous êtes sûr de ne plus en avoir besoin, libérez la place, avec la date notée : `sudo -u postgres dropdb tevee_avant_retour_DATE`, puis `sudo rm -r /var/lib/tevee-screens.avant-retour-DATE`.

### Reprendre seulement l'ancien code

À utiliser quand `npm run db:migrate` a échoué en ajoutant « Rien n'a été enregistré » : la base et les fichiers sont intacts, il n'y a rien à restaurer. Si vous êtes encore connecté en `tevee`, tapez d'abord `exit`. Remplacez `CODE-NOTE` par le code noté pendant la mise à jour.

```bash
sudo systemctl stop tevee-app tevee-worker
sudo -iu tevee
cd app
git checkout CODE-NOTE
npm ci
npm run build
exit
sudo systemctl start tevee-app tevee-worker
```

### Avant la mise à jour suivante

Revenez d'abord sur la version suivie : `git checkout develop` (installation d'essai) ou `git checkout main` (version validée), avant `git pull --ff-only`.

## Pannes courantes

Le premier réflexe est de lire le journal : `sudo journalctl -u tevee-app -n 50` ou `sudo journalctl -u tevee-worker -n 50`.

| Ce que vous voyez | Ce qu'il faut faire |
|---|---|
| « La base de données est en retard… » | `sudo -iu tevee`, `cd app`, `npm run db:migrate`. Les services se relancent seuls en 10 secondes. |
| « La base de données est plus récente… » | Le code est plus ancien que la base : reprenez la version récente, ou restaurez la sauvegarde (« Revenir en arrière »). |
| « la base de données ne répond pas » | `systemctl status postgresql`, puis vérifiez l'hôte et le port dans `DATABASE_URL`. |
| « l'hôte indiqué dans DATABASE_URL est introuvable » | Nom d'hôte faux, ou mot de passe avec des caractères spéciaux : utilisez seulement des lettres et des chiffres. |
| « DATABASE_URL est mal lue » | L'utilisateur ou le mot de passe contient un caractère spécial (`#`, `?`, `/`…) qui coupe l'adresse. Choisissez un mot de passe fait seulement de lettres et de chiffres : `sudo -u postgres psql -c '\password tevee'`, puis mettez le même dans `DATABASE_URL`. |
| « Dossier des migrations introuvable » pendant `npm run db:migrate` | Rien n'a été modifié dans la base. Si `.env.local` contient une ligne `MIGRATIONS_DIR=…`, supprimez-la (à laisser vide en général) et relancez. Sinon, le code est incomplet : dans `/srv/tevee/app`, `git status` doit montrer le dossier `drizzle` intact (`git checkout -- drizzle` le remet), puis relancez. |
| « PostgreSQL refuse la connexion » | Mauvais utilisateur ou mot de passe dans `DATABASE_URL`. Pour en changer : `sudo -u postgres psql -c '\password tevee'`. |
| « droits insuffisants » | La base n'appartient pas à `tevee` : elle a été créée sans `--owner=tevee`. |
| « erreur inattendue de la base de données (code …) » pendant `npm run db:migrate` | Si la commande ajoute « Rien n'a été enregistré », la base est intacte. Ne redémarrez pas la nouvelle version : reprenez l'ancien code (« Revenir en arrière », partie « Reprendre seulement l'ancien code ») et transmettez le message complet à la personne qui développe. Sans cette phrase, relancez la commande une fois. |
| « DATABASE_URL manquant » ou « base en mémoire » | Vous n'êtes pas dans `/srv/tevee/app`, ou `.env.local` n'est pas réglé. |
| « Configuration invalide, le serveur ne démarre pas » | La suite de la ligne dit quelle valeur de `.env.local` corriger. |
| « Un autre worker tourne déjà sur cette base » | Un worker a été lancé à la main, ou l'ancien finit sa tâche. Arrêtez celui qui est en trop. |
| « Impossible de vérifier qu'aucun autre worker ne tourne sur cette base » | Le worker n'arrive pas à joindre PostgreSQL : `systemctl status postgresql`, puis vérifiez `DATABASE_URL`. Il se relance seul toutes les 10 secondes. |
| Le worker ou la sauvegarde ne trouve pas `tsx` (« Cannot find package 'tsx' ») | Les dépendances ne sont pas installées, ou le service ne tourne pas dans `/srv/tevee/app` (ligne `WorkingDirectory`) : relancez `npm ci` dans `/srv/tevee/app`. |
| Page « 502 Bad Gateway » | nginx marche, mais pas l'application : lisez le journal de `tevee-app`. |
| Erreur « 413 » pendant l'envoi d'un média | `client_max_body_size` manque ou est trop petit dans nginx. |
| « Envoi refusé par sécurité » pendant l'envoi d'un média | Vérifiez les lignes `Host` et `X-Forwarded-Host` de nginx. |
| Les pages s'affichent, mais rien n'arrive sur les écrans | Le worker est arrêté, ou Xibo ne répond pas : lisez le journal de `tevee-worker`. |
| « BACKUP_DIR manquant » ou « le dossier des sauvegardes (BACKUP_DIR) n'existe pas » | Ajoutez `BACKUP_DIR=/var/backups/tevee` dans `.env.local` (étape 4), et créez le dossier avec la commande de l'étape 1. |
| « pas assez de place pour la sauvegarde » | Agrandissez le disque, ou supprimez de gros fichiers inutiles (par exemple l'ancien dossier `/var/lib/tevee-screens.avant-retour-…`, quand vous êtes sûr de ne plus en avoir besoin). Supprimer d'anciennes sauvegardes libère **peu de place** : leurs fichiers inchangés sont partagés entre elles, seuls la copie de la base et les médias supprimés depuis s'en vont. Pour le faire quand même : `sudo ls /var/backups/tevee`, puis `sudo rm -r /var/backups/tevee/sauvegarde-DATE` sur la plus ancienne. Gardez toujours les plus récentes. |
| Alerte « Pas de sauvegarde récente », ou « le dossier des sauvegardes ne peut pas être lu » sur `/admin` | `sudo journalctl -u tevee-sauvegarde -n 50 --no-pager` dit pourquoi. Journal vide : l'horaire n'est pas activé (étape 10). Corrigez (disque à part : `df -h /var/backups/tevee` doit montrer ce disque, pas `/`), puis `sudo systemctl start tevee-sauvegarde.service`. L'alerte se ferme seule en 15 minutes environ. |
| « Le dossier ne contient plus cette sauvegarde : disque débranché ? » sur `/admin` | Sauvegardes sur un disque à part : tapez d'abord `df -h /var/backups/tevee`. Si la réponse montre `/` et non ce disque, rebranchez-le et montez-le, **sans lancer de sauvegarde avant** (étape 10). Une fois le disque revenu, tout redevient normal en 15 minutes environ si sa dernière sauvegarde a moins de 26 heures ; sinon, lancez ensuite `sudo systemctl start tevee-sauvegarde.service`. Même commande si le disque est bien là mais vide, si vous n'avez pas de disque à part, ou si vous avez changé `BACKUP_DIR`. |
| « cette sauvegarde vient de PostgreSQL …, plus récent que ce serveur » | Installez sur ce serveur la version indiquée de PostgreSQL, ou une plus récente, puis recommencez. Rien n'a été modifié. |
| Alerte « Place faible sur le disque », ou un client lit « plus assez de place sur le serveur » | `df -h /var/lib/tevee-screens` montre la place. Agrandissez le disque, ou supprimez de gros fichiers inutiles (supprimer d'anciennes sauvegardes libère peu de place, voir plus haut). Ne supprimez rien à la main dans `/var/lib/tevee-screens`. L'alerte se ferme seule en 5 minutes environ. |
| « E-mails d'alerte en échec » | Étape 9, « Régler les e-mails d'alerte ». |
| Vidéos sans vignette | `ffmpeg` manque : `sudo apt install ffmpeg`, puis redémarrez les deux services. |

Après un changement dans `.env.local` : `sudo systemctl restart tevee-app tevee-worker`.
