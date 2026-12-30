# Mode autonome — sessions programmées (toutes les 3 h)

Ce manuel est lu par chaque session lancée automatiquement. Il complète `CLAUDE.md` (qui fait foi) : il ne le remplace pas.
Personne ne surveille ces sessions : ne pose aucune question, n'attends aucune validation.

## 0. Verrou : une seule équipe à la fois

Le verrou est la branche distante `verrou/equipe` (jamais fusionnée, jamais sur `develop` ni `main`). **On ne la supprime jamais** (la suppression de branche est refusée par la politique Git des sessions) : on y ajoute des commits vides, toujours en avance rapide (pas de force-push).

1. `git fetch origin +refs/heads/verrou/equipe:refs/remotes/origin/verrou/equipe`, puis lis le dernier commit : `git log -1 --format='%cI %s' origin/verrou/equipe`.
2. Le verrou est **libre** si le message du dernier commit commence par `libre :`, **ou** si sa date a plus de **3 h 30** (équipe précédente interrompue). Sinon une autre équipe travaille : **arrête-toi immédiatement**, sans rien modifier (pas même le journal).
3. Prendre le verrou : `git checkout -B verrou-local origin/verrou/equipe`, `git commit --allow-empty -m "verrou : <date ISO> <identifiant de session>"`, puis `git -c push.negotiate=true push origin HEAD:refs/heads/verrou/equipe`. Si le push est refusé (pas en avance rapide), une autre équipe vient de le prendre : arrête-toi.
4. Toutes les 45 min environ, rafraîchis-le de la même façon (nouveau commit vide `verrou : …`, push normal).
5. En fin de session (même en cas d'erreur) : libère-le avec un commit vide `libre : <date ISO> <résumé d'une ligne>` poussé de la même façon. Ne supprime jamais la branche.
6. Si la branche n'existe pas encore : crée-la depuis `develop` avec le commit `verrou : …`.

## 1. Reprendre l'état

1. `git checkout develop && git pull`. Lis `CLAUDE.md`, `docs/backlog.md`, les 3 dernières entrées de `docs/journal.md`, la fin de `docs/decisions.md`.
2. **Un ticket « En cours » passe en premier** : comme le verrou garantit qu'une seule équipe travaille, un ticket « En cours » est un travail interrompu. Reprends sa branche poussée (`git fetch origin feat/Txx-…`), son numéro de tour est noté dans le backlog. Relance l'étape où il s'était arrêté (développeur, relecture ou QA).
3. Sinon, prends le premier ticket « À faire » dont les dépendances sont « Fait ». Mets-le « En cours (tour 1) » dans le backlog, commit + push `develop` **avant** de commencer.
4. **S'il n'y a aucun ticket « À faire » éligible : transforme les remarques « reprises » en tickets** (décision de Mehdi du 2026-12-25 : « toutes, petit à petit »). Prends la plus ancienne section `## … — reprises` du backlog qui n'est pas encore marquée « reprises par Txx » ou « traitée ». Vérifie d'abord sur `develop` à jour quelles remarques sont encore vraies (beaucoup ont pu être corrigées depuis) ; écris-en **un ou deux** tickets au plus par session (numéro suivant, ligne du tableau avec critères d'acceptation et tests, dépendances), marque la section « reprises par Txx » (ou « traitée, plus rien de vrai » avec la raison), puis traite ces tickets avec le cycle normal. Une remarque marquée « Décision de Mehdi » n'est jamais tranchée par l'équipe : elle reste en attente. Arrête-toi quand plus aucune section n'est à traiter.

## 2. Le cycle (rappel de `CLAUDE.md`, avec les leçons apprises)

- Développeur → Relecteur et Testeur QA (sous-agents de `.claude/agents/`, contextes neufs) → au plus **3 tours**.
- Fusion `--no-ff` dans `develop` seulement si : Relecteur APPROUVÉ + QA VALIDÉ + `npm run check` vert **et** `npm run build` vert, lancés par toi après avoir intégré `develop` dans la branche.
- Après 3 tours sans accord : pousse la branche, marque « Bloqué » avec la raison. **Ne crée au plus qu'un seul ticket de suite** pour le même sujet ; si la suite bloque aussi, écris « Décision de Mehdi nécessaire » dans le backlog et le journal, puis passe à un autre ticket.
- **Règle de blocage pour la QA** (décision de Mehdi, T06f) : sur la sécurité des imports, seul un contournement prouvé qui charge un module protégé depuis le code de l'application **sans modifier un fichier surveillé** est bloquant. Les limites documentées dans `docs/decisions.md` vont au backlog.
- Mets le numéro de tour à jour dans le backlog à chaque tour (« En cours (tour 2) »), et **pousse la branche du ticket après chaque commit** : la session peut s'arrêter à tout moment.

## 3. Leçons pratiques

- La machine n'a que **2 CPU** : tests ciblés d'abord. `npm run check` complet prend ~15-20 min ; lance-le en arrière-plan ou en morceaux (`npm run lint`, `npm run typecheck`, puis `npx vitest run src/worker`, `npx vitest run src/app src/components`, `npx vitest run src/server mock-xibo src/architecture src/repo-hygiene*`).
- Un échec isolé de test lié au temps (bail, délai) quand la machine est chargée : relance le fichier seul ; s'il passe, relance la suite complète avant de fusionner, et note-le au backlog T14.
- Après `git merge develop`, si deux branches ont créé une migration du même numéro : garde `drizzle/meta` de `develop`, supprime la migration de la branche, régénère avec `npx drizzle-kit generate --name <nom>` et vérifie que le SQL est identique.
- Copies de travail : `git worktree add -b feat/Txx-slug /home/claude/wt-Txx develop` puis `npm ci`.
- e2e : `PLAYWRIGHT_CHROME_PATH=/usr/bin/google-chrome`, avec un port libre via `E2E_PORT`.
- Si des tests média (`media*.test.ts`, ffmpeg/ffprobe) échouent alors que le ticket n'y touche pas : la machine peut avoir un faux `ffmpeg` dans `/usr/local/bin` (vu le 2026-11-25). Relance-les avec le vrai : depuis T14e, `FFMPEG_PATH=/usr/bin/ffmpeg FFPROBE_PATH=/usr/bin/ffprobe npx vitest run …` suffit (l'app, le worker et les tests média lisent ces deux variables au même endroit) ; l'ancienne méthode marche toujours : `PATH=$(echo $PATH | tr ':' '\n' | grep -v '^/usr/local/bin$' | paste -sd:) npx vitest run …`. S'ils passent, ce n'est pas le ticket. Note-le au journal. Ce lanceur range l'index (« moov ») en tête par défaut (comme `+faststart`) mais respecte `-movflags -faststart` : depuis T14ze, les échantillons de test qui doivent être « non faststart » fixent cette option, ils ne dépendent plus du ffmpeg utilisé.
- Tests à date fixe (T38) : `TEST_AVANCE_JOURS=366 npx vitest run <fichiers>` lance les tests comme si on était 366 jours plus tard (avec `31`, un mois). Aucun rouge n'est attendu. Les dates des fichiers sur le disque ne sont pas avancées : un test qui en dépend les pose avec `utimes`. À faire sur tout nouveau fichier de test qui contient une date fixe ; règle d'écriture dans `docs/decisions.md` (T38).
- **Mémoire (8 Go)** : `next dev` + Chrome demandent environ 4 Go. Lancés par la QA pendant une vérification complète, ils l'ont fait tuer par le système (2026-12-16, T58c : 30 minutes perdues). Pendant une vérification complète : ni Chrome, ni `next dev`, ni typecheck, ni build à côté ; l'écrire dans chaque brief. Protéger la vérification (`echo -600 > /proc/self/oom_score_adj` en tête de son script) et faire passer les sous-agents en premier si la mémoire manque (`echo 800 > …`). `--reporter=default` montre l'avancement de vitest dans un fichier.
- **Avant une vérification complète**, lancer d'abord les tests existants qui énumèrent ou démarrent ce que le ticket change (2 rouges vus trop tard le 2026-12-17) : étape ajoutée à la boucle du worker → `src/worker/orphan-files-cleanup.t35.qa.test.ts` ; démarrage de l'app → tous les tests qui contiennent `exitOnInvalidConfig` ou `instrumentation` (`grep -rlE`).
- **Vérification coupée en route** (la machine peut redémarrer seule, vu le 2026-12-17) : le journal de vitest (`--reporter=default`) donne les fichiers déjà verts ; relancer seulement les autres, si le code n'a pas changé. Le garder dans le dossier temporaire de la session.
- **Durée d'une vérification complète** (725 fichiers, mesuré le 2026-12-17) : environ 40 minutes avec `--maxWorkers=2`, le double sans (vitest ne prend qu'un processus sur cette machine). Plus lint, types et construction : la lancer avant **1 h 50** de session, sinon elle ne finit pas. Coupée en route : écrire les fichiers restants dans une note sur la branche d'intégration, pour que la session suivante ne refasse pas tout.
- **Trois développeurs et une vérification complète en même temps : la vérification est tuée faute de mémoire** (2026-12-17, 151 fichiers perdus). Ce qui a marché ensuite : un petit script partagé que les sous-agents utilisent à la place de `npx vitest run` (`echo 800 > /proc/self/oom_score_adj`, puis `exec flock -w 1500 /tmp/claude-0/tests.lock npx vitest run --maxWorkers=1 "$@"`) : un seul lot à la fois. La vérification complète des tickets réunis peut alors tourner **pendant** la relecture et la QA (45 min) ; après les corrections, on relance les tests concernés, puis lint, types et construction.
- Réunir les branches et lancer la vérification complète **avant** la relecture fait gagner environ 40 minutes, et montre les conflits entre tickets (migrations, listes de textes) dès le premier tour.
- **Test rouge « au hasard »** : avant d'accuser la charge, répéter le cas 60 fois seul (temporairement). `prepare-screen.qa2` a été noté « charge » alors que deux tâches y étaient créées dans la même milliseconde (PGlite date à la milliseconde) et départagées par un identifiant aléatoire (2026-12-21). Dans un test qui suppose un ordre entre deux tâches, donner des `createdAt` distincts.
- **Texte de journal changé** (étiquette, message d'erreur) : avant la vérification complète, chercher dans tout `src` les tests qui attendent l'ancien texte exact (`grep`), et les lancer (2026-12-21, T83b : `aujourdhui.t62` rouge vu seulement à la vérification complète).
- Rouge sur GitHub pour une branche : regarder si la correction est dans une **autre** branche en cours avant de chercher plus loin ; seule compte l'exécution sur la branche réunie, puis sur `develop`.
- Journaux d'une vérification : toujours **hors du dépôt** (chemin absolu du dossier temporaire). Un `tests.log` posé dans la copie vérifiée fait échouer deux tests d'architecture, qui le lisent (vu le 2026-12-17).
- Dans un test, lire « la dernière tâche » demande un tri (`orderBy(jobs.createdAt, jobs.id)`) : une nouvelle colonne a suffi à changer l'ordre (T67).
- **Verrou : ne jamais faire `git checkout` de `verrou/equipe` dans une copie où tournent des tests.** Cette branche ne contient aucun fichier : la copie est vidée le temps du changement (2026-12-20 : 18 fichiers de tests « introuvables » en 20 secondes, relancés). Prendre et rafraîchir le verrou depuis une copie à part : `git worktree add --detach /home/claude/wt-verrou origin/verrou/equipe`.
- Une liste de fichiers de tests ne doit jamais contenir de ligne vide : un filtre vide lance toute la suite et garde le verrou des tests pendant des dizaines de minutes (2026-12-20).
- N'arrête que tes propres processus (jamais de `pkill` large).
- **Vérification complète pendant quatre sous-agents** (relecture + QA de deux tickets, 2026-12-28 15:05) : environ 3 fois plus lente (≈ 600 fichiers en 75 minutes) ; elle n'a pas pu finir. Pour fusionner dans la même session, lancer la vérification complète de la branche réunie **après** les accords, sur une machine calme, avant 1 h 50.
- Copies de travail qui partagent `node_modules` par un lien : `git add` fichier par fichier, jamais `git add -A` (un lien `node_modules` a été commité le 2026-12-28 ; `.gitignore` corrigé par T151b).
- L'outil d'écriture de fichiers des sous-agents transforme parfois les séquences `\uXXXX` d'un test en caractères invisibles bruts (vu le 2026-12-08, T14y) : demander dans chaque brief de vérifier par script, après écriture, qu'aucun caractère invisible brut n'a été introduit (`grep -P` avec `\x{…}` échoue sur cette machine : utiliser Python).
- `/tmp/claude-0/vt.sh` peut attendre plus de 10 minutes quand un autre lot tient le verrou des tests : ne jamais laisser un fichier de code modifié (défaut glissé exprès) pendant cette attente.
- **Briefs des relecteurs et de la QA** : le verrou des tests partagé (`/tmp/claude-0/vt.sh`) peut rester pris longtemps par un autre agent (relecteurs de T126 : 10 minutes d'attente au premier plan). Leur demander de lancer `vt.sh` en arrière-plan avec un journal hors du dépôt (`/tmp/claude-0/vt.sh <fichiers> --reporter=default > /tmp/claude-0/<ticket>-tests.log 2>&1 &`) et de suivre ce journal, au lieu d'attendre au premier plan (T176).
- Tout script de données e2e ajouté ou modifié (`scripts/e2e-*.ts`), y compris par la QA : lancer `npx vitest run src/e2e-scripts.t14q.qa.test.ts` avant de rendre la main (5 secondes). Oublié pour T55 : 2 rouges vus seulement à la vérification complète.
- Le test d'hygiène du dépôt n'accepte que des URL locales ou `example.com` dans le code et les tests. Tout nouveau fichier de test, QA comprise : lancer `src/repo-hygiene.qa.test.ts` avant de rendre la main (quelques secondes). Oublié le 2026-12-21 (T85a) : adresses piégées écrites en toutes lettres, rouge vu seulement sur la branche réunie.
- N'écris **jamais** en toutes lettres, dans un fichier du dépôt, le nom de la variable interne de Next (deux soulignés, NEXT, PRIVATE) : le test d'architecture le refuse. Écris « variable interne de Next ».
- Jamais de jargon Xibo, de chemin d'API ni de code HTTP dans ce que voit le commerçant.

## 4. Budget de temps et fin de session

- Ne lance plus de nouveau tour (développeur, relecture ou QA) après **2 h 15** de session ; termine proprement avant **2 h 45** pour ne pas chevaucher la session suivante.
- Fin de session : mets à jour `docs/backlog.md` (statuts, numéros de tour), ajoute une entrée en haut de `docs/journal.md` (format de `CLAUDE.md`, en français simple pour Mehdi, avec « À vérifier par Mehdi sur le vrai Xibo »), commit + push `develop`, puis **libère le verrou** (commit `libre : …`).
- S'il n'y a rien d'éligible (tout est Fait, Bloqué ou en attente d'une décision de Mehdi) **et** plus aucune section « reprises » à traiter (voir 1.4) : écris-le dans une courte entrée de journal et termine.

## Interdits (rappel)

Jamais de push sur `main`, jamais de vrai serveur Xibo, aucun secret dans le dépôt, pas de force-push sur `develop`, pas de déploiement, ne pas affaiblir ni supprimer un test pour le faire passer.
