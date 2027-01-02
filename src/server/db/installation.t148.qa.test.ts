// T148, QA : reprises de texte de docs/installation.md (étapes 10 et 11,
// « Mettre à jour ») et de docs/decisions.md (sections T40, T64, T105, T108a).
// Les phrases nouvelles sont figées ; les anciennes, ambiguës ou fausses, ne
// reviennent pas ; les commandes citées sont celles du reste du guide (lues
// dans le guide, jamais recopiées à la main) ; les espaces suivent la
// convention du guide (espaces ordinaires).
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const guide = readFileSync(path.join(ROOT, "docs/installation.md"), "utf8");
const decisions = readFileSync(path.join(ROOT, "docs/decisions.md"), "utf8");

/**
 * Sections et lignes lues au chargement : une absente est notée ici (et
 * vaut "") au lieu de faire échouer le chargement du fichier ; le premier
 * test les exige toutes.
 */
const introuvables: string[] = [];

/** Section de titre `## …` (jusqu'au titre `## ` suivant). */
function section(texte: string, titre: RegExp): string {
  const debut = texte.search(titre);
  if (debut < 0) {
    introuvables.push(`section ${titre}`);
    return "";
  }
  const suite = texte.slice(debut + 1).search(/^## /m);
  return suite < 0 ? texte.slice(debut) : texte.slice(debut, debut + 1 + suite);
}

/** Lignes (paragraphes ou puces) qui commencent par `debut`, dans `texte`. */
function lignes(texte: string, debut: string): string[] {
  return texte.split("\n").filter((l) => l.startsWith(debut));
}

/** La seule ligne qui commence par `debut`. */
function ligne(texte: string, debut: string): string {
  const trouvees = lignes(texte, debut);
  if (trouvees.length !== 1) introuvables.push(`ligne « ${debut} » (${trouvees.length} trouvée(s), 1 attendue)`);
  return trouvees[0] ?? "";
}

/** Texte sans les morceaux de code entre accents graves. */
const horsCode = (t: string) => t.replace(/`[^`]*`/g, "``");

/** Commandes entre accents graves, dans l'ordre. */
const codes = (t: string) => [...t.matchAll(/`([^`]+)`/g)].map((m) => m[1]!);

const etape10 = section(guide, /^## 10\. Sauvegarde automatique/m);
const etape11 = section(guide, /^## 11\. Surveiller `\/api\/sante`/m);
const miseAJour = section(guide, /^## Mettre à jour$/m);
const pannes = section(guide, /^## Pannes courantes$/m);
const etape3 = section(guide, /^## 3\. Récupérer le code$/m);
const etape4 = section(guide, /^## 4\. Régler le fichier d'environnement$/m);

const delai = ligne(etape11, "- **Délai d'attente** :");
const ANCIEN = "**Installation faite avec un ancien guide** :";
const ancienGuide = ligne(guide, ANCIEN);
const surveillanceHttp = ligne(etape11, "**Choisissez une surveillance de type adresse web");
const serveurSeulement = ligne(guide, "**Les sauvegardes restent sur ce serveur seulement**");

const t40 = section(decisions, /^## \d{4}-\d{2}-\d{2} — T40 : /m);
const t41 = section(decisions, /^## \d{4}-\d{2}-\d{2} — T41 : /m);
const t64 = section(decisions, /^## \d{4}-\d{2}-\d{2} — T64 : /m);
const t105 = section(decisions, /^## \d{4}-\d{2}-\d{2} — T105 : /m);
const t108a = section(decisions, /^## \d{4}-\d{2}-\d{2} — T108a : /m);

/** Règle générale du guide : la commande à taper après tout changement de `.env.local`. */
function regleRedemarrage(): string {
  const m = /^Après un changement dans `\.env\.local` : `([^`]+)`\.$/m.exec(pannes);
  expect(m, "règle générale de redémarrage introuvable dans « Pannes courantes »").not.toBeNull();
  return m![1]!;
}

describe("T148 QA — passages repris", () => {
  it("toutes les sections et lignes reprises sont trouvées, chacune une seule fois", () => {
    // Lues ici, après celles du chargement : la liste est complète.
    for (const [texte, debut] of [
      [t40, "  - **Pas gardée en T40**"],
      [t64, "- **Liens physiques** :"],
      [t105, "- **Tests** :"],
      [t108a, "- **Une seule règle**"],
      // T150 : les sous-puces « compte limité » et « autres comptes » sont devenues une seule phrase.
      [t108a, "- **Campagne modifiée au même moment**"],
      [t108a, "- **Dernier recours, dans Xibo** :"],
    ] as const) {
      ligne(texte, debut);
    }
    expect(introuvables).toEqual([]);
  });
});

describe("T148 QA — étape 11 : délai d'attente", () => {
  it("le délai de 10 secondes est dans la puce Délai d'attente, sous forme de consigne", () => {
    expect(delai).toMatch(/^- \*\*Délai d'attente\*\* : si l'hébergeur permet de le régler, mettez 10 secondes\. /);
    expect(delai).toContain("Sans réponse dans ce délai, la vérification compte comme un échec");
    // La raison reste dite : le délai conseillé dépasse le temps de réponse maximal.
    const max = Number(/l'adresse répond en (\d+) secondes au plus/.exec(delai)?.[1] ?? NaN);
    expect(max).toBeLessThan(10);
  });

  it("« 10 secondes » n'apparaît qu'une fois dans l'étape 11, dans cette puce", () => {
    expect(etape11.match(/10 secondes/g)).toHaveLength(1);
    expect(delai).toContain("10 secondes");
  });

  it("l'ancienne formulation ambiguë a disparu de tout le guide", () => {
    expect(guide).not.toMatch(/comptez la vérification/i);
    expect(guide).not.toMatch(/en échec sans réponse/i);
    expect(guide).not.toMatch(/sans réponse en \d+ secondes/i);
  });

  it("une seule puce Délai d'attente dans tout le guide", () => {
    expect(lignes(guide, "- **Délai d'attente**")).toHaveLength(1);
  });
});

describe("T148 QA — étape 11 : consigne claire si l'hébergeur n'a pas de surveillance web", () => {
  it("« à voir avec l'équipe » a disparu du guide (et toute tournure « à voir avec »)", () => {
    expect(guide).not.toMatch(/à voir avec l'équipe/i);
    expect(guide).not.toMatch(/à voir avec/i);
  });

  it("la phrase se termine par la consigne « prévenez Tevee. »", () => {
    expect(surveillanceHttp).toMatch(
      /Si l'hébergeur ne propose que ça, il faudra un autre service de surveillance : prévenez Tevee\.$/,
    );
  });
});

describe("T148 QA — étape 10 : paragraphe « Installation faite avec un ancien guide »", () => {
  it("un seul paragraphe de ce nom, dans l'étape 10, avant les fichiers de la sauvegarde de nuit", () => {
    expect(guide.split(ANCIEN)).toHaveLength(2);
    expect(etape10).toContain(ancienGuide);
    expect(etape10.indexOf(ancienGuide)).toBeLessThan(etape10.indexOf("tevee-sauvegarde.service"));
  });

  it("ouvre .env.local comme le reste du guide (connexion tevee, dossier, nano)", () => {
    // Façon de revenir dans le dossier, lue dans l'étape 3.
    const retour = /Pour y revenir plus tard : `([^`]+)`, puis `([^`]+)`\./.exec(etape3);
    expect(retour, "façon de revenir dans le dossier introuvable (étape 3)").not.toBeNull();
    // Commande d'ouverture du fichier, lue dans le bloc de l'étape 4.
    const ouvrir = /^(nano \.env\.local)$/m.exec(etape4)?.[1];
    expect(ouvrir, "commande d'ouverture introuvable (étape 4)").toBeDefined();

    const c = codes(ancienGuide);
    const i = c.indexOf(retour![1]!);
    expect(i, `« ${retour![1]} » absent du paragraphe`).toBeGreaterThanOrEqual(0);
    expect(c.slice(i, i + 3)).toEqual([retour![1], retour![2], ouvrir]);
    // Jamais avec sudo devant nano (le fichier appartient à tevee, chmod 600).
    expect(ancienGuide).not.toMatch(/sudo nano \.env\.local/);
  });

  it("redémarre avec exactement la commande de la règle générale du guide", () => {
    const regle = regleRedemarrage();
    expect(codes(ancienGuide)).toContain(regle);
    expect(ancienGuide).toContain("comme après tout changement de `.env.local`, redémarrez");
  });

  it("dans l'ordre : ouvrir, mettre 30, enregistrer, exit, redémarrer ; plus de « rien d'autre à faire »", () => {
    const pos = [
      ancienGuide.indexOf("`nano .env.local`"),
      ancienGuide.indexOf("mettez 30"),
      ancienGuide.indexOf("enregistrez"),
      ancienGuide.indexOf("`exit`"),
      ancienGuide.indexOf(`\`${regleRedemarrage()}\``),
      ancienGuide.indexOf("La sauvegarde suivante lit la nouvelle valeur"),
    ];
    for (const p of pos) expect(p).toBeGreaterThanOrEqual(0);
    expect([...pos].sort((a, b) => a - b)).toEqual(pos);
    expect(guide).not.toMatch(/rien d'autre à faire/i);
  });

  it("garde le fond : 14 reste appliqué, 30 ou ligne supprimée", () => {
    expect(ancienGuide).toContain("si la ligne `BACKUP_KEEP_DAYS` de `.env.local` vaut encore 14, cette valeur reste appliquée, au lieu de 30");
    expect(ancienGuide).toContain("mettez 30 à la place (ou supprimez la ligne)");
  });
});

describe("T148 QA — « Mettre à jour » renvoie au paragraphe « ancien guide »", () => {
  it("le renvoi nomme l'étape 10, le paragraphe exact et BACKUP_KEEP_DAYS", () => {
    const titre = ANCIEN.replace(/^\*\*(.+)\*\* :$/, "$1");
    expect(miseAJour).toContain(`(étape 10, paragraphe « ${titre} »)`);
    const renvoi = lignes(miseAJour, "Puis refaites les vérifications").join("\n");
    expect(renvoi).toContain("`BACKUP_KEEP_DAYS`");
    expect(renvoi).toContain(`paragraphe « ${titre} »`);
  });

  it("l'étape 10 citée par le renvoi est bien celle qui contient le paragraphe", () => {
    expect(guide).toMatch(/^## 10\. Sauvegarde automatique$/m);
    expect(etape10).toContain(ANCIEN);
    expect(miseAJour).not.toContain(ANCIEN); // un renvoi, pas une copie
  });
});

describe("T148 QA — commandes du guide : mêmes noms de services partout", () => {
  const unites = new Set(
    [...guide.matchAll(/\/etc\/systemd\/system\/(tevee-[a-z-]+)\.(service|timer)\b/g)].flatMap((m) => [
      m[1]!,
      `${m[1]}.${m[2]}`,
    ]),
  );
  const SYSTEME = new Set(["nginx", "postgresql"]);

  it("les services de l'application sont déclarés dans le guide", () => {
    for (const u of ["tevee-app", "tevee-worker", "tevee-sauvegarde.service", "tevee-sauvegarde.timer"]) {
      expect(unites.has(u), u).toBe(true);
    }
  });

  it("chaque systemctl / journalctl -u du guide ne nomme que ces services (ou nginx, postgresql)", () => {
    const appels = [...guide.matchAll(/\b(systemctl|journalctl)\s+([^`\n#|)]*)/g)];
    expect(appels.length).toBeGreaterThan(20);
    for (const [tout, outil, reste] of appels) {
      const mots = reste!.trim().split(/\s+/).filter((m) => m !== "");
      const noms =
        outil === "journalctl"
          ? mots.flatMap((m, i) => (mots[i - 1] === "-u" ? [m] : []))
          : mots.slice(1).filter((m) => !m.startsWith("-"));
      for (const n of noms) expect(unites.has(n) || SYSTEME.has(n), `${tout} : « ${n} »`).toBe(true);
    }
  });

  it("le redémarrage du paragraphe « ancien guide » et la règle générale nomment l'application et le worker", () => {
    const regle = regleRedemarrage();
    expect(regle).toBe(`sudo systemctl restart ${["tevee-app", "tevee-worker"].join(" ")}`);
    for (const n of regle.split(" ").slice(3)) expect(unites.has(n), n).toBe(true);
  });
});

describe("T148 QA — « sur le disque du serveur »", () => {
  it("la limite des sauvegardes gardées sur ce serveur est précisée", () => {
    expect(serveurSeulement).toContain(
      "Gardées sur le disque du serveur, elles protègent seulement d'une erreur ou d'une mise à jour ratée, quand ce disque, lui, va bien.",
    );
    expect(serveurSeulement).not.toMatch(/\. Elles protègent seulement/);
    expect(serveurSeulement).not.toMatch(/quand le serveur, lui, va bien/);
  });
});

describe("T148 QA — docs/decisions.md", () => {
  it("T40 : « reste rouge » n'est plus au présent ; le passé et T41 sont dits", () => {
    expect(t40).not.toMatch(/\breste rouge\b/);
    expect(t40).not.toMatch(/\best rouge\b/);
    expect(t40).toMatch(/Jusqu'à T41, le test `adresse mal encodée` de `e2e\/qa-pages-erreur\.spec\.ts` est resté rouge ; depuis T41, il passe/);
    // Cohérent avec la section T41 qui dit qu'il passe.
    expect(t41).toMatch(/le test « adresse mal encodée » de `e2e\/qa-pages-erreur\.spec\.ts` passe/);
    expect(existsSync(path.join(ROOT, "e2e/qa-pages-erreur.spec.ts"))).toBe(true);
  });

  it("T105 : la ligne « Tests » cite les deux fichiers, qui existent, et décrit le vrai scénario", () => {
    const tests = ligne(t105, "- **Tests** :");
    const fichiers = codes(tests).filter((c) => c.endsWith(".test.ts"));
    expect(fichiers).toEqual(["src/server/db/backup/backup.t105.test.ts", "src/server/db/backup/backup.t105.qa.test.ts"]);
    for (const f of fichiers) expect(existsSync(path.join(ROOT, f)), f).toBe(true);
    expect(tests).toContain("une sauvegarde de 30 jours moins 1 h gardée, une de 30 jours et 1 h supprimée");
    expect(tests).not.toMatch(/29 jours gardée|31 jours supprimée/);
    // Le scénario décrit est bien celui du test du développeur.
    const t105Test = readFileSync(path.join(ROOT, fichiers[0]!), "utf8");
    expect(t105Test).toContain("une sauvegarde de 30 jours moins 1 h est gardée, une de 30 jours et 1 h est supprimée");
  });

  it("T105 : la ligne « Tests » décrit des cas qui existent dans le test QA", () => {
    const qa = readFileSync(path.join(ROOT, "src/server/db/backup/backup.t105.qa.test.ts"), "utf8");
    expect(qa).toContain("T105 QA — lecture de BACKUP_KEEP_DAYS");
    expect(qa).toContain("T105 QA — frontière des 30 jours");
    expect(qa).toContain("T105 QA — au moins 30 sauvegardes gardées");
    expect(qa).toContain("T105 QA — changements d'heure");
    expect(qa).toContain("T105 QA — textes de réglage");
    expect(qa).toMatch(/1 ms/);
  });

  it("T64 : la puce « Liens physiques » ne contredit plus « sur ce serveur seulement »", () => {
    const liens = ligne(t64, "- **Liens physiques** :");
    expect(liens).not.toMatch(/reste nécessaire/);
    expect(liens).not.toMatch(/à décider par Mehdi/);
    expect(liens).toContain("garder les sauvegardes sur ce serveur seulement (voir T105) : limite acceptée");
    expect(t105).toContain("**Pas de copie hors du serveur** (choix de Mehdi)");
  });

  // T150 : la section T108a dit maintenant que la campagne verrouille ses écrans
  // pour tous les comptes (`lockScreensOwnedBy`), comme le code.
  it("T108a (après T150) : la campagne verrouille ses écrans pour tous les comptes (`lockScreensOwnedBy`), `lockScreensInScope` reste limité aux gérants, comme le code", () => {
    // Le code : rien pour un compte sans limite de restaurant.
    const scope = readFileSync(path.join(ROOT, "src/server/auth/repositories/shared-scope.ts"), "utf8");
    expect(scope).toMatch(/export async function lockScreensInScope\([^)]*\)[^{]*\{\s*if \(!isRestricted\(scope\)\) return;/);
    const regle = ligne(t108a, "- **Une seule règle**");
    expect(regle).not.toMatch(/une campagne qui change ses écrans les verrouille aussi\)/);
    expect(t108a).not.toMatch(/`lockScreensInScope` ne fait rien/);
    const course = ligne(t108a, "- **Campagne modifiée au même moment**");
    expect(course).toMatch(/\*\*pour tous les comptes\*\*/);
    expect(course).toContain("`lockScreensOwnedBy`");
    // T150 : le code verrouille les nouveaux écrans d'une campagne pour tous les comptes.
    const campagnes = readFileSync(path.join(ROOT, "src/server/auth/repositories/campaigns.ts"), "utf8");
    expect(campagnes).toMatch(/\n  await lockScreensOwnedBy\(tx, scope, clientId, screenIds, screenNotFound\);\n\}/);
    expect(scope).toMatch(/async function lockScreens\([^)]*\)[\s\S]*?\.for\("share"\)/);
    // Le verrou du départ est bien un FOR UPDATE de la ligne de l'écran.
    const screens = readFileSync(path.join(ROOT, "src/server/auth/repositories/screens.ts"), "utf8");
    expect(screens).toContain('.for("update")');
  });

  it("T108a : le nettoyage de `prepare_screen` est cité comme dernier recours (T72, `sync_campaign` en cours)", () => {
    const recours = ligne(t108a, "- **Dernier recours, dans Xibo** :");
    expect(recours).toContain("`prepare_screen`");
    expect(recours).toContain("sauf l'événement « toujours » de l'écran");
    expect(recours).toContain("T72");
    expect(recours).toContain("`sync_campaign`");
    expect(recours).toMatch(/alerte pour l'équipe Tevee/);
  });
});

describe("T148 QA — espaces et caractères des phrases reprises", () => {
  const reprises: [string, string][] = [
    ["Délai d'attente", delai],
    ["prévenez Tevee", surveillanceHttp],
    ["ancien guide", ancienGuide],
    ["renvoi Mise à jour", lignes(miseAJour, "Puis refaites les vérifications").join("\n")],
    ["sur le disque du serveur", serveurSeulement],
    ["T40", ligne(t40, "  - **Pas gardée en T40**")],
    ["T64", ligne(t64, "- **Liens physiques** :")],
    ["T105", ligne(t105, "- **Tests** :")],
    ["T108a règle", ligne(t108a, "- **Une seule règle**")],
    ["T108a modifiée", ligne(t108a, "- **Campagne modifiée au même moment**")],
    // T150 : les deux sous-puces (compte limité, autres comptes) sont devenues une seule phrase.
    ["T108a course", ligne(t108a, "- **Campagne modifiée au même moment**")],
    ["T108a recours", ligne(t108a, "- **Dernier recours, dans Xibo** :")],
  ];

  it("convention des deux documents : espace ordinaire avant « : » et « ; », jamais insécable", () => {
    for (const doc of [guide, decisions]) {
      expect(doc).not.toMatch(/[\u00a0\u202f]/);
      expect(doc).toContain(" : ");
    }
  });

  it.each(reprises)("%s : aucun caractère invisible ni espace insécable", (_nom, texte) => {
    expect(texte).not.toMatch(/[\u00a0\u202f\u2009\u200a\u200b\u200c\u200d\u2060\u00ad\ufeff\t\r]/);
    expect(texte).not.toMatch(/\S {2,}\S/); // pas de double espace (hors retrait de début de ligne)
    expect(texte.trimStart().length).toBeGreaterThan(0);
    expect(texte).not.toMatch(/ $/);
  });

  it.each(reprises)("%s : espace ordinaire avant « : », « ; », « ? », « ! » et dans les guillemets", (_nom, texte) => {
    const t = horsCode(texte);
    expect(t).not.toMatch(/[^\s*][:;?!](?=\s|$)/);
    expect(t).not.toMatch(/«\S|\S»/);
    expect(t).not.toMatch(/\u2019/);
  });
});
