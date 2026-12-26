// T04 — parcours QA contre `next start` (base PGlite de démonstration).
// Codes HTTP par rôle, bandeau sur toutes les pages client (dont téléphone
// 390 px), appels directs aux actions serveur par un client, CSRF, police
// auto-hébergée, deux onglets admin, ancien cookie après déconnexion.
import { expect, test, type APIRequestContext, type Browser, type BrowserContext, type Page } from "@playwright/test";

const DEMO_PASSWORD = "demo-tevee-2026";
const ADMIN = "admin@example.com";
const CLIENT_A = "gerant@lecomptoir.example.com";
const CLIENT_PAGES = [
  ["/ecrans", "Mes écrans"],
  ["/diffusion-express", "Diffusion express"],
  ["/campagnes", "Campagnes"],
  ["/planning", "Planning"],
  ["/mediatheque", "Médiathèque"],
] as const;

// Une IP par projet et par test : la limitation des tentatives (e-mail + IP)
// d'un test ne bloque pas les autres.
let ipCounter = 0;
function freshIp(projectName: string): string {
  ipCounter += 1;
  return `198.51.100.${(projectName === "telephone" ? 128 : 0) + ipCounter}`;
}

async function newSession(browser: Browser, ip: string, email?: string): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ extraHTTPHeaders: { "x-forwarded-for": ip } });
  const page = await context.newPage();
  if (email) {
    await page.goto("/connexion");
    await login(page, email);
    await expect(page).not.toHaveURL(/\/connexion$/);
  }
  return { context, page };
}

async function login(page: Page, email: string, password = DEMO_PASSWORD) {
  await page.getByLabel("E-mail").fill(email);
  await page.getByLabel("Mot de passe").fill(password);
  await page.getByRole("button", { name: "Se connecter" }).click();
}

async function statusOf(request: APIRequestContext, path: string): Promise<string> {
  const response = await request.get(path, { maxRedirects: 0 });
  const location = response.headers()["location"];
  return location ? `${response.status()} ${new URL(location, "http://x").pathname}` : `${response.status()}`;
}

async function matrix(request: APIRequestContext) {
  const out: Record<string, string> = {};
  for (const path of ["/", "/connexion", "/admin", ...CLIENT_PAGES.map(([p]) => p)]) {
    out[path] = await statusOf(request, path);
  }
  return out;
}

test.describe("codes HTTP par rôle (vraies réponses serveur)", () => {
  test("sans session", async ({ playwright, baseURL }) => {
    const request = await playwright.request.newContext({ baseURL });
    expect(await matrix(request)).toEqual({
      "/": "307 /connexion",
      "/connexion": "200",
      "/admin": "307 /connexion",
      "/ecrans": "307 /connexion",
      "/diffusion-express": "307 /connexion",
      "/campagnes": "307 /connexion",
      "/planning": "307 /connexion",
      "/mediatheque": "307 /connexion",
    });
    // Un cookie inventé passe le proxy mais est refusé par la page.
    const forged = await playwright.request.newContext({
      baseURL,
      extraHTTPHeaders: { cookie: "tevee.session_token=invente.signature" },
    });
    expect(await statusOf(forged, "/ecrans")).toBe("307 /connexion");
    expect(await statusOf(forged, "/admin")).toBe("307 /connexion");
    await request.dispose();
    await forged.dispose();
  });

  test("client : pages client en 200, /admin en vraie 404", async ({ browser }, info) => {
    const { context } = await newSession(browser, freshIp(info.project.name), CLIENT_A);
    expect(await matrix(context.request)).toEqual({
      "/": "307 /ecrans",
      "/connexion": "307 /ecrans",
      "/admin": "404",
      "/ecrans": "200",
      "/diffusion-express": "200",
      "/campagnes": "200",
      "/planning": "200",
      "/mediatheque": "200",
    });
    expect(await statusOf(context.request, "/admin/nimporte-quoi")).toBe("404");
    await context.close();
  });

  test("admin sans espace, puis admin dans un espace", async ({ browser }, info) => {
    const { context, page } = await newSession(browser, freshIp(info.project.name), ADMIN);
    expect(await matrix(context.request)).toEqual({
      "/": "307 /admin",
      "/connexion": "307 /admin",
      "/admin": "200",
      "/ecrans": "307 /admin",
      "/diffusion-express": "307 /admin",
      "/campagnes": "307 /admin",
      "/planning": "307 /admin",
      "/mediatheque": "307 /admin",
    });
    await page.goto("/admin");
    await page.getByRole("button", { name: /Ouvrir son espace.*Le Comptoir/ }).click();
    await expect(page).toHaveURL(/\/ecrans$/);
    expect(await matrix(context.request)).toEqual({
      "/": "307 /ecrans",
      "/connexion": "307 /ecrans",
      "/admin": "307 /ecrans",
      "/ecrans": "200",
      "/diffusion-express": "200",
      "/campagnes": "200",
      "/planning": "200",
      "/mediatheque": "200",
    });
    await page.getByTestId("bandeau-espace").getByRole("button", { name: "Quitter" }).click();
    await expect(page).toHaveURL(/\/admin$/);
    await context.close();
  });
});

test.describe("bandeau « Vous êtes dans l'espace de … »", () => {
  test("présent sur TOUTES les pages client quand l'admin est dans un espace, absent pour le client", async ({ browser }, info) => {
    const admin = await newSession(browser, freshIp(info.project.name), ADMIN);
    await admin.page.getByRole("button", { name: /Ouvrir son espace.*Boulangerie Martin/ }).click();
    await expect(admin.page).toHaveURL(/\/ecrans$/);
    for (const [path, title] of CLIENT_PAGES) {
      await admin.page.goto(path);
      await expect(admin.page.getByRole("heading", { level: 1, name: title })).toBeVisible();
      await expect(admin.page.getByTestId("bandeau-espace")).toContainText("Vous êtes dans l'espace de Boulangerie Martin");
    }
    await admin.page.getByTestId("bandeau-espace").getByRole("button", { name: "Quitter" }).click();
    await expect(admin.page).toHaveURL(/\/admin$/);
    await expect(admin.page.getByTestId("bandeau-espace")).toHaveCount(0);
    await admin.context.close();

    const client = await newSession(browser, freshIp(info.project.name), CLIENT_A);
    for (const [path] of CLIENT_PAGES) {
      await client.page.goto(path);
      await expect(client.page.getByTestId("bandeau-espace")).toHaveCount(0);
    }
    await client.context.close();
  });

  test.describe("téléphone 390 px", () => {
    test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

    test("lisible, entier, collé en haut même après défilement, bouton Quitter ≥ 44 px, pas de défilement horizontal", async ({ browser }, info) => {
      const ctx = await browser.newContext({
        viewport: { width: 390, height: 844 },
        isMobile: true,
        hasTouch: true,
        extraHTTPHeaders: { "x-forwarded-for": freshIp(info.project.name) },
      });
      const page = await ctx.newPage();
      await page.goto("/connexion");
      await login(page, ADMIN);
      await page.getByRole("button", { name: /Ouvrir son espace.*Boulangerie Martin/ }).click();
      await expect(page).toHaveURL(/\/ecrans$/);
      for (const [path] of CLIENT_PAGES) {
        await page.goto(path);
        const bandeau = page.getByTestId("bandeau-espace");
        await expect(bandeau).toBeVisible();
        const box = (await bandeau.boundingBox())!;
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(390.5);
        expect(box.y).toBeLessThanOrEqual(1);
        // Texte entier (pas tronqué) et taille lisible.
        const text = bandeau.getByText("Vous êtes dans l'espace de");
        await expect(text).toBeVisible();
        const overflow = await text.evaluate((el) => el.scrollWidth > el.clientWidth + 1);
        expect(overflow).toBe(false);
        const fontSize = await text.evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
        expect(fontSize).toBeGreaterThanOrEqual(14);
        const quitter = bandeau.getByRole("button", { name: "Quitter" });
        const q = (await quitter.boundingBox())!;
        expect(q.height).toBeGreaterThanOrEqual(44);
        expect(q.x + q.width).toBeLessThanOrEqual(390.5);
        // Pas de défilement horizontal de la page.
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
        // Toujours en haut après défilement.
        await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
        await expect(bandeau).toBeInViewport();
        expect((await bandeau.boundingBox())!.y).toBeLessThanOrEqual(1);
      }
      await ctx.close();
    });
  });
});

test.describe("escalade : un client qui appelle directement les actions serveur", () => {
  // Les identifiants d'action sont dans le HTML rendu par le serveur
  // (champ caché « $ACTION_ID_… » des formulaires). Depuis T16c1, le nom du
  // client lu par les lecteurs d'écran est un seul texte (« : Le Comptoir »,
  // `srName`), sans le séparateur `<!-- -->` que React met entre deux textes.
  async function ouvrirActionField(request: APIRequestContext, clientName: string) {
    const html = await (await request.get("/admin")).text();
    const name = clientName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(
      `name="(\\$ACTION_ID_[0-9a-f]+)"/><input type="hidden" name="clientId" value="([^"]+)"/><button[^>]*>Ouvrir son espace<span class="sr-only"> : ${name}</span>`,
    );
    const m = html.match(re);
    expect(m, "formulaire « Ouvrir son espace » introuvable").toBeTruthy();
    return { field: m![1]!, clientId: m![2]! };
  }
  async function quitterActionField(request: APIRequestContext) {
    const html = await (await request.get("/ecrans")).text();
    const bandeau = html.slice(html.indexOf('data-testid="bandeau-espace"'));
    const m = bandeau.match(/name="(\$ACTION_ID_[0-9a-f]+)"/);
    expect(m, "formulaire « Quitter » introuvable").toBeTruthy();
    return m![1]!;
  }

  test("« ouvrir l'espace » et « quitter » appelés par un client : aucun effet", async ({ browser, baseURL }, info) => {
    // L'admin révèle les identifiants d'action présents dans ses formulaires.
    const admin = await newSession(browser, freshIp(info.project.name), ADMIN);
    const ouvrir = await ouvrirActionField(admin.context.request, "Boulangerie Martin");
    await admin.page.getByRole("button", { name: /Ouvrir son espace.*Le Comptoir/ }).click();
    await expect(admin.page).toHaveURL(/\/ecrans$/);
    const quitter = await quitterActionField(admin.context.request);
    await admin.context.close();

    const client = await newSession(browser, freshIp(info.project.name), CLIENT_A);
    // Formulaire HTML (sans JavaScript) et appel « fetch » avec l'en-tête Next-Action.
    const open = await client.context.request.post("/admin", {
      multipart: { [ouvrir.field]: "", clientId: ouvrir.clientId },
      headers: { origin: baseURL! },
      maxRedirects: 0,
    });
    expect(open.status()).toBe(404);
    const openFetch = await client.context.request.post("/admin", {
      data: JSON.stringify([{ clientId: ouvrir.clientId }]),
      headers: {
        origin: baseURL!,
        "next-action": ouvrir.field.replace("$ACTION_ID_", ""),
        "content-type": "text/plain;charset=UTF-8",
      },
      maxRedirects: 0,
    });
    expect(openFetch.status()).toBe(404);
    const leave = await client.context.request.post("/ecrans", {
      multipart: { [quitter]: "" },
      headers: { origin: baseURL! },
      maxRedirects: 0,
    });
    expect(leave.status()).toBeLessThan(500);
    // Le client est toujours lui-même : pas de bandeau, toujours chez lui, /admin en 404.
    await client.page.goto("/ecrans");
    await expect(client.page.getByTestId("bandeau-espace")).toHaveCount(0);
    await expect(client.page.getByText("Le Comptoir").first()).toBeVisible();
    await expect(client.page.getByText("Boulangerie Martin")).toHaveCount(0);
    expect(await statusOf(client.context.request, "/admin")).toBe("404");
    await client.context.close();
  });

  test("CSRF : « ouvrir l'espace » posté avec une origine étrangère ou « null » est rejeté", async ({ browser }, info) => {
    const admin = await newSession(browser, freshIp(info.project.name), ADMIN);
    const ouvrir = await ouvrirActionField(admin.context.request, "Le Comptoir");
    for (const origin of ["http://evil.example.com", "null"]) {
      const response = await admin.context.request.post("/admin", {
        multipart: { [ouvrir.field]: "", clientId: ouvrir.clientId },
        headers: { origin },
        maxRedirects: 0,
      });
      expect(response.status()).toBeGreaterThanOrEqual(400);
      // Toujours dans l'espace admin, aucun espace ouvert.
      expect(await statusOf(admin.context.request, "/admin")).toBe("200");
      expect(await statusOf(admin.context.request, "/ecrans")).toBe("307 /admin");
    }
    await admin.context.close();
  });
});

test.describe("session", () => {
  test("déconnexion puis réutilisation de l'ancien cookie : refusée", async ({ browser, playwright, baseURL }, info) => {
    const { context, page } = await newSession(browser, freshIp(info.project.name), CLIENT_A);
    const cookies = await context.cookies();
    const session = cookies.find((c) => c.name.endsWith("session_token"))!;
    expect(session.httpOnly).toBe(true);
    await page.getByRole("button", { name: "Se déconnecter" }).first().click();
    await expect(page).toHaveURL(/\/connexion$/);
    const replay = await playwright.request.newContext({
      baseURL,
      extraHTTPHeaders: { cookie: `${session.name}=${session.value}` },
    });
    expect(await statusOf(replay, "/ecrans")).toBe("307 /connexion");
    await replay.dispose();
    await context.close();
  });

  test("deux onglets admin : le dernier espace ouvert s'applique aux deux, le bandeau dit toujours la vérité", async ({ browser }, info) => {
    const { context, page: onglet1 } = await newSession(browser, freshIp(info.project.name), ADMIN);
    const onglet2 = await context.newPage();
    await onglet2.goto("/admin");
    await onglet1.getByRole("button", { name: /Ouvrir son espace.*Le Comptoir/ }).click();
    await expect(onglet1.getByTestId("bandeau-espace")).toContainText("Le Comptoir");
    // Onglet 2 (page /admin encore affichée) ouvre un autre client.
    await onglet2.getByRole("button", { name: /Ouvrir son espace.*Boulangerie Martin/ }).click();
    await expect(onglet2.getByTestId("bandeau-espace")).toContainText("Boulangerie Martin");
    // Onglet 1 navigue : il est maintenant dans l'espace de Boulangerie Martin, bandeau à jour.
    await onglet1.getByRole("link", { name: "Planning", exact: true }).click();
    await expect(onglet1).toHaveURL(/\/planning$/);
    // Après navigation dans le menu, le bandeau doit dire dans quel espace
    // la page a réellement été calculée (Boulangerie Martin).
    await expect.soft(onglet1.getByTestId("bandeau-espace")).toContainText("Boulangerie Martin");
    // Après un rechargement complet, il est juste.
    await onglet1.reload();
    await expect(onglet1.getByTestId("bandeau-espace")).toContainText("Boulangerie Martin");
    await context.close();
  });

  test("limitation : 6e tentative bloquée depuis la même IP, message clair", async ({ browser }, info) => {
    const { context, page } = await newSession(browser, freshIp(info.project.name));
    await page.goto("/connexion");
    for (let i = 0; i < 5; i++) {
      // Tour 3 : attendre la fin de chaque envoi. Sinon le champ est rempli
      // pendant l'envoi précédent, React vide le formulaire à la fin de
      // celui-ci et le clic suivant part avec un mot de passe vide — qui n'est
      // plus compté par le limiteur (décision T04 tour 3).
      await Promise.all([
        page.waitForResponse((r) => r.request().method() === "POST" && new URL(r.url()).pathname === "/connexion"),
        login(page, "contact@boulangerie-martin.example.com", `mauvais-${i}-mot-de-passe`),
      ]);
      await expect(page.getByText("E-mail ou mot de passe incorrect.")).toBeVisible();
      await expect(page.getByLabel("Mot de passe")).toHaveValue("");
      await expect(page.getByRole("button", { name: "Se connecter" })).toBeEnabled();
    }
    await login(page, "contact@boulangerie-martin.example.com");
    await expect(page.getByText(/Trop de tentatives/)).toBeVisible();
    await expect(page).toHaveURL(/\/connexion$/);
    await context.close();
  });
});

test("police : aucune requête vers Google Fonts, Albert Sans servie par l'app", async ({ browser }, info) => {
  const { context, page } = await newSession(browser, freshIp(info.project.name));
  const urls: string[] = [];
  page.on("request", (r) => urls.push(r.url()));
  await page.goto("/connexion");
  await login(page, CLIENT_A);
  await expect(page).toHaveURL(/\/ecrans$/);
  await page.evaluate(() => document.fonts.ready);
  expect(urls.filter((u) => /fonts\.(googleapis|gstatic)\.com/.test(u))).toEqual([]);
  const fontUrls = urls.filter((u) => /\.woff2(\?|$)/.test(u));
  expect(fontUrls.length).toBeGreaterThan(0);
  for (const u of fontUrls) expect(new URL(u).origin).toBe(new URL(page.url()).origin);
  const family = await page.locator("h1").evaluate((el) => getComputedStyle(el).fontFamily);
  expect(family.toLowerCase()).toContain("albert");
  await context.close();
});
