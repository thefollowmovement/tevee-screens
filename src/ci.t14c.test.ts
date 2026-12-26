// T14c — la CI construit l'app (`npm run build`) après le contrôle complet.
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

describe("CI", () => {
  it("lance npm run build après npm run check", () => {
    const ci = readFileSync(path.join(process.cwd(), ".github/workflows/ci.yml"), "utf8");
    const check = ci.indexOf("run: npm run check");
    const build = ci.indexOf("run: npm run build");
    expect(check).toBeGreaterThan(-1);
    expect(build).toBeGreaterThan(check);
  });
});
