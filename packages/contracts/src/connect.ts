/** Sensitive. Persist only in device credential storage. */
export interface ConnectLink {
  origin: string;
  account: string;
  token: string;
  key: string;
}

export interface ConnectMachine {
  environmentId: string;
  label: string;
  kind: string;
  online: boolean;
  route: "direct" | "relay" | "pending" | "offline";
  httpBaseUrl?: string;
  bearer?: string;
}
