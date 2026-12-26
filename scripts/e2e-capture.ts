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
import { solidPng } from "./e2e-png";

const PNG = solidPng(16, 9, [0xff, 0x48, 0x8b]);
const RELATIVE = "screenshots/0e2e0e2e-0000-4000-8000-00000000c0de.png";

async function main() {
  const url = process.env.DATABASE_URL;
  if (resolveDatabaseTarget(url).kind !== "pglite") throw new Error("Refusé\u00a0: base PGlite uniquement.");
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
  console.error("Échec\u00a0:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
