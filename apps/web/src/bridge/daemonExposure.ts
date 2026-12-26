import { requestKingsCodeEnvironment } from "@kingscode/client/daemonClient";
import type {
  AdvertisedEndpoint,
  DesktopBridge,
  DesktopServerExposureMode,
  DesktopServerExposureState,
  EnvironmentId,
} from "@kingscode/contracts";

/** Always bind remote access changes to the selected authenticated environment. */
export function remoteExposure(environmentId: EnvironmentId) {
  return createDaemonExposureBridge((method, params) =>
    requestKingsCodeEnvironment(environmentId, method, params),
  );
}

export function createDaemonExposureBridge(
  request: <TResult>(method: string, params?: unknown) => Promise<TResult>,
): Pick<
  DesktopBridge,
  | "getServerExposureState"
  | "setServerExposureMode"
  | "setTailscaleServeEnabled"
  | "getAdvertisedEndpoints"
> {
  return {
    getServerExposureState: () => request<DesktopServerExposureState>("exposure.get_state", {}),
    setServerExposureMode: (mode: DesktopServerExposureMode) =>
      request<DesktopServerExposureState>("exposure.set_mode", { mode }),
    setTailscaleServeEnabled: (input) =>
      request<DesktopServerExposureState>("exposure.set_tailscale_serve", {
        enabled: input.enabled,
        ...(input.port !== undefined ? { port: input.port } : {}),
      }),
    getAdvertisedEndpoints: async () => {
      const result = await request<
        readonly AdvertisedEndpoint[] | { readonly endpoints: readonly AdvertisedEndpoint[] }
      >("exposure.advertised_endpoints", {});
      return "endpoints" in result ? result.endpoints : result;
    },
  };
}
