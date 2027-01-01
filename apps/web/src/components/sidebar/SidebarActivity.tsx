import * as React from "react";

// An offscreen sidebar remains mounted for shortcuts. Its own scroll root
// still intersects rows, so gate the optional Git, PR and issue subscriptions
// separately. Rapid toggles should not tear down and refetch every checkout.
export const SidebarActivityContext = React.createContext(true);

export function SidebarActivity({
  visible,
  children,
}: {
  visible: boolean;
  children: React.ReactNode;
}) {
  const [active, setActive] = React.useState(visible);
  // oxlint-disable-next-line kingscode/no-unreasoned-state-sync -- revoke row leases after a stable collapse, outside the visible toggle commit
  React.useEffect(() => {
    if (active === visible) return;
    const timer = window.setTimeout(
      () => {
        React.startTransition(() => setActive(visible));
      },
      visible ? 0 : 400,
    );
    return () => window.clearTimeout(timer);
  }, [active, visible]);
  return <SidebarActivityContext value={active}>{children}</SidebarActivityContext>;
}
