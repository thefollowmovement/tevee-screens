// Dictionnaire français des pages de l'équipe Tevee (T16c1) : LA RÉFÉRENCE.
// Toute clé ajoutée ici doit aussi être ajoutée dans `en.ts` (sinon erreur de
// typecheck), avec les mêmes paramètres `{nom}` (vérifié par
// `src/i18n/admin/dictionaries.t16c1.test.ts`).
//
// Séparé du dictionnaire du commerçant (`src/i18n/fr.ts`) : ces textes peuvent
// parler de Xibo (vocabulaire technique admis côté équipe Tevee). Ils ne sont
// importés que par les pages, actions et modules de l'équipe Tevee et par les
// refus de la garde réservés à l'équipe Tevee (attribution d'un écran,
// création d'un client ou d'un compte). Le dictionnaire du commerçant, lui,
// ne nomme jamais Xibo (testé).
//
// Textes identiques à ceux d'avant T16c1, sauf les refus réécrits en T39
// (règles d'écriture : docs/decisions.md, T39).
export const adminFr = {
  // --- Titres d'onglet -------------------------------------------------------
  "admin.meta.overview": "Vue d'ensemble — Tevee Screens",
  "admin.meta.clients": "Clients — Tevee Screens",
  "admin.meta.client": "Client — Tevee Screens",
  "admin.meta.screen": "Écran — Tevee Screens",
  "admin.meta.drifts": "Écarts avec Xibo — Tevee Screens",
  "admin.meta.log": "Journal — Tevee Screens",

  // --- Morceaux communs -------------------------------------------------------
  "admin.quoted": "«\u00a0{name}\u00a0»",
  // `{season}` : vide, ou « heure d'été, » / « heure d'hiver, » pendant l'heure d'octobre répétée (T45).
  "admin.parisTime": "{time}, {season}heure de Paris",
  "admin.parisTimeAfter": "{time} ({season}heure de Paris)",
  "admin.summerTime": "heure d'été",
  "admin.winterTime": "heure d'hiver",
  "admin.breadcrumb": "Fil d'Ariane",
  "admin.technicalDetail": "Détail technique",
  "admin.unknownClient": "Client inconnu",
  "admin.openSpace": "Ouvrir son espace",
  "admin.manage": "Gérer",
  "admin.deactivatedBadge": "désactivé",
  "admin.sending": "Envoi…",
  "admin.saving": "Enregistrement…",
  "admin.creating": "Création…",
  "admin.screenLine": "Écran Xibo n° {id} · {state} · dernier contact {lastContact}",
  "admin.restaurantSuffix": " · restaurant « {name} »",
  "admin.unassignedScreenName": "Écran non attribué n° {id}",
  "admin.screenState.online": "En ligne · à jour",
  "admin.screenState.downloading": "Téléchargement",
  "admin.screenState.offline": "Hors ligne",
  "admin.screenState.missing": "Introuvable dans Xibo",
  "admin.screenState.unknown": "État inconnu",

  // --- Vue d'ensemble ---------------------------------------------------------
  "admin.overview.title": "Vue d'ensemble",
  "admin.overview.intro": "États des écrans tels que relevés par la dernière synchronisation avec Xibo.",
  // T65 : signe de vie du programme de fond (worker) et de Xibo.
  "admin.service.workerSilent": "Le programme de fond ne répond plus depuis {duration}.",
  "admin.service.workerSilentHelp":
    "Il est arrêté, bloqué, ou occupé par un très gros envoi\u00a0: l'état des écrans n'est plus mis à jour, les publications attendent et aucune alerte ne part. Vérifiez sur le serveur qu'il tourne\u00a0; relancez-le s'il est arrêté ou si rien n'a bougé au bout d'une demi-heure.",
  "admin.service.xiboUnreachable": "Xibo ne répond plus depuis {duration}.",
  "admin.service.xiboNeverReached": "Xibo n'a encore jamais répondu au programme de fond.",
  "admin.service.xiboUnreachableHelp":
    "L'état des écrans n'est plus mis à jour et les changements des clients n'arrivent plus sur leurs écrans, qui gardent le contenu déjà reçu. Vérifiez que Xibo s'ouvre dans votre navigateur\u00a0; s'il s'ouvre, regardez le journal du programme de fond.",
  "admin.service.neverStarted":
    "Le programme de fond n'a pas encore donné signe de vie\u00a0: tant qu'il ne tourne pas, l'état des écrans n'est pas mis à jour et rien n'est envoyé à Xibo. Lancez-le sur le serveur.",
  // T66 : e-mails d'alerte et place sur le disque.
  "admin.state.region": "État du service",
  "admin.state.email.neverStarted": "E-mails d'alerte\u00a0: état inconnu, le programme de fond n'a pas encore tourné.",
  "admin.state.email.silent": "E-mails d'alerte\u00a0: état inconnu, le programme de fond ne répond plus.",
  "admin.state.email.activeNone": "E-mails d'alerte\u00a0: actifs, aucun envoyé pour l'instant.",
  "admin.state.email.activeLast": "E-mails d'alerte\u00a0: actifs, dernier envoi réussi le {time} ({season}heure de Paris).",
  "admin.state.email.off":
    "E-mails d'alerte\u00a0: éteints. Pour les recevoir, réglez l'envoi sur le serveur (guide d'installation, « Régler les e-mails d'alerte »), puis relancez le programme de fond.",
  "admin.state.email.failing": "Attention\u00a0: e-mails d'alerte en échec depuis le {time} ({season}heure de Paris).",
  "admin.state.email.failingHelp":
    "Les alertes restent visibles sur cette page, mais ne partent plus par e-mail. Vérifiez les réglages sur le serveur (guide d'installation, « Régler les e-mails d'alerte »), relancez le programme de fond, puis envoyez un e-mail d'essai.",
  "admin.state.test.button": "Envoyer un e-mail d'essai",
  "admin.state.test.waiting": "E-mail d'essai en attente d'envoi…",
  "admin.state.test.sent":
    "E-mail d'essai parti à {time} ({season}heure de Paris)\u00a0: regardez votre boîte, et les indésirables.",
  "admin.state.test.partial":
    "E-mail d'essai parti à {time} ({season}heure de Paris), mais pas à tous les destinataires. Les autres peuvent regarder leur boîte, et les indésirables.",
  "admin.state.test.rejected":
    "Refusé par le serveur d'e-mail pour\u00a0: {addresses}. Vérifiez cette partie des réglages sur le serveur (guide d'installation, « Régler les e-mails d'alerte »).",
  "admin.state.test.failed": "L'e-mail d'essai n'est pas parti ({time}, {season}heure de Paris).",
  "admin.state.test.expired":
    "L'e-mail d'essai demandé à {time} ({season}heure de Paris) n'est pas parti\u00a0: le programme de fond ne l'a pas pris en charge en 10 minutes. Il ne partira plus. Vérifiez que le programme de fond tourne, puis réessayez.",
  "admin.state.test.interrupted":
    "L'envoi de l'e-mail d'essai demandé à {time} ({season}heure de Paris) a été interrompu\u00a0: on ne sait pas s'il est parti. Regardez votre boîte, puis réessayez.",
  "admin.state.test.refused.off": "Les e-mails d'alerte sont éteints\u00a0: aucun e-mail d'essai ne peut partir.",
  "admin.state.test.refused.unknown": "Le programme de fond ne répond pas\u00a0: aucun e-mail d'essai ne peut partir.",
  "admin.state.test.refused.tooSoon": "Un essai par minute au plus\u00a0: attendez un peu, puis réessayez.",
  "admin.state.disk.free": "Place libre sur le disque\u00a0: {size}.",
  "admin.state.disk.low": "Place libre sur le disque\u00a0: {size}, c'est peu.",
  "admin.state.disk.unknown": "Place libre sur le disque\u00a0: inconnue.",
  // T71 : sauvegardes.
  "admin.backup.region": "Sauvegarde",
  "admin.backup.last": "Dernière sauvegarde\u00a0: {time} ({season}heure de Paris).",
  "admin.backup.lastKnown": "Dernière sauvegarde connue\u00a0: {time} ({season}heure de Paris).",
  "admin.backup.none": "Dernière sauvegarde\u00a0: aucune pour l'instant (elle se fait la nuit).",
  "admin.backup.unknown": "Dernière sauvegarde\u00a0: on ne sait pas, le programme de fond n'a pas regardé récemment.",
  "admin.backup.off": "Sauvegarde automatique non réglée (guide d'installation, « Sauvegarde automatique »).",
  "admin.backup.lateTitle": "Attention\u00a0: pas de sauvegarde depuis plus de 26 heures.",
  "admin.backup.unreadableTitle": "Attention\u00a0: le dossier des sauvegardes ne peut pas être lu. On ne sait pas si les sauvegardes se font.",
  "admin.backup.missingTitle": "Attention\u00a0: il n'y a aucune sauvegarde dans le dossier des sauvegardes.",
  "admin.backup.missing": "Le dossier ne contient plus cette sauvegarde\u00a0: disque débranché\u00a0?",
  "admin.backup.missingHelp":
    "À faire sur le serveur\u00a0: vérifier que le disque des sauvegardes est bien branché et monté, comme indiqué dans le guide d'installation (« Sauvegarde automatique »). Seulement ensuite, lancer une sauvegarde\u00a0: sans ce disque, elle irait au mauvais endroit. Cette page se met à jour en 15 minutes environ.",
  "admin.backup.clockTitle": "Attention\u00a0: il n'y a aucune sauvegarde utilisable dans le dossier des sauvegardes.",
  "admin.backup.clock": "Toutes celles du dossier sont datées dans le futur\u00a0: l'horloge du serveur est ou a été fausse.",
  // T79a : sauvegardes datées dans le futur, et aussi des illisibles.
  "admin.backup.clockSome":
    "Celles du dossier qui sont lisibles sont datées dans le futur\u00a0: l'horloge du serveur est ou a été fausse. Le dossier contient aussi des sauvegardes illisibles (fichier de contrôle absent ou illisible).",
  "admin.backup.clockHelp":
    "À faire sur le serveur\u00a0: vérifier la date et l'heure (« timedatectl ») et les corriger si besoin, puis lancer une sauvegarde (guide d'installation, « Sauvegarde automatique »). Cette page se met à jour en 15 minutes environ.",
  "admin.backup.help":
    "À faire sur le serveur\u00a0: lire le journal « tevee-sauvegarde », corriger, puis lancer une sauvegarde (guide d'installation, « Sauvegarde automatique »). Cette page se met à jour en 15 minutes environ.",
  // T14zd : base qui gêne la recherche de la médiathèque.
  "admin.database.region": "Recherche de la médiathèque",
  "admin.database.title": "Attention\u00a0: la recherche de la médiathèque ne marche pas bien sur ce serveur.",
  "admin.database.version":
    "Le serveur de données est en version {version}\u00a0: chercher un média tombe en panne. Il faut la version 13 ou plus.",
  "admin.database.versionUnknown":
    "La version du serveur de données n'a pas pu être lue\u00a0: chercher un média tombe en panne si elle est plus ancienne que la 13.",
  "admin.database.encoding":
    "Les données sont enregistrées en {encoding} et non en UTF8\u00a0: chercher un média tombe en panne.",
  "admin.database.encodingUnknown":
    "Le format d'enregistrement des données n'a pas pu être lu\u00a0: chercher un média tombe en panne s'il n'est pas UTF8.",
  "admin.database.uppercase":
    "Le réglage de langue des données ({ctype}) ne connaît pas les majuscules accentuées\u00a0: chercher « CRÈME » ne trouve pas « Crème ».",
  "admin.database.uppercaseUnknown":
    "Le réglage de langue des données n'a pas pu être lu\u00a0: s'il vaut C ou POSIX, chercher « CRÈME » ne trouve pas « Crème ».",
  "admin.database.uppercaseUnknownBuiltin":
    "Le réglage de langue des données n'a pas pu être lu\u00a0: s'il vaut C, chercher « CRÈME » ne trouve pas « Crème ».",
  "admin.database.help":
    "À faire sur le serveur\u00a0: lire le journal du service « tevee-app » au démarrage, qui dit quoi changer (guide d'installation). Le reste de l'application marche normalement.",
  "admin.overview.newClient": "+ Nouveau client",
  "admin.overview.error.clientNotFound": "Ce client n'existe pas ou a été désactivé.",
  "admin.overview.error.mediaNotFound": "Ce média n'existe plus.",
  "admin.overview.error.deletionActive": "Une suppression de ce média est en cours\u00a0: attendez qu'elle soit terminée.",
  "admin.overview.error.alertNotFound": "Cette alerte n'existe plus.",
  "admin.overview.alertHandled": "Alerte marquée comme traitée.",
  "admin.overview.mediaUnblocked":
    "Média débloqué\u00a0: le client peut de nouveau l'utiliser ou réessayer de le supprimer.",
  "admin.overview.kpis": "Chiffres clés",
  "admin.overview.kpi.activeClients": "Clients actifs",
  "admin.overview.kpi.managedScreens": "Écrans gérés",
  "admin.overview.kpi.onlineUpToDate": "En ligne et à jour",
  "admin.overview.kpi.offline": "Hors ligne",
  "admin.overview.kpi.unassigned": "Non attribués",
  "admin.overview.kpi.openAlerts": "Alertes ouvertes",
  "admin.overview.search": "Rechercher un client",
  "admin.overview.searchButton": "Rechercher",
  "admin.overview.noClients": "Aucun client actif pour l'instant.",
  "admin.overview.noMatch": "Aucun client ne correspond à « {term} ».",
  "admin.overview.newScreens": "Nouveaux écrans détectés ({count})",
  "admin.overview.noNewScreens": "Aucun écran en attente\u00a0: tous les écrans connus de Xibo sont attribués.",
  "admin.overview.screensToAssign": "Écrans à attribuer",
  "admin.overview.assignSubmit": "Attribuer et préparer l'écran",
  "admin.overview.assignHelp": "Crée automatiquement son groupe, sa playlist et son contenu par défaut dans Xibo.",
  "admin.overview.preparations": "Préparations en cours ou en échec",
  "admin.overview.preparationsList": "Préparations d'écrans",
  "admin.overview.unassignedClient": "non attribué",
  "admin.overview.viewProgress": "Voir le suivi",
  "admin.overview.blocked.title": "Médias bloqués en suppression",
  "admin.overview.blocked.text":
    "La suppression de ces médias a échoué sans que l'on sache si Xibo les a déjà effacés\u00a0: ils ne peuvent plus être utilisés. {check} (médiathèque, dossier du client, nom « tevee-media-… »)\u00a0: si le média y est encore, « Débloquer » le rend de nouveau utilisable\u00a0; s'il n'y est plus, demandez plutôt au client de réessayer la suppression.",
  "admin.overview.blocked.check": "Vérifiez d'abord dans Xibo",
  "admin.overview.blocked.list": "Médias bloqués",
  "admin.overview.blocked.xiboName": "nom dans Xibo\u00a0: tevee-media-{id}",
  "admin.overview.blocked.unblock": "Débloquer",
  "admin.overview.badge.noScreens": "Aucun écran",
  "admin.overview.badge.allGood": "Tout est à jour",
  "admin.overview.badge.offline.one": "{count} hors ligne",
  "admin.overview.badge.offline.other": "{count} hors ligne",
  "admin.overview.badge.missing.one": "{count} introuvable",
  "admin.overview.badge.missing.other": "{count} introuvables",
  "admin.overview.badge.unknown.one": "{count} état inconnu",
  "admin.overview.badge.unknown.other": "{count} états inconnus",
  "admin.overview.col.client": "Client",
  "admin.overview.col.screens": "Écrans",
  "admin.overview.col.state": "État",
  "admin.overview.col.lastPublished": "Dernière publication",
  "admin.overview.col.actions": "Actions",
  "admin.overview.label.screens": "Écrans\u00a0:",
  "admin.overview.label.state": "État\u00a0:",
  "admin.overview.label.lastPublished": "Dernière publication\u00a0:",
  "admin.overview.never": "Jamais",
  "admin.overview.publishedBy": "par {name}",
  "admin.overview.publishedByTeam": "par l'équipe Tevee ({name})",
  "admin.overview.users.one": "{count} utilisateur",
  "admin.overview.users.other": "{count} utilisateurs",
  "admin.overview.noOpenAlerts": "Aucune alerte ouverte",
  "admin.overview.openAlerts.one": "{count} alerte ouverte",
  "admin.overview.openAlerts.other": "{count} alertes ouvertes",

  // --- Alertes (vue d'ensemble) -------------------------------------------------
  "admin.alerts.all": "Toutes",
  "admin.alerts.region": "Alertes ouvertes",
  "admin.alerts.title": "Alertes ouvertes {count}",
  "admin.alerts.filter": "Filtrer les alertes par type",
  "admin.alerts.none": "Aucune alerte ouverte.",
  "admin.alerts.noneOfType": "Aucune alerte ouverte de ce type.",
  "admin.alerts.list": "Liste des alertes ouvertes",
  "admin.alerts.critical": " · critique",
  "admin.alerts.teamOnly": " · équipe Tevee seulement",
  "admin.alerts.noClient": "Sans client",
  "admin.alerts.openedAt": "Ouverte le {time} (heure de Paris)",
  "admin.alerts.openedAtSummer": "Ouverte le {time} (heure d'été, heure de Paris)",
  "admin.alerts.openedAtWinter": "Ouverte le {time} (heure d'hiver, heure de Paris)",
  "admin.alerts.emailed": " · e-mail envoyé",
  "admin.alerts.markHandled": "Marquer comme traitée",
  "admin.alerts.openSpace": "Ouvrir l'espace",
  "admin.alertType.screen_offline": "Écran hors ligne",
  "admin.alertType.job_failed": "Tâche en échec",
  "admin.alertType.screen_missing": "Écran introuvable dans Xibo",
  "admin.alertType.xibo_unreachable": "Xibo injoignable",
  "admin.alertType.reconcile_drift": "Écart avec Xibo",
  "admin.alertType.screen_write_failed": "Écran non mis à jour par la synchro",
  "admin.alertType.storage_low": "Place faible sur le disque",
  "admin.alertType.backup_late": "Pas de sauvegarde récente",
  "admin.alertType.job_internal_error": "Erreur interne d'une tâche",
  "admin.alertType.unknown": "Autre alerte",
  // Nom d'un type de tâche (T42), une clé par type de `JOB_TYPES` : jamais le nom interne.
  "admin.jobType.prepare_screen": "Préparation ou retrait d'un écran",
  "admin.jobType.upload_media": "Envoi d'un média",
  "admin.jobType.delete_media": "Suppression d'un média",
  "admin.jobType.publish": "Publication d'un écran",
  "admin.jobType.sync_campaign": "Mise à jour d'une campagne",
  "admin.jobType.sync_express": "Lancement ou arrêt d'une diffusion express",
  "admin.jobType.sync": "Mise à jour de l'état des écrans",
  "admin.jobType.reconcile": "Vérification d'un écran",
  "admin.jobType.screenshot": "Capture d'un écran",
  "admin.jobType.delete_screen": "Suppression d'un écran",
  "admin.jobType.unknown": "Type inconnu",
  "admin.alertTarget.screen": "Écran « {name} »",
  "admin.alertTarget.job": "Tâche « {type} » {id}{subject}",
  "admin.alertTarget.jobScreen": " · écran « {name} »",
  "admin.alertTarget.jobMedia": " · média {id}",
  "admin.alertTarget.driftScreen": "Écart · écran « {name} »",
  "admin.alertTarget.drift": "Écart avec Xibo",
  "admin.alertTarget.storage": "Disque du serveur",
  "admin.alertTarget.backup": "Sauvegardes du serveur",

  // --- Clients ------------------------------------------------------------------
  "admin.clients.title": "Clients",
  "admin.clients.error.notFound": "Ce client est introuvable.",
  "admin.clients.error.refused": "Action refusée. Rechargez la page.",
  "admin.clients.all": "Tous les clients ({count})",
  "admin.clients.none": "Aucun client pour l'instant.",
  "admin.clients.list": "Liste des clients",
  "admin.clients.activeUsers.one": "{count} utilisateur actif",
  "admin.clients.activeUsers.other": "{count} utilisateurs actifs",
  "admin.clients.screens.one": "{count} écran",
  "admin.clients.screens.other": "{count} écrans",
  "admin.clients.new": "Nouveau client",

  // --- Un client ----------------------------------------------------------------
  "admin.client.msg.created":
    "Client créé. Ajoutez-lui un utilisateur, puis attribuez-lui ses écrans depuis la vue d'ensemble.",
  "admin.client.msg.deactivated": "Client désactivé\u00a0: ses utilisateurs ne peuvent plus se connecter.",
  "admin.client.msg.reactivated": "Client réactivé.",
  "admin.client.msg.stopRetried":
    "Arrêt relancé\u00a0: le retrait de la diffusion recommence sur les écrans du client, qui reste désactivé.",
  "admin.client.msg.userDeactivated": "Utilisateur désactivé\u00a0: il ne peut plus se connecter.",
  "admin.client.msg.userReactivated": "Utilisateur réactivé.",
  "admin.client.error.userNotFound": "Cet utilisateur est introuvable.",
  "admin.client.error.stopRetryClientActive": "Ce client a été réactivé entre-temps\u00a0: l'arrêt n'a pas été relancé.",
  "admin.client.error.stopRetryRunning": "L'arrêt est déjà en cours sur les écrans\u00a0: rien de plus n'a été demandé.",
  "admin.client.error.stopRetryNotNeeded": "L'arrêt n'est pas en échec\u00a0: rien n'a été relancé.",
  "admin.client.error.stopRetryNothingLeft":
    "Plus rien à arrêter\u00a0: ce client n'a plus d'écran, de campagne ni de diffusion express à couper. Rien n'a été relancé.",
  "admin.client.error.stopRetryScreenElsewhere":
    "Un écran qui n'est plus à ce client n'a pas été nettoyé dans Xibo\u00a0: utilisez d'abord « Réessayer » sur sa page (lien ci-dessous, dans « Sur les écrans du client »). Rien n'a été relancé.",
  "admin.client.allClients": "← Tous les clients",
  "admin.client.active": "Client actif",
  "admin.client.inactive": "Client désactivé",
  "admin.client.deactivate": "Désactiver le client",
  "admin.client.reactivate": "Réactiver le client",
  "admin.client.deactivateHelp":
    "Désactiver coupe tout sur les écrans du client\u00a0: sa liste habituelle, ses campagnes et sa diffusion express. À la réactivation, sa liste et ses campagnes en diffusion reviennent (pas la diffusion express arrêtée).",
  "admin.client.reactivateHelp":
    "Réactiver remet sur ses écrans sa liste habituelle et ses campagnes en diffusion\u00a0; celles en pause restent en pause\u00a0; la diffusion express arrêtée ne revient pas.",
  "admin.client.screensState.title": "Sur les écrans du client",
  "admin.client.screensState.stopping": "Arrêt en cours sur les écrans (avancement\u00a0: {done}/{total}).",
  "admin.client.screensState.stopped": "Tout est arrêté sur les écrans du client\u00a0: liste habituelle, campagnes et diffusion express.",
  "admin.client.screensState.stopFailed":
    "Arrêt incomplet (en échec\u00a0: {failed}/{total}). Une alerte a été ouverte\u00a0; pour réessayer, utilisez « Relancer l'arrêt ».",
  "admin.client.screensState.stopFailedElsewhere":
    "Arrêt incomplet (en échec\u00a0: {failed}/{total}). Une alerte a été ouverte.",
  "admin.client.screensState.elsewhere.one":
    "{count} écran qui n'est plus à ce client n'a pas été nettoyé dans Xibo\u00a0: ouvrez sa page (lien ci-dessous) et utilisez « Réessayer ». « Relancer l'arrêt » ne peut plus le toucher\u00a0; il sera proposé ensuite si besoin.",
  "admin.client.screensState.elsewhere.other":
    "{count} écrans qui ne sont plus à ce client n'ont pas été nettoyés dans Xibo\u00a0: ouvrez leur page (liens ci-dessous) et utilisez « Réessayer ». « Relancer l'arrêt » ne peut plus les toucher\u00a0; il sera proposé ensuite si besoin.",
  "admin.client.screensState.elsewhereResume.one":
    "{count} écran qui n'est plus à ce client n'a pas été nettoyé dans Xibo\u00a0: ouvrez sa page (lien ci-dessous) et utilisez « Réessayer ».",
  "admin.client.screensState.elsewhereResume.other":
    "{count} écrans qui ne sont plus à ce client n'ont pas été nettoyés dans Xibo\u00a0: ouvrez leur page (liens ci-dessous) et utilisez « Réessayer ».",
  "admin.client.screensState.cleanUpLink": "Ouvrir la page de l'écran à nettoyer",
  "admin.client.screensState.cleanUpLinkNumbered": "Ouvrir la page de l'écran à nettoyer n° {n}",
  "admin.client.screensState.cleanUpLinks": "Écrans à nettoyer",
  "admin.client.retryStop": "Relancer l'arrêt",
  "admin.client.retryStopHelp":
    "Recommence le retrait de la diffusion (liste habituelle, campagnes, diffusion express) sur les écrans du client, sans le réactiver.",
  "admin.client.screensState.resuming": "Remise en route en cours sur les écrans (avancement\u00a0: {done}/{total}).",
  "admin.client.screensState.resumed": "Liste habituelle et campagnes en diffusion remises sur les écrans du client.",
  "admin.client.screensState.resumeFailed":
    "Remise en route incomplète (en échec\u00a0: {failed}/{total}). Une alerte a été ouverte.",
  "admin.client.screensState.suspended.one": "{count} campagne suspendue (client désactivé)\u00a0: elle reviendra à la réactivation.",
  "admin.client.screensState.suspended.other": "{count} campagnes suspendues (client désactivé)\u00a0: elles reviendront à la réactivation.",
  "admin.client.users": "Utilisateurs ({count})",
  "admin.client.noUsers": "Aucun utilisateur pour ce client.",
  "admin.client.usersList": "Utilisateurs du client",
  "admin.client.deactivateUser": "Désactiver",
  "admin.client.reactivateUser": "Réactiver",
  "admin.deactivate.title": "Désactiver {name}\u00a0?",
  "admin.deactivate.clientText":
    "Ses écrans ne montreront plus rien de lui\u00a0: sa liste habituelle, ses campagnes et sa diffusion express s'arrêtent (un écran hors ligne, quand il se reconnecte). Ses utilisateurs sont déconnectés et ne pourront plus se connecter. Vous pourrez le réactiver\u00a0; la diffusion express, elle, ne reviendra pas.",
  "admin.deactivate.userText":
    "Cette personne est déconnectée et ne pourra plus se connecter. Rien ne change sur les écrans. Vous pourrez la réactiver.",
  "admin.deactivate.cancel": "Annuler",
  "admin.deactivate.confirm": "Oui, désactiver",
  "admin.deactivate.pending": "Désactivation…",
  "admin.newPassword.button": "Nouveau mot de passe initial",
  "admin.newPassword.title": "Nouveau mot de passe pour {name}\u00a0?",
  "admin.newPassword.text":
    "Compte {email}\u00a0: l'ancien mot de passe ne marchera plus et cette personne sera déconnectée partout. Le nouveau mot de passe s'affichera ici une seule fois, à vous de le lui transmettre. Rien ne change sur les écrans.",
  "admin.newPassword.cancel": "Annuler",
  "admin.newPassword.confirm": "Oui, changer le mot de passe",
  "admin.newPassword.pending": "Changement…",
  "admin.newPassword.done": "Nouveau mot de passe pour {name} ({email}). L'ancien ne marche plus.",
  "admin.newPassword.waitHint": "Ses essais ratés sont oubliés\u00a0: elle peut se connecter tout de suite.",
  // --- Adresse e-mail d'un compte (T151b) -------------------------------------
  "admin.emailChange.button": "Modifier l'adresse e-mail",
  "admin.emailChange.form": "Nouvelle adresse e-mail pour {name}",
  "admin.emailChange.newEmail": "Nouvelle adresse e-mail",
  "admin.emailChange.help":
    "La personne sera déconnectée et devra se reconnecter avec la nouvelle adresse. Son mot de passe ne change pas.",
  "admin.emailChange.ownHelp":
    "Vous restez connecté ici\u00a0; vos autres sessions seront fermées. Votre mot de passe ne change pas.",
  // T201 : compte pas encore activé (aucun mot de passe).
  "admin.emailChange.helpNoPassword":
    "Cette personne n'a pas encore choisi de mot de passe. Si son invitation est encore valable, une nouvelle invitation sera préparée pour la nouvelle adresse et l'ancien lien ne marchera plus. Sinon, le message affiché après l'enregistrement vous dira comment lui permettre de se connecter.",
  "admin.emailChange.currentPassword": "Votre mot de passe actuel",
  "admin.emailChange.submit": "Enregistrer la nouvelle adresse",
  "admin.emailChange.pending": "Enregistrement…",
  "admin.emailChange.cancel": "Annuler",
  "admin.emailChange.done": "Adresse e-mail de {name} changée\u00a0: c'est maintenant {email}.",
  "admin.emailChange.doneOwn": "Votre adresse e-mail est maintenant {email}.",
  "admin.emailChange.signedOut":
    "Cette personne a été déconnectée\u00a0: elle doit se reconnecter avec la nouvelle adresse. Son mot de passe ne change pas.",
  "admin.emailChange.ownSignedIn":
    "Vous restez connecté ici\u00a0; vos autres sessions ont été fermées. À la prochaine connexion, utilisez la nouvelle adresse.",
  "admin.emailChange.stillDeactivated": "Le compte reste désactivé.",
  "admin.emailChange.invitationResent":
    "Elle n'avait pas encore accepté son invitation\u00a0: une nouvelle invitation part vers la nouvelle adresse, l'ancien lien ne marche plus.",
  "admin.emailChange.invitationPrepared":
    "Elle n'avait pas encore accepté son invitation\u00a0: une nouvelle invitation a été préparée pour la nouvelle adresse, l'ancien lien ne marche plus.",
  "admin.emailChange.invitationHeldAccount": "Le compte reste désactivé\u00a0: l'invitation ne partira que s'il est réactivé dans les 72\u00a0heures.",
  "admin.emailChange.invitationHeldClient": "Elle ne partira que si le client est réactivé dans les 72\u00a0heures.",
  "admin.emailChange.invitationHeldBoth":
    "Le compte reste désactivé, et le client aussi\u00a0: l'invitation ne partira que s'ils sont réactivés tous les deux dans les 72\u00a0heures.",
  "admin.emailChange.invitationWaiting":
    "L'envoi d'e-mails n'est pas réglé\u00a0: aucun e-mail n'est parti, et cette invitation attend et ne partira que s'il est réglé dans les 72\u00a0heures. Sinon, donnez-lui un mot de passe initial avec «\u00a0Nouveau mot de passe initial\u00a0».",
  "admin.emailChange.invitationWaitingHeld":
    "L'envoi d'e-mails n'est pas réglé\u00a0: aucun e-mail n'est parti, et cette invitation attend aussi qu'il soit réglé dans ces 72\u00a0heures. Sinon, après la réactivation, donnez-lui un mot de passe initial avec «\u00a0Nouveau mot de passe initial\u00a0».",
  "admin.emailChange.needsInvitation":
    "Cette personne n'a pas encore choisi de mot de passe et son invitation n'est plus valable\u00a0: elle doit recevoir une nouvelle invitation pour se connecter.",
  "admin.emailChange.needsInvitationEmailOff":
    "L'envoi d'e-mails n'est pas réglé\u00a0: aucun e-mail n'est parti et aucune invitation ne peut partir. Donnez-lui plutôt un mot de passe initial avec «\u00a0Nouveau mot de passe initial\u00a0», et prévenez-la vous-même de sa nouvelle adresse.",
  // T201 : commerçant sans mot de passe qui n'a jamais eu d'invitation.
  "admin.emailChange.neverInvited":
    "Cette personne n'a pas encore de mot de passe et n'a jamais reçu d'invitation\u00a0: elle ne peut pas encore se connecter.",
  // T201 : fiche d'un client, le bouton à utiliser (et d'abord la réactivation tant qu'il est caché).
  "admin.emailChange.resendHint": "Pour la lui envoyer, utilisez le bouton «\u00a0Renvoyer l'invitation\u00a0» de son compte, sur cette fiche.",
  "admin.emailChange.resendAfterReactivationAccount":
    "Pour la lui envoyer, réactivez d'abord son compte («\u00a0Réactiver\u00a0»), puis utilisez le bouton «\u00a0Renvoyer l'invitation\u00a0» de son compte, sur cette fiche.",
  "admin.emailChange.resendAfterReactivationClient":
    "Pour la lui envoyer, réactivez d'abord le client («\u00a0Réactiver le client\u00a0»), puis utilisez le bouton «\u00a0Renvoyer l'invitation\u00a0» de son compte, sur cette fiche.",
  "admin.emailChange.resendAfterReactivationBoth":
    "Pour la lui envoyer, réactivez d'abord le client («\u00a0Réactiver le client\u00a0») et son compte («\u00a0Réactiver\u00a0»), puis utilisez le bouton «\u00a0Renvoyer l'invitation\u00a0» de son compte, sur cette fiche.",
  "admin.emailChange.initialPasswordHint": "Pour qu'elle puisse se connecter, donnez-lui un mot de passe initial avec «\u00a0Nouveau mot de passe initial\u00a0».",
  "admin.emailChange.initialPasswordAfterReactivationAccount":
    "Pour qu'elle puisse se connecter, réactivez d'abord son compte («\u00a0Réactiver\u00a0»), puis donnez-lui un mot de passe initial avec «\u00a0Nouveau mot de passe initial\u00a0».",
  "admin.emailChange.initialPasswordAfterReactivationClient":
    "Pour qu'elle puisse se connecter, réactivez d'abord le client («\u00a0Réactiver le client\u00a0»), puis donnez-lui un mot de passe initial avec «\u00a0Nouveau mot de passe initial\u00a0».",
  "admin.emailChange.initialPasswordAfterReactivationBoth":
    "Pour qu'elle puisse se connecter, réactivez d'abord le client («\u00a0Réactiver le client\u00a0») et son compte («\u00a0Réactiver\u00a0»), puis donnez-lui un mot de passe initial avec «\u00a0Nouveau mot de passe initial\u00a0».",
  // Membre de l'équipe Tevee sans mot de passe, invitation expirée (T199) : renvoi depuis la page Équipe.
  "admin.emailChange.teamResendHint":
    "Pour la lui envoyer, utilisez le bouton «\u00a0Renvoyer l'invitation\u00a0» de son compte, sur cette page.",
  "admin.emailChange.teamResendAfterReactivation":
    "Pour la lui envoyer, réactivez d'abord son compte («\u00a0Réactiver\u00a0»), puis utilisez le bouton «\u00a0Renvoyer l'invitation\u00a0» de son compte, sur cette page.",
  "admin.emailChange.teamNeedsInvitationEmailOff":
    "L'envoi d'e-mails n'est pas réglé\u00a0: aucun e-mail n'est parti et aucune invitation ne peut partir. Une fois l'envoi d'e-mails réglé, utilisez le bouton «\u00a0Renvoyer l'invitation\u00a0» de son compte, sur cette page. Prévenez-la vous-même de sa nouvelle adresse.",
  "admin.emailChange.teamNeedsInvitationEmailOffDeactivated":
    "L'envoi d'e-mails n'est pas réglé\u00a0: aucun e-mail n'est parti et aucune invitation ne peut partir. Une fois l'envoi d'e-mails réglé, réactivez son compte («\u00a0Réactiver\u00a0»), puis utilisez le bouton «\u00a0Renvoyer l'invitation\u00a0» de son compte, sur cette page. Prévenez-la vous-même de sa nouvelle adresse.",
  "admin.emailChange.noticesQueued": "Un e-mail d'information part à l'ancienne et à la nouvelle adresse.",
  "admin.emailChange.noticesQueuedOld": "Un e-mail d'information part aussi à l'ancienne adresse.",
  "admin.emailChange.noticesQueuedOldHeld": "L'e-mail d'information à l'ancienne adresse, lui, part tout de suite.",
  "admin.emailChange.noticesOff": "L'envoi d'e-mails n'est pas réglé\u00a0: aucun e-mail d'information n'est parti.",
  "admin.emailChange.noticesOffTell":
    "L'envoi d'e-mails n'est pas réglé\u00a0: aucun e-mail n'est parti. Prévenez vous-même la personne de sa nouvelle adresse.",
  "admin.myAccount.title": "Mon compte",
  "admin.myAccount.email": "Vous vous connectez avec l'adresse {email}.",
  "admin.client.newUser": "Nouvel utilisateur",
  "admin.client.restaurants": "Restaurants ({count})",
  "admin.client.closingHelp":
    "L'heure de fermeture sert à la diffusion express « Jusqu'à la fermeture » (heure de Paris). Une heure avant 06:00 veut dire dans la nuit, après minuit (ex. 01:30). Le commerçant peut aussi la régler lui-même.",
  "admin.client.restaurantsList": "Restaurants du client",
  "admin.client.openAllDay": "ouvert 24 h/24",
  "admin.client.closingNotSet": "heure de fermeture pas encore indiquée",
  "admin.client.closesAt": "ferme à {time}",
  "admin.client.closesAtAfterMidnight": "ferme à {time} (dans la nuit, après minuit)",
  "admin.client.closesAtNextMorning": "ferme à {time} (le lendemain matin)",
  "admin.client.restaurantForm": "Réglages du restaurant {name}",
  "admin.client.screens": "Écrans ({count})",
  "admin.client.noScreens": "Aucun écran. Attribuez-en un depuis « Nouveaux écrans détectés » sur la {link}.",
  "admin.client.overviewLink": "vue d'ensemble",
  "admin.client.screensList": "Écrans du client",
  "admin.client.screenRestaurant": "Restaurant\u00a0: {name}",
  "admin.client.noRestaurant": "aucun",
  "admin.client.manageScreen": "Gérer l'écran",

  // --- Accès d'un compte à ses restaurants ----------------------------------------
  "admin.access.all": "Tous les restaurants",
  "admin.access.limitedNoScreen": "Accès limité\u00a0: aucun écran",
  "admin.access.limitedNone": "Limité à\u00a0: aucun restaurant",
  "admin.access.limitedTo": "Limité à\u00a0: {names}",
  "admin.access.sentence.all": "tous les restaurants",
  "admin.access.sentence.limitedNoScreen": "accès limité\u00a0: aucun écran",
  "admin.access.sentence.limitedNone": "limité à aucun restaurant",
  "admin.access.sentence.limitedTo": "limité à {names}",
  "admin.access.sentence.full": "accès complet",
  "admin.access.choiceAll": "Accès à tous les restaurants",
  "admin.access.choiceLimited": "Seulement ces restaurants\u00a0:",
  "admin.access.allowed": "Restaurants autorisés",
  "admin.access.of": "Accès de {name}",
  "admin.access.restoreFull": "Rétablir l'accès complet",
  "admin.access.accountRestaurants": "Restaurants de ce compte",
  "admin.access.restaurantsOf": "Restaurants de {name}",
  "admin.access.save": "Enregistrer l'accès",
  "admin.access.account": "Accès du compte",

  // --- Formulaires « nouveau client / utilisateur / restaurant » -------------------
  "admin.newClient.form": "Nouveau client",
  "admin.newClient.name": "Nom du commerce",
  "admin.newClient.city": "Ville (facultatif)",
  "admin.newClient.submit": "Créer le client",
  "admin.newUser.form": "Nouvel utilisateur pour {client}",
  "admin.newUser.name": "Nom",
  "admin.newUser.email": "E-mail",
  "admin.newUser.role": "Rôle\u00a0: client (gère les écrans de {client}).",
  "admin.newUser.submit": "Créer l'utilisateur",
  "admin.newUser.created": "Compte créé pour {name} ({email}).",
  "admin.newUser.access": "{access}.",
  "admin.newUser.password": "Mot de passe initial\u00a0:",
  "admin.newUser.passwordNote":
    "Notez-le et transmettez-le à la personne\u00a0: {strong}. Il n'est enregistré nulle part en clair.",
  "admin.newUser.passwordNoteStrong": "il ne sera plus affiché",
  "admin.invite.title": "Inviter par e-mail",
  "admin.invite.form": "Invitation par e-mail pour {client}",
  "admin.invite.help":
    "La personne reçoit un e-mail avec un lien, valable 72\u00a0heures, pour choisir elle-même son mot de passe.",
  "admin.invite.submit": "Envoyer l'invitation",
  "admin.invite.sending": "Envoi…",
  "admin.invite.created": "Invitation créée pour {name} ({email})\u00a0: l'e-mail part dans la minute.",
  "admin.invite.passwordInstead": "Ou créez le compte avec un mot de passe initial, à transmettre vous-même\u00a0:",
  "admin.invitation.list": "Invitations de {name}",
  "admin.invitation.state.envoyee": "Invitation envoyée",
  "admin.invitation.state.en_attente": "Invitation en attente d'envoi",
  "admin.invitation.state.echec": "Échec de l'envoi de l'invitation",
  "admin.invitation.state.acceptee": "Invitation acceptée",
  "admin.invitation.state.expiree": "Invitation expirée\u00a0: le lien ne marche plus",
  "admin.invitation.state.remplacee": "Invitation remplacée par un nouvel envoi\u00a0: ce lien ne marche plus",
  "admin.invitation.state.annulee": "Invitation annulée par un mot de passe initial\u00a0: ce lien ne marche plus",
  "admin.invitation.createdAt": "créée le {date}",
  "admin.invitation.error": "Raison\u00a0: {error}",
  "admin.invitation.retryError": "Dernier essai échoué\u00a0: {error}\u00a0; nouvel essai prévu.",
  "admin.invitation.lastError": "Dernier essai échoué\u00a0: {error}.",
  "admin.invitation.retryOverdue":
    "Le nouvel essai d'envoi a plus de {minutes}\u00a0minutes de retard\u00a0: vérifiez que le programme de fond tourne (voir le guide d'installation).",
  "admin.invitation.stale":
    "En attente depuis plus de {minutes}\u00a0minutes\u00a0: vérifiez que le programme de fond tourne et qu'il utilise le même fichier de réglages que l'application (même adresse du site, même clé secrète\u00a0; voir le guide d'installation).",
  "admin.invitation.resend": "Renvoyer l'invitation",
  "admin.invitation.resent": "Nouvelle invitation créée\u00a0: l'ancien lien ne marche plus, le nouvel e-mail part dans la minute.",
  "admin.newRestaurant.form": "Ajouter un restaurant à {client}",
  "admin.newRestaurant.name": "Nom du nouveau restaurant",
  "admin.newRestaurant.adding": "Ajout…",
  "admin.newRestaurant.submit": "Ajouter un restaurant",

  // --- Un écran ------------------------------------------------------------------
  "admin.screen.request.attribution":
    "Préparation en cours\u00a0: l'écran est attribué, sa mise en place dans Xibo est lancée. Suivez les étapes ci-dessous.",
  "admin.screen.request.retrait": "Retrait en cours\u00a0: l'écran n'est plus attribué, son nettoyage dans Xibo est lancé.",
  "admin.screen.request.relance": "Nouvel essai lancé\u00a0: suivez les étapes ci-dessous.",
  "admin.screen.backToOverview": "← Vue d'ensemble",
  "admin.screen.assignedTo": "Attribué à {client}",
  "admin.screen.unknownClient": "client inconnu",
  "admin.screen.unassigned": "Non attribué",
  "admin.screen.setup": "Préparation dans Xibo",
  "admin.screen.noSetup": "Aucune préparation lancée pour cet écran.",
  "admin.screen.assign": "Attribuer à un client",
  "admin.screen.manageSeveral": "Changer de restaurant, de client ou retirer",
  "admin.screen.manage": "Changer de client ou retirer",
  "admin.screen.changeRestaurant": "Changer de restaurant",
  "admin.screen.staysWith": "L'écran reste chez {client}\u00a0: rien ne change sur l'écran.",
  "admin.screen.thisClient": "ce client",
  "admin.screen.changeClient": "Changer de client",
  "admin.screen.changeClientHelp":
    "Le contenu de {client} est retiré de l'écran, puis l'écran est préparé pour le nouveau client. Refusé s'il est encore utilisé dans une campagne ou une diffusion express.",
  "admin.screen.previousClient": "l'ancien client",
  "admin.screen.remove": "Retirer du client",
  // T108b : supprimer un écran sans client.
  "admin.screen.delete": "Supprimer l'écran",
  "admin.screen.deleteHelp":
    "L'écran disparaît de l'application. Ce qui a été préparé pour lui dans Xibo (groupe d'écrans, playlist, mise en page) est supprimé\u00a0; l'appareil lui-même n'est jamais supprimé.",
  "admin.screen.deleting": "Suppression de l'écran en cours\u00a0: il disparaîtra de l'application quand ce sera fini.",
  "admin.screen.deleteFailed": "La suppression de l'écran n'a pas pu se terminer\u00a0: l'écran n'est pas supprimé. Relancez la suppression\u00a0; si cela recommence, regardez les alertes.",
  "admin.screen.deleteDetail": "Détail\u00a0: {error}",
  "admin.screen.deleteRetry": "Relancer la suppression",
  "admin.delete.title": "Supprimer « {screen} »\u00a0?",
  "admin.delete.text":
    "L'écran sera supprimé de l'application, avec ce qui a été préparé pour lui dans Xibo. L'appareil lui-même n'est pas supprimé.",
  "admin.delete.textStillThere":
    "Cet écran est encore connu de Xibo\u00a0: s'il est toujours branché, il réapparaîtra dans « Nouveaux écrans détectés » à la prochaine mise à jour, comme un nouvel écran non attribué.",
  "admin.delete.cancel": "Annuler",
  "admin.delete.confirm": "Oui, supprimer l'écran",
  "admin.delete.deleting": "Suppression…",

  // --- Formulaires d'un écran ------------------------------------------------------
  "admin.assign.noClients": "Aucun client actif\u00a0: créez d'abord un client.",
  "admin.assign.clientAndRestaurant": "Client et restaurant",
  "admin.assign.client": "Client",
  "admin.assign.chooseClientAndRestaurant": "Choisir un client et un restaurant…",
  "admin.assign.chooseClient": "Choisir un client…",
  "admin.assign.displayName": "Nom affiché au client",
  "admin.remove.removing": "Retrait…",
  "admin.remove.title": "Retirer « {screen} » de {client}\u00a0?",
  "admin.remove.text":
    "Le client ne verra plus cet écran. Ce qui passe dessus sera vidé et ses diffusions retirées\u00a0; l'écran reviendra dans « Nouveaux écrans détectés ». Refusé s'il est encore utilisé dans une campagne ou une diffusion express.",
  "admin.remove.cancel": "Annuler",
  "admin.remove.confirm": "Oui, retirer l'écran",
  "admin.retry.retrying": "Relance…",
  "admin.retry.submit": "Réessayer",
  "admin.move.form": "Changer de restaurant\u00a0: {name}",
  "admin.move.restaurant": "Restaurant",
  "admin.move.choose": "Choisir un restaurant…",

  // --- Suivi de la préparation -----------------------------------------------------
  "admin.prepare.steps": "Étapes",
  "admin.prepare.job": "Tâche",
  "admin.prepare.createdAt": "Créée le",
  "admin.prepare.finishedAt": "Terminée le",
  "admin.prepare.attempts": "Essais",
  "admin.prepare.uncertain": "Résultat incertain",
  "admin.prepare.uncertainYes":
    "oui\u00a0: vérifier dans Xibo (la prochaine tentative cherche d'abord les objets existants)",
  "admin.prepare.uncertainNo": "non",
  "admin.prepare.error": "Erreur",
  "admin.prepare.noError": "aucune",
  "admin.prepare.stepStatus.pending": "à faire",
  "admin.prepare.stepStatus.running": "en cours",
  "admin.prepare.stepStatus.succeeded": "fait",
  "admin.prepare.stepStatus.failed": "en échec",
  "admin.prepare.stepStatus.waiting": "en attente",
  "admin.prepare.stepStatus.skipped": "sautée",
  "admin.prepare.inProgress.prepare": "Préparation en cours",
  "admin.prepare.inProgress.release": "Retrait en cours",
  "admin.prepare.inProgress.suspend": "Arrêt en cours (client désactivé)",
  "admin.prepare.waiting.prepare": "Préparation en attente",
  "admin.prepare.waiting.release": "Retrait en attente",
  "admin.prepare.waiting.suspend": "Arrêt en attente (client désactivé)",
  "admin.prepare.currentStep": "Étape en cours\u00a0: {step}.",
  "admin.prepare.started": "La tâche a démarré.",
  "admin.prepare.waitingDefault": "La tâche attend avant de continuer.",
  "admin.prepare.retryAt": "Un essai n'a pas abouti\u00a0: nouvel essai prévu le {time} ({season}heure de Paris).",
  "admin.prepare.retrySoon": "Un essai n'a pas abouti\u00a0: nouvel essai prévu.",
  "admin.prepare.pending": "En attente\u00a0: la tâche va démarrer dans quelques instants.",
  "admin.prepare.ready": "Écran prêt",
  "admin.prepare.released": "Écran retiré et nettoyé",
  "admin.prepare.readyText": "Tout est en place\u00a0: le client peut gérer ce qui passe sur cet écran.",
  "admin.prepare.releasedText": "Le contenu de l'ancien client a été retiré de l'écran.",
  "admin.prepare.suspended": "Diffusion coupée (client désactivé)",
  "admin.prepare.suspendedText":
    "La liste habituelle n'est plus diffusée sur cet écran\u00a0; elle reviendra à la réactivation du client.",
  "admin.prepare.failed.prepare": "La préparation a échoué",
  "admin.prepare.failed.release": "Le retrait a échoué",
  "admin.prepare.failed.suspend": "Arrêt en échec (client désactivé)",
  "admin.prepare.replaced": "Cette demande a été remplacée par une plus récente.",
  "admin.prepare.unknownReason": "Raison inconnue.",
  "admin.prepare.seeTechnical": "Voir le détail technique ci-dessous.",
  "admin.prepare.step.folder": "Dossier du client dans Xibo",
  "admin.prepare.step.displayGroup": "Groupe d'écrans dédié",
  "admin.prepare.step.playlist": "Playlist dédiée",
  "admin.prepare.step.layout": "Mise en page plein écran publiée",
  "admin.prepare.step.schedule": "Diffusion permanente planifiée",
  "admin.prepare.step.save": "Identifiants enregistrés",
  "admin.prepare.step.collect": "Synchronisation de l'écran",
  "admin.prepare.releaseStep.playlist": "Playlist de l'écran vidée",
  "admin.prepare.releaseStep.schedule": "Événements de l'ancien client retirés",
  "admin.prepare.releaseStep.collect": "Synchronisation de l'écran",
  "admin.prepare.suspendStep.unschedule": "Diffusion permanente retirée (client désactivé)",
  "admin.prepare.suspendStep.collect": "Synchronisation de l'écran",
  "admin.prepare.skipped.collectOffline":
    "Synchronisation de l'écran\u00a0: sautée, écran hors ligne (il récupérera son contenu à sa reconnexion)",
  "admin.prepare.skipped.noPlaylist": "Playlist de l'écran\u00a0: aucune dans Xibo, rien à vider",
  "admin.prepare.skipped.noGroup": "Événements\u00a0: aucun groupe d'écrans dans Xibo, rien à retirer",
  "admin.prepare.skipped.nothingToSync": "Synchronisation de l'écran\u00a0: rien à synchroniser",
  "admin.prepare.skipped.notConcerned": "Écran plus attribué à ce client\u00a0: rien à retirer",
  "admin.prepare.skipped.notPrepared": "Diffusion permanente\u00a0: écran pas préparé dans Xibo, rien à retirer",

  // --- Écarts avec Xibo --------------------------------------------------------------
  "admin.drifts.title": "Écarts avec Xibo",
  "admin.drifts.intro":
    "Ce que Xibo affiche et ce que Tevee a publié sont comparés automatiquement. Rien n'est corrigé tout seul\u00a0: chaque écart est à traiter dans Xibo ou en republiant l'écran.",
  "admin.drifts.none": "Aucun écart\u00a0: Xibo correspond à ce que Tevee a publié.",
  "admin.drifts.truncated": "Trop d'écarts ouverts\u00a0: seuls les {limit} plus anciens sont affichés.",
  "admin.drifts.byScreen": "Écarts par écran",
  "admin.drifts.client": "Client\u00a0: {name}",
  "admin.drifts.noneOnScreen": "Aucun écart ouvert sur cet écran.",
  "admin.drifts.ofScreen": "Écarts de l'écran {name}",
  "admin.drifts.since": "Depuis le {time} ({season}heure de Paris) · depuis {since}",
  "admin.drifts.recheck": "Revérifier",
  "admin.drifts.critical": "Critique",
  "admin.drifts.warning": "Avertissement",
  "admin.drifts.screenNotFound": "Écran introuvable",
  "admin.drifts.noClient": "Aucun client",
  "admin.drift.display_group_missing":
    "Le groupe d'écrans dédié a disparu de Xibo\u00a0: l'écran ne reçoit plus son planning.",
  "admin.drift.display_not_in_group":
    "L'écran n'est plus dans son groupe d'écrans dédié\u00a0: il ne reçoit plus son planning.",
  "admin.drift.playlist_missing": "La playlist de l'écran a disparu de Xibo.",
  "admin.drift.layout_missing": "La mise en page plein écran de l'écran a disparu de Xibo.",
  // T79a : une mise en page recréée diffuse quand même la liste.
  "admin.drift.layout_missing_showing":
    "La mise en page plein écran enregistrée a disparu de Xibo, mais l'écran diffuse quand même sa liste avec une mise en page recréée. Relancer la préparation pour réenregistrer ses numéros.",
  "admin.drift.always_event_missing":
    "L'événement « toujours » de l'écran a disparu\u00a0: l'écran n'affiche plus sa liste.",
  "admin.drift.widget_missing": "Le média{name} publié manque dans la playlist{part}.",
  "admin.drift.widget_missing_part": " ({missing} sur {total})",
  "admin.drift.widget_extra": "La playlist contient un élément que Tevee n'a pas publié.",
  "admin.drift.campaign_event_missing":
    "La campagne{name} est active mais son passage sur l'écran manque dans le planning.",
  "admin.drift.express_event_missing":
    "La diffusion express{name} est en cours mais manque dans le planning de l'écran.",
  "admin.drift.orphan_event": "Un événement inconnu de Tevee est programmé sur l'écran.",
  "admin.drift.inactive_client_still_showing":
    "Client désactivé, diffusion encore présente\u00a0: la liste, une campagne ou une diffusion express est encore programmée sur l'écran.",
  "admin.drift.unknown": "Un écart avec Xibo a été trouvé sur l'écran.",
  "admin.drift.quotedName": " «\u00a0{name}\u00a0»",
  "admin.check.requested": "Vérification demandée…",
  "admin.check.running": "Vérification en cours…",
  "admin.check.xiboFailed": "Vérification impossible\u00a0: Xibo n'a pas répondu, réessayez dans quelques minutes.",
  "admin.check.failed": "Vérification impossible\u00a0: {reason}",
  "admin.check.failedGeneric": "Vérification impossible pour le moment\u00a0: réessayez dans quelques minutes.",
  "admin.check.postponed": "Vérification reportée\u00a0: une publication ou une mise à jour est en cours sur cet écran.",
  "admin.check.notReady":
    "Vérification non faite\u00a0: l'écran n'est pas prêt dans Xibo ou n'est plus attribué à ce client.",
  "admin.check.partial":
    "Revérifié {when}\u00a0: vérification partielle, une partie de l'écran n'a pas pu être comparée (dernière publication ou mise à jour d'une campagne en échec, ou élément manquant). {rest}",
  "admin.check.partialClean": "Aucun écart sur la partie comparée.",
  "admin.check.partialDrifts.one": "{count} écart toujours présent.",
  "admin.check.partialDrifts.other": "{count} écarts toujours présents.",
  "admin.check.stoppedCampaign":
    "La campagne {names} n'est plus prévue sur cet écran, mais sa dernière mise à jour a échoué\u00a0: elle passe peut-être encore.",
  "admin.check.stoppedCampaigns":
    "Les campagnes {names} ne sont plus prévues sur cet écran, mais leur dernière mise à jour a échoué\u00a0: elles passent peut-être encore.",
  "admin.check.clean": "Revérifié {when}\u00a0: aucun écart.",
  "admin.check.drifts.one": "Revérifié {when}\u00a0: {count} écart toujours présent.",
  "admin.check.drifts.other": "Revérifié {when}\u00a0: {count} écarts toujours présents.",
  "admin.check.done": "Vérification terminée {when}.",
  "admin.check.atTime": "à {time}",
  "admin.check.onDay": "le {date}",

  // --- Journal --------------------------------------------------------------------
  "admin.log.title": "Journal",
  "admin.log.intro": "Qui a fait quoi, et quand (heures de Paris), du plus récent au plus ancien.",
  "admin.log.client": "Client",
  "admin.log.allClients": "Tous les clients",
  "admin.log.deactivated": " (désactivé)",
  "admin.log.action": "Action",
  "admin.log.allActions": "Toutes les actions",
  "admin.log.filter": "Filtrer",
  "admin.log.showAll": "Tout afficher",
  "admin.log.empty": "Aucune ligne.",
  "admin.log.rows.one": "{count} ligne",
  "admin.log.rows.other": "{count} lignes",
  "admin.log.pageOf": "page {page} sur {pages}",
  "admin.log.caption": "Journal d'audit",
  "admin.log.col.date": "Date",
  "admin.log.col.author": "Auteur",
  "admin.log.col.action": "Action",
  "admin.log.col.target": "Cible",
  "admin.log.col.client": "Client",
  "admin.log.unknownUser": "Utilisateur inconnu",
  "admin.log.roleClient": "Client",
  "admin.log.unknownRole": "Rôle inconnu",
  "admin.log.inSpace": "dans l'espace de {client}",
  "admin.log.unknownSpaceClient": "un client inconnu",
  "admin.log.pages": "Pages du journal",
  "admin.log.previous": "Page précédente",
  "admin.log.next": "Page suivante",
  "admin.audit.space.open": "Ouverture de l'espace d'un client",
  "admin.audit.space.close": "Sortie de l'espace d'un client",
  "admin.audit.client.create": "Client créé",
  "admin.audit.client.update": "Client modifié",
  "admin.audit.client.stop_retry": "Arrêt relancé (client désactivé)",
  "admin.audit.client.delete": "Client supprimé",
  "admin.audit.user.create": "Utilisateur créé",
  "admin.audit.user.update": "Utilisateur modifié",
  "admin.audit.user.delete": "Utilisateur supprimé",
  "admin.audit.user.password_reset": "Mot de passe changé",
  "admin.audit.user.password_change": "Mot de passe changé par la personne elle-même",
  "admin.audit.user.email_change": "Adresse e-mail changée",
  "admin.audit.user.restaurants": "Restaurants d'un compte réglés",
  "admin.audit.screen.create": "Écran créé",
  "admin.audit.screen.update": "Écran modifié",
  "admin.audit.screen.delete": "Écran supprimé",
  "admin.audit.screen.delete_requested": "Suppression d'un écran demandée",
  "admin.audit.screen.assign": "Écran attribué",
  "admin.audit.screen.unassign": "Écran retiré",
  "admin.audit.screen.restaurant": "Écran changé de restaurant",
  "admin.audit.restaurant.create": "Restaurant créé",
  "admin.audit.restaurant.rename": "Restaurant renommé",
  "admin.audit.restaurant.closing_time": "Heure de fermeture d'un restaurant modifiée",
  "admin.audit.restaurant.open_all_day": "« Ouvert 24 h/24 » d'un restaurant modifié",
  "admin.audit.screen_item.add": "Contenu ajouté à un écran",
  "admin.audit.screen_item.update": "Contenu d'un écran modifié",
  "admin.audit.screen_item.remove": "Contenu retiré d'un écran",
  "admin.audit.screen_item.reorder": "Ordre du contenu d'un écran modifié",
  "admin.audit.screen_item.discard": "Modifications d'un écran annulées",
  "admin.audit.media.create": "Média importé",
  "admin.audit.media.update": "Média modifié",
  "admin.audit.media.delete": "Média supprimé",
  "admin.audit.media.delete_requested": "Suppression d'un média demandée",
  "admin.audit.media.delete_cancelled": "Média débloqué",
  "admin.audit.campaign.create": "Campagne créée",
  "admin.audit.campaign.update": "Campagne modifiée",
  "admin.audit.campaign.delete": "Campagne supprimée",
  "admin.audit.express.create": "Diffusion express créée",
  "admin.audit.express.update": "Diffusion express modifiée",
  "admin.audit.express.delete": "Diffusion express supprimée",
  "admin.audit.job.create": "Tâche créée",
  "admin.audit.job.update": "Tâche modifiée",
  "admin.audit.job.delete": "Tâche supprimée",
  "admin.audit.alert.create": "Alerte créée",
  "admin.audit.alert.update": "Alerte modifiée",
  "admin.audit.alert.delete": "Alerte supprimée",
  "admin.audit.alert.handle": "Alerte marquée comme traitée",
  "admin.audit.email.test": "E-mail d'essai demandé",
  "admin.audit.invitation.create": "Invitation créée",
  "admin.audit.invitation.resend": "Nouvelle invitation créée",
  "admin.audit.invitation.accept": "Invitation acceptée",
  "admin.audit.team.invite": "Membre de l'équipe Tevee invité",
  "admin.audit.team.invite_resend": "Nouvelle invitation pour un membre de l'équipe Tevee",
  "admin.audit.team.create": "Membre de l'équipe Tevee créé avec un mot de passe initial",
  "admin.audit.team.deactivate": "Membre de l'équipe Tevee désactivé",
  "admin.audit.team.reactivate": "Membre de l'équipe Tevee réactivé",

  // --- Médiathèque (note réservée à l'équipe Tevee dans l'espace d'un client) --------
  "admin.media.blockedNote":
    "Équipe Tevee\u00a0: si la suppression reste bloquée, vérifiez d'abord ce média dans Xibo, puis quittez l'espace du client\u00a0: la page « Vue d'ensemble » propose « Débloquer ».",

  // --- Réponses des actions de l'équipe Tevee ---------------------------------------
  "admin.action.screenNotFound": "Cet écran est introuvable. Rechargez la page.",
  "admin.action.userNotFound": "Ce compte est introuvable. Rechargez la page.",
  "admin.action.clientNotFound": "Ce client est introuvable ou désactivé. Rechargez la page.",
  "admin.action.restaurantNotFound": "Ce restaurant est introuvable. Rechargez la page.",
  "admin.action.chooseClient": "Choisissez un client.",
  "admin.action.chooseAccess": "Choisissez l'accès du compte.",
  "admin.action.accessSaved": "Accès de {name} enregistré\u00a0: {label}.",
  "admin.action.restaurantAdded": "Restaurant « {name} » ajouté.",
  "admin.action.restaurantSaved": "Restaurant « {name} » enregistré.",
  "admin.action.screenMoved": "Écran « {screen} » rangé dans « {restaurant} ».",

  // --- Refus de la garde réservés à l'équipe Tevee (codes) ---------------------------
  "admin.error.chooseRestaurant": "Choisissez un restaurant.",
  "admin.error.checkRestaurant": "Cochez au moins un restaurant.",
  "admin.error.restaurantSettingInvalid":
    "Le choix des restaurants n'a pas pu être lu\u00a0: rechargez la page, puis recommencez.",
  "admin.error.emailInvalid": "Cette adresse e-mail n'est pas valide\u00a0: vérifiez-la, puis réessayez.",
  "admin.error.emailTaken": "Cette adresse e-mail est déjà utilisée par un autre compte.",
  "admin.error.emailUnchanged": "C'est déjà l'adresse e-mail de ce compte\u00a0: rien n'a été changé.",
  "admin.error.emailChangePasswordMissing":
    "Pour changer l'adresse e-mail de votre propre compte, indiquez votre mot de passe actuel.",
  "admin.error.emailChangePasswordWrong":
    "Ce n'est pas votre mot de passe actuel\u00a0: l'adresse e-mail n'a pas été changée.",
  "admin.error.emailChangeTooManyAttempts":
    "Trop d'essais du mot de passe\u00a0: attendez quelques minutes, puis réessayez.",
  "admin.error.userNameLength": "Le nom doit faire entre 1 et {max} caractères.",
  "admin.error.userNameInvalid":
    "Le nom contient un caractère invisible non accepté\u00a0: effacez le nom, puis tapez-le à nouveau.",
  "admin.error.clientInactiveUser": "Ce client est désactivé\u00a0: réactivez-le avant d'ajouter un utilisateur.",
  "admin.error.invitationAccepted": "Cette invitation a déjà été acceptée\u00a0: le compte a son mot de passe.",
  "admin.error.invitationClosedByPassword":
    "Cette invitation a été annulée par un mot de passe initial\u00a0: il n'y a plus d'invitation à renvoyer. La personne se connecte avec ce mot de passe.",
  "admin.error.invitationEmailOff":
    "L'envoi d'e-mails n'est pas réglé sur le serveur\u00a0: l'invitation ne peut pas partir. Créez le compte avec un mot de passe initial.",
  "admin.error.invitationEmailUnknown":
    "Le programme de fond n'a pas encore indiqué si l'envoi d'e-mails est réglé\u00a0: l'invitation ne peut pas partir pour l'instant. Créez le compte avec un mot de passe initial.",
  "admin.error.invitationNotFound": "Aucune invitation pour ce compte\u00a0: rechargez la page.",
  "admin.error.invitationUserInactive": "Ce compte est désactivé\u00a0: réactivez-le avant de renvoyer l'invitation.",
  "admin.error.teamInvitationClosedByPassword":
    "Ce compte a déjà un mot de passe\u00a0: il n'y a plus d'invitation à renvoyer. La personne se connecte avec ce mot de passe.",
  "admin.error.teamSelfDeactivate":
    "Vous ne pouvez pas désactiver votre propre compte. Demandez à un autre membre de l'équipe Tevee de le faire.",
  "admin.error.teamLastActiveAdmin":
    "C'est le dernier compte actif de l'équipe Tevee qui peut se connecter\u00a0: il ne peut pas être désactivé. Ajoutez d'abord un autre membre et vérifiez qu'il arrive à se connecter.",
  "admin.error.clientInactivePassword":
    "Ce client est désactivé\u00a0: réactivez-le d'abord, puis changez le mot de passe.",
  "admin.error.userInactivePassword":
    "Cet utilisateur est désactivé. Réactivez d'abord son compte, puis changez le mot de passe.",
  "admin.error.clientNameRequired": "Le nom du client est obligatoire.",
  "admin.error.clientNameLength": "Le nom du client\u00a0: {max} caractères au plus.",
  "admin.error.clientNameInvalid":
    "Le nom du client contient un caractère invisible non accepté\u00a0: effacez le nom, puis tapez-le à nouveau.",
  "admin.error.cityLength": "La ville\u00a0: {max} caractères au plus.",
  "admin.error.cityInvalid":
    "La ville contient un caractère invisible non accepté\u00a0: effacez la ville, puis tapez-la à nouveau.",
  "admin.error.screenNameLength": "Le nom de l'écran doit faire entre 1 et {max} caractères.",
  "admin.error.screenNameInvalid":
    "Le nom de l'écran contient un caractère invisible non accepté\u00a0: effacez le nom, puis tapez-le à nouveau.",
  "admin.error.screenChanged":
    "Cet écran a changé entre-temps (attribué, retiré ou relancé par ailleurs)\u00a0: rechargez la page.",
  "admin.error.screenNameRequired": "Donnez un nom à l'écran pour ce client.",
  "admin.error.clientInactiveScreen": "Ce client est désactivé\u00a0: réactivez-le avant de lui attribuer un écran.",
  "admin.error.screenJobRunning": "Une tâche sur cet écran est en cours dans Xibo\u00a0: réessayez dans une minute.",
  "admin.error.screenNotAssigned": "Cet écran n'est attribué à aucun client\u00a0: attribuez-le d'abord.",
  "admin.error.screenInCampaigns":
    "Cet écran fait encore partie de campagnes de son client actuel\u00a0: {names}. Retirez-le d'abord de ces campagnes (depuis l'espace du client), ou attendez la fin de leur suppression.",
  "admin.error.screenInCampaigns.link": "Fiche du client de la campagne «\u00a0{name}\u00a0»",
  "admin.error.screenInOtherClientCampaigns":
    "Cet écran est encore lié à des campagnes d'un autre client que le sien (client entre parenthèses)\u00a0: {others}. Pour chacune, ouvrez l'espace de son client depuis sa fiche (liens ci-dessous) et supprimez la campagne (elle s'arrête aussi sur les écrans de ce client), ou, si elle est déjà en cours de suppression, attendez. Réessayez quand la suppression est finie (quelques minutes).",
  "admin.error.screenInCampaignsAndOtherClients":
    "Cet écran fait encore partie de campagnes de son client actuel\u00a0: {names}. Retirez-le d'abord de ces campagnes (depuis l'espace du client), ou attendez la fin de leur suppression. Il est aussi lié à des campagnes d'un autre client (client entre parenthèses)\u00a0: {others}. Pour chacune, ouvrez l'espace de son client depuis sa fiche (liens ci-dessous) et supprimez la campagne (elle s'arrête aussi sur les écrans de ce client), ou, si elle est déjà en cours de suppression, attendez. Réessayez quand la suppression est finie (quelques minutes).",
  "admin.error.screenInOtherClientCampaigns.link": "Fiche du client «\u00a0{client}\u00a0» (campagne «\u00a0{name}\u00a0»)",
  "admin.error.screenInExpress":
    "Une diffusion express passe encore sur cet écran, ou n'a pas encore pu en être retirée. Si elle est en cours, arrêtez-la (page « Diffusion express » du client). Si elle a été remplacée et attend le démarrage de la nouvelle, retirez-la tout de suite avec « Arrêter maintenant » (même page). Sinon, l'application réessaie toute seule\u00a0: revenez dans quelques minutes. Client désactivé\u00a0: « Relancer l'arrêt » sur sa fiche.",
  "admin.error.noRestaurantYet": "Ce client n'a pas encore de restaurant\u00a0: créez-en un d'abord.",
  "admin.error.screenDeleteAssigned": "Cet écran est attribué à un client\u00a0: retirez-le d'abord du client.",
  "admin.error.screenDeleteOtherClientCampaigns":
    "Cet écran est encore lié à des campagnes d'un client (client entre parenthèses)\u00a0: {others}. Pour chacune, ouvrez l'espace de son client depuis sa fiche (liens ci-dessous) et supprimez la campagne (elle s'arrête aussi sur les écrans de ce client), ou, si elle est déjà en cours de suppression, attendez. Réessayez quand la suppression est finie (quelques minutes).",
  "admin.error.screenDeleteExpress":
    "Cet écran est encore lié à une diffusion express\u00a0: attendez qu'elle soit finie et retirée de l'écran, puis réessayez.",
  "admin.error.screenDeleteJob":
    "Une tâche sur cet écran n'est pas encore terminée (préparation, retrait, capture…)\u00a0: attendez qu'elle finisse, puis réessayez.",
  "admin.error.screenBeingDeleted": "Cet écran est en cours de suppression\u00a0: il ne peut plus être attribué.",
  // --- Équipe Tevee (T152b) ---------------------------------------------------
  "admin.meta.team": "Équipe Tevee — Tevee Screens",
  "admin.team.title": "Équipe Tevee",
  "admin.team.intro": "Les comptes qui ont accès à l'administration Tevee Screens.",
  "admin.team.list": "Comptes de l'équipe",
  "admin.team.you": "(vous)",
  "admin.team.active": "Actif",
  "admin.team.inactive": "Désactivé",
  "admin.team.emailLabel": "Adresse e-mail",
  "admin.team.lastSignInLabel": "Dernière connexion",
  "admin.team.lastSignInNone": "Aucune connexion connue",
  "admin.team.invitationLabel": "Invitation",
  "admin.team.invitationNone": "Aucune invitation (mot de passe déjà choisi)",
  "admin.team.invitationMissing": "Aucune invitation\u00a0: renvoyez-en une pour que la personne choisisse son mot de passe.",
  "admin.team.selfNote": "C'est votre compte\u00a0: vous ne pouvez pas le désactiver vous-même.",
  "admin.team.lastNote": "Dernier compte actif de l'équipe Tevee\u00a0: il ne peut pas être désactivé tant qu'aucun autre membre ne peut se connecter.",
  "admin.team.deactivate": "Désactiver",
  "admin.team.deactivateText": "Cette personne ne pourra plus se connecter à l'administration et ses connexions en cours seront fermées. Vous pourrez la réactiver plus tard.",
  "admin.team.reactivate": "Réactiver",
  "admin.team.deactivated": "{name} est désactivé\u00a0: ses connexions en cours ont été fermées.",
  "admin.team.alreadyDeactivated": "{name} était déjà désactivé.",
  "admin.team.reactivated": "{name} est réactivé.",
  "admin.team.alreadyActive": "{name} était déjà actif.",
  "admin.team.notFound": "Ce compte de l'équipe Tevee n'existe plus\u00a0: rechargez la page.",
  "admin.team.refused": "Action refusée\u00a0: rechargez la page et réessayez.",
  "admin.team.emailOff": "L'envoi d'e-mails n'est pas réglé sur le serveur\u00a0: aucune invitation ne peut partir. Créez les comptes avec un mot de passe initial et donnez-le à la personne.",
  "admin.team.emailUnknown": "On ne sait pas encore si l'envoi d'e-mails est réglé\u00a0: aucune invitation ne peut partir pour l'instant. Créez les comptes avec un mot de passe initial.",
  "admin.team.resendEmailOff": "Renvoi de l'invitation impossible tant que l'envoi d'e-mails n'est pas réglé.",
  "admin.team.invited": "Invitation créée pour {name} ({email})\u00a0: l'e-mail part dans la minute, avec un lien valable 72 heures.",
  "admin.team.created": "Compte créé pour {name} ({email}).",
  "admin.team.new.title": "Ajouter un membre de l'équipe",
  "admin.team.new.name": "Nom",
  "admin.team.new.email": "Adresse e-mail",
  "admin.team.new.language": "Langue de son compte et de ses e-mails",
  "admin.team.new.inviteHelp": "« Envoyer l'invitation »\u00a0: la personne reçoit un e-mail avec un lien pour choisir son mot de passe. « Créer avec un mot de passe initial »\u00a0: le mot de passe s'affiche ici une seule fois, à lui donner vous-même.",
  "admin.team.new.passwordHelp": "Le mot de passe initial s'affiche ici une seule fois, à donner vous-même à la personne.",
  "admin.team.new.invite": "Envoyer l'invitation",
  "admin.team.new.withPassword": "Créer avec un mot de passe initial",
} as const;
