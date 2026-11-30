// T14n : un seul code de coupe par graphèmes, partagé par le serveur et le worker.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import * as workerText from "@/worker/text";
import { removeLoneSurrogates, truncateGraphemes } from "./text";

const ROOT = path.resolve(import.meta.dirname, "../..");

/** Fichiers de code hors tests sous `dir`. */
function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) out.push(...sourceFiles(rel));
    else if (/\.(ts|tsx|mts|cts|js|mjs)$/.test(entry.name) && !/\.test\.|test-utils|test-fixtures/.test(entry.name)) out.push(rel);
  }
  return out;
}

describe("module de coupe partagé", () => {
  it("le worker réexporte les mêmes fonctions (pas de copie)", () => {
    expect(workerText.truncateGraphemes).toBe(truncateGraphemes);
    expect(workerText.removeLoneSurrogates).toBe(removeLoneSurrogates);
  });

  it("Intl.Segmenter n'apparaît que dans src/server/text.ts, avec la langue « fr »", () => {
    const users = ["src", "mock-xibo", "scripts"]
      .filter((d) => fs.existsSync(path.join(ROOT, d)))
      .flatMap(sourceFiles)
      .filter((f) => fs.readFileSync(path.join(ROOT, f), "utf8").includes("Intl.Segmenter"));
    expect(users).toEqual(["src/server/text.ts"]);
    const source = fs.readFileSync(path.join(ROOT, "src/server/text.ts"), "utf8");
    expect(source).toContain('new Intl.Segmenter("fr", { granularity: "grapheme" })');
    expect(source).not.toContain("Intl.Segmenter(undefined");
  });

  it("coupe toujours sans casser un emoji", () => {
    expect(truncateGraphemes(`ab\u{1F950}`, 3)).toBe("ab");
    expect(truncateGraphemes(`ab\u{1F1EB}\u{1F1F7}cd`, 5)).toBe("ab");
    expect(truncateGraphemes(`\ud83eabc`, 10)).toBe("abc");
  });
});
