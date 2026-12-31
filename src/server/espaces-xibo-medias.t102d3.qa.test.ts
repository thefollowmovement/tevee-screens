// QA T102d3 : cas limites de l'espace insécable (\u00a0) avant « ; : ? ! » dans
// les textes de src/server/xibo et src/server/media, vus seulement par
// l'équipe Tevee.
// - Messages RÉELS produits par le client Xibo contre le Xibo simulé et ses
//   pannes pilotables (500 avec et sans détail, détail trop long, délai,
//   coupure, redirection, 401, 404 muet, réponse trop lourde, token trop lourd,
//   pagination ignorée, fichier refusé), au caractère près : le texte de
//   l'application a l'insécable, le texte cité de Xibo reste tel que Xibo l'a
//   écrit.
// - Requêtes envoyées au Xibo simulé : URL, paramètres et corps au caractère
//   près, sans aucune insécable (dates au changement d'heure comprises).
// - Outils média : « sortie trop longue » d'un vrai programme ; journal
//   « Médiathèque : envoi refusé » (disque plein, mesure injectée).
// - Démarrage : ligne complète « Configuration invalide… » avec une seule
//   sorte d'espace avant les signes.
// - Parcours worker : envoi d'un média alors que Xibo est en panne → texte
//   exact en base et dans l'alerte, commerçant A au message générique (fr, en),
//   commerçant B ne voit rien ; alerte déjà ouverte à l'ancien texte : ni
//   seconde alerte, ni e-mail.
// Adresses locales ou example.com seulement.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { translate } from "@/i18n";
import { readAlertEmailConfig } from "@/server/alerts/email-config";
import { JOB_FAILED_ALERT, jobTypeLabel } from "@/server/alerts/types";
import { createDataAccess, NotFoundError, type DataAccess } from "@/server/auth";
import type { CurrentSession } from "@/server/auth/session";
import { exitOnInvalidConfig } from "@/server/auth/startup";
import { alerts, jobs } from "@/server/db/schema";
import { importMedia, type MediaServiceDeps } from "@/server/media";
import { handleUploadRequest, SPACE_HEADER } from "@/server/media/http";
import { clientMessageForJob, listLibrary, localizeMediaMessage, mediaStateById, UPLOAD_FAILED_GENERIC } from "@/server/media/library";
import { MAGIC } from "@/server/media/test-samples";
import { NO_MEDIA_TOOLS, runToolDetailed } from "@/server/media/tools";
import { XIBO_EVENT_TYPE } from "@/server/xibo/client";
import { MAX_ERROR_BODY_BYTES, MAX_TOKEN_BODY_BYTES } from "@/server/xibo/http";
import { demarrerBanc, imageDeTest, type Banc } from "@/server/xibo/test-utils";
import { NBSP, NNBSP, spaceVariants } from "@/test-utils/espaces";
import { JOB_HANDLERS } from "@/worker/jobs/handlers";
import { createUploadMediaHandler } from "@/worker/jobs/media";
import { runNextJob, type JobHandlers } from "@/worker/jobs/runner";
import { createAlertNotifier } from "@/worker/notify";
import { closeSharedDatabase, createBench, type Bench } from "@/worker/test-utils";

/** Espace ordinaire ou fine insécable devant « ; : ? ! » : ce que T102d3 retire. */
const OTHER_SPACE_BEFORE_SIGN = /[ \u202f](?=[;:?!])/;
/** Aucune insécable (ni fine) nulle part : URL, paramètres, corps envoyés à Xibo. */
const ANY_NO_BREAK = /[\u00a0\u202f]/;

/** Le texte de l'application, sans le texte de Xibo cité entre « ». */
function ownText(message: string, quoted: string): string {
  expect(message).toContain(`« ${quoted} »`);
  return message.replace(`« ${quoted} »`, "« … »");
}

async function failure(promise: Promise<unknown>): Promise<Error> {
  const outcome = await promise.then(
    () => null,
    (error: unknown) => error,
  );
  expect(outcome).toBeInstanceOf(Error);
  return outcome as Error;
}

// ─── Client Xibo contre le Xibo simulé ────────────────────────────────────

describe("QA T102d3 — messages réels du client Xibo, pannes du Xibo simulé", () => {
  let banc: Banc;
  beforeAll(async () => {
    banc = await demarrerBanc();
  });
  afterEach(() => {
    banc.mock.clearFaults();
    banc.mock.reset();
  });
  afterAll(async () => {
    await banc.mock.stop();
  });

  const json = (value: unknown) => ({ body: JSON.stringify(value), contentType: "application/json" });

  it("500 avec détail de Xibo (lui-même avec « : » ordinaire) : notre texte à l'insécable, celui de Xibo recopié tel quel", async () => {
    const xibo = "Erreur SQL : table verrouillée ? oui !";
    banc.mock.control({ type: "http", path: "/api/display", status: 500, ...json({ error: { message: xibo, code: 500 } }) });
    const e = await failure(banc.client.listDisplays());
    expect(e.message).toBe(`Xibo est en erreur (code 500) pour GET /display, après 1 essai(s). Xibo indique${NBSP}: « ${xibo} ».`);
    expect(ownText(e.message, xibo)).not.toMatch(OTHER_SPACE_BEFORE_SIGN);
  });

  it("500 sur un POST (résultat incertain) : « ; » et « : » insécables ; page HTML sans détail : rien après", async () => {
    banc.mock.control({ type: "http", path: "/api/folders", method: "POST", status: 500 });
    const e = await failure(banc.client.createFolder({ text: "Dossier QA" }));
    expect(e.message).toBe(
      `Xibo est en erreur (code 500) pour POST /folders${NBSP}; l'opération a peut-être été faite, vérifier avant de recommencer. ` +
        `Xibo indique${NBSP}: « Internal Server Error (panne simulée) ».`,
    );
    banc.mock.clearFaults();
    banc.mock.control({ type: "http", path: "/api/folders", method: "POST", status: 502, body: "<html><body>Bad Gateway : nginx</body></html>" });
    const html = await failure(banc.client.createFolder({ text: "Dossier QA" }));
    expect(html.message).toBe(`Xibo est en erreur (code 502) pour POST /folders${NBSP}; l'opération a peut-être été faite, vérifier avant de recommencer.`);
  });

  it("500 au détail trop long : « Détail de Xibo trop long : non lu. » à l'insécable", async () => {
    banc.mock.control({ type: "http", path: "/api/display", status: 500, ...json({ error: { message: "x".repeat(MAX_ERROR_BODY_BYTES * 2) } }) });
    const e = await failure(banc.client.listDisplays());
    expect(e.message).toBe(`Xibo est en erreur (code 500) pour GET /display, après 1 essai(s). Détail de Xibo trop long${NBSP}: non lu.`);
  });

  it("délai dépassé : POST (incertain) avec « ; » insécable ; GET sans signe, inchangé", async () => {
    const lent = banc.nouveauClient({ timeoutMs: 150 });
    banc.mock.control({ type: "http", path: "/api/playlist", method: "POST", delayMs: 600 });
    const post = await failure(lent.createPlaylist({ name: "Lente" }));
    expect(post.message).toBe(`Xibo n'a pas répondu à temps pour POST /playlist${NBSP}; l'opération a peut-être été faite, vérifier avant de recommencer.`);
    banc.mock.control({ type: "http", path: "/api/display", method: "GET", delayMs: 600 });
    const get = await failure(lent.listDisplays());
    expect(get.message).toBe("Xibo n'a pas répondu à temps (GET /display, délai 150 ms, 1 essai(s)).");
  });

  it("connexion coupée pendant un POST : « ; » insécable", async () => {
    banc.mock.control({ type: "http", path: "/api/folders", method: "POST", network: true });
    const e = await failure(banc.client.createFolder({ text: "Coupé" }));
    expect(e.message).toBe(`La connexion avec Xibo a été coupée pendant POST /folders${NBSP}; l'opération a peut-être été faite, vérifier avant de recommencer.`);
  });

  it.each([301, 302, 307, 308])("redirection %i : « : » insécable", async (status) => {
    banc.mock.control({ type: "http", path: "/api/about", status, headers: { Location: "http://127.0.0.1:9/ailleurs" }, body: "" });
    const e = await failure(banc.client.getAbout());
    expect(e.message).toBe(
      `Xibo redirige vers une autre adresse (code ${status}) pour GET /about${NBSP}: corrigez XIBO_URL (http ou https, nom de domaine, chemin).`,
    );
  });

  it("token expiré : renouvelé sans aucun message ; 401 qui dure : texte sans signe, avec le détail de Xibo à l'insécable", async () => {
    banc.mock.control({ type: "expireTokens" });
    expect(Array.isArray(await banc.client.listDisplays())).toBe(true);
    banc.mock.control({ type: "http", path: "/api/display", status: 401, ...json({ error: { message: "Access denied" } }) });
    const e = await failure(banc.client.listDisplays());
    expect(e.message).toBe(`Xibo a refusé l'accès pour GET /display, même après renouvellement du token. Xibo indique${NBSP}: « Access denied ».`);
  });

  it("404 muet sur l'état d'un layout : « Réponse inattendue … : code 404 sans message » à l'insécable", async () => {
    banc.mock.control({ type: "http", path: "/api/layout/status/*", status: 404, body: "" });
    const e = await failure(banc.client.isLayoutPresent(4242));
    expect(e.message).toBe(
      `Réponse inattendue de Xibo pour GET /layout/status/{layoutId}${NBSP}: code 404 sans message d'erreur de Xibo, on ne conclut pas que le layout a disparu.`,
    );
  });

  it("liste attendue, objet reçu ; même page renvoyée deux fois (pagination ignorée)", async () => {
    banc.mock.control({ type: "http", path: "/api/display", ...json({ pas: "une liste" }) });
    expect((await failure(banc.client.listDisplays())).message).toBe(`Réponse inattendue de Xibo pour GET /display${NBSP}: une liste était attendue.`);
    banc.mock.clearFaults();
    const parDeux = banc.nouveauClient({ pageSize: 2 });
    banc.mock.control({ type: "http", path: "/api/display", ...json([{ displayId: 1 }, { displayId: 2 }]) });
    expect((await failure(parDeux.listDisplays())).message).toBe(
      `Xibo renvoie deux fois la même page pour GET /display${NBSP}: la pagination (start/length) ne semble pas prise en compte.`,
    );
  });

  it("capture trop lourde ; réponse de token trop lourde", async () => {
    banc.mock.control({ type: "http", path: "/api/display/screenshot/*", body: "x".repeat(200), contentType: "image/png" });
    expect((await failure(banc.client.getScreenshot(1, { maxBytes: 50 }))).message).toBe(
      `La réponse de Xibo dépasse 50 octets (GET /display/screenshot/{displayId})${NBSP}: lecture abandonnée.`,
    );
    banc.mock.clearFaults();
    banc.mock.control({ type: "http", path: "/api/authorize/access_token", ...json({ access_token: "t".repeat(MAX_TOKEN_BODY_BYTES * 2), expires_in: 3600 }) });
    expect((await failure(banc.nouveauClient().getAbout())).message).toBe(
      `Réponse trop lourde de Xibo lors de la demande de token (plus de ${MAX_TOKEN_BODY_BYTES} octets)${NBSP}: lecture abandonnée (vérifier XIBO_URL).`,
    );
  });

  it("fichier refusé par Xibo (réponse 200) : texte de Xibo recopié tel quel, nom du fichier cité", async () => {
    const xibo = "File too large : 12 Mo ; max 10 Mo";
    banc.mock.control({ type: "http", path: "/api/library", method: "POST", ...json({ files: [{ name: "promo.png", error: xibo }] }) });
    const e = await failure(banc.client.uploadMedia({ file: imageDeTest(), fileName: "promo : été.png" }));
    expect(e.message).toBe(`Xibo a refusé le fichier « promo : été.png »${NBSP}: « ${xibo} ».`);
  });

  it("refus avant tout envoi : aucun appel au Xibo simulé", async () => {
    const before = banc.mock.requests().length;
    expect((await failure(banc.client.changeLayout(1, { changeMode: "queue" }))).message).toBe(
      `Changement de contenu impossible${NBSP}: il faut un layoutId ou un campaignId.`,
    );
    expect((await failure(banc.client.setCampaignLayouts(1, { name: "Vide", layoutIds: [] }))).message).toBe(
      `Modification de campagne refusée${NBSP}: la liste des layouts serait vide.`,
    );
    expect((await failure(banc.client.createScheduleEvent({ eventTypeId: 1, campaignId: 1, displayGroupIds: [1], isPriority: 0, fromDt: "2026-03-29 02:30" }))).message).toBe(
      `Date « 2026-03-29 02:30 » au mauvais format${NBSP}: attendu AAAA-MM-JJ HH:MM:SS.`,
    );
    expect((await failure(banc.client.createScheduleEvent({ eventTypeId: 1, campaignId: 1, displayGroupIds: [1], isPriority: 0, fromDt: new Date("x") }))).message).toBe(
      `Date invalide${NBSP}: impossible de l'envoyer à Xibo.`,
    );
    expect(banc.mock.requests().length).toBe(before);
  });
});

// ─── Requêtes envoyées : strictement inchangées ──────────────────────────

describe("QA T102d3 — requêtes envoyées au Xibo simulé, au caractère près, sans insécable", () => {
  let banc: Banc;
  beforeAll(async () => {
    banc = await demarrerBanc();
  });
  afterAll(async () => {
    await banc.mock.stop();
  });

  interface Sent {
    method: string;
    url: string;
    body: string;
    headers: string;
  }
  function recorder() {
    const sent: Sent[] = [];
    const fetchSpy: typeof fetch = async (input, init = {}) => {
      const body = init.body;
      let text = "";
      if (typeof body === "string") text = body;
      else if (body instanceof URLSearchParams) text = body.toString();
      else if (body instanceof FormData) {
        text = [...body.entries()].map(([k, v]) => `${k}=${typeof v === "string" ? v : `<fichier ${v.name}>`}`).join("&");
      } else if (body != null) text = `<${Object.prototype.toString.call(body)}>`;
      sent.push({
        method: init.method ?? "GET",
        url: String(input).replace(banc.mock.url, "MOCK"),
        body: text,
        headers: JSON.stringify(Object.fromEntries(new Headers(init.headers).entries())),
      });
      return fetch(input, init);
    };
    return { sent, fetchSpy };
  }

  it("parcours de préparation d'un écran + événements au changement d'heure : URL et corps exacts, aucune insécable", async () => {
    const { sent, fetchSpy } = recorder();
    const c = banc.nouveauClient({ fetch: fetchSpy, pageSize: 2 });
    const dossier = await c.createFolder({ text: "Client : QA ?" });
    const groupe = await c.createDisplayGroup({ displayGroup: "Écran ; vitrine", folderId: dossier.id });
    await c.assignDisplaysToGroup(groupe.displayGroupId, [1]);
    const playlist = await c.createPlaylist({ name: "Playlist ! écran", folderId: dossier.id });
    const layout = await c.createFullscreenLayout({ id: playlist.playlistId, type: "playlist" });
    // Dernier dimanche de mars 2026 (29) et d'octobre 2026 (25), heure de Paris.
    await c.createScheduleEvent({
      eventTypeId: XIBO_EVENT_TYPE.layout,
      campaignId: layout.campaignId,
      displayGroupIds: [groupe.displayGroupId],
      isPriority: 10,
      fromDt: new Date("2026-03-29T00:30:00Z"),
      toDt: new Date("2026-03-29T01:30:00Z"),
    });
    await c.createScheduleEvent({
      eventTypeId: XIBO_EVENT_TYPE.layout,
      campaignId: layout.campaignId,
      displayGroupIds: [groupe.displayGroupId],
      isPriority: 1,
      fromDt: new Date("2026-10-24T23:30:00Z"),
      toDt: "2026-10-25 23:59:59",
    });
    await c.changeLayout(groupe.displayGroupId, { layoutId: layout.layoutId, changeMode: "replace" });
    await c.listDisplays();
    const writes = sent.filter((s) => !s.url.endsWith("/api/authorize/access_token"));
    for (const s of sent) {
      expect(s.url, s.url).not.toMatch(ANY_NO_BREAK);
      expect(decodeURIComponent(s.url), s.url).not.toMatch(ANY_NO_BREAK);
      expect(s.body, s.body).not.toMatch(ANY_NO_BREAK);
      expect(s.headers, s.headers).not.toMatch(ANY_NO_BREAK);
    }
    // Paramètres reçus par le Xibo simulé : noms seuls, sans insécable.
    for (const r of banc.mock.requests()) expect([r.path, ...r.queryParams, ...r.formParams].join("|")).not.toMatch(ANY_NO_BREAK);
    const schedules = writes.filter((s) => s.url === "MOCK/api/schedule" && s.method === "POST").map((s) => new URLSearchParams(s.body));
    expect(schedules.map((p) => [p.get("fromDt"), p.get("toDt")])).toEqual([
      ["2026-03-29 01:30:00", "2026-03-29 03:30:00"],
      ["2026-10-25 01:30:00", "2026-10-25 23:59:59"],
    ]);
    // Les textes du client (dont ses « : ; ? ! ») partent tels quels, espace ordinaire comprise.
    expect(new URLSearchParams(writes.find((s) => s.url === "MOCK/api/folders")!.body).get("text")).toBe("Client : QA ?");
    expect(writes.map((s) => `${s.method} ${s.url.replace(/\/\d+(?=\/|$|\?)/g, "/N")}`)).toEqual([
      "POST MOCK/api/folders",
      "POST MOCK/api/displaygroup",
      "POST MOCK/api/displaygroup/N/display/assign",
      "POST MOCK/api/playlist",
      ...writes.slice(4, writes.findIndex((s) => s.url === "MOCK/api/schedule")).map((s) => `${s.method} ${s.url.replace(/\/\d+(?=\/|$|\?)/g, "/N")}`),
      "POST MOCK/api/schedule",
      "POST MOCK/api/schedule",
      "POST MOCK/api/displaygroup/N/action/changeLayout",
      "GET MOCK/api/display?start=0&length=2",
      "GET MOCK/api/display?start=2&length=2",
    ]);
    expect(new URLSearchParams(writes.find((s) => s.url.endsWith("/action/changeLayout"))!.body).toString()).toBe(
      `layoutId=${layout.layoutId}&changeMode=replace`,
    );
  });
});

// ─── Outils média, journal de la médiathèque, démarrage ──────────────────

describe("QA T102d3 — outils média et démarrage", () => {
  it("vrai programme à la sortie trop longue : « <commande>\\u00a0: sortie trop longue. »", async () => {
    const e = await failure(runToolDetailed(process.execPath, ["-e", "process.stdout.write('x'.repeat(5000))"], { timeoutMs: 20_000, maxStdoutBytes: 100 }));
    expect(e.message).toBe(`${process.execPath}${NBSP}: sortie trop longue.`);
    // Le commerçant n'en voit rien.
    expect(clientMessageForJob({ type: "upload_media", error: e.message })).toBe(UPLOAD_FAILED_GENERIC);
  });

  describe("ligne « Configuration invalide… » complète", () => {
    let lines: string[];
    beforeEach(() => {
      lines = [];
      vi.spyOn(console, "warn").mockImplementation((m) => void lines.push(String(m)));
      vi.spyOn(console, "error").mockImplementation((m) => void lines.push(String(m)));
      vi.stubEnv("NODE_ENV", "development");
      for (const name of ["XIBO_CLIENT_SECRET", "FFMPEG_PATH", "FFPROBE_PATH", "STORAGE_LOW_FREE_MB", "STORAGE_RESERVE_MB"]) vi.stubEnv(name, "");
    });
    afterEach(() => {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    });
    const START = `Configuration invalide, le serveur ne démarre pas${NBSP}: `;

    it.each([
      ["secret de 15 caractères entouré d'espaces", { XIBO_CLIENT_SECRET: "   abcdefghijklmno   " }, "XIBO_CLIENT_SECRET"],
      ["secret bon, FFMPEG_PATH avec retour à la ligne", { XIBO_CLIENT_SECRET: "x".repeat(16), FFMPEG_PATH: "/usr/bin/ffmpeg\n--x" }, "FFMPEG_PATH contient"],
      ["FFPROBE_PATH fait d'une tabulation et d'espaces", { FFPROBE_PATH: " \t " }, "FFPROBE_PATH contient"],
      ["FFPROBE_PATH fait d'insécables seulement", { FFPROBE_PATH: `${NBSP}${NBSP}` }, "FFPROBE_PATH ne contient que des espaces"],
    ])("%s : une seule ligne, une seule sorte d'espace avant les signes", (_label, env, start) => {
      for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
      const exit = vi.fn();
      expect(exitOnInvalidConfig(exit)).toBe(false);
      expect(exit).toHaveBeenCalledExactlyOnceWith(1);
      expect(lines).toHaveLength(1);
      const [line] = lines as [string];
      expect(line.startsWith(`${START}${start}`), line).toBe(true);
      expect(line).toMatch(/\u00a0[:;?!]/);
      expect(line).not.toMatch(OTHER_SPACE_BEFORE_SIGN);
      // Le secret n'est jamais recopié.
      expect(line).not.toContain("abcdefghijklmno");
    });
  });
});

// ─── Parcours : médiathèque et worker, PGlite + Xibo simulé ──────────────

describe("QA T102d3 — médiathèque et tâche d'envoi contre le Xibo simulé", () => {
  let b: Bench;
  let data: DataAccess;
  let sent: { text: string }[];
  beforeEach(async () => {
    b = await createBench({ jobRetryBaseMs: 0 });
    data = createDataAccess(b.handle.db);
    sent = [];
  }, 60_000);
  afterEach(async () => {
    vi.restoreAllMocks();
    b?.mock.clearFaults();
    await b?.close();
  }, 60_000);
  afterAll(closeSharedDatabase);

  const notifier = () =>
    createAlertNotifier({
      config: readAlertEmailConfig({ ALERT_SMTP_URL: "smtp://127.0.0.1:2525", ALERT_EMAIL_TO: "equipe@example.com", ALERT_EMAIL_FROM: "tevee@example.com" }),
      mailer: { send: async (mail) => void sent.push(mail) },
    });
  const handlers = (): JobHandlers => ({ ...JOB_HANDLERS, upload_media: createUploadMediaHandler({ tools: async () => NO_MEDIA_TOOLS }) });
  const serviceDeps = (): MediaServiceDeps => ({ data, storageDir: b.deps.config.storageDir, tools: async () => NO_MEDIA_TOOLS });
  const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
  async function runAll(max = 30) {
    for (let i = 0; i < max; i++) if (!(await runNextJob(b.deps, handlers()))) return;
  }

  it("disque plein : « Médiathèque\\u00a0: envoi refusé… » au journal, 507 pour le commerçant", async () => {
    const lines: unknown[][] = [];
    vi.spyOn(console, "error").mockImplementation((...args) => void lines.push(args));
    const session = { ctx: b.ctx.a, client: { id: b.ids.A }, user: { locale: "fr" } } as unknown as CurrentSession;
    const request = new Request("http://localhost:3000/api/medias?nom=menu.png", {
      method: "POST",
      body: MAGIC.png() as BodyInit,
      headers: { host: "localhost:3000", origin: "http://localhost:3000", [SPACE_HEADER]: b.ids.A },
      duplex: "half",
    } as RequestInit);
    const response = await handleUploadRequest(request, session, { ...serviceDeps(), diskReserve: { bytes: 1024 * 1024, measure: async () => 0 } });
    expect(response.status).toBe(507);
    const body = (await response.json()) as { error: string };
    expect(body.error).not.toMatch(/Xibo|STORAGE_DIR|Médiathèque/);
    expect(lines).toEqual([[`Médiathèque${NBSP}: envoi refusé, plus assez de place sur le disque (STORAGE_DIR).`]]);
  });

  async function failedUpload() {
    const imported = await importMedia(b.ctx.a, { fileName: "Promo.png", buffer: MAGIC.png() }, serviceDeps());
    b.mock.control({ type: "http", path: "/api/library", method: "POST", status: 500, body: JSON.stringify({ error: { message: "Disk full : quota" } }), contentType: "application/json" });
    return imported;
  }
  const expectedError = `Xibo est en erreur (code 500) pour POST /library${NBSP}; l'opération a peut-être été faite, vérifier avant de recommencer. Xibo indique${NBSP}: « Disk full : quota ».`;

  it("Xibo en 500 à l'envoi : texte exact en base et dans l'alerte, A au message générique (fr, en, chaque écriture), B ne voit rien, un e-mail", async () => {
    const { media: m, job: j } = await failedUpload();
    await runAll();
    const failed = await job(j.id);
    expect(failed.status).toBe("failed");
    expect(failed.error).toBe(expectedError);
    const [alert, ...others] = await b.handle.db.select().from(alerts);
    expect(others).toEqual([]);
    expect(alert!.clientId).toBe(b.ids.A);
    // T193 : 500 sur un POST = résultat incertain → l'alerte de l'équipe le dit à la fin (pas le texte de la tâche).
    const uncertainSuffix = ` (résultat incertain${NBSP}: vérifier dans Xibo)`;
    expect(alert!.message).toBe(`[tâche ${j.id}] Tâche « ${jobTypeLabel("upload_media")} » en échec${NBSP}: ${expectedError}${uncertainSuffix}`);
    expect(await notifier().run(b.deps)).toEqual({ sent: 1 });
    expect(sent[0]!.text).toContain(`Xibo indique${NBSP}: « Disk full : quota »`);
    expect(sent[0]!.text).toContain(uncertainSuffix);
    for (const error of spaceVariants(expectedError.replace("« Disk full : quota »", "« Disk full quota »")).all) {
      await b.handle.db.update(jobs).set({ error }).where(eq(jobs.id, j.id));
      const { state } = await mediaStateById(b.ctx.a, m.id, { data });
      expect(state.kind).toBe("upload_failed");
      const s = state as { message: string; technical: string | null };
      expect(s.message).toBe(UPLOAD_FAILED_GENERIC);
      expect(localizeMediaMessage("en", s.message, "mediaError.uploadFailedGeneric")).toBe(translate("en", "mediaError.uploadFailedGeneric"));
      expect(localizeMediaMessage("en", error, "mediaError.uploadFailedGeneric")).toBe(translate("en", "mediaError.uploadFailedGeneric"));
      expect(clientMessageForJob({ type: "upload_media", error })).toBe(UPLOAD_FAILED_GENERIC);
      await expect(mediaStateById(b.ctx.b, m.id, { data })).rejects.toBeInstanceOf(NotFoundError);
      expect((await listLibrary(b.ctx.b, {}, { data, storageDir: b.deps.config.storageDir })).map((x) => x.id)).not.toContain(m.id);
    }
    expect(await data.alerts.jobAlertEmailed(b.ctx.b, j.id)).toBe(false);
    expect((await data.alerts.list(b.ctx.b)).filter((a) => a.targetId === j.id)).toEqual([]);
    for (const a of (await data.alerts.list(b.ctx.a)).filter((x) => x.targetId === j.id)) expect(a).not.toHaveProperty("message");
  }, 60_000);

  it.each([
    ["ordinaire", " "],
    ["fine insécable", NNBSP],
  ] as const)("alerte déjà ouverte et envoyée avec l'ancien texte (espace %s) : ni seconde alerte, ni e-mail", async (_label, space) => {
    const { job: j, media: m } = await failedUpload();
    const oldError = expectedError.replaceAll(`${NBSP};`, `${space};`).replace(`indique${NBSP}:`, `indique${space}:`);
    expect(oldError).not.toBe(expectedError);
    const notifiedAt = new Date(b.deps.now().getTime() - 60_000);
    const oldMessage = `[tâche ${j.id}] Tâche « ${jobTypeLabel("upload_media")} » en échec${space}: ${oldError}`;
    await b.handle.db.insert(alerts).values({
      clientId: b.ids.A,
      type: JOB_FAILED_ALERT,
      level: "warning",
      targetType: "job",
      targetId: j.id,
      details: { jobId: j.id, jobType: "upload_media", mediaId: m.id },
      message: oldMessage,
      notifiedAt,
      createdAt: notifiedAt,
    });
    await runAll();
    expect((await job(j.id)).error).toBe(expectedError);
    expect((await b.handle.db.select().from(alerts)).map((a) => [a.message, a.resolved, a.notifiedAt])).toEqual([[oldMessage, false, notifiedAt]]);
    expect(await notifier().run(b.deps)).toEqual({ sent: 0 });
    expect(sent).toEqual([]);
  }, 60_000);
});
