// T04 tour 2 — parcours QA contre `next start` (TRUSTED_PROXY_HOPS=1 dans
// playwright.config.ts) : menu sous le bandeau sur ordinateur, « Quitter »
// depuis un onglet périmé, X-Forwarded-For forgé, plafond par e-mail.
import { expect, test, type Browser, type Page } from "@playwright/test";

const DEMO_PASSWORD = "demo-tevee-2026";
const ADMIN = "admin@example.com";

let n = 0;
const ip = (project: string) => `198.18.${project === "telephone" ? 2 : 1}.${++n}`;

async function login(page: Page, email: string, password = DEMO_PASSWORD) {
  await page.getByLabel("E-mail").fill(email);
  await page.getByLabel("Mot de passe").fill(password);
  await page.getByRole("button", { name: "Se connecter" }).click();
}

async function adminContext(browser: Browser, address: string, viewport?: { width: number; height: number }) {
  const context = await browser.newContext({ extraHTTPHeaders: { "x-forwarded-for": address }, ...(viewport ? { viewport } : {}) });
  const page = await context.newPage();
  await page.goto("/connexion");
  await login(page, ADMIN);
  await expect(page).toHaveURL(/\/admin$/);
  return { context, page };
}

test.describe("menu ordinateur sous le bandeau", () => {
  for (const width of [1280, 768]) {
    test(`largeur ${width} px : le menu commence sous le bandeau, avant et après défilement ; Quitter et le menu restent cliquables`, async ({ browser }, info) => {
      test.skip(info.project.name !== "ordinateur", "parcours ordinateur");
      const { context, page } = await adminContext(browser, ip(info.project.name), { width, height: 600 });
      await page.getByRole("button", { name: /Ouvrir son espace.*Boulangerie Martin/ }).click();
      await expect(page).toHaveURL(/\/ecrans$/);
      const bandeau = page.getByTestId("bandeau-espace");
      const menu = page.locator("aside");
      const check = async () => {
        const b = (await bandeau.boundingBox())!;
        const m = (await menu.boundingBox())!;
        expect(b.y).toBeLessThanOrEqual(1);
        expect(m.y).toBeGreaterThanOrEqual(b.y + b.height - 1);
        // Le bas du menu (bouton Se déconnecter) reste dans la fenêtre.
        const logout = menu.getByRole("button", { name: "Se déconnecter" });
        await expect(logout).toBeInViewport({ ratio: 1 });
        // Rien ne recouvre le bouton Quitter ni le premier lien du menu.
        for (const target of [bandeau.getByRole("button", { name: "Quitter" }), menu.getByRole("link", { name: "Mes écrans" })]) {
          const box = (await target.boundingBox())!;
          const hit = await page.evaluate(
            ([x, y]) => document.elementFromPoint(x!, y!)?.closest("a,button")?.textContent ?? null,
            [box.x + box.width / 2, box.y + box.height / 2],
          );
          expect(hit).toBe(await target.textContent());
        }
      };
      await check();
      // Contenu plus haut que la fenêtre, puis défilement.
      await page.evaluate(() => {
        const filler = document.createElement("div");
        filler.style.height = "3000px";
        document.querySelector("main")!.appendChild(filler);
        window.scrollTo(0, 2000);
      });
      await check();
      // Le nom du client est lisible en entier (pas tronqué) à cette largeur.
      const name = bandeau.locator("p");
      expect(await name.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
      await context.close();
    });
  }
});

test.describe("deux onglets", () => {
  test("« Quitter » depuis l'onglet périmé : refusé avec un message clair, l'espace réellement ouvert reste ouvert ; navigation = bandeau juste", async ({ browser }, info) => {
    const { context, page: onglet1 } = await adminContext(browser, ip(info.project.name));
    const onglet2 = await context.newPage();
    await onglet2.goto("/admin");
    await onglet1.getByRole("button", { name: /Ouvrir son espace.*Le Comptoir/ }).click();
    await expect(onglet1.getByTestId("bandeau-espace")).toContainText("Le Comptoir");
    await onglet2.getByRole("button", { name: /Ouvrir son espace.*Boulangerie Martin/ }).click();
    await expect(onglet2.getByTestId("bandeau-espace")).toContainText("Boulangerie Martin");

    // Onglet 1, sans recharger : clique sur Quitter (il croit quitter Le Comptoir).
    await onglet1.getByTestId("bandeau-espace").getByRole("button", { name: "Quitter" }).click();
    await expect(onglet1.getByText("Vous avez changé d'espace dans un autre onglet. Rechargez la page.")).toBeVisible();
    await expect(onglet1.getByTestId("bandeau-espace")).toContainText("Boulangerie Martin");
    // L'onglet 2 est toujours dans Boulangerie Martin.
    await onglet2.reload();
    await expect(onglet2.getByTestId("bandeau-espace")).toContainText("Boulangerie Martin");

    // Onglet 1 navigue par le menu : bandeau juste sans rechargement.
    await onglet1.getByRole("link", { name: "Campagnes" }).click();
    await expect(onglet1).toHaveURL(/\/campagnes$/);
    await expect(onglet1.getByTestId("bandeau-espace")).toContainText("Boulangerie Martin");
    // Puis quitte pour de bon.
    await onglet1.getByTestId("bandeau-espace").getByRole("button", { name: "Quitter" }).click();
    await expect(onglet1).toHaveURL(/\/admin$/);
    await onglet2.getByRole("link", { name: "Planning", exact: true }).click();
    await expect(onglet2).toHaveURL(/\/admin$/);
    await context.close();
  });
});

test.describe("limitation (TRUSTED_PROXY_HOPS=1 sur le serveur de test)", () => {
  test("début de X-Forwarded-For forgé à chaque essai : la 6e tentative depuis la même vraie IP est bloquée", async ({ browser }, info) => {
    const real = ip(info.project.name);
    const email = `forge-${info.project.name}@ex.fr`;
    const context = await browser.newContext();
    const page = await context.newPage();
    for (let i = 0; i < 6; i++) {
      await page.setExtraHTTPHeaders({ "x-forwarded-for": `6.6.${i}.6, ${real}` });
      await page.goto("/connexion");
      await login(page, email, `mauvais-${i}-mot-de-passe`);
      const expected = i < 5 ? "E-mail ou mot de passe incorrect." : /Trop de tentatives/;
      await expect(page.getByText(expected)).toBeVisible();
    }
    await context.close();
  });

  test("plafond par e-mail : 20 échecs depuis 10 IP, la 21e (nouvelle IP) est bloquée", async ({ browser }, info) => {
    test.setTimeout(180_000);
    const email = `plafond-${info.project.name}@ex.fr`;
    const context = await browser.newContext();
    const page = await context.newPage();
    for (let i = 0; i < 21; i++) {
      await page.setExtraHTTPHeaders({ "x-forwarded-for": `198.19.${info.project.name === "telephone" ? 2 : 1}.${(i % 10) + 1}` });
      if (i === 20) await page.setExtraHTTPHeaders({ "x-forwarded-for": "198.19.9.99" });
      await page.goto("/connexion");
      await login(page, email, "mauvais-mot-de-passe");
      const expected = i < 20 ? "E-mail ou mot de passe incorrect." : /Trop de tentatives/;
      await expect(page.getByText(expected)).toBeVisible();
    }
    await context.close();
  });
});
