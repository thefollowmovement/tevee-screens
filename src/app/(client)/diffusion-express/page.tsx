import type { Metadata } from "next";
import { BientotDisponible, EspaceClient } from "@/components/espace-shell";
import { requireClientSpace } from "@/server/auth/next";

export const metadata: Metadata = { title: "Diffusion express — Tevee Screens" };

export default async function DiffusionExpressPage() {
  const session = await requireClientSpace();
  return (
    <EspaceClient session={session}>
      <BientotDisponible title="Diffusion express" />
    </EspaceClient>
  );
}
