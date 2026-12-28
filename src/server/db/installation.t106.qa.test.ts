// T106, QA : l'étape 11 de docs/installation.md (surveillance de /api/sante par
// l'hébergeur) et l'introduction (systemd, choix de Mehdi) restent justes et
// suivables : plus de « à décider » pour la surveillance, aucun hébergeur ni
// aucune vraie adresse, des noms de services et des codes qui collent au code.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { SERVICE_DOWN_AFTER_MS } from "@/server/health/rules";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const guide = readFileSync(path.join(ROOT, "docs/installation.md"), "utf8");
const route = readFileSync(path.join(ROOT, "src/app/api/sante/route.ts"), "utf8");

function section(titre: RegExp): string {
  const debut = guide.search(titre);
  expect(debut, `section ${titre} introuvable`).toBeGreaterThanOrEqual(0);
  const suite = guide.slice(debut + 1).search(/^## /m);
  return suite < 0 ? guide.slice(debut) : guide.slice(debut, debut + 1 + suite);
}

const etape11 = section(/^## 11\. Surveiller `\/api\/sante`/m);
// Sans \b final : « OVHcloud », « Hetzner Cloud », « Scaleway Elements » sont aussi refusés.
const NOMS_HEBERGEURS =
  /\b(OVH|Scaleway|Hetzner|Ionos|Hostinger|o2switch|Gandi|DigitalOcean|Linode|Vultr|AWS|Azure|Google Cloud|UptimeRobot|Uptime Kuma|Pingdom|Better ?Stack|StatusCake|Freshping|Healthchecks|Infomaniak|PlanetHoster)/i;
const check = readFileSync(path.join(ROOT, "src/server/health/check.ts"), "utf8");
const readme = readFileSync(path.join(ROOT, "README.md"), "utf8");
const intro = guide.slice(0, guide.search(/^## /m));

describe("T106 — étape 11 : surveillance par l'hébergeur", () => {
  it("ne laisse plus la surveillance « à décider »", () => {
    expect(etape11).not.toMatch(/d[ée]cider|reste à choisir|lequel prendre/i);
    expect(etape11).toMatch(/surveillance intégrée de l'hébergeur/);
  });

  it("donne l'adresse en example.com, et aucune autre adresse que example.com ou locale", () => {
    expect(etape11).toContain("`https://ecrans.example.com/api/sante`");
    const adresses = etape11.match(/https?:\/\/[^\s`)]+/g) ?? [];
    expect(adresses.length).toBeGreaterThan(0);
    for (const a of adresses) {
      expect(a, a).toMatch(/^https?:\/\/(?:[a-z0-9-]+\.)*example\.com(?:[/:]|$)|^https?:\/\/(?:127\.0\.0\.1|localhost)(?:[/:]|$)/);
    }
    // Pas de nom de domaine nu autre que example.com (ex. « uptime.xxx.io »).
    const domaines = etape11.match(/\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|fr|io|net|org|eu|cloud|app|dev)\b/gi) ?? [];
    for (const d of domaines) expect(d, d).toMatch(/(?:^|\.)example\.com$/i);
  });

  it("ne nomme aucun hébergeur ni service de surveillance précis", () => {
    expect(etape11).not.toMatch(NOMS_HEBERGEURS);
  });

  it("dit les mêmes codes et le même corps que la route", () => {
    expect(route).toMatch(/status: ok \? 200 : 503/);
    expect(route).toMatch(/Response\.json\(\{ ok \}/);
    expect(etape11).toMatch(/\*\*200\*\*/);
    expect(etape11).toMatch(/\*\*503\*\*/);
    expect(etape11).toContain('`{"ok":true}`');
    // Le délai annoncé pour le worker et Xibo est celui du code.
    expect(etape11).toContain(`depuis plus de ${SERVICE_DOWN_AFTER_MS / 60_000} minutes pour le worker et Xibo`);
  });

  it("donne la marche à suivre : adresse, fréquence 1 à 5 min, alerte si pas 200, e-mail", () => {
    expect(etape11).toMatch(/\*\*Adresse\*\*/);
    expect(etape11).toMatch(/\*\*Fréquence\*\* : toutes les 1 à 5 minutes/);
    expect(etape11).toMatch(/\*\*Alerte\*\* : si la réponse n'est pas 200/);
    expect(etape11).toMatch(/\*\*Prévenir\*\* : par e-mail/);
  });

  it("vérifie avec les vrais noms de services de l'étape 7", () => {
    const etape7 = section(/^## 7\. /m);
    expect(etape7).toContain("/etc/systemd/system/tevee-worker.service");
    expect(etape11).toContain("sudo systemctl stop tevee-worker");
    expect(etape11).toContain("sudo systemctl start tevee-worker");
    const services = etape11.match(/systemctl \w+ ([\w-]+)/g) ?? [];
    for (const s of services) expect(etape7, s).toContain(`${s.split(" ").at(-1)}.service`);
  });
});

describe("T106 — introduction : systemd, choix de Mehdi", () => {
  it("présente systemd comme le choix de Mehdi et Docker comme non prévu", () => {
    expect(intro).toMatch(/systemd, choix de Mehdi/);
    expect(intro).toMatch(/Docker n'est pas prévu/);
    expect(intro).not.toMatch(/faute de réponse|Docker reste possible/);
  });
});

describe("T106 — hors périmètre intact", () => {
  it("les sauvegardes restent sur ce serveur seulement, choix de Mehdi (T105) : plus de question ouverte", () => {
    const etape10 = section(/^## 10\. /m);
    expect(etape10).toMatch(/\*\*Les sauvegardes restent sur ce serveur seulement\*\* \(choix de Mehdi, 2026-12-24\)/);
    expect(etape10).toMatch(/perdues \*\*en même temps que la base et les fichiers\*\*/);
    expect(guide).not.toMatch(/reste à décider par Mehdi|copier `\/var\/backups\/tevee` ailleurs/);
  });

  it("BACKUP_KEEP_DAYS reste documenté (T105)", () => {
    expect(guide).toContain("BACKUP_KEEP_DAYS=30");
    expect(guide).toMatch(/Les sauvegardes de plus de 30 jours sont supprimées \(`BACKUP_KEEP_DAYS`\), seulement après une sauvegarde réussie, et il en reste toujours au moins 30\./);
  });
});

describe("T106 QA tour 2 — délai d'attente et README", () => {
  it("« répond en 3 secondes au plus » colle à HEALTH_DB_TIMEOUT_MS, et le délai conseillé le dépasse", () => {
    const m = /HEALTH_DB_TIMEOUT_MS = (\d+)_?(\d*);/.exec(check);
    expect(m, "HEALTH_DB_TIMEOUT_MS introuvable").not.toBeNull();
    const secondes = Number(`${m![1]}${m![2]}`) / 1000;
    expect(etape11).toContain(`l'adresse répond en ${secondes} secondes au plus`);
    const conseille = Number(/\*\*Délai d'attente\*\*[^\n]*mettez (\d+) secondes\. Sans réponse dans ce délai/.exec(etape11)?.[1] ?? 0);
    expect(conseille).toBeGreaterThan(secondes);
  });

  it("l'introduction et le README ne nomment aucun hébergeur ni service de surveillance", () => {
    expect(intro).not.toMatch(NOMS_HEBERGEURS);
    const surveillance = readme.split("\n").find((l) => l.startsWith("**Surveillance**"));
    expect(surveillance, "paragraphe Surveillance du README introuvable").toBeDefined();
    expect(surveillance!).not.toMatch(NOMS_HEBERGEURS);
  });

  it("le README demande aussi une surveillance qui lit le code de réponse et renvoie à l'étape 11", () => {
    const surveillance = readme.split("\n").find((l) => l.startsWith("**Surveillance**")) ?? "";
    expect(surveillance).toContain("`https://ecrans.example.com/api/sante`");
    expect(surveillance).toMatch(/surveillance intégrée de l'hébergeur \(de type adresse web, qui lit le code de réponse\)/);
    expect(surveillance).not.toMatch(/\bping\b/i);
    expect(surveillance).toMatch(/toutes les 1 à 5 minutes/);
    expect(surveillance).toMatch(/2 ou 3 échecs de suite/);
    expect(surveillance).toMatch(/`docs\/installation\.md`, étape 11/);
    expect(guide).toMatch(/^## 11\. Surveiller `\/api\/sante`/m);
  });
});
