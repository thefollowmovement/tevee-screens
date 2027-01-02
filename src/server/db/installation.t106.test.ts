// T106 : l'essai de l'étape 11 de docs/installation.md (arrêter le worker et
// attendre l'alerte) doit durer assez longtemps pour que l'alerte parte avec
// les réglages conseillés, et le guide doit demander une surveillance HTTP
// qui lit le code de réponse (un ping ne voit pas le 503).
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { SERVICE_DOWN_AFTER_MS } from "@/server/health/rules";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const guide = readFileSync(path.join(ROOT, "docs/installation.md"), "utf8");
const debut = guide.search(/^## 11\. /m);
const suite = guide.slice(debut + 1).search(/^## /m);
const etape11 = suite < 0 ? guide.slice(debut) : guide.slice(debut, debut + 1 + suite);

describe("T106 — étape 11 : durée de l'essai de l'alerte", () => {
  it("trouve l'étape 11", () => {
    expect(debut).toBeGreaterThanOrEqual(0);
  });

  it("attend assez longtemps : 503 après 10 min, puis les échecs de suite à la fréquence la plus lente", () => {
    const frequenceMax = Number(/toutes les \d+ à (\d+) minutes/.exec(etape11)?.[1]);
    const echecs = (/(\d+) ou (\d+) échecs de suite/.exec(etape11) ?? []).slice(1).map(Number);
    expect(frequenceMax).toBe(5);
    expect(echecs).toEqual([2, 3]);
    const pire = SERVICE_DOWN_AFTER_MS / 60_000 + frequenceMax * Math.max(...echecs);
    expect(pire).toBe(25);

    // La durée annoncée pour l'essai couvre ce pire cas.
    expect(etape11).not.toMatch(/quart d'heure/);
    expect(etape11).toMatch(/demi-heure/);
    const attente = Number(/au bout de (\d+) minutes/.exec(etape11)?.[1] ?? 0);
    expect(attente).toBeGreaterThanOrEqual(pire);
    // On ne relance le worker qu'après l'alerte ou ce délai.
    expect(etape11).toMatch(/Ne relancez le worker[^.]*qu'après l'alerte, ou au bout de 30 minutes/);
  });

  it("dit que l'adresse passe à 503 environ 10 minutes après l'arrêt, comme le code", () => {
    expect(etape11).toContain(`503 environ ${SERVICE_DOWN_AFTER_MS / 60_000} minutes après l'arrêt`);
  });
});

describe("T106 — étape 11 : surveillance HTTP, pas un simple ping", () => {
  it("demande une surveillance d'adresse web qui lit le code de réponse", () => {
    expect(etape11).toMatch(/surveillance de type adresse web \(HTTP ou HTTPS\) qui lit le code de réponse/);
  });

  it("prévient qu'un ping ou un test de port ne suffit pas, et pourquoi", () => {
    expect(etape11).toMatch(/« ping » ou un test de port ne suffit pas/);
    expect(etape11).toMatch(/ni l'arrêt du worker ni une panne de Xibo/);
    expect(etape11).toMatch(/il faudra un autre service de surveillance/);
  });

  it("donne le délai d'attente de 10 secondes", () => {
    expect(etape11).toMatch(/\*\*Délai d'attente\*\*[^\n]*mettez 10 secondes\. Sans réponse dans ce délai, la vérification compte comme un échec/);
  });

  it("dit quoi faire si l'hébergeur n'a pas de surveillance d'adresse web (prévenir Tevee)", () => {
    expect(etape11).toMatch(/il faudra un autre service de surveillance : prévenez Tevee\./);
  });
});
