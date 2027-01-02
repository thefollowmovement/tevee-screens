// T12 : pages des alertes (« Mes écrans », /alertes, /admin) et du journal
// d'audit (/admin/journal), de bout en bout : page → garde → session
// better-auth → base PGlite. Seuls `next/headers` et `next/navigation` sont simulés.
import { eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { alerts, auditLog, media, screens, serviceState, sessions } from "@/server/db/schema";
import { formatParisDateTime } from "@/server/screens/format";

const state = vi.hoisted(() => ({
  headers: new Headers(),
  handle: undefined as unknown,
}));

class Redirected extends Error {
  constructor(readonly url: string) {
    super(`redirect ${url}`);
  }
}
class NotFound extends Error {
  constructor() {
    super("404");
  }
}

vi.mock("next/headers", () => ({
  headers: async () => state.headers,
  cookies: async () => ({ get: () => undefined, set: () => undefined, delete: () => undefined }),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Redirected(url);
  },
  notFound: () => {
    throw new NotFound();
  },
  usePathname: () => "/alertes",
}));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

const TRAP = "Xibo 500 sur POST /api/library (layout, display group, widget, daypart) <script>alert('x')</script>";
const EMAIL_ENV = {
  ALERT_SMTP_URL: "smtp://u:p4ssw0rd-factice@smtp.example.com:587",
  ALERT_EMAIL_TO: "equipe@example.com",
  ALERT_EMAIL_FROM: "tevee@example.com",
};
const savedEnv = { ...process.env };

let f: AuthFixture;
const ids = { terrasse: "", vitrine: "", fourB: "", mediaA: "", offlineA: "", jobA: "", missingA: "", offlineB: "", xibo: "", resolvedA: "" };

beforeAll(async () => {
  f = await createAuthFixture();
  state.handle = f.handle;
  const { db } = f.handle;
  const now = Date.now();
  const insertScreen = async (clientId: string, name: string, xiboDisplayId: number, online: boolean, lastSeenAt: Date) =>
    (await db.insert(screens).values({ clientId, name, xiboDisplayId, online, lastSeenAt, mediaStatus: "up_to_date" }).returning())[0]!.id;
  ids.vitrine = await insertScreen(f.ids.A, "Vitrine", 1, true, new Date(now - 30_000));
  ids.terrasse = await insertScreen(f.ids.A, "Terrasse", 2, false, new Date(now - 2 * 3_600_000));
  ids.fourB = await insertScreen(f.ids.B, "Four à pain", 3, false, new Date(now - 3 * 3_600_000));
  ids.mediaA = (
    await db.insert(media).values({ clientId: f.ids.A, name: "Promo café", type: "image", sizeBytes: 10, mimeType: "image/png" }).returning()
  )[0]!.id;
  const add = async (values: typeof alerts.$inferInsert) => (await db.insert(alerts).values(values).returning())[0]!.id;
  ids.offlineA = await add({
    clientId: f.ids.A,
    type: "screen_offline",
    message: "Terrasse (Xibo) ne répond plus",
    targetType: "screen",
    targetId: ids.terrasse,
    details: { screenId: ids.terrasse },
    notifiedAt: new Date(),
    createdAt: new Date("2026-10-25T00:30:00Z"),
  });
  ids.jobA = await add({
    clientId: f.ids.A,
    type: "job_failed",
    message: TRAP,
    targetType: "job",
    targetId: "job-a",
    details: { jobId: "job-a", jobType: "upload_media", mediaId: ids.mediaA },
    createdAt: new Date("2026-10-25T01:30:00Z"),
  });
  ids.missingA = await add({
    clientId: f.ids.A,
    type: "screen_missing",
    adminOnly: true,
    message: "Vitrine introuvable dans Xibo",
    targetType: "screen",
    targetId: ids.vitrine,
  });
  ids.offlineB = await add({
    clientId: f.ids.B,
    type: "screen_offline",
    message: "Four à pain ne répond plus",
    targetType: "screen",
    targetId: ids.fourB,
    details: { screenId: ids.fourB },
  });
  ids.xibo = await add({ clientId: null, type: "xibo_unreachable", adminOnly: true, message: "Xibo injoignable" });
  ids.resolvedA = await add({
    clientId: f.ids.A,
    type: "job_failed",
    message: "ancien échec",
    details: { jobType: "publish", screenId: ids.vitrine },
    resolved: true,
    resolvedAt: new Date(now - 24 * 3_600_000),
  });
});

afterAll(async () => {
  await f?.close();
});

beforeEach(async () => {
  state.headers = new Headers();
  await f.handle.db.delete(sessions);
  for (const k of Object.keys(EMAIL_ENV)) delete process.env[k];
});
afterEach(() => {
  for (const k of Object.keys(EMAIL_ENV)) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

async function as(who: "anonyme" | "admin" | "a" | "b") {
  state.headers = who === "anonyme" ? new Headers() : await f.login(who);
}
async function asAdminIn(clientId: string) {
  await as("admin");
  const { getAuthService } = await import("@/server/auth/next");
  const session = (await getAuthService().getSession(state.headers))!;
  await getAuthService().openClientSpace(session, clientId);
}

/** HTML brut rendu, « → url » pour une redirection, « 404 ». */
async function raw(run: () => unknown): Promise<string> {
  try {
    return renderToStaticMarkup((await run()) as ReactElement);
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    if (error instanceof NotFound) return "404";
    throw error;
  }
}
const decode = (html: string) => html.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
/** Texte visible (balises retirées, entités décodées). */
const text = (html: string) =>
  decode(html.replace(/<script>addEventListener\("submit"[\s\S]*?<\/script>/g, " ").replace(/<[^>]+>/g, " ")).replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/\s+/g, " ");

async function ecrans() {
  const { default: Page } = await import("./(client)/ecrans/page");
  return raw(() => Page());
}
async function alertesPage() {
  const { default: Page } = await import("./(client)/alertes/page");
  return raw(() => Page());
}
async function adminPage(params: Record<string, string> = {}) {
  const { default: Page } = await import("./admin/page");
  return raw(() => Page({ params: Promise.resolve({}), searchParams: Promise.resolve(params) } as never));
}
async function journal(params: Record<string, string> = {}) {
  const { default: Page } = await import("./admin/journal/page");
  return raw(() => Page({ params: Promise.resolve({}), searchParams: Promise.resolve(params) } as never));
}
async function marquer(alertId: string, type?: string) {
  const { marquerAlerteTraitee } = await import("./admin/actions");
  const form = new FormData();
  form.set("alertId", alertId);
  if (type) form.set("type", type);
  try {
    await marquerAlerteTraitee(form);
    return "ok";
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    if (error instanceof NotFound) return "404";
    throw error;
  }
}
const resolvedOf = async (id: string) => (await f.handle.db.select().from(alerts).where(eq(alerts.id, id)))[0]!.resolved;

describe("« Mes écrans » : résumé des alertes", () => {
  it("un seul conteneur role=region « Alertes », aucun role=alert, résumé des alertes ouvertes du commerce", async () => {
    await as("a");
    const html = await ecrans();
    expect(html.match(/role="region"[^>]*aria-label="Alertes"/g)).toHaveLength(1);
    expect(html).not.toContain('role="alert"');
    const t = text(html);
    expect(t).toContain("2 alertes en cours pour votre commerce.");
    expect(html).toContain('href="/alertes"');
    expect(t).not.toContain("Four à pain");
  });

  it("« L'équipe Tevee est prévenue. » absent si l'e-mail d'alerte n'est pas réglé", async () => {
    await as("a");
    const t = text(await ecrans());
    expect(t).toContain("L'écran « Terrasse » ne répond plus depuis 2 h");
    expect(t).not.toContain("prévenue");
  });

  it("présent si l'e-mail est réglé ET déjà parti pour cet écran, et seulement pour lui", async () => {
    // T73 : l'état des e-mails vient du worker (base), plus du réglage de l'application.
    await f.handle.db.insert(serviceState).values({ emailEnabled: true });
    await as("a");
    const t = text(await ecrans());
    expect(t).toContain("vérifiez qu'il est allumé et connecté. L'équipe Tevee est prévenue.");
    expect(t.match(/est prévenue/g)).toHaveLength(1);
    // Écran de B : alerte pas encore envoyée → pas de promesse.
    await as("b");
    expect(text(await ecrans())).not.toContain("prévenue");
  });

  it("T73 : e-mails en échec, puis éteints → plus dit, rien d'autre n'est montré ; de nouveau en marche → dit", async () => {
    const { db } = f.handle;
    await as("a");
    const page = async () => text(await ecrans()).replace(/Dernier contact : .*? Modifier/g, "");
    const good = await page();
    expect(good).toContain("L'équipe Tevee est prévenue.");
    for (const broken of [
      { emailEnabled: true, emailFailingSince: new Date(), emailLastError: "535 refus factice" },
      { emailEnabled: false, emailFailingSince: null, emailDisabledReason: "ALERT_SMTP_URL manquant(s)" },
      { emailEnabled: null },
    ]) {
      await db.update(serviceState).set(broken);
      expect(await page()).toBe(good.replace(" L'équipe Tevee est prévenue.", ""));
    }
    await db.update(serviceState).set({ emailEnabled: true, emailFailingSince: null });
    expect(await page()).toBe(good);
  });
});

describe("/alertes (commerçant)", () => {
  it("client A : ses alertes ouvertes et récentes, textes sans jargon, jamais celles de B ni les alertes réservées", async () => {
    await as("a");
    const html = await alertesPage();
    const t = text(html);
    expect(t).toContain("L'écran « Terrasse » ne répond plus depuis 2 h — vérifiez qu'il est allumé et connecté.");
    expect(t).toContain("L'envoi du média « Promo café » vers vos écrans n'a pas abouti.");
    expect(t).toContain("Résolues ces 7 derniers jours");
    expect(t).toContain("La publication sur l'écran « Vitrine » n'a pas abouti.");
    expect(t).not.toMatch(/xibo|layout|display group|widget|daypart|api\/|script|introuvable|Four à pain/i);
    expect(html.match(/data-testid="alerte-client"/g)).toHaveLength(3);
    expect(html.match(/role="region"/g)).toHaveLength(1);
    expect(html).not.toContain('role="alert"');
    // Dates en heure de Paris, autour du passage à l'heure d'hiver (25 octobre 2026) :
    // 00:30 UTC = 02:30 (heure d'été), 01:30 UTC = 02:30 (heure d'hiver).
    expect(t).toContain("Depuis le 25/10/2026 02:30");
    expect(html).toContain('dateTime="2026-10-25T00:30:00.000Z"');
    expect(html).toContain('dateTime="2026-10-25T01:30:00.000Z"');
  });

  it("client B : seulement ses alertes", async () => {
    await as("b");
    const t = text(await alertesPage());
    expect(t).toContain("L'écran « Four à pain » ne répond plus");
    expect(t).not.toMatch(/Terrasse|Promo café|Vitrine/);
  });

  it("admin dans l'espace de A : celles de A visibles du client, pas les alertes réservées", async () => {
    await asAdminIn(f.ids.A);
    const html = await alertesPage();
    expect(html.match(/data-testid="alerte-client"/g)).toHaveLength(3);
    expect(text(html)).not.toMatch(/introuvable|Four à pain/i);
  });

  it("non connecté : vers /connexion ; admin hors espace : vers /admin", async () => {
    await as("anonyme");
    expect(await alertesPage()).toBe("→ /connexion");
    await as("admin");
    expect(await alertesPage()).toBe("→ /admin");
  });
});

describe("/admin : alertes ouvertes", () => {
  it("nombre d'alertes ouvertes par client et liste complète avec le détail technique (échappé)", async () => {
    await as("admin");
    const html = await adminPage();
    const t = text(html);
    expect(t).toContain("Le Comptoir");
    expect(t).toContain("3 alertes ouvertes");
    expect(t).toContain("1 alerte ouverte");
    expect(html).toContain('data-testid="total-alertes">(5)');
    expect(html.match(/data-testid="alerte-admin"/g)).toHaveLength(5);
    // Détail technique échappé : jamais de balise <script> injectée (React ajoute son propre script de formulaire).
    expect(html).not.toContain("<script>alert");
    expect(html).toContain("&lt;script&gt;");
    expect(t).toContain("équipe Tevee seulement");
    expect(html.match(/role="region"[^>]*aria-label="Alertes ouvertes"/g)).toHaveLength(1);
  });

  it("filtre par type", async () => {
    await as("admin");
    const html = await adminPage({ type: "job_failed" });
    expect(html.match(/data-testid="alerte-admin"/g)).toHaveLength(1);
    expect(html).toContain('data-type="job_failed"');
    // Type inconnu : pas de filtre.
    expect((await adminPage({ type: "n'importe quoi" })).match(/data-testid="alerte-admin"/g)).toHaveLength(5);
  });

  it("« Marquer comme traitée » : refusé au client (404) et à l'admin dans un espace ; accepté pour l'admin global, tracé", async () => {
    await as("a");
    expect(await marquer(ids.offlineB)).toBe("404");
    await asAdminIn(f.ids.A);
    expect(await marquer(ids.offlineA)).toBe("→ /ecrans");
    expect(await resolvedOf(ids.offlineA)).toBe(false);
    expect(await resolvedOf(ids.offlineB)).toBe(false);

    await as("admin");
    expect(await marquer(ids.offlineB, "screen_offline")).toBe("→ /admin?alerte=traitee&type=screen_offline#alertes");
    expect(await resolvedOf(ids.offlineB)).toBe(true);
    const audit = await f.handle.db.select().from(auditLog).where(eq(auditLog.targetId, ids.offlineB));
    expect(audit).toMatchObject([{ action: "alert.handle", actorUserId: f.ids.admin, clientId: f.ids.B }]);
    expect(await marquer("inconnue", "<x>")).toBe("→ /admin?erreur=alerte-introuvable#alertes");
    // Rétablie pour les autres tests.
    await f.handle.db.update(alerts).set({ resolved: false, resolvedAt: null, handledByUserId: null }).where(eq(alerts.id, ids.offlineB));
  });
});

describe("/admin/journal", () => {
  beforeAll(async () => {
    await f.handle.db.delete(auditLog);
    const rows = Array.from({ length: 55 }, (_, i) => ({
      actorUserId: f.ids.userA,
      clientId: f.ids.A,
      action: "media.create",
      targetType: "media",
      targetId: `m${i}`,
      createdAt: new Date(Date.parse("2026-01-10T10:00:00Z") + i * 60_000),
    }));
    await f.handle.db.insert(auditLog).values(rows);
    await f.handle.db.insert(auditLog).values([
      {
        actorUserId: f.ids.admin,
        actingAsClientId: f.ids.B,
        clientId: f.ids.B,
        action: "<img src=x onerror=alert(1)>",
        targetType: "screen",
        targetId: "<b>gras</b>",
        details: { note: "<script>alert(2)</script>" },
        createdAt: new Date("2026-03-29T00:30:00Z"),
      },
      {
        actorUserId: f.ids.admin,
        clientId: f.ids.B,
        action: "space.open",
        targetType: "client",
        targetId: f.ids.B,
        createdAt: new Date("2026-03-29T01:30:00Z"),
      },
      {
        actorUserId: f.ids.admin,
        clientId: f.ids.B,
        action: "space.close",
        targetType: "client",
        targetId: f.ids.B,
        createdAt: new Date("2026-10-25T00:30:00Z"),
      },
      {
        actorUserId: f.ids.admin,
        clientId: f.ids.B,
        action: "space.close",
        targetType: "client",
        targetId: f.ids.B,
        createdAt: new Date("2026-10-25T01:30:00Z"),
      },
    ]);
  });

  it("réservé à l'admin global : 404 pour un client, renvoi pour un admin dans un espace", async () => {
    await as("a");
    expect(await journal()).toBe("404");
    await asAdminIn(f.ids.A);
    expect(await journal()).toBe("→ /ecrans");
    await as("anonyme");
    expect(await journal()).toBe("→ /connexion");
  });

  it("pagination côté serveur (50 par page), du plus récent au plus ancien", async () => {
    await as("admin");
    const p1 = await journal();
    const total = (await f.handle.db.select().from(auditLog)).length;
    expect(total).toBeGreaterThan(50);
    expect(total).toBeLessThanOrEqual(100);
    expect(p1.match(/data-testid="ligne-journal"/g)).toHaveLength(50);
    expect(text(p1)).toContain(`${total} lignes · page 1 sur 2`);
    expect(p1).toContain('href="/admin/journal?page=2"');
    expect(p1).not.toContain("Page précédente");
    const p2 = await journal({ page: "2" });
    expect(p2.match(/data-testid="ligne-journal"/g)).toHaveLength(total - 50);
    expect(text(p2)).toContain("media m0 ");
    expect(text(p2)).toContain("Page précédente");
    expect(await journal({ page: "abc" })).toContain("page 1 sur 2");
  });

  it("filtres par client et par action, auteur réel, rôle et « dans l'espace de »", async () => {
    await as("admin");
    const onlyB = await journal({ client: f.ids.B });
    expect(onlyB.match(/data-testid="ligne-journal"/g)).toHaveLength(
      (await f.handle.db.select().from(auditLog).where(eq(auditLog.clientId, f.ids.B))).length,
    );
    const t = text(onlyB);
    expect(t).toContain("Admin Tevee");
    expect(t).toContain("Équipe Tevee");
    expect(t).toContain("dans l'espace de Boulangerie Martin");
    expect(t).toContain("Ouverture de l'espace d'un client");
    const closes = await journal({ action: "space.close" });
    expect(closes.match(/data-testid="ligne-journal"/g)).toHaveLength(2);
    const media = await journal({ client: f.ids.A, action: "media.create" });
    expect(text(media)).toContain("55 lignes");
    expect(text(media)).toContain("Gérant A");
    expect(text(media)).toContain("Client");
    // Identifiant de client mal formé : aucune ligne, pas d'erreur.
    expect(text(await journal({ client: "x\u0001y" }))).toContain("Aucune ligne.");
  });

  it("le texte est échappé (action, cible, détails)", async () => {
    await as("admin");
    const html = await journal({ client: f.ids.B });
    expect(html).not.toContain("<img src=x");
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<b>gras</b>");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).toContain("&lt;b&gt;gras&lt;/b&gt;");
  });

  it("dates en heure de Paris autour des changements d'heure (29 mars et 25 octobre 2026)", async () => {
    await as("admin");
    const t = text(await journal({ client: f.ids.B }));
    // 29 mars : 00:30 UTC = 01:30 (hiver) ; 01:30 UTC = 03:30 (été, l'heure de 02:00 n'existe pas).
    expect(t).toContain("29/03/2026 01:30:00");
    expect(t).toContain("29/03/2026 03:30:00");
    // 25 octobre : 00:30 UTC et 01:30 UTC s'affichent tous deux 02:30 (l'heure est jouée deux fois) ;
    // l'instant exact reste dans l'attribut dateTime.
    expect(t.match(/25\/10\/2026 02:30:00/g)).toHaveLength(2);
    expect(formatParisDateTime(new Date("2026-10-25T02:30:00Z"))).toBe("25/10/2026 03:30");
    expect(formatParisDateTime(new Date("2026-03-28T23:59:00Z"))).toBe("29/03/2026 00:59");
  });
});
