// QA T14o — cas limites de la revue téléphone avec données (360 px, FR et EN).
// 1. Client « QA Noms longs » (scripts/e2e-qa-telephone.ts) : noms SANS ESPACE
//    à la longueur maximale des formulaires (commerce, restaurants, écrans,
//    médias, campagnes), un écran hors ligne, deux campagnes en diffusion qui
//    se chevauchent, cinq diffusions express (en cours sur deux écrans, à
//    venir, terminée, annulée, en échec). Chaque page : pas de défilement
//    horizontal, zones cliquables ≥ 44 × 44 px, et aucun texte coupé sans
//    points de suspension par un conteneur `overflow: hidden`.
// 2. Les exceptions de la règle 44 px ne servent pas en douce : aucun lien
//    « dans une phrase » trop petit n'est excusé sur les pages vérifiées
//    (docs/decisions.md, « 2026-12-01 — T14o » : « aucune des pages vérifiées
//    n'en a aujourd'hui »).
// 3. Isolation : les comptes du Comptoir et de la Boulangerie ne voient ni
//    « Le Petit Zinc » ni « QA Noms longs », et leurs adresses directes
//    (écran, campagne, média) sont refusées.
// Lancer : npm run build puis (E2E_QA_NOMS_LONGS=1 : client « QA Noms longs »
// rempli au lancement ; sans elle, les tests de ce client sont sautés)
//   E2E_QA_NOMS_LONGS=1 PLAYWRIGHT_CHROME_PATH=/usr/bin/google-chrome E2E_PORT=3183 npx playwright test e2e/qa-telephone-donnees.spec.ts
import { expect, test, type Browser, type Page, type TestInfo } from "@playwright/test";
import { en } from "../src/i18n/en";
import { fr } from "../src/i18n/fr";
import { QA_LONG } from "./qa-noms-longs";
import { DEMO_PASSWORD, expectTargetsBigEnough, MIN_TARGET, WIDTH } from "./telephone-outils";

type Dict = Record<keyof typeof fr, string>;
/** Client « QA Noms longs » rempli au lancement (voir playwright.config.ts). */
const LONGS = Boolean(process.env.E2E_QA_NOMS_LONGS);

async function login(page: Page, email: string, locale: "fr" | "en") {
  const d: Dict = locale === "en" ? en : fr;
  await page.goto("/connexion");
  await page.getByRole("button", { name: locale === "en" ? "English" : "Français", exact: true }).click();
  await page.getByLabel(d["login.email"]).fill(email);
  await page.getByLabel(d["login.password"]).fill(DEMO_PASSWORD);
  await page.getByRole("button", { name: d["login.submit"], exact: true }).click();
  await expect(page).toHaveURL(/\/ecrans$/);
}

/** Textes coupés sans « … » par un conteneur `overflow: hidden/clip` dans main et le menu. */
async function clippedTexts(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const out: string[] = [];
    for (const el of Array.from(document.querySelectorAll("main *, aside *"))) {
      const he = el as HTMLElement;
      if (!he.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true })) continue;
      if (he.clientWidth <= 1 || he.clientHeight <= 1) continue; // sr-only
      const s = getComputedStyle(he);
      if (!["hidden", "clip"].includes(s.overflowX)) continue;
      if (s.textOverflow === "ellipsis") continue;
      if (["IMG", "VIDEO", "INPUT", "TEXTAREA", "SELECT"].includes(he.tagName)) continue;
      if (he.scrollWidth > he.clientWidth + 1 && (he.innerText ?? "").trim() !== "")
        out.push(`<${he.tagName.toLowerCase()} class="${he.className}"> « ${he.innerText.replace(/\s+/g, " ").slice(0, 50)} » ${he.scrollWidth}>${he.clientWidth}`);
    }
    return out.slice(0, 8);
  });
}

/** Petits liens excusés par l'exception « en ligne » (même règle que telephone-outils.ts). */
async function inlineExcused(page: Page): Promise<string[]> {
  return page.evaluate((min) => {
    const out: string[] = [];
    for (const el of Array.from(document.querySelectorAll("main a[href], aside a[href]"))) {
      if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;
      const r = el.getBoundingClientRect();
      if (r.width <= 1 || r.height <= 1) continue;
      if (r.width >= min - 0.5 && r.height >= min - 0.5) continue;
      if (getComputedStyle(el).display !== "inline") continue;
      const own = (el.textContent ?? "").trim();
      const around = (el.parentElement?.textContent ?? "").replace(own, "").trim();
      if (around.length > 0) out.push(`« ${own.slice(0, 40)} » dans « ${(el.parentElement?.textContent ?? "").slice(0, 60)} »`);
    }
    return out;
  }, MIN_TARGET);
}

/** Comme expectNoHorizontalScroll, mais l'échec est noté et le parcours continue (toutes les pages dans un rapport). */
async function softNoHorizontalScroll(page: Page, step: string) {
  const { scroll, wide } = await page.evaluate((width) => {
    const out: string[] = [];
    for (const el of Array.from(document.querySelectorAll("main *"))) {
      const r = el.getBoundingClientRect();
      if (r.right > width + 0.5 && r.width > 0) out.push(`${el.tagName}.${el.className} → ${Math.round(r.right)} « ${(el.textContent ?? "").slice(0, 30)} »`);
    }
    return { scroll: document.documentElement.scrollWidth, wide: out.slice(-4) };
  }, WIDTH);
  expect.soft(scroll, `${step} : défilement horizontal (${wide.join(" | ")})`).toBeLessThanOrEqual(WIDTH);
}

async function checkPage(page: Page, step: string) {
  await expect(page.locator("main").first(), step).toBeVisible();
  await softNoHorizontalScroll(page, step);
  await expectTargetsBigEnough(page, step, { soft: true });
  const clipped = await clippedTexts(page);
  expect.soft(clipped, `${step} : texte coupé sans « … » :\n  ${clipped.join("\n  ")}`).toEqual([]);
  const inline = await inlineExcused(page);
  expect.soft(inline, `${step} : liens < 44 px excusés comme « dans une phrase » :\n  ${inline.join("\n  ")}`).toEqual([]);
}

const LONG_ACCOUNTS = [
  { locale: "fr" as const, email: "qa-longs-fr@example.com", ip: "198.51.171.1" },
  { locale: "en" as const, email: "qa-longs-en@example.com", ip: "198.51.171.2" },
];

async function longContext(browser: Browser, info: TestInfo, ip: string) {
  return browser.newContext({ ...info.project.use, viewport: { width: WIDTH, height: 760 }, extraHTTPHeaders: { "x-forwarded-for": ip } });
}

for (const account of LONG_ACCOUNTS) {
  test(`QA T14o : noms très longs sans espace, compte en ${account.locale} (360 px) — écrans, médiathèque, alertes, réglages`, async ({ browser }, info) => {
    test.skip(info.project.name !== "telephone", "Vérification téléphone seulement");
    test.skip(!LONGS, "Client « QA Noms longs » absent (E2E_QA_NOMS_LONGS=1)");
    test.setTimeout(240_000);
    const context = await longContext(browser, info, account.ip);
    const page = await context.newPage();
    try {
      await login(page, account.email, account.locale);
      // Témoin : le propriétaire, lui, obtient bien le fichier (le refus du test d'isolation a du sens).
      expect((await page.request.get("/api/medias/0e2e0000-0000-4000-8000-0000000000b1/fichier")).status()).toBe(200);
      const step = (p: string) => `${account.locale} noms longs ${p}`;

      await expect(page.getByTestId("carte-ecran")).toHaveCount(2);
      await expect(page.locator("main")).toContainText(QA_LONG.screenA);
      await checkPage(page, step("/ecrans"));

      await page.goto("/ecrans/e2e-screen-qa-longs-a");
      await expect(page.getByTestId("element-ecran")).toHaveCount(3);
      await expect(page.locator("main")).toContainText(QA_LONG.mediaA);
      await checkPage(page, step("/ecrans/[id]"));
      await page.getByTestId("element-ecran").first().locator("details").first().locator("summary").click();
      await checkPage(page, step("/ecrans/[id] (réglages ouverts)"));

      await page.goto("/mediatheque");
      await expect(page.getByTestId("carte-media")).toHaveCount(3);
      await checkPage(page, step("/mediatheque"));

      await page.goto("/alertes");
      expect(await page.getByTestId("alerte-client").count()).toBeGreaterThan(0);
      await checkPage(page, step("/alertes"));

      await page.goto("/reglages");
      await expect(page.locator("main")).toContainText(QA_LONG.restaurantA);
      await checkPage(page, step("/reglages"));
    } finally {
      await context.close();
    }
  });

  test(`QA T14o : noms très longs sans espace, compte en ${account.locale} (360 px) — planning, campagnes, modification, diffusion express`, async ({ browser }, info) => {
    test.skip(info.project.name !== "telephone", "Vérification téléphone seulement");
    // DÉFAUT DE L'APP (signalé au tour 1 de T14o) : un nom sans espace élargit
    // la page au-delà de 360 px. `break-words` (overflow-wrap: break-word) ne
    // réduit pas la largeur minimale d'un élément de grille : les <dl class="grid">
    // des cartes campagne / diffusion express, les lignes du planning et les grilles des formulaires
    // (campaign-form.tsx, express-form.tsx : <form class="grid"> sans colonne
    // explicite sur téléphone) prennent la largeur du mot entier. Mesuré :
    // /planning 1000 px, /campagnes 735 px, /campagnes/[id]/modifier 829 px,
    // /diffusion-express 1151 px. Pages sans défaut : test précédent.
    // Conséquence sur /diffusion-express : le formulaire déborde PAR-DESSUS la
    // liste, le bouton « Arrêter » de la diffusion en cours ne reçoit plus le
    // toucher (Playwright : « <label> … intercepts pointer events »).
    // Corrigé au tour 3 de T14o (grilles en minmax(0,1fr), min-w-0, wrap-anywhere).
    test.skip(!LONGS, "Client « QA Noms longs » absent (E2E_QA_NOMS_LONGS=1)");
    test.setTimeout(180_000);
    const d: Dict = account.locale === "en" ? en : fr;
    const context = await longContext(browser, info, account.ip);
    const page = await context.newPage();
    try {
      await login(page, account.email, account.locale);
      const step = (p: string) => `${account.locale} noms longs ${p}`;
      // Deux campagnes en diffusion qui se chevauchent + diffusions express dans la liste par jour.
      await page.goto("/planning");
      await expect(page.getByTestId("liste-planning")).toContainText(QA_LONG.campaignLive);
      await expect(page.getByTestId("liste-planning")).toContainText(QA_LONG.campaignLive2);
      await checkPage(page, step("/planning"));

      for (const [path, count] of [
        ["/campagnes", 4],
        ["/campagnes?onglet=en-diffusion", 2],
        ["/campagnes?onglet=programmees", 1],
        ["/campagnes?onglet=terminees", 1],
      ] as const) {
        await page.goto(path);
        await expect(page.getByTestId("campagne"), step(path)).toHaveCount(count);
        await checkPage(page, step(path));
      }

      await page.goto("/campagnes/e2e-campaign-qa-longs-live/modifier");
      await expect(page.locator("main input[name=name]")).toHaveValue(QA_LONG.campaignLive);
      await checkPage(page, step("/campagnes/[id]/modifier"));

      await page.goto("/diffusion-express");
      // En cours (2 écrans), à venir, terminée, annulée, en échec.
      expect(await page.getByTestId("diffusion").count(), step("/diffusion-express")).toBeGreaterThanOrEqual(4);
      await expect(page.getByTestId("diffusion").filter({ hasText: QA_LONG.mediaA }).first()).toBeVisible();
      await checkPage(page, step("/diffusion-express"));
      await page.getByRole("button", { name: d["express.stopLabel"].replace("{name}", QA_LONG.mediaA) }).first().click({ timeout: 15_000 });
      const dialog = page.getByRole("dialog");
      await expect(dialog).toBeVisible();
      await checkPage(page, step("/diffusion-express (confirmation)"));
      await dialog.getByRole("button", { name: d["express.stopCancel"], exact: true }).click();
      await expect(dialog).toBeHidden();
    } finally {
      await context.close();
    }
  });
}

test("QA T14o : diffusion express à 360 px avec un nom de fichier de photo de téléphone (« IMG_20261123_183045.jpg », « PXL_20261123_183045123.MP.jpg »)", async ({ browser }, info) => {
  test.skip(info.project.name !== "telephone", "Vérification téléphone seulement");
  // DÉFAUT DE L'APP (signalé au tour 1 de T14o), cas RÉALISTE : le nom d'un
  // média est le nom du fichier envoyé (cleanDisplayName, src/server/media/formats.ts),
  // souvent sans espace (photo prise au téléphone). Dans le choix du visuel de
  // /diffusion-express (express-form.tsx, <form class="grid"> sans colonne
  // explicite), le nom par défaut d'une photo Android (« IMG_20261123_183045.jpg »,
  // 23 caractères) suffit : page large de 383 px ; 434 px avec un nom Pixel (29). Le nom est posé
  // dans la page du Petit Zinc (même rendu qu'un média ainsi nommé ; les
  // données du Petit Zinc ne sont pas modifiées). Corrigé au tour 3 de T14o.
  test.setTimeout(120_000);
  const context = await longContext(browser, info, "198.51.171.6");
  const page = await context.newPage();
  try {
    await login(page, "gerant@petitzinc.example.com", "fr");
    await page.goto("/diffusion-express");
    const choice = page.getByTestId("visuel-choix").first().locator("span.font-semibold").first();
    await expect(choice).toContainText("Menu du jour");
    for (const name of ["IMG_20261123_183045.jpg", "PXL_20261123_183045123.MP.jpg"]) {
      await choice.evaluate((el, n) => {
        el.firstChild!.textContent = n;
      }, name);
      await expect(choice).toContainText(name);
      const scroll = await page.evaluate(() => document.documentElement.scrollWidth);
      expect.soft(scroll, `page plus large que l'écran avec le nom de fichier de photo « ${name} »`).toBeLessThanOrEqual(WIDTH);
    }
  } finally {
    await context.close();
  }
});

test("QA T14o : l'exception « lien dans une phrase » n'excuse rien sur les pages du Petit Zinc (FR, 360 px)", async ({ browser }, info) => {
  test.skip(info.project.name !== "telephone", "Vérification téléphone seulement");
  test.setTimeout(180_000);
  const context = await browser.newContext({
    ...info.project.use,
    viewport: { width: WIDTH, height: 760 },
    extraHTTPHeaders: { "x-forwarded-for": "198.51.171.3" },
  });
  const page = await context.newPage();
  try {
    await login(page, "gerant@petitzinc.example.com", "fr");
    for (const path of ["/ecrans", "/ecrans/e2e-screen-petit-zinc-comptoir", "/mediatheque", "/campagnes", "/diffusion-express", "/planning", "/alertes", "/reglages"]) {
      await page.goto(path);
      await expect(page.locator("main").first()).toBeVisible();
      const inline = await inlineExcused(page);
      expect.soft(inline, `${path} : liens < 44 px excusés comme « dans une phrase »`).toEqual([]);
      const clipped = await clippedTexts(page);
      expect.soft(clipped, `${path} : texte coupé sans « … »`).toEqual([]);
    }
  } finally {
    await context.close();
  }
});

const OTHERS = [
  { email: "gerant@lecomptoir.example.com", ip: "198.51.171.4" },
  { email: "contact@boulangerie-martin.example.com", ip: "198.51.171.5" },
];

for (const other of OTHERS) {
  test(`QA T14o : isolation — ${other.email} ne voit ni Le Petit Zinc ni QA Noms longs`, async ({ browser }, info) => {
    test.skip(info.project.name !== "ordinateur", "Une seule fois (ordinateur)");
    test.setTimeout(120_000);
    const context = await browser.newContext({ ...info.project.use, extraHTTPHeaders: { "x-forwarded-for": other.ip } });
    const page = await context.newPage();
    try {
      await login(page, other.email, "fr");
      const foreign = /Petit Zinc|Formule midi|Soirées jazz|Menu du jour|Plat signature|QANomslongs|RestoA|EcranA|MediaA|CampagneLive/;
      for (const path of ["/ecrans", "/mediatheque", "/campagnes", "/campagnes?onglet=terminees", "/diffusion-express", "/planning", "/alertes", "/reglages"]) {
        await page.goto(path);
        await expect(page.locator("main").first()).toBeVisible();
        expect(await page.locator("body").innerText(), `${other.email} ${path}`).not.toMatch(foreign);
      }
      // Adresses directes vers les données d'un autre client : refusées.
      for (const path of [
        "/ecrans/e2e-screen-petit-zinc-comptoir",
        "/campagnes/e2e-campaign-petit-zinc-live/modifier",
        "/ecrans/e2e-screen-qa-longs-a",
        "/campagnes/e2e-campaign-qa-longs-live/modifier",
      ]) {
        await page.goto(path);
        expect(await page.locator("body").innerText(), `${other.email} ${path}`).not.toMatch(foreign);
      }
      for (const id of ["0e2e0000-0000-4000-8000-0000000000a1", "0e2e0000-0000-4000-8000-0000000000b1"]) {
        const res = await page.request.get(`/api/medias/${id}/fichier`);
        expect(res.status(), `${other.email} fichier ${id}`).toBeGreaterThanOrEqual(400);
      }
    } finally {
      await context.close();
    }
  });
}

test("QA T14o (tour 3) : noms faits d'emojis composés sans espace (ZWJ, drapeaux) à 360 px — pas de défilement horizontal", async ({ browser }, info) => {
  test.skip(info.project.name !== "telephone", "Vérification téléphone seulement");
  // Cas limite : un commerçant nomme un média, une campagne ou un restaurant
  // uniquement avec des emojis (« 👩🏽‍🍳 » = 4 points de code joints par ZWJ,
  // « 🇫🇷 » = 2 indicateurs régionaux). Pas d'espace, et chaque emoji est une
  // seule grappe : la coupure doit se faire entre grappes (wrap-anywhere),
  // jamais en élargissant la page. Les noms (≤ 120 unités UTF-16, limite du
  // formulaire média) sont posés dans les pages du Petit Zinc, comme le test
  // du nom de photo ci-dessus ; les données ne sont pas modifiées.
  test.setTimeout(150_000);
  const emoji = "👩🏽‍🍳".repeat(10) + "🇫🇷".repeat(12);
  expect(emoji.length).toBeLessThanOrEqual(120);
  const context = await longContext(browser, info, "198.51.171.7");
  const page = await context.newPage();
  try {
    await login(page, "gerant@petitzinc.example.com", "fr");
    for (const [path, names] of [
      ["/ecrans", ["Menu du jour", "Le Petit Zinc Gare", "Le Petit Zinc Port", "Comptoir", "Salle"]],
      ["/mediatheque", ["Menu du jour", "Plat signature", "Dessert maison"]],
      ["/campagnes", ["Formule midi", "Soirées jazz"]],
      ["/campagnes/e2e-campaign-petit-zinc-live/modifier", ["Menu du jour", "Plat signature", "Le Petit Zinc Gare", "Comptoir", "Salle"]],
      ["/planning", ["Formule midi", "Soirées jazz", "Menu du jour"]],
      ["/diffusion-express", ["Menu du jour", "Plat signature", "Le Petit Zinc Gare", "Le Petit Zinc Port", "Comptoir", "Salle"]],
    ] as const) {
      await page.goto(path);
      await expect(page.locator("main").first()).toBeVisible();
      const replaced = await page.evaluate(
        ({ names, emoji }) => {
          let n = 0;
          const walker = document.createTreeWalker(document.querySelector("main")!, NodeFilter.SHOW_TEXT);
          const nodes: Text[] = [];
          while (walker.nextNode()) nodes.push(walker.currentNode as Text);
          for (const t of nodes) {
            for (const name of names) {
              if (t.data.includes(name)) {
                t.data = t.data.split(name).join(emoji);
                n++;
              }
            }
          }
          return n;
        },
        { names: [...names], emoji },
      );
      expect(replaced, `${path} : aucun nom remplacé (données du Petit Zinc changées ?)`).toBeGreaterThan(0);
      await softNoHorizontalScroll(page, `${path} (noms en emojis)`);
    }
  } finally {
    await context.close();
  }
});
