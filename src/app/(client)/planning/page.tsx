import type { Metadata } from "next";
import { BientotDisponible, EspaceClient } from "@/components/espace-shell";
import { requireClientSpace } from "@/server/auth/next";

export const metadata: Metadata = { title: "Planning — Tevee Screens" };

export default async function PlanningPage() {
  const session = await requireClientSpace();
  return (
    <EspaceClient session={session}>
      <BientotDisponible title="Planning" />
    </EspaceClient>
  );
}
