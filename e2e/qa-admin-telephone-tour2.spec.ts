// QA T14r tour 2 — bandeau « Vous êtes dans l'espace de <client> »
// (src/components/espace-shell.tsx) aux bords du passage téléphone/ordinateur :
// 1. nom très long (client « QA Noms longs ») à 767 px (téléphone : le nom va à
//    la ligne, rien n'est caché) et à 768 px pile (md : une seule ligne
//    tronquée avec « … », hauteur fixe du bandeau), en français et en anglais ;
// 2. nom ordinaire court (Boulangerie Martin) : aucun changement visible par
//    rapport à l'ancien réglage (`overflow-wrap: normal`) à 360, 767, 768 et
//    1280 px, et jamais de « … » ;
// 3. Chrome coupe-t-il une ligne aux espaces que nameWrap tient pour
//    insécables ? (preuve du test unitaire src/app/admin/name-wrap.t14r.qa.test.ts).
// Comptes dédiés qa-longs-admin-fr / qa-longs-admin-en (une session par
// contexte). Aucune donnée ajoutée : les parcours ouvrent un espace puis le
// quittent.
// Lancer : npm run build puis
//   PLAYWRIGHT_CHROME_PATH=/usr/bin/google-chrome E2E_PORT=3194 npx playwright test e2e/qa-admin-telephone-tour2.spec.ts
import { expect, test, type Browser, type Page, type TestInfo } from "@playwright/test";
import { adminEn } from "../src/i18n/admin/en";
import { adminFr } from "../src/i18n/admin/fr";
import { en } from "../src/i18n/en";
import { fr } from "../src/i18n/fr";
import { QA_LONG } from "./qa-noms-longs";
import { DEMO_PASSWORD, MIN_TARGET } from "./telephone-outils";

const LONG_ID = "e2e-client-qa-longs";
const SHORT_ID = "demo-client-martin";
const SHORT_NAME = "Boulangerie Martin";

const ACCOUNTS = [
  { locale: "fr" as const, email: "qa-longs-admin-fr@example.com", ip: "198.51.174.1", d: fr, a: adminFr },
  { locale: "en" as const, email: "qa-longs-admin-en@example.com", ip: "198.51.174.2", d: en, a: adminEn },
];
type Account = (typeof ACCOUNTS)[number];

async function openSpace(browser: Browser, info: TestInfo, account: Account, clientId: string, clientName: string, width: number) {
  const context = await browser.newContext({
    ...info.project.use,
    viewport: { width, height: 800 },
    extraHTTPHeaders: { "x-forwarded-for": account.ip },
  });
  const page = await context.newPage();
  await page.goto("/connexion");
  await page.getByRole("button", { name: account.locale === "en" ? "English" : "Français", exact: true }).click();
  await page.getByLabel(account.d["login.email"]).fill(account.email);
  await page.getByLabel(account.d["login.password"]).fill(DEMO_PASSWORD);
  await page.getByRole("button", { name: account.d["login.submit"], exact: true }).click();
  await expect(page).toHaveURL(/\/admin$/);
  await page.goto(`/admin/clients/${clientId}`);
  const escaped = clientName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  await page.getByRole("button", { name: new RegExp(`^${account.a["admin.openSpace"]}.*${escaped}`) }).click({ timeout: 15_000 });
  await expect(page).toHaveURL(/\/ecrans$/);
  await expect(page.getByTestId("bandeau-espace")).toContainText(clientName);
  return { context, page };
}

type BannerMetrics = {
  bannerH: number;
  bannerRight: number;
  pLines: number;
  pClipped: boolean;
  ellipsis: boolean;
  nameRight: number;
  button: { x: number; y: number; w: number; h: number };
  pageScroll: number;
};

/** Mesures du bandeau (texte, bouton « Quitter », débordement). */
async function bannerMetrics(page: Page): Promise<BannerMetrics> {
  return page.getByTestId("bandeau-espace").evaluate((el) => {
    const p = el.querySelector("p")!;
    const strong = p.querySelector("strong")!;
    const button = el.querySelector("button")!;
    const cs = getComputedStyle(p);
    const lineH = parseFloat(cs.lineHeight);
    const b = button.getBoundingClientRect();
    const nameRects = Array.from(strong.getClientRects());
    return {
      bannerH: el.getBoundingClientRect().height,
      bannerRight: el.getBoundingClientRect().right,
      pLines: Math.round(p.getBoundingClientRect().height / lineH),
      pClipped: p.scrollWidth > p.clientWidth + 0.5,
      ellipsis: cs.textOverflow === "ellipsis" && cs.overflowX !== "visible" && cs.whiteSpace === "nowrap",
      nameRight: Math.max(...nameRects.map((r) => r.right)),
      button: { x: b.x, y: b.y, w: b.width, h: b.height },
      pageScroll: document.documentElement.scrollWidth,
    };
  });
}

/** Mêmes mesures avec l'ancien réglage (`overflow-wrap: normal` sur le texte), puis retour à l'état réel. */
async function metricsWithNormalWrap(page: Page): Promise<BannerMetrics> {
  await page.getByTestId("bandeau-espace").evaluate((el) => el.querySelector("p")!.style.setProperty("overflow-wrap", "normal"));
  const m = await bannerMetrics(page);
  await page.getByTestId("bandeau-espace").evaluate((el) => el.querySelector("p")!.style.removeProperty("overflow-wrap"));
  return m;
}

async function leave(page: Page, account: Account) {
  await page.getByTestId("bandeau-espace").getByRole("button", { name: account.d["banner.leave"], exact: true }).click({ timeout: 15_000 });
  await expect(page).toHaveURL(/\/admin$/);
}

for (const account of ACCOUNTS) {
  test(`QA T14r tour 2 : bandeau « QA Noms longs » à 767 px (à la ligne) et 768 px (« … »), compte en ${account.locale}`, async ({ browser }, info) => {
    test.skip(info.project.name !== "ordinateur", "Largeurs fixées dans le test : un seul projet suffit");
    test.setTimeout(180_000);
    for (const width of [767, 768]) {
      const { context, page } = await openSpace(browser, info, account, LONG_ID, QA_LONG.client, width);
      const step = `${account.locale} ${width} px`;
      try {
        const m = await bannerMetrics(page);
        expect.soft(m.pageScroll, `${step} : défilement horizontal`).toBeLessThanOrEqual(width);
        expect.soft(m.bannerRight, `${step} : bandeau plus large que la fenêtre`).toBeLessThanOrEqual(width + 0.5);
        expect.soft(m.button.w >= MIN_TARGET - 0.5 && m.button.h >= MIN_TARGET - 0.5, `${step} : « Quitter » ≥ 44 × 44 (${JSON.stringify(m.button)})`).toBe(true);
        expect.soft(m.button.x >= 0 && m.button.x + m.button.w <= width + 0.5, `${step} : « Quitter » visible en entier`).toBe(true);
        if (width === 767) {
          // Téléphone : le nom va à la ligne, rien n'est caché ni coupé par « … ».
          expect.soft(m.ellipsis, `${step} : pas de « … » sous md`).toBe(false);
          expect.soft(m.pClipped, `${step} : texte rogné`).toBe(false);
          expect.soft(m.pLines, `${step} : le nom long tient sur plusieurs lignes`).toBeGreaterThan(1);
          expect.soft(m.nameRight, `${step} : le nom dépasse à droite`).toBeLessThanOrEqual(width + 0.5);
        } else {
          // md : une seule ligne tronquée avec « … », bandeau de hauteur fixe (3,75 rem = 60 px).
          expect.soft(m.ellipsis, `${step} : « … » à partir de md`).toBe(true);
          expect.soft(m.pClipped, `${step} : le nom long est tronqué`).toBe(true);
          expect.soft(m.pLines, `${step} : une seule ligne`).toBe(1);
          expect.soft(Math.round(m.bannerH), `${step} : hauteur du bandeau`).toBe(60);
          // Le menu latéral collé en haut commence sous le bandeau.
          const asideTop = await page.locator("aside").first().evaluate((el) => el.getBoundingClientRect().top);
          expect.soft(Math.round(asideTop), `${step} : menu latéral sous le bandeau`).toBeGreaterThanOrEqual(60);
        }
        await leave(page, account);
      } finally {
        await context.close();
      }
    }
  });

  test(`QA T14r tour 2 : bandeau avec un nom ordinaire (Boulangerie Martin) inchangé, compte en ${account.locale}`, async ({ browser }, info) => {
    test.skip(info.project.name !== "ordinateur", "Largeurs fixées dans le test : un seul projet suffit");
    test.setTimeout(240_000);
    const text = account.d["banner.text"].replace("{client}", SHORT_NAME);
    for (const width of [360, 767, 768, 1280]) {
      const { context, page } = await openSpace(browser, info, account, SHORT_ID, SHORT_NAME, width);
      const step = `${account.locale} ${width} px ${SHORT_NAME}`;
      try {
        await expect(page.getByTestId("bandeau-espace").locator("p")).toHaveText(text);
        const now = await bannerMetrics(page);
        const before = await metricsWithNormalWrap(page);
        // Aucun changement visible par rapport à l'ancien réglage.
        expect.soft(now, `${step} : mise en page du bandeau changée par wrap-anywhere`).toEqual(before);
        // Nom court : jamais tronqué, jamais rogné, jamais de défilement.
        expect.soft(now.pClipped, `${step} : nom court tronqué`).toBe(false);
        expect.soft(now.pageScroll, `${step} : défilement horizontal`).toBeLessThanOrEqual(width);
        if (width >= 768) expect.soft(now.pLines, `${step} : une seule ligne`).toBe(1);
        await leave(page, account);
      } finally {
        await context.close();
      }
    }
  });
}

test("QA T14r tour 2 : Chrome coupe la ligne à l'espace fine U+2009, pas aux espaces insécables U+00A0 / U+202F", async ({ page }, info) => {
  test.skip(info.project.name !== "ordinateur", "Vérification du navigateur : un seul projet suffit");
  const cases = { space: " ", nbsp: " ", nnbsp: " ", thin: " " };
  await page.setContent(
    Object.entries(cases)
      .map(([id, s]) => `<div id="${id}" style="width:60px;font:16px/20px sans-serif">Comptoir${s}Bastille</div>`)
      .join(""),
  );
  const heights = await page.evaluate((ids) => Object.fromEntries(ids.map((id) => [id, document.getElementById(id)!.getBoundingClientRect().height])), Object.keys(cases));
  expect(heights).toEqual({ space: 40, nbsp: 20, nnbsp: 20, thin: 40 });
});
