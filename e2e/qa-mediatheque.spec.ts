// QA T07b — Médiathèque contre `next start` (vrai serveur HTTP, vrai navigateur) :
// envois piégés en HTTP brut (Content-Length mensonger, connexion coupée en
// plein envoi, Origin / X-Espace-Client), fichier falsifié via l'interface,
// téléphone (zones ≥ 44 px, pas de défilement horizontal), « Débloquer » absent
// côté client.
// Lancer : npm run build puis PLAYWRIGHT_CHROME_PATH=/usr/bin/google-chrome npx playwright test e2e/qa-mediatheque.spec.ts
import { readdir, readFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { expect, test, type Browser, type Page } from "@playwright/test";

const DEMO_PASSWORD = "demo-tevee-2026";
const COMPTOIR = "demo-client-comptoir";
const MARTIN = "demo-client-martin";
const STORAGE = path.resolve("./.storage/e2e");
const PNG_HEAD = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1]);
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

const ip = (project: string, n: number) => `198.51.${project === "telephone" ? 4 : 3}.${n}`;

async function login(browser: Browser, email: string, net: string): Promise<Page> {
  const context = await browser.newContext({ extraHTTPHeaders: { "x-forwarded-for": net } });
  const page = await context.newPage();
  await page.goto("/connexion");
  await page.getByLabel("E-mail").fill(email);
  await page.getByLabel("Mot de passe").fill(DEMO_PASSWORD);
  await page.getByRole("button", { name: "Se connecter" }).click();
  await expect(page).toHaveURL(/\/(ecrans|admin)$/);
  return page;
}

async function cookieHeader(page: Page): Promise<string> {
  return (await page.context().cookies()).map((c) => `${c.name}=${c.value}`).join("; ");
}

const incoming = async () => (await readdir(path.join(STORAGE, "media", "incoming")).catch(() => [])) as string[];

/** Requête HTTP brute : écrit `chunks`, puis termine ou coupe la connexion. */
function rawPost(
  baseURL: string,
  options: { headers: Record<string, string>; chunks: Buffer[]; cut?: boolean; nom: string },
): Promise<{ status: number; body: string } | "coupé"> {
  const url = new URL(`/api/medias?nom=${encodeURIComponent(options.nom)}`, baseURL);
  return new Promise((resolve) => {
    const req = http.request(url, { method: "POST", headers: options.headers, agent: false }, (res) => {
      let body = "";
      res.on("data", (d) => (body += d));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", (e) => { if (process.env.QA_DEBUG) console.log("erreur requête", options.nom, (e as NodeJS.ErrnoException).code, e.message); resolve("coupé"); });
    (async () => {
      for (const chunk of options.chunks) {
        req.write(chunk);
        await new Promise((r) => setTimeout(r, 30));
      }
      if (options.cut) {
        await new Promise((r) => setTimeout(r, 300));
        req.destroy();
        resolve("coupé");
      } else req.end();
    })();
  });
}

test("envoi HTTP brut : connexion coupée en plein envoi → ni fichier temporaire, ni média créé", async ({ browser, baseURL }, info) => {
  const page = await login(browser, "gerant@lecomptoir.example.com", ip(info.project.name, 1));
  const cookie = await cookieHeader(page);
  const host = new URL(baseURL!).host;
  const nom = `Coupé ${info.project.name}.png`;
  const headers = {
    cookie,
    host,
    origin: baseURL!,
    "x-espace-client": COMPTOIR,
    "content-type": "application/octet-stream",
    "content-length": String(5 * 1024 * 1024),
    "x-forwarded-for": ip(info.project.name, 1),
  };
  const r = await rawPost(baseURL!, { headers, nom, chunks: [Buffer.concat([PNG_HEAD, Buffer.alloc(1024 * 1024)])], cut: true });
  expect(r).toBe("coupé");
  // Laisse le serveur constater la coupure (le fichier temporaire a eu le temps d'être créé).
  await page.waitForTimeout(1500);
  await expect.poll(incoming, { timeout: 10_000 }).toEqual([]);
  await page.goto(`/mediatheque?q=${encodeURIComponent("Coupé")}`);
  await expect(page.getByTestId("carte-media")).toHaveCount(0);
  await page.context().close();
});

test("envoi HTTP brut : Content-Length mensonger, transfert par morceaux, en-têtes d'espace et d'origine", async ({ browser, baseURL }, info) => {
  const page = await login(browser, "gerant@lecomptoir.example.com", ip(info.project.name, 2));
  const cookie = await cookieHeader(page);
  const host = new URL(baseURL!).host;
  const base = { cookie, host, origin: baseURL!, "x-espace-client": COMPTOIR, "content-type": "application/octet-stream", "x-forwarded-for": ip(info.project.name, 2) };
  const results: Record<string, number | string> = {};

  // 25 Mo envoyés par morceaux (pas de Content-Length) : la limite s'applique pendant la lecture.
  const big = [Buffer.concat([PNG_HEAD, Buffer.alloc(1024 * 1024)]), ...Array.from({ length: 24 }, () => Buffer.alloc(1024 * 1024))];
  const chunked = await rawPost(baseURL!, { headers: { ...base, "transfer-encoding": "chunked" }, nom: "gros.png", chunks: big });
  results["morceaux 25 Mo"] = chunked === "coupé" ? chunked : chunked.status;

  // 300 Mo + 1 annoncés : refus immédiat.
  const announced = await rawPost(baseURL!, { headers: { ...base, "content-length": String(300 * 1024 * 1024 + 1) }, nom: "énorme.mp4", chunks: [PNG_HEAD], cut: false }).catch(() => "coupé" as const);
  results["300 Mo annoncés"] = announced === "coupé" ? announced : announced.status;

  // Petit annoncé (20 octets), gros envoyé : seuls 20 octets sont lus (cadre HTTP) → jamais 201 avec 25 Mo.
  const lying = await page.request.fetch(`/api/medias?nom=menteur.png`, {
    method: "POST",
    headers: { origin: baseURL!, "x-espace-client": COMPTOIR, "content-type": "application/octet-stream" },
    data: Buffer.concat([TINY_PNG, Buffer.alloc(25 * 1024 * 1024)]),
  });
  results["25 Mo via navigateur"] = lying.status();

  for (const [label, extra] of [
    ["sans Origin", { origin: "" }],
    ["Origin étrangère", { origin: "https://pirate.example.com" }],
    ["en-tête d'espace de Martin", { "x-espace-client": MARTIN }],
    ["sans en-tête d'espace", { "x-espace-client": "" }],
  ] as const) {
    const headers: Record<string, string> = { ...base, ...extra, "content-length": String(TINY_PNG.length) };
    for (const k of Object.keys(headers)) if (headers[k] === "") delete headers[k];
    const r = await rawPost(baseURL!, { headers, nom: `refus ${label}.png`, chunks: [TINY_PNG] });
    results[label] = r === "coupé" ? r : r.status;
  }
  expect(results).toEqual({
    "morceaux 25 Mo": 413,
    "300 Mo annoncés": 413,
    "25 Mo via navigateur": 413,
    "sans Origin": 403,
    "Origin étrangère": 403,
    "en-tête d'espace de Martin": 409,
    "sans en-tête d'espace": 409,
  });
  await expect.poll(incoming, { timeout: 10_000 }).toEqual([]);
  await page.goto(`/mediatheque?q=${encodeURIComponent("refus")}`);
  await expect(page.getByTestId("carte-media")).toHaveCount(0);
  await page.context().close();
});

test("interface : programme renommé .jpg et SVG piégé refusés par le serveur avec un message clair ; nom piégé affiché en texte", async ({ browser }, info) => {
  const page = await login(browser, "gerant@lecomptoir.example.com", ip(info.project.name, 3));
  await page.goto("/mediatheque");
  const dialogs: string[] = [];
  page.on("dialog", (d) => {
    dialogs.push(d.message());
    void d.dismiss();
  });
  await page.getByLabel("Choisir des fichiers").setInputFiles([
    { name: "photo.jpg", mimeType: "image/jpeg", buffer: Buffer.concat([Buffer.from("MZ"), Buffer.alloc(200, 0x90)]) },
    { name: "logo.png", mimeType: "image/png", buffer: Buffer.from('<svg xmlns="http://svg.example.com/2000/svg" onload="alert(1)"/>') },
  ]);
  const alerts = page.getByRole("alert").filter({ hasText: "Format non pris en charge" });
  await expect(alerts).toHaveCount(2);
  const name = `<img src=x onerror=alert(1)> ${info.project.name}.png`;
  await page.getByLabel("Choisir des fichiers").setInputFiles({ name, mimeType: "image/png", buffer: TINY_PNG });
  await expect(page.getByText("Reçu : envoi vers les écrans en cours").first()).toBeVisible();
  await expect(page.getByRole("heading", { name })).toBeVisible();
  expect(dialogs).toEqual([]);
  // Aucun jargon ni code dans la page.
  const text = await page.locator("main").innerText();
  expect(text).not.toMatch(/xibo|\/api\/|HTTP|\b[45]\d\d\b(?! Ko)/i);
  await page.context().close();
});

test("téléphone / ordinateur : pas de défilement horizontal, zones cliquables ≥ 44 px, nom très long", async ({ browser }, info) => {
  const page = await login(browser, "gerant@lecomptoir.example.com", ip(info.project.name, 4));
  await page.goto("/mediatheque");
  const longName = `${"N".repeat(110)}${info.project.name.slice(0, 6)}.png`;
  await page.getByLabel("Choisir des fichiers").setInputFiles({ name: longName, mimeType: "image/png", buffer: TINY_PNG });
  await expect(page.getByText("Reçu : envoi vers les écrans en cours").first()).toBeVisible();
  await expect(page.getByTestId("carte-media").first()).toBeVisible();
  const width = page.viewportSize()!.width;
  const overflowing = () =>
    page.evaluate(
      (w) =>
        [document.documentElement.scrollWidth > w ? "page" : null, ...[...document.querySelectorAll("main *")].filter((el) => el.getBoundingClientRect().right > w + 1).map((el) => `${el.tagName}.${(el.className || "").toString().slice(0, 60)}`)].filter(Boolean),
      width,
    );
  expect(await overflowing()).toEqual([]);

  // Toutes les zones cliquables de <main> (boutons, liens, libellés de fichier, champ de recherche) ≥ 44 px.
  const small = await page.evaluate(() =>
    [...document.querySelectorAll("main button, main a, main label[for], main input:not([type=hidden]):not(.sr-only), main summary")]
      .filter((el) => {
        const r = el.getBoundingClientRect();
        if (r.width === 0 && r.height === 0) return false; // caché (dialogue fermé)
        if (el.tagName === "LABEL" && !(document.getElementById(el.getAttribute("for")!) as HTMLInputElement | null)?.type?.includes("file")) return false;
        return r.height < 44;
      })
      .map((el) => `${el.tagName} « ${(el.textContent ?? "").trim().slice(0, 40)} » ${Math.round(el.getBoundingClientRect().height)} px`),
  );
  expect(small).toEqual([]);

  // Boîte de dialogue de suppression : tient dans l'écran, boutons ≥ 44 px.
  const card = page.getByTestId("carte-media").filter({ hasText: longName }).first();
  await card.getByRole("button", { name: /^Supprimer/ }).count().then(async (n) => {
    if (n === 0) return; // envoi en cours : suppression non proposée
    await card.getByRole("button", { name: /^Supprimer/ }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    const box = (await dialog.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width + 1);
    for (const b of await dialog.getByRole("button").all()) expect((await b.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await dialog.getByRole("button", { name: "Annuler" }).click();
  });
  // Recherche avec % _ ' : pas d'erreur, état vide lisible.
  for (const q of ["%", "_", "'", "' OR '1'='1"]) {
    await page.goto(`/mediatheque?q=${encodeURIComponent(q)}`);
    await expect(page.getByRole("heading", { level: 1, name: "Médiathèque" })).toBeVisible();
  }
  await page.context().close();
});

test("fichiers servis : en-têtes de sécurité ; Martin n'atteint pas le média du Comptoir ; pas de « Débloquer » côté client", async ({ browser }, info) => {
  const comptoir = await login(browser, "gerant@lecomptoir.example.com", ip(info.project.name, 5));
  // Fichier réel (T48) : envoyé ici même, donc toujours servi et toujours vérifié
  // (le média de démonstration, lui, n'a pas de fichier sur le disque).
  const upload = await comptoir.request.fetch(`/api/medias?nom=${encodeURIComponent(`En-têtes ${info.project.name}.png`)}`, {
    method: "POST",
    headers: { origin: new URL(comptoir.url()).origin, "x-espace-client": COMPTOIR, "content-type": "application/octet-stream" },
    data: TINY_PNG,
  });
  expect(upload.status()).toBe(201);
  const mediaId = ((await upload.json()) as { media: { id: string } }).media.id;
  expect(mediaId).toMatch(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  // (Sa vignette, elle, est fabriquée par le worker, absent ici : voir le test suivant.)
  const own = await comptoir.request.get(`/api/medias/${mediaId}/fichier`);
  expect(own.status()).toBe(200);
  expect((await own.body()).equals(TINY_PNG)).toBe(true);
  expect(own.headers()["content-type"]).toBe("image/png");
  expect(own.headers()["x-content-type-options"]).toBe("nosniff");
  expect(own.headers()["content-security-policy"]).toBe("default-src 'none'; img-src 'self'; media-src 'self'; sandbox");
  expect(own.headers()["cache-control"]).toBe("private, no-cache");
  expect(own.headers()["content-disposition"]).toBe("inline");
  await comptoir.goto("/mediatheque");
  await expect(comptoir.getByRole("button", { name: /Débloquer/ })).toHaveCount(0);
  await comptoir.context().close();

  const martin = await login(browser, "contact@boulangerie-martin.example.com", ip(info.project.name, 6));
  // Même un fichier qui existe vraiment sur le disque : introuvable pour un autre client.
  // (La vignette de ce média n'existe pas : le test suivant en vise une qui existe.)
  for (const id of [mediaId, "00000000-0000-4000-8000-000000000003"]) {
    for (const kind of ["fichier", "vignette"]) {
      const r = await martin.request.get(`/api/medias/${id}/${kind}`);
      expect(r.status(), `${id} ${kind}`).toBe(404);
    }
  }
  // Martin envoie avec l'en-tête du Comptoir : refusé.
  const forged = await martin.request.fetch("/api/medias?nom=intrus.png", {
    method: "POST",
    headers: { origin: new URL(martin.url()).origin, "x-espace-client": COMPTOIR, "content-type": "application/octet-stream" },
    data: TINY_PNG,
  });
  expect(forged.status()).toBe(409);
  await martin.context().close();
});

// T49 : vignette posée avant le démarrage par scripts/e2e-parcours.ts (« Brunch
// du dimanche », La Verrière) : le refus ne peut pas venir de son absence.
test("vignette qui existe : servie à son propriétaire avec les en-têtes de sécurité, introuvable pour un autre client", async ({ browser }, info) => {
  const url = "/api/medias/0e2e0000-0000-4000-8000-0000000000e1/vignette";
  const onDisk = await readFile(path.join(STORAGE, "thumbnails", "0e2e0e2e-0000-4000-8000-00000000e0e1.jpg"));
  const expectServed = async (page: Page) => {
    const r = await page.request.get(url);
    expect(r.status()).toBe(200);
    expect((await r.body()).equals(onDisk)).toBe(true);
    const headers = r.headers();
    expect(headers["content-type"]).toBe("image/jpeg");
    expect(headers["x-content-type-options"]).toBe("nosniff");
    expect(headers["content-security-policy"]).toBe("default-src 'none'; img-src 'self'; media-src 'self'; sandbox");
    // Une vignette ne change jamais : gardée 5 minutes, par ce navigateur seulement.
    expect(headers["cache-control"]).toBe("private, max-age=300");
    expect(headers["content-disposition"]).toBe("inline");
  };

  const owner = await login(browser, "gerant@laverriere.example.com", ip(info.project.name, 8));
  await expectServed(owner);

  const martin = await login(browser, "contact@boulangerie-martin.example.com", ip(info.project.name, 9));
  const refused = await martin.request.get(url);
  expect(refused.status()).toBe(404);
  expect((await refused.body()).includes(onDisk)).toBe(false);
  expect(refused.headers()["content-type"]).not.toContain("image/");
  await martin.context().close();

  // Toujours là après le refus : c'est bien l'accès qui était refusé.
  await expectServed(owner);
  await owner.context().close();
});

test("glisser-déposer : plusieurs fichiers d'un coup, un refusé n'empêche pas l'autre, progression par fichier", async ({ browser }, info) => {
  const page = await login(browser, "gerant@lecomptoir.example.com", ip(info.project.name, 7));
  await page.goto("/mediatheque");
  const good = `Déposé ${info.project.name}.png`;
  const dataTransfer = await page.evaluateHandle(
    ({ good, png }) => {
      const dt = new DataTransfer();
      dt.items.add(new File([Uint8Array.from(atob(png), (c) => c.charCodeAt(0))], good, { type: "image/png" }));
      dt.items.add(new File(["GIF89a"], "anim.gif", { type: "image/gif" }));
      dt.items.add(new File([], "vide.jpg", { type: "image/jpeg" }));
      return dt;
    },
    { good, png: TINY_PNG.toString("base64") },
  );
  const zone = page.getByTestId("zone-depot");
  await zone.dispatchEvent("dragover", { dataTransfer });
  await zone.dispatchEvent("drop", { dataTransfer });
  const list = page.getByRole("list", { name: "Fichiers envoyés" });
  await expect(list.getByRole("listitem")).toHaveCount(3);
  await expect(list.getByRole("alert").filter({ hasText: "Format non pris en charge" })).toHaveCount(1);
  await expect(list.getByRole("alert").filter({ hasText: "Le fichier est vide : choisissez un autre fichier." })).toHaveCount(1);
  await expect(list.getByRole("listitem").filter({ hasText: good })).toContainText("Reçu : envoi vers les écrans en cours");
  await expect(page.getByRole("heading", { name: good })).toBeVisible();
  await page.context().close();
});
