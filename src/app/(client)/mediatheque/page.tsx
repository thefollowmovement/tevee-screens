import type { Metadata } from "next";
import { BientotDisponible } from "@/components/espace-shell";
import { requireClientSpace } from "@/server/auth/next";

export const metadata: Metadata = { title: "Médiathèque — Tevee Screens" };

export default async function MediathequePage() {
  await requireClientSpace();
  return <BientotDisponible title="Médiathèque" />;
}
