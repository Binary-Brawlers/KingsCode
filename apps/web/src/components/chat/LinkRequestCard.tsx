import { pipe } from "effect/Function";
import { useAtomValue } from "@effect/atom-react";
import {
  ANOTHER_ADDRESS,
  type LinkableMachine,
  linkNeedsReplacement,
  linkRequestAnswerInput,
  linkRequestDefaultAccess,
  linkRequestDisplay,
  linkRequestFailureMessage,
  linkRequestInitialMachine,
  type LinkRequestItem,
  linkRequestTarget,
  linkRequestTargetName,
  rankMachinesByHint,
} from "@kingscode/client-runtime/link-request";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@kingscode/client-runtime/state/runtime";
import {
  AuthAccessReadScope,
  AuthAccessWriteScope,
  type AuthMcpClientAccess,
  type EnvironmentId,
  type OrchestrationV2ProjectedTurnItem,
} from "@kingscode/contracts";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import { T, useGT, useMessages, Var } from "gt-react";
import { CheckIcon, LinkIcon, MinusIcon, XIcon } from "@phosphor-icons/react";
import { useId, useRef, useState } from "react";

import { useEnvironmentScope, usePreparedConnection } from "../../state/session";
import { useProjects, useThreadShells } from "../../state/entities";
import { canOpenPeerRoute, openPeerRoute } from "../../state/peerRoutes";
import { mintPairingCodeOn, peerOrigins, usePeerLinkEndpoints } from "../../state/peerPairingCode";
import { peerLinkEnvironment, useLinkableMachines } from "../../state/peerLinks";
import { useAtomCommand } from "../../state/use-atom-command";
import { accessConfig } from "../auth/ConnectAgentSurface";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { LinkAccessPicker } from "../settings/LinkAccessPicker";
import { LinkAddressWarning, LinkMachineBadge } from "../settings/LinkMachineSelect";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Dialog } from "../ui/dialog";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Radio, RadioGroup } from "../ui/radio-group";
import { WizardFooter, WizardHeader, WizardPanel, WizardPopup, WizardSteps } from "../ui/wizard";
import { WorkLogRow } from "./WorkLog";

/** Whether the agent left the machine for the user to pick. */
const picksMachine = (item: LinkRequestItem) =>
  item.environmentId === undefined && item.url === undefined;

/**
 * Inline card for a link an agent asked the user to make. The user picks the
 * access in a dialog; the pairing code lives only in that dialog's state and
 * the RPC payload, and is never logged, toasted, or persisted.
 */
export function LinkRequestCard(props: {
  readonly environmentId: EnvironmentId;
  readonly item: LinkRequestItem;
  readonly visibility: OrchestrationV2ProjectedTurnItem["visibility"];
}) {
  const { item } = props;
  const messages = useMessages();
  const display = linkRequestDisplay(
    item,
    props.visibility,
    (access: AuthMcpClientAccess) => messages(accessConfig[access].label),
    messages,
  );
  if (display.kind === "answered" || display.kind === "pending-elsewhere") {
    const Icon =
      display.kind === "pending-elsewhere"
        ? LinkIcon
        : display.outcome === "linked"
          ? CheckIcon
          : display.outcome === "failed"
            ? XIcon
            : MinusIcon;
    return (
      <WorkLogRow
        data-v2-item-type={item.type}
        icon={<Icon className="size-3.5 text-icon-muted" aria-hidden />}
        label={display.label}
      />
    );
  }
  return <PendingLinkRequest environmentId={props.environmentId} item={item} />;
}

function PendingLinkRequest(props: {
  readonly environmentId: EnvironmentId;
  readonly item: LinkRequestItem;
}) {
  const { item } = props;
  const gt = useGT();
  const messages = useMessages();
  const [open, setOpen] = useState(false);
  const [declining, setDeclining] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const answer = useAtomCommand(peerLinkEnvironment.answerRequest, {
    label: "decline link request",
    reportFailure: false,
    reportDefect: false,
  });
  const canAnswer = useAtomValue(
    peerLinkEnvironment.answerRequest.permissionAtom(props.environmentId),
  );
  const target = linkRequestTargetName(item, messages);

  const decline = async () => {
    const input = linkRequestAnswerInput(item, { type: "decline" });
    if (input === null) return;
    setDeclining(true);
    setError(null);
    const result = await answer({ environmentId: props.environmentId, input }).finally(() =>
      setDeclining(false),
    );
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      pipe(
        squashAtomCommandFailure(result),
        (failure) => linkRequestFailureMessage(failure, messages),
        setError,
      );
    }
  };

  return (
    <div
      data-v2-item-type={item.type}
      className="flex min-w-0 flex-col gap-3 rounded-xl border border-border/60 bg-card p-4"
    >
      <div className="flex min-w-0 flex-col gap-1">
        <p className="text-sm font-medium text-foreground">
          {item.url === undefined
            ? gt("Link a machine to this environment")
            : gt("Link {target} to this environment", { target })}
        </p>
        {item.reason.trim() ? <p className="text-sm text-muted-foreground">{item.reason}</p> : null}
      </div>
      {error !== null ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
      {canAnswer ? (
        <div className="flex min-w-0 items-center justify-end gap-2">
          <Button
            type="button"
            size="xs"
            variant="ghost-muted"
            disabled={declining}
            onClick={() => void decline()}
          >
            <T>Decline</T>
          </Button>
          <Button type="button" size="xs" disabled={declining} onClick={() => setOpen(true)}>
            {picksMachine(item) && !item.wantedThreadId
              ? gt("Choose machine…")
              : gt("Review link…")}
          </Button>
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">
          <T>Only a session that manages access here can answer this.</T>
        </p>
      )}
      <LinkRequestDialog
        environmentId={props.environmentId}
        item={item}
        open={open}
        onOpenChange={setOpen}
      />
    </div>
  );
}

/** The dialog's steps: where to link, then what agents may do there. */
type LinkStep = "machine" | "access";

function LinkRequestDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly item: LinkRequestItem;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const { item } = props;
  const gt = useGT();
  const messages = useMessages();
  const formId = useId();
  const pickMachine = picksMachine(item);
  const listed = useLinkableMachines(props.environmentId, props.open);
  const machines = rankMachinesByHint(listed, item.hint);
  // The thread the agent named, on whichever connected machine has it.
  const wantedId = item.wantedThreadId;
  const matches = useThreadShells(props.open && wantedId !== undefined).filter(
    (shell) =>
      shell.id === wantedId &&
      machines.some(
        (machine) => machine.connected && machine.environmentId === shell.environmentId,
      ),
  );
  // If machines share an ID (for example a restored backup), let the user disambiguate.
  const wanted = matches.length === 1 ? matches[0] : undefined;
  // Null until the user picks; until then the hint's best match is picked.
  const [choice, setChoice] = useState<string | null>(null);
  const [address, setAddress] = useState(item.url ?? "");
  const [access, setAccess] = useState<AuthMcpClientAccess>(() => linkRequestDefaultAccess(item));
  const [pairingCode, setPairingCode] = useState("");
  const [useProvidedCode, setUseProvidedCode] = useState(false);
  const [step, setStep] = useState<LinkStep | null>(null);
  const [busy, setBusy] = useState(false);
  // An empty string means the user explicitly chose all projects. Never infer a grant
  // from the requesting machine's account of what it was allowed to access before.
  const [project, setProject] = useState<string | null>(null);
  const [localCheckouts, setLocalCheckouts] = useState(false);
  // Machines this app could not open an SSH route to, so the dialog asks for an address instead.
  const [routeFailed, setRouteFailed] = useState<ReadonlySet<EnvironmentId>>(new Set());
  const [error, setError] = useState<string | null>(null);
  // Machines whose minting already failed, so the dialog asks for a code instead.
  const [mintFailed, setMintFailed] = useState<ReadonlySet<EnvironmentId>>(new Set());
  // Enter then a click can both run before a re-render; this guard is synchronous.
  const inFlight = useRef(false);
  const answer = useAtomCommand(peerLinkEnvironment.answerRequest, {
    label: "answer link request",
    // The failure cause holds the request, and with it the code; keep it out of the console.
    reportFailure: false,
    reportDefect: false,
  });
  const selected =
    choice ??
    (pickMachine && wanted ? wanted.environmentId : linkRequestInitialMachine(item, machines));
  const target = linkRequestTarget(item, machines, selected, messages);
  const targetName =
    target.kind === "machine" ? target.label : linkRequestTargetName(item, messages);
  // Without a catalog entry or an address, the name is the generic "a machine".
  const unnamed =
    item.url === undefined &&
    !(
      target.kind === "machine" &&
      machines.some((machine) => machine.environmentId === target.environmentId)
    );
  const targetId = target.kind === "machine" ? target.environmentId : null;
  const connected = Option.getOrNull(usePreparedConnection(targetId));
  const mayMint = useEnvironmentScope(targetId, AuthAccessWriteScope);
  const mayReadEndpoints = useEnvironmentScope(targetId, AuthAccessReadScope);
  const source = Option.getOrNull(usePreparedConnection(props.environmentId));
  const wantedProjectId =
    matches.find((shell) => shell.environmentId === targetId)?.projectId ?? null;
  const projects = useProjects().filter((entry) => entry.environmentId === targetId);
  const selectedProject = project ?? wantedProjectId;
  const projectTitle = projects.find((entry) => entry.id === selectedProject)?.title;
  const existing = machines.find((machine) => machine.environmentId === targetId)?.link;
  const replacesLink =
    target.kind === "machine" &&
    target.linked &&
    linkNeedsReplacement(existing, wantedProjectId, item.requestedAccess, item.addProjects);
  const useExisting = target.kind === "machine" && target.linked && !replacesLink;
  const inventory = usePeerLinkEndpoints(connected, props.open && !useExisting && mayReadEndpoints);
  const knownUrls = peerOrigins(
    [...inventory.urls, ...(target.kind === "machine" ? target.urls : [])],
    false,
  );
  const [manualUrl] = peerOrigins([address], true);
  // The desktop app can carry the link over the SSH connections it already has.
  const canRoute =
    targetId !== null && !routeFailed.has(targetId) && canOpenPeerRoute(source, connected);
  const needsAddress =
    target.kind === "address" || (target.kind === "machine" && knownUrls.length === 0 && !canRoute);
  // This client mints a code there when it is connected with a session that may
  // create pairing links, and only for its own addresses: anything can answer
  // as that machine at one typed in, so that one gets a code the user fetched.
  const canMint =
    targetId !== null &&
    !needsAddress &&
    connected?.descriptor?.capabilities.peerLinkPairingCodes === true &&
    mayMint &&
    !mintFailed.has(targetId);
  const autoMint = canMint && !useProvidedCode;
  const asksAddress =
    needsAddress && (item.url === undefined || peerOrigins([item.url], true).length === 0);
  // A named machine with an address it answers at has nothing to choose before access.
  const steps: ReadonlyArray<LinkStep> =
    pickMachine || asksAddress ? ["machine", "access"] : ["access"];
  const initial = wantedProjectId !== null && canMint && !useExisting ? "access" : "machine";
  const current: LinkStep = steps.includes(step ?? initial) ? (step ?? initial) : "access";
  const machineReady =
    target.kind !== "none" &&
    (useExisting || (!inventory.pending && (!needsAddress || manualUrl !== undefined)));
  const ready =
    machineReady &&
    (useExisting ||
      (autoMint
        ? selectedProject === "" || projectTitle !== undefined
        : pairingCode.trim().length > 0));

  const reset = () => {
    setChoice(null);
    setAddress(item.url ?? "");
    setAccess(linkRequestDefaultAccess(item));
    setPairingCode("");
    setUseProvidedCode(false);
    setProject(null);
    setLocalCheckouts(false);
    setStep(null);
    setError(null);
  };

  // Every close resets, so a reopened dialog never shows the last answer or its pairing code.
  const close = () => {
    props.onOpenChange(false);
    reset();
  };

  // Settles to the answer to send, an error to show, or nothing to do.
  const prepareAnswer = async () => {
    if (target.kind === "none") return null;
    if (useExisting) {
      return linkRequestAnswerInput(item, {
        type: "use-existing",
        environmentId: target.environmentId,
      });
    }
    let routeUrl: string | null = null;
    if (canRoute && source !== null && connected !== null && targetId !== null) {
      routeUrl = await openPeerRoute(source, connected).catch(() => null);
      if (routeUrl === null && knownUrls.length === 0) {
        setRouteFailed((failed) => new Set(failed).add(targetId));
        setStep("machine");
        setError(
          gt(
            "Could not open the SSH route. Update both machines and check SSH forwarding, or enter a reachable address.",
          ),
        );
        return null;
      }
    }
    let code = pairingCode;
    if (autoMint && targetId !== null) {
      if (selectedProject === null) return null;
      const minted = await mintPairingCodeOn(targetId, access, {
        projectIds: selectedProject === "" ? null : [selectedProject],
        // Read-only links run nothing, so a box ticked before lowering the access is dropped.
        workspace:
          localCheckouts && access !== "read-only" ? "local-and-worktree" : "worktree-only",
      });
      if (Result.isFailure(minted)) {
        setMintFailed((failed) => new Set(failed).add(targetId));
        setError(linkRequestFailureMessage(minted.failure, messages));
        return null;
      }
      code = minted.success;
    }
    const urls =
      needsAddress && manualUrl !== undefined
        ? [manualUrl]
        : routeUrl === null
          ? knownUrls
          : [routeUrl, ...knownUrls].slice(0, 8);
    const destination =
      target.kind === "machine" ? { ...target, urls } : manualUrl && { url: manualUrl };
    return destination
      ? linkRequestAnswerInput(item, {
          type: "link",
          target: destination,
          access,
          pairingCode: code,
        })
      : null;
  };

  const submit = async () => {
    if (inFlight.current || !ready) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    const input = await prepareAnswer();
    const result =
      input === null ? null : await answer({ environmentId: props.environmentId, input });
    inFlight.current = false;
    setBusy(false);
    if (result === null) return;
    if (result._tag === "Success") {
      // The card switches to its answered row once the item updates.
      close();
    } else if (!isAtomCommandInterrupted(result)) {
      pipe(
        squashAtomCommandFailure(result),
        (failure) => linkRequestFailureMessage(failure, messages),
        setError,
      );
    }
  };

  // The machine step ends the dialog when the machine is linked here already.
  const finishesHere = current === "access" || useExisting;

  return (
    <Dialog
      open={props.open}
      onOpenChange={(next) => {
        // An answer that lands after a close would still link, and would close a reopened dialog.
        if (!next && busy) return;
        if (next) props.onOpenChange(true);
        else close();
      }}
    >
      <WizardPopup>
        <WizardHeader
          title={
            pickMachine || unnamed ? gt("Link a machine") : gt("Link {targetName}", { targetName })
          }
          description={gt(
            "Linking resumes this thread and gives agents here ongoing access to the projects you choose. Revoke access in Sharing & access on the other machine.",
          )}
        >
          {steps.length > 1 && !useExisting ? (
            <WizardSteps
              steps={[
                gt("Machine", { $context: "wizard step title" }),
                gt("Access", { $context: "wizard step title" }),
              ]}
              currentStep={steps.indexOf(current)}
              summaries={[target.kind === "none" ? null : targetName, null]}
              showSummaries
              isStepDisabled={(index) => busy || (index === 1 && !machineReady)}
              onStepChange={(index) => {
                const next = steps[index];
                if (next !== undefined) setStep(next);
              }}
            />
          ) : null}
        </WizardHeader>
        <WizardPanel holdHeight={busy}>
          <form
            id={formId}
            className="space-y-4"
            autoComplete="off"
            onSubmit={(event) => {
              event.preventDefault();
              if (finishesHere) void submit();
              else if (machineReady) {
                setChoice(selected);
                setStep("access");
              }
            }}
          >
            {current === "machine" ? (
              <>
                {pickMachine ? (
                  <MachinePicker
                    machines={machines}
                    value={selected}
                    disabled={busy}
                    onChange={(next) => {
                      if (next !== selected) {
                        setPairingCode("");
                        setUseProvidedCode(false);
                        setProject(null);
                        setLocalCheckouts(false);
                        setAccess("read-only");
                      }
                      setChoice(next);
                      setError(null);
                    }}
                  />
                ) : null}
                {asksAddress ? (
                  <label className="block space-y-1.5">
                    <span className="block text-xs font-medium text-foreground">
                      <T>Address</T>
                    </span>
                    <Input
                      value={address}
                      aria-invalid={address.trim().length > 0 && manualUrl === undefined}
                      onChange={(event) => setAddress(event.target.value)}
                      placeholder="https://machine.tailnet.ts.net"
                      disabled={busy}
                      nativeInput
                      spellCheck={false}
                    />
                    {target.kind === "machine" ? (
                      <span className="block text-xs text-muted-foreground">
                        {unnamed ? (
                          <T>
                            This app has no address for a machine that another machine can reach.
                            Enter its https or Tailscale address.
                          </T>
                        ) : (
                          <T>
                            This app has no address for <Var>{target.label}</Var> that another
                            machine can reach. Enter its https or Tailscale address.
                          </T>
                        )}
                      </span>
                    ) : null}
                  </label>
                ) : null}
                {asksAddress ? <LinkAddressWarning address={address} /> : null}
              </>
            ) : (
              <>
                {item.url !== undefined && target.kind === "machine" ? (
                  <p className="truncate text-xs text-muted-foreground">{item.url}</p>
                ) : null}
                {useExisting ? null : (
                  <>
                    {needsAddress ? <LinkAddressWarning address={address} /> : null}
                    {canMint ? (
                      <label className="flex items-center gap-2 text-sm">
                        <Checkbox
                          checked={useProvidedCode}
                          disabled={busy}
                          onCheckedChange={setUseProvidedCode}
                        />
                        <T>Use a pairing code I already have</T>
                      </label>
                    ) : null}
                    {autoMint ? null : (
                      <label className="block space-y-1.5">
                        <span className="block text-xs font-medium text-foreground">
                          <T>Pairing code</T>
                        </span>
                        <Input
                          value={pairingCode}
                          onChange={(event) => setPairingCode(event.target.value)}
                          placeholder={gt("Paste the code")}
                          disabled={busy}
                          autoComplete="one-time-code"
                          nativeInput
                          spellCheck={false}
                        />
                        <span className="block text-xs text-muted-foreground">
                          {unnamed ? (
                            <T>
                              On the other machine, go to Settings → Sharing & access → Authorized
                              clients → Pair peer, then paste its code here.
                            </T>
                          ) : (
                            <T>
                              On <Var>{targetName}</Var>, go to Settings → Sharing & access →
                              Authorized clients → Pair peer, then paste its code here.
                            </T>
                          )}
                        </span>
                      </label>
                    )}
                    {autoMint ? (
                      <div className="space-y-1.5">
                        <span className="block text-xs font-medium">
                          <T>Share projects</T>
                        </span>
                        <Select
                          value={selectedProject}
                          disabled={busy}
                          onValueChange={(next) => setProject(next)}
                        >
                          <SelectTrigger aria-label={gt("Share projects")}>
                            <SelectValue>
                              {selectedProject === ""
                                ? gt("All projects")
                                : (projectTitle ?? gt("Choose a project"))}
                            </SelectValue>
                          </SelectTrigger>
                          <SelectPopup alignItemWithTrigger={false}>
                            {projects.map((entry) => (
                              <SelectItem key={entry.id} value={entry.id}>
                                {entry.title}
                              </SelectItem>
                            ))}
                            <SelectItem value="">
                              <T>All projects</T>
                            </SelectItem>
                          </SelectPopup>
                        </Select>
                      </div>
                    ) : null}
                    {item.requestedAccess && item.requestedAccess !== "read-only" ? (
                      <p className="text-xs text-muted-foreground">
                        {gt("The agent requested {level} to start or message threads.", {
                          level: messages(accessConfig[item.requestedAccess].label),
                        })}
                      </p>
                    ) : null}
                    {item.addProjects ? (
                      <p className="text-xs text-muted-foreground">
                        <T>
                          The agent wants to add folders there as projects. To allow it, share all
                          projects and choose Full access.
                        </T>
                      </p>
                    ) : null}
                    <LinkAccessPicker value={access} onChange={setAccess} disabled={busy} />
                    {autoMint && access !== "read-only" ? (
                      <label className="flex items-start gap-2 text-sm">
                        <Checkbox
                          checked={localCheckouts}
                          disabled={busy}
                          onCheckedChange={setLocalCheckouts}
                        />
                        <span className="grid gap-0.5">
                          <span>
                            <T>Also allow execution in local checkouts</T>
                          </span>
                          <span className="text-xs text-muted-foreground">
                            <T>
                              Needed for folders that are not Git repositories. Otherwise each
                              thread works in its own worktree.
                            </T>
                          </span>
                        </span>
                      </label>
                    ) : null}
                    {replacesLink ? (
                      <p className="text-xs text-muted-foreground">
                        <T>
                          This replaces the existing link. Review the new project and access
                          settings before continuing.
                        </T>
                      </p>
                    ) : null}
                    {autoMint ? null : (
                      <p className="text-xs text-muted-foreground">
                        <T>Choose the access level used to create the pairing code.</T>
                      </p>
                    )}
                  </>
                )}
              </>
            )}
            {useExisting ? (
              <p className="text-xs text-muted-foreground">
                <T>
                  This environment is already linked to <Var>{targetName}</Var>. The agent can use
                  that link as it is; change its access in Settings → Environments.
                </T>
              </p>
            ) : null}
            {error !== null ? (
              <p role="alert" className="text-xs text-destructive">
                {error}
              </p>
            ) : null}
          </form>
        </WizardPanel>
        <WizardFooter>
          {current === "access" && steps.length > 1 ? (
            <Button
              variant="outline"
              type="button"
              disabled={busy}
              onClick={() => {
                setStep("machine");
                setError(null);
              }}
            >
              <T>Back</T>
            </Button>
          ) : (
            <Button variant="outline" type="button" disabled={busy} onClick={close}>
              <T>Cancel</T>
            </Button>
          )}
          <Button
            form={formId}
            type="submit"
            disabled={busy || (finishesHere ? !ready : !machineReady)}
          >
            {busy
              ? gt("Linking…")
              : useExisting
                ? gt("Use this link")
                : finishesHere
                  ? gt("Link", { $context: "verb, button that links two machines" })
                  : gt("Continue")}
          </Button>
        </WizardFooter>
      </WizardPopup>
    </Dialog>
  );
}

/** The user's other machines, best match for the agent's hint first, then an address. */
function MachinePicker(props: {
  readonly machines: ReadonlyArray<LinkableMachine>;
  readonly value: string | null;
  readonly disabled: boolean;
  readonly onChange: (value: string) => void;
}) {
  const gt = useGT();
  const labelId = useId();
  return (
    <div className="space-y-2">
      <span id={labelId} className="block text-xs font-medium">
        {gt("Machine", { $context: "label for a list of machines to choose from" })}
      </span>
      <RadioGroup
        aria-labelledby={labelId}
        value={props.value}
        disabled={props.disabled}
        onValueChange={(next) => props.onChange(next as string)}
      >
        {props.machines.map((machine) => (
          <label
            key={machine.environmentId}
            className="flex cursor-pointer items-center gap-2.5 rounded-lg border px-3 py-2 text-sm"
          >
            <Radio value={machine.environmentId} />
            <EnvironmentMachineIcon
              kind={machine.machine}
              className="size-4 shrink-0 text-muted-foreground"
            />
            <span className="min-w-0 flex-1 truncate font-medium">{machine.label}</span>
            <LinkMachineBadge machine={machine} />
          </label>
        ))}
        <label className="flex cursor-pointer items-center gap-2.5 rounded-lg border px-3 py-2 text-sm">
          <Radio value={ANOTHER_ADDRESS} />
          <span className="min-w-0 flex-1 font-medium">
            <T>Another address…</T>
          </span>
        </label>
      </RadioGroup>
    </div>
  );
}
