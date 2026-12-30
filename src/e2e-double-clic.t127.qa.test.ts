// QA T127 : le parcours des doubles appuis (e2e/double-clic-voisins.spec.ts,
// T57) a ses propres données (scripts/e2e-double-clic.ts, « Café du Double
// Clic ») et ne touche plus les clients des autres parcours.
//
// 1. Lecture des textes : le parcours ne cite aucun compte, identifiant, nom de
//    client ou adresse d'un autre script de données ; chaque compte et chaque
//    écran qu'il ouvre (un par format d'écran de playwright.config.ts) existe
//    dans son script ; aucun autre parcours ne cite ces clients ; le script est
//    lancé une fois par `webServer`, après `npm run db:seed` et avant le serveur.
// 2. Remplissage réel : la commande `webServer` est rejouée dans son ordre (sans
//    `rm -rf` ni `next start`) sur une base PGlite jetable, puis l'état attendu
//    par le parcours est relu : compte, écran préparé avec liste publiée de
//    quatre éléments sans modification en attente, douze visuels prêts (plage
//    13 à l'ordinateur, 14 au téléphone), quatre campagnes en diffusion dont
//    « Dîner », la plus ancienne (en bas de la liste), seule dont la dernière
//    mise à jour a échoué, aucune tâche en attente. Aucun réseau.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { campaignMedia, campaignScreens, campaigns, clients, jobs, media, screenItems, screens, users } from "@/server/db/schema";
import { createDatabase, type DatabaseHandle } from "@/server/db/unsafe-system";

const racine = process.cwd();
const lire = (...parts: string[]) => readFileSync(path.join(racine, ...parts), "utf8");

const SPEC = "double-clic-voisins.spec.ts";
const SCRIPT = "e2e-double-clic.ts";
const texteSpec = lire("e2e", SPEC);
const texteScript = lire("scripts", SCRIPT);
const config = lire("playwright.config.ts");
const commande = config.match(/command:\s*`([^`]*)`/)?.[1] ?? "";
const projets = [...config.matchAll(/\{\s*name:\s*"([a-z]+)"/g)].map((m) => m[1]!);

/** Autres scripts de données (pas l'aide PNG). */
const autres = readdirSync(path.join(racine, "scripts"))
  .filter((nom) => /^e2e-.*\.ts$/.test(nom) && nom !== SCRIPT && nom !== "e2e-png.ts")
  .sort()
  .map((nom) => ({ nom, texte: lire("scripts", nom) }));

const EMAIL = /([a-z0-9.+-]+@[a-z0-9.-]+\.[a-z]+)/gi;
const ID_BASE = /["'`](0e2e[0-9a-f-]{32}|e2e-[a-z0-9-]+)["'`]/g;
const NOM_CLIENT = /insert\(clients\)\.values\(\{[^}]*name:\s*"([^"]+)"/g;
const tout = (texte: string, re: RegExp) => new Set([...texte.matchAll(re)].map((m) => m[1]!));

const CE_CLIENT = /double-clic\.example\.com|e2e-[a-z0-9-]*double-clic|Café du Double Clic/;
const sansCommentaires = (texte: string) => texte.replace(/^\s*(\/\/|\*|\/\*\*).*$/gm, "");

/** Médias attendus, forme longue `0e2e0000-0000-4000-8000-00000000<centaine><nn>` : 13 à l'ordinateur, 14 au téléphone. */
const CENTAINE: Record<string, string> = { ordinateur: "13", telephone: "14" };
const mediasAttendus = (projet: string) =>
  Array.from({ length: 12 }, (_, n) => `0e2e0000-0000-4000-8000-00000000${CENTAINE[projet]}${String(n).padStart(2, "0")}`);

/** Texte du parcours, avec `${info.project.name}` remplacé par chaque nom de projet. */
const specParProjet = (projet: string) => texteSpec.replaceAll("${info.project.name}", projet);

describe("T127 — textes : le parcours T57 n'utilise que « Café du Double Clic »", () => {
  it("garde-fous : deux formats d'écran, des scripts voisins, la commande webServer trouvée", () => {
    expect(projets).toEqual(["ordinateur", "telephone"]);
    expect(autres.map((s) => s.nom)).toEqual(expect.arrayContaining(["e2e-confirmations.ts", "e2e-qa-confirmations.ts", "e2e-voisins.ts"]));
    expect(commande).not.toBe("");
  });

  it("ne cite aucun nom de client, compte ou identifiant d'un autre script de données", () => {
    const cites: string[] = [];
    for (const projet of projets) {
      const spec = specParProjet(projet);
      for (const { nom, texte } of autres) {
        for (const email of tout(texte, EMAIL)) if (spec.includes(email)) cites.push(`${projet} : ${email} (${nom})`);
        for (const id of tout(texte, ID_BASE)) if (new RegExp(`${id}(?![a-z0-9-])`).test(spec)) cites.push(`${projet} : ${id} (${nom})`);
        for (const client of tout(texte, NOM_CLIENT)) if (spec.includes(client)) cites.push(`${projet} : « ${client} » (${nom})`);
      }
    }
    expect(cites).toEqual([]);
    // Anciennes données, écrites aussi en minuscules dans les adresses.
    for (const ancien of [/trois[- ]appuis/i, /double[- ]zinc/i]) expect(sansCommentaires(texteSpec)).not.toMatch(ancien);
  });

  it("chaque compte et chaque écran ouverts, pour chaque format, existent dans scripts/e2e-double-clic.ts", () => {
    const emailsScript = tout(texteScript, EMAIL);
    const idsScript = tout(texteScript, ID_BASE);
    for (const projet of projets) {
      const spec = specParProjet(projet);
      const emails = [...tout(sansCommentaires(spec), EMAIL)];
      expect(emails, projet).toEqual([`${projet}@double-clic.example.com`]);
      for (const email of emails) expect(emailsScript.has(email), email).toBe(true);
      const ecrans = [...spec.matchAll(/\/ecrans\/([a-z0-9-]+)/g)].map((m) => m[1]!);
      expect(ecrans.length, projet).toBeGreaterThan(0);
      for (const ecran of ecrans) expect(idsScript.has(ecran), ecran).toBe(true);
    }
    // La campagne visée par le parcours est celle du script.
    expect(texteSpec).toContain("« Dîner »");
    expect(texteScript).toMatch(/\{ id: c\.campaign, name: "Dîner" \}/);
    // Écran au nom propre à ce client (règle T14q) : « Comptoir » est pris par d'autres parcours.
    expect(texteScript).toContain('name: "Zinc du Clic",');
    expect(texteScript).not.toMatch(/Comptoir/);
    expect(texteSpec).not.toMatch(/Comptoir/);
  });

  it("aucun autre parcours ne cite ces clients (l'ordre des fichiers ne change rien)", () => {
    // Témoin : le motif reconnaît bien le parcours T57 lui-même.
    expect(CE_CLIENT.test(sansCommentaires(texteSpec))).toBe(true);
    const fichiers = readdirSync(path.join(racine, "e2e")).filter((nom) => nom.endsWith(".ts") && nom !== SPEC);
    // Commentaires exclus : un autre fichier peut renvoyer vers scripts/e2e-double-clic.ts.
    const cites = fichiers.filter((nom) => CE_CLIENT.test(sansCommentaires(lire("e2e", nom))));
    expect(cites).toEqual([]);
    // Et aucun autre script de données ne les crée ni ne les modifie.
    expect(autres.filter(({ texte }) => CE_CLIENT.test(sansCommentaires(texte))).map((s) => s.nom)).toEqual([]);
  });

  it("plages du script : identifiants `…-double-clic-…`, médias `…00000000<13|14><nn>`, Xibo 81600-81699, adresses `….example.com`", () => {
    const ids = [...tout(texteScript, ID_BASE)];
    expect(ids.length).toBeGreaterThan(10);
    expect(ids.filter((id) => !(/^0e2e0000-0000-4000-8000-00000000(13|14)\d\d$/.test(id) || id.includes("double-clic")))).toEqual([]);
    // Médias : exactement douze par format, forme longue, chacun suivi immédiatement d'un guillemet ; aucun autre `0e2e`.
    expect([...texteScript.matchAll(/0e2e[0-9a-f-]*/g)].map((m) => m[0])).toEqual([...mediasAttendus("ordinateur"), ...mediasAttendus("telephone")]);
    expect([...texteScript.matchAll(/"(0e2e[0-9a-f-]+)"/g)].map((m) => m[1])).toEqual([...mediasAttendus("ordinateur"), ...mediasAttendus("telephone")]);
    const xibo = [...texteScript.matchAll(/xibo[A-Za-z]*Id:\s*(\d+)/g)].map((m) => Number(m[1]));
    expect(xibo.length).toBe(2 * 5 + 2 * 12);
    expect(xibo.filter((n) => n < 81600 || n > 81699)).toEqual([]);
    expect(new Set(xibo).size).toBe(xibo.length);
    expect([...tout(texteScript, EMAIL)].filter((e) => !e.endsWith(".example.com"))).toEqual([]);
  });

  it("webServer : script lancé une seule fois, après `npm run db:seed`, avant `next start`, sans être enchaîné par `;` ou `||`", () => {
    const etapes = commande.split(" && ");
    const rang = (motif: string) => etapes.findIndex((e) => e.includes(motif));
    expect(etapes.filter((e) => e.includes(`scripts/${SCRIPT}`))).toEqual([`npx tsx --conditions=react-server scripts/${SCRIPT}`]);
    expect(rang("npm run db:seed")).toBeGreaterThanOrEqual(0);
    expect(rang(`scripts/${SCRIPT}`)).toBeGreaterThan(rang("npm run db:seed"));
    expect(rang("next start")).toBe(etapes.length - 1);
    expect(commande).not.toMatch(/;|\|\|/);
  });
});

describe("T127 — remplissage réel, dans l'ordre de la commande webServer", () => {
  let dossier = "";
  let handle: DatabaseHandle | undefined;
  const sorties: string[] = [];

  beforeAll(() => {
    dossier = mkdtempSync(path.join(tmpdir(), "t127-qa-"));
    const etapes = commande.split(" && ").filter((e) => !e.startsWith("rm ") && !e.includes("next start"));
    const env: NodeJS.ProcessEnv = { ...process.env, DATABASE_URL: `pglite:${path.join(dossier, "base")}`, STORAGE_DIR: path.join(dossier, "fichiers") };
    // Comme sous Playwright : ni environnement de test, ni instantané PGlite des tests.
    for (const nom of Object.keys(env)) if (nom === "NODE_ENV" || nom.startsWith("VITEST") || nom.startsWith("TEVEE_TESTS")) delete env[nom];
    for (const etape of etapes) {
      const r = spawnSync("bash", ["-c", etape], { cwd: racine, env, encoding: "utf8", timeout: 120_000 });
      sorties.push(`${etape} -> ${r.status}${r.status === 0 ? "" : `\n${r.stdout}\n${r.stderr}`}`);
      if (r.status !== 0) break;
    }
  }, 600_000);

  afterAll(async () => {
    await handle?.close();
    if (dossier) rmSync(dossier, { recursive: true, force: true });
  });

  it("toutes les étapes réussissent, celle de T127 comprise", () => {
    expect(sorties.filter((s) => !s.endsWith("-> 0"))).toEqual([]);
    expect(sorties.some((s) => s.includes(`scripts/${SCRIPT}`))).toBe(true);
  });

  it("pour chaque format : compte, écran préparé (liste publiée de 4 éléments, rien en attente), 12 visuels prêts, quatre campagnes dont « Dîner », en bas, seule à réessayer", async () => {
    handle = createDatabase(`pglite:${path.join(dossier, "base")}`);
    const { db } = handle;
    const memesNoms = await db.select({ id: clients.id }).from(clients).where(eq(clients.name, "Café du Double Clic")).orderBy(asc(clients.id));
    expect(memesNoms.map((c) => c.id)).toEqual(["e2e-client-double-clic-ordinateur", "e2e-client-double-clic-telephone"]);

    for (const projet of projets) {
      const clientId = `e2e-client-double-clic-${projet}`;
      const [user] = await db.select().from(users).where(eq(users.email, `${projet}@double-clic.example.com`));
      expect(user, projet).toMatchObject({ role: "client", clientId });

      const [screen] = await db.select().from(screens).where(eq(screens.id, `e2e-screen-double-clic-${projet}`));
      expect(screen, projet).toMatchObject({ clientId, name: "Zinc du Clic", online: true, mediaStatus: "up_to_date" });
      expect(screen!.xiboLayoutId).not.toBeNull();
      const items = await db.select().from(screenItems).where(eq(screenItems.screenId, screen!.id)).orderBy(asc(screenItems.position));
      expect(items.length, projet).toBe(4);
      // Rien en attente : la liste en base est exactement la liste publiée.
      expect(screen!.publishedItems!.map((p) => [p.itemId, p.mediaId, p.durationSeconds])).toEqual(items.map((i) => [i.id, i.mediaId, i.durationSeconds]));

      const visuels = await db.select().from(media).where(eq(media.clientId, clientId)).orderBy(desc(media.createdAt));
      // Douze visuels, exactement ceux de la plage du format (le nombre est compris dans la liste attendue).
      expect(visuels.map((m) => m.id).sort(), `${projet} : 12 visuels`).toEqual(mediasAttendus(projet));
      expect(visuels.filter((m) => m.xiboMediaId === null || m.deletingAt !== null || m.type !== "image")).toEqual([]);
      // Noms tous différents (le parcours suit les designs par leur nom).
      expect(new Set(visuels.map((m) => m.name)).size).toBe(12);

      // Dans l'ordre de la page « Campagnes » (plus récente d'abord) : « Dîner » en bas, sous trois campagnes en
      // diffusion au même texte, sur le même écran (après « Dupliquer », la copie s'ajoute en haut).
      const liste = await db.select().from(campaigns).where(eq(campaigns.clientId, clientId)).orderBy(desc(campaigns.createdAt), asc(campaigns.id));
      expect(liste.map((c) => [c.name, c.status]), projet).toEqual([
        ["Apéro", "active"],
        ["Brunch", "active"],
        ["Goûter", "active"],
        ["Dîner", "active"],
      ]);
      expect(new Set(liste.map((c) => c.createdAt.getTime())).size, "dates de création distinctes").toBe(4);
      expect(new Set(liste.map((c) => JSON.stringify([c.frequency, c.allDay, c.startDate, c.endDate, c.mode, c.startTime, c.endTime]))).size).toBe(1);
      // Chaque campagne, « Dîner » comprise, sur ce seul écran.
      for (const autre of liste) {
        expect(await db.select({ s: campaignScreens.screenId }).from(campaignScreens).where(eq(campaignScreens.campaignId, autre.id)), `${projet} : écran de « ${autre.name} »`).toEqual([{ s: screen!.id }]);
      }
      const campagne = liste[3]!;
      expect((await db.select().from(campaignMedia).where(eq(campaignMedia.campaignId, campagne.id))).length).toBe(1);
      const [derniere] = await db
        .select()
        .from(jobs)
        .where(and(eq(jobs.clientId, clientId), eq(jobs.type, "sync_campaign")))
        .orderBy(desc(jobs.createdAt), desc(jobs.id));
      // Une seule mise à jour, celle de « Dîner », en échec : les autres campagnes n'ont pas de « Réessayer ».
      expect(derniere, projet).toMatchObject({ status: "failed", payload: { campaignId: campagne.id } });
      expect((await db.select({ id: jobs.id }).from(jobs).where(and(eq(jobs.clientId, clientId), eq(jobs.type, "sync_campaign")))).length).toBe(1);

      // Aucune tâche en attente : sans worker, rien ne change ces données avant le parcours.
      const enAttente = await db
        .select({ id: jobs.id })
        .from(jobs)
        .where(and(eq(jobs.clientId, clientId), inArray(jobs.status, ["pending", "running", "waiting"])));
      expect(enAttente).toEqual([]);
    }
  });
});
