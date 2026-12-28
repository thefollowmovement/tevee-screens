// T147 : `xiboMediaOfContentKey` (video-loop.ts) relit sans l'importer (cycle)
// la clé de contenu fabriquée par `contentKey` (campaign.ts). Les deux doivent
// rester d'accord : une clé fabriquée par campaign.ts rend les bons médias Xibo.
import { describe, expect, it } from "vitest";
import { CONTENT_FORMAT, contentKey } from "./campaign";
import { xiboMediaOfContentKey } from "./video-loop";

describe("T147 — clé de contenu de campagne : fabriquée par campaign.ts, relue par video-loop.ts", () => {
  it.each([[[42]], [[7, 1234]], [[3, 3, 98765]]])("contentKey(%j) → mêmes médias Xibo, dans l'ordre", (ids) => {
    const key = contentKey(ids);
    expect(key.startsWith(`${CONTENT_FORMAT}:`)).toBe(true);
    expect(xiboMediaOfContentKey(key)).toEqual(ids);
  });

  it("clé d'avant T22 (numéros seuls) : relue aussi", () => {
    expect(xiboMediaOfContentKey("12,34")).toEqual([12, 34]);
  });

  it.each(["", `${CONTENT_FORMAT}:`, `${CONTENT_FORMAT}:12,abc`, `${CONTENT_FORMAT}:0`, `${CONTENT_FORMAT}:-3`, `${CONTENT_FORMAT}:1.5`])(
    "clé illisible %j → aucun média",
    (key) => {
      expect(xiboMediaOfContentKey(key)).toEqual([]);
    },
  );
});
