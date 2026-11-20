// Tests de bout en bout uniquement (lancé par playwright.config.ts après
// `npm run db:seed`) : donne une capture à l'écran de démonstration
// « Terrasse » (Le Comptoir), comme l'aurait fait le worker. Refuse toute base
// qui n'est pas PGlite.
import { eq } from "drizzle-orm";
import { screens } from "@/server/db/schema";
import { createDatabase, resolveDatabaseTarget } from "@/server/db/unsafe-system";
import { getStorageDir, resolveInStorage } from "@/server/storage";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { crc32, deflateSync } from "node:zlib";

/** Image PNG unie (rose Tevee), 16×9 pixels, encodée ici (aucun fichier binaire dans le dépôt). */
function solidPng(width: number, height: number, [r, g, b]: [number, number, number]): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8); // 8 bits, RVB
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: width }, () => [r, g, b]).flat())]);
  const pixels = deflateSync(Buffer.concat(Array.from({ length: height }, () => row)));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", pixels),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
const PNG = solidPng(16, 9, [0xff, 0x48, 0x8b]);
const RELATIVE = "screenshots/0e2e0e2e-0000-4000-8000-00000000c0de.png";

async function main() {
  const url = process.env.DATABASE_URL;
  if (resolveDatabaseTarget(url).kind !== "pglite") throw new Error("Refusé : base PGlite uniquement.");
  const full = resolveInStorage(getStorageDir(), RELATIVE);
  await mkdir(path.dirname(full), { recursive: true });
  await writeFile(full, PNG);
  const handle = createDatabase(url);
  try {
    await handle.db
      .update(screens)
      .set({ lastScreenshotPath: RELATIVE, lastScreenshotAt: new Date(Date.now() - 2 * 3_600_000) })
      .where(eq(screens.id, "demo-screen-comptoir-terrasse"));
  } finally {
    await handle.close();
  }
  console.log("Capture de démonstration posée sur « Terrasse ».");
}

main().catch((error: unknown) => {
  console.error("Échec :", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
