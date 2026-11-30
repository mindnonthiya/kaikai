import { AppShell } from "@/components/app-shell";
import { fetchLocations } from "@/lib/data/inventory-queries";
import { fetchProfile, fetchShops } from "@/lib/data/queries";
import { hasSupabaseEnv } from "@/lib/env";

// Figures depend on the current time and the signed-in user — never prerender at build time.
export const dynamic = "force-dynamic";

export default async function ProtectedLayout({ children }: { children: React.ReactNode }) {
  const [profile, shopsData, locationsData] = await Promise.all([
    fetchProfile(),
    fetchShops(),
    fetchLocations(),
  ]);
  const activeLoc = locationsData.locations.find((l) => l.shopId === locationsData.activeShopId);
  const showStockNav = Boolean(activeLoc?.stockTrackingEnabled);
  const showTransfersNav =
    locationsData.locations.length > 1 &&
    (showStockNav || locationsData.locations.some((l) => l.stockTrackingEnabled || l.canSupplyOthers));

  return (
    <AppShell
      demoMode={!hasSupabaseEnv}
      shopName={profile.shopName}
      displayName={profile.displayName}
      avatarUrl={profile.avatarUrl}
      activeShopId={shopsData.activeShopId}
      shops={shopsData.shops}
      showStockNav={showStockNav}
      showTransfersNav={showTransfersNav}
    >
      {children}
    </AppShell>
  );
}
