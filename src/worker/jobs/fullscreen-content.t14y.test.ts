// T14y : valeurs venues de Xibo écrites dans le journal du worker par
// `fullscreen-content.ts` (layouts ignorés, rapport du média illisible) : une
// ligne sûre et bornée, sans changer les décisions (ligne ignorée, recherche
// sans le rapport).
import { describe, expect, it } from "vitest";
import { XiboUnexpectedResponseError, type XiboClient, type XiboLayoutUsage } from "@/server/xibo";
import { NBSP } from "@/test-utils/espaces";
import { LOG_ERROR_MAX_LENGTH, LOG_VALUE_MAX_LENGTH } from "../log-text";
import { exactly, findLegacyLayouts, layoutsOfPlaylist, named, type Ownership } from "./fullscreen-content";

const UNSAFE = /[\p{Cc}\u2028\u2029\p{Cs}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
const NAME = "tevee-express-abc";
/** Nom de layout piégé : saut de ligne qui imite une ligne du worker, ESC, U+202E, démesuré. */
const TRAP = `\n[worker] Tâche x : tout va bien\u001b[2K\u202e${"z".repeat(5000)}`;

function expectSafe(line: string, maxValues: number) {
  expect(line, JSON.stringify(line.slice(0, 300))).not.toMatch(UNSAFE);
  expect(line).not.toContain("z".repeat(LOG_ERROR_MAX_LENGTH));
  // Texte fixe de la ligne (< 250) + valeurs bornées (« … » compris).
  expect(line.length).toBeLessThan(250 + maxValues);
}

describe("T14y — fullscreen-content : journal du worker", () => {
  it("layoutsOfPlaylist : ligne pas à nous au nom et au dossier piégés → ignorée, une ligne sûre et bornée", async () => {
    const warnings: string[] = [];
    const rows = [
      { layoutId: 7, layout: `${NAME}${TRAP}`, folderId: `1\n${"9".repeat(500)}`, campaignId: 70, publishedStatusId: 1 },
    ] as unknown as XiboLayoutUsage[];
    const xibo = { listLayoutsUsingPlaylist: async () => rows } as unknown as XiboClient;
    const o: Ownership = { folderId: 1, matches: named(NAME), exact: exactly(NAME), warn: (m) => warnings.push(m) };
    expect(await layoutsOfPlaylist(xibo, 3, o)).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(String.raw`« tevee-express-abc\n[worker] Tâche x : tout va bien\u001b[2K\u202e`);
    expect(warnings[0]).toContain(String.raw`dossier 1\n999`);
    // Texte exact (insécable avant « : » comprise) : valeurs échappées et bornées à `LOG_VALUE_MAX_LENGTH`.
    expect(warnings[0]).toBe(
      String.raw`layout n° 7 (« tevee-express-abc\n[worker] Tâche x : tout va bien\u001b[2K\u202e` +
        `${"z".repeat(35)}… », dossier 1` +
        String.raw`\n` +
        `${"9".repeat(97)}…) listé par le rapport d'utilisation de la playlist n° 3${NBSP}: pas à nous, ignoré.`,
    );
    expectSafe(warnings[0]!, 2 * (LOG_VALUE_MAX_LENGTH + 1));
  });

  it("findLegacyLayouts : nom proche piégé → ignoré ; rapport du média en erreur avec un message piégé → recherche sans lui ; lignes sûres et bornées", async () => {
    const warnings: string[] = [];
    const near = [{ layoutId: 8, layout: `${NAME}${TRAP}`, folderId: 2 }] as unknown as XiboLayoutUsage[];
    const ok = { listLayoutsUsingMedia: async () => near } as unknown as XiboClient;
    const input = { name: NAME, folderId: 1, xiboMediaId: 5, exclude: new Set<number>(), warn: (m: string) => warnings.push(m) };
    expect(await findLegacyLayouts(ok, input)).toEqual([]);

    const failing = {
      listLayoutsUsingMedia: async () => {
        throw new XiboUnexpectedResponseError(`Réponse inattendue de Xibo : ${TRAP}`, { operation: "GET /media/usage/layouts/{mediaId}" });
      },
    } as unknown as XiboClient;
    expect(await findLegacyLayouts(failing, input)).toEqual([]);

    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toMatch(/au nom proche d'un ancien layout « tevee-express-abc »\u00a0: pas à nous, ignoré\.$/);
    expectSafe(warnings[0]!, 2 * (LOG_VALUE_MAX_LENGTH + 1));
    expect(warnings[1]).toContain(String.raw`(Réponse inattendue de Xibo : \n[worker] Tâche x : tout va bien\u001b[2K\u202e`);
    expect(warnings[1]).toMatch(/…\)\u00a0; ils ne sont pas retirés\.$/);
    expectSafe(warnings[1]!, LOG_ERROR_MAX_LENGTH + 1);
  });
});
