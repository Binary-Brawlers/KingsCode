import type { EnvironmentMachineKind } from "@kingscode/contracts";
import { msg } from "gt-react";
import {
  CloudIcon,
  ComputerTowerIcon,
  HardDriveIcon,
  HardDrivesIcon,
  LaptopIcon,
  LinuxLogoIcon,
  MonitorIcon,
  type IconProps,
} from "@phosphor-icons/react";
import type { FunctionComponent } from "react";

const ICON_BY_KIND: Record<EnvironmentMachineKind, FunctionComponent<IconProps>> = {
  server: HardDrivesIcon,
  cloud: CloudIcon,
  linux: LinuxLogoIcon,
  desktop: MonitorIcon,
  laptop: LaptopIcon,
  "mac-mini": HardDriveIcon,
  "mac-studio": ComputerTowerIcon,
};

export const ENVIRONMENT_MACHINE_KIND_LABELS: Record<EnvironmentMachineKind, string> = {
  server: msg("Server"),
  cloud: msg("Cloud VM"),
  linux: msg("Linux/WSL"),
  desktop: msg("Desktop"),
  laptop: msg("Laptop"),
  "mac-mini": msg("Mini PC"),
  "mac-studio": msg("Workstation"),
};

export function environmentMachineIcon(
  kind: EnvironmentMachineKind,
): FunctionComponent<IconProps> {
  return ICON_BY_KIND[kind];
}

export function EnvironmentMachineIcon({
  kind,
  ...props
}: IconProps & { readonly kind: EnvironmentMachineKind }) {
  const Icon = ICON_BY_KIND[kind];
  return <Icon {...props} />;
}
