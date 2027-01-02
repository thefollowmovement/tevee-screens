// QA T209 : cas limites du délai de capture long utilisé par
// swagger-conformity.test.ts. Avec un délai long, la capture demandée reste
// « pas encore prête » (404) même après une vraie attente, quelle que soit la
// charge de la machine ; avec un délai court, elle finit bien par arriver (le
// 404 du test de conformité vient donc du délai, pas d'un écran qui ne répond
// jamais). Garde aussi contre le retour silencieux au délai court du banc.
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { XiboNotFoundError } from "./errors";
import { attendre, demarrerBanc, type Banc } from "./test-utils";

let banc: Banc | undefined;
afterEach(async () => {
  await banc?.mock.stop();
  banc = undefined;
});

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("QA T209 — capture du Xibo simulé avec un délai long", () => {
  it("délai de 60 s : après 400 ms d'attente, toujours 404 et demande toujours en cours", async () => {
    banc = await demarrerBanc({}, { collectDelayMs: 60_000 });
    await banc.client.requestScreenshot(1);
    await pause(400);
    await expect(banc.client.getScreenshot(1)).rejects.toBeInstanceOf(XiboNotFoundError);
    expect(banc.mock.state.displays.get(1)?.screenShotRequested).toBe(1);
    // Une deuxième lecture ne change rien (pas d'effet de bord de la lecture).
    await expect(banc.client.getScreenshot(1)).rejects.toBeInstanceOf(XiboNotFoundError);
  });

  it("délai court (30 ms, celui du banc) : la même capture finit par être prête", async () => {
    banc = await demarrerBanc();
    await banc.client.requestScreenshot(1);
    const client = banc.client;
    await attendre(async () => (await client.getScreenshot(1).catch(() => undefined)) !== undefined, 5000);
    expect(banc.mock.state.displays.get(1)?.screenShotRequested).toBe(0);
  });

  it("arrêt du simulé avec une capture encore en attente : l'arrêt se termine sans attendre le délai", async () => {
    banc = await demarrerBanc({}, { collectDelayMs: 60_000 });
    await banc.client.requestScreenshot(1);
    const debut = Date.now();
    await banc.mock.stop();
    banc = undefined;
    expect(Date.now() - debut).toBeLessThan(5000);
  });

  it("le test de conformité garde un délai de capture long (≥ 10 s) passé au banc", () => {
    const source = readFileSync(path.join(process.cwd(), "src/server/xibo/swagger-conformity.test.ts"), "utf8");
    const constante = /const DELAI_CAPTURE_MS = ([\d_]+);/.exec(source);
    expect(constante, "constante DELAI_CAPTURE_MS introuvable").not.toBeNull();
    expect(Number(constante![1].replaceAll("_", ""))).toBeGreaterThanOrEqual(10_000);
    expect(source).toContain("demarrerBanc({}, { collectDelayMs: DELAI_CAPTURE_MS })");
    // Le 404 « pas encore prête » est toujours attendu juste après la demande.
    expect(source).toMatch(/requestScreenshot\(1\);\s*\n(?:\s*\/\/[^\n]*\n)*\s*await expect\(c\.getScreenshot\(1\)\)\.rejects\.toBeInstanceOf\(XiboNotFoundError\);/);
  });
});
