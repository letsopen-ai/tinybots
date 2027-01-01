import { useState, type ReactNode } from "react";
import type { AgentUsageId, ApiMachineAgentUsage } from "@tinybots/protocol";
import { Radio, RadioGroup } from "react-aria-components";
import { useAppState, useAppStore } from "@/lib/AppContext";
import {
  type Bot,
  botHasNoComputer,
  formatMachineLastSeen,
  type Machine,
  machineConnectionStatus,
} from "@/lib/api";
import { useResolvedScheme } from "@/lib/appearance";
import { type ComputerArt, botsUsingMachine, computerArt } from "@/lib/selectors";
import { getBotComputers, getPinnedMachine } from "@/lib/store";
import { avatarForTheme, deckAccent, getBotTheme } from "@/lib/theme";
import { OutlawAvatar } from "../OutlawAura";
import { cn } from "@/lib/utils";
import { ChromeIcon } from "../Art";
import { ComputerGraphic } from "../ComputerGraphic";
import { Icon } from "../Icon";
import { DeckSectionBox, useMore, useNow, useOffline } from "./parts";

const AUTO = "auto";
const NONE = "none";
const MACHINE = "machine:";
const TILES = 6;
const FACES = 3;

const AGENT_LABELS: Record<AgentUsageId, string> = {
  codex: "Codex",
  claude: "Claude",
  antigravity: "Antigravity",
  opencode: "opencode",
  pi: "Pi",
  grok: "Grok Build",
};

const LABEL_TO_AGENT_ID: Record<string, AgentUsageId> = {
  codex: "codex",
  claude: "claude",
  antigravity: "antigravity",
  opencode: "opencode",
  pi: "pi",
  grok: "grok",
  "grok build": "grok",
};

interface AgentPillModel {
  agentId: AgentUsageId;
  name: string;
  pillText: string;
  tone: "neutral" | "warn" | "err";
  effectiveStatus: "ok" | "low" | "exhausted" | "unknown";
  ready: "yes" | "not_installed" | "signed_out" | "unknown";
  usage: ApiMachineAgentUsage | null;
  resetAt: number | null;
}

function formatClockTime(epochMs: number): string {
  try {
    return new Intl.DateTimeFormat(undefined, {
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(new Date(epochMs));
  } catch {
    const date = new Date(epochMs);
    return `${String(date.getUTCHours()).padStart(2, "0")}:${String(date.getUTCMinutes()).padStart(2, "0")}`;
  }
}

function formatAge(measuredAt: number, now: number): string {
  const mins = Math.max(0, Math.round((now - measuredAt) / 60_000));
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.round(mins / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

function formatTokenCount(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}k`;
  return String(tokens);
}

function machineAgentIds(machine: Machine): AgentUsageId[] {
  const ids: AgentUsageId[] = [];
  const seen = new Set<AgentUsageId>();
  for (const id of machine.agentIds ?? []) {
    if (!seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  for (const label of machine.agentNames ?? []) {
    const id = LABEL_TO_AGENT_ID[label.toLowerCase()];
    if (id && !seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  for (const entry of machine.agentUsage ?? []) {
    if (!seen.has(entry.agentId)) {
      seen.add(entry.agentId);
      ids.push(entry.agentId);
    }
  }
  return ids;
}

function buildAgentPill(
  agentId: AgentUsageId,
  usage: ApiMachineAgentUsage | null,
  now: number,
): AgentPillModel {
  const name = AGENT_LABELS[agentId];
  if (!usage) {
    return {
      agentId,
      name,
      pillText: name,
      tone: "neutral",
      effectiveStatus: "unknown",
      ready: "unknown",
      usage: null,
      resetAt: null,
    };
  }
  const expiredExhausted =
    usage.status === "exhausted" && usage.resetAt !== null && usage.resetAt <= now;
  const effectiveStatus = expiredExhausted ? "unknown" : usage.status;
  const resetAt = expiredExhausted ? null : usage.resetAt;
  if (usage.ready === "signed_out") {
    return {
      agentId,
      name,
      pillText: `${name} · sign in`,
      tone: "err",
      effectiveStatus,
      ready: usage.ready,
      usage,
      resetAt,
    };
  }
  if (usage.ready === "not_installed") {
    return {
      agentId,
      name,
      pillText: `${name} · missing`,
      tone: "err",
      effectiveStatus,
      ready: usage.ready,
      usage,
      resetAt,
    };
  }
  if (effectiveStatus === "exhausted") {
    return {
      agentId,
      name,
      pillText: resetAt !== null ? `${name} · back ${formatClockTime(resetAt)}` : `${name} · limit`,
      tone: "err",
      effectiveStatus,
      ready: usage.ready,
      usage,
      resetAt,
    };
  }
  if (effectiveStatus === "low") {
    return {
      agentId,
      name,
      pillText: `${name} · low`,
      tone: "warn",
      effectiveStatus,
      ready: usage.ready,
      usage,
      resetAt,
    };
  }
  return {
    agentId,
    name,
    pillText: name,
    tone: "neutral",
    effectiveStatus,
    ready: usage.ready,
    usage,
    resetAt,
  };
}

function agentDetailText(pill: AgentPillModel, now: number): string {
  const usage = pill.usage;
  if (!usage) {
    return "Not reported";
  }
  const age = formatAge(usage.measuredAt, now);
  if (pill.ready === "signed_out") {
    return `Sign in on this computer · ${age}`;
  }
  if (pill.ready === "not_installed") {
    return `Not installed on this computer · ${age}`;
  }
  if (pill.effectiveStatus === "exhausted") {
    const until = pill.resetAt !== null ? ` · resets ${formatClockTime(pill.resetAt)}` : "";
    return `Hit its limit during a Work${until} · ${age}`;
  }
  if (pill.effectiveStatus === "low") {
    const pct = usage.remainingPct !== null ? ` (~${usage.remainingPct}% left)` : "";
    const until = pill.resetAt !== null ? ` · resets ${formatClockTime(pill.resetAt)}` : "";
    return `Running low${pct}${until} · ${age}`;
  }
  if (usage.source === "manual") {
    return `Marked available · ${age}`;
  }
  if (pill.effectiveStatus === "ok") {
    return `Available · ${age}`;
  }
  return "Not reported";
}

/** A computer drawing; bots using it look out of its screen. */
function Computer({
  art,
  bots,
  os,
  off = false,
}: {
  art: ComputerArt;
  bots: Bot[];
  os?: string | null;
  off?: boolean;
}) {
  const scheme = useResolvedScheme();
  return (
    <ComputerGraphic art={art} os={os} off={off}>
      {bots.slice(0, FACES).map((bot) => {
        const theme = getBotTheme(bot.theme).id;
        return (
          <OutlawAvatar key={bot.id} outlaw={bot.outlawMode} size="xs">
            <span style={{ background: deckAccent(theme, scheme).fill }}>
              <img
                src={
                  bot.outlawMode
                    ? avatarForTheme(bot.theme, true)
                    : `/assets/bots/${theme}/idle-static.webp`
                }
                alt=""
                loading="lazy"
                decoding="async"
              />
            </span>
          </OutlawAvatar>
        );
      })}
    </ComputerGraphic>
  );
}

function names(bots: Bot[]): string {
  if (bots.length === 1) return `${bots[0]!.name} is using it`;
  if (bots.length === 2) return `${bots[0]!.name} and ${bots[1]!.name} are using it`;
  return `${bots.length} bots are using it`;
}

export function DeckComputers({ bot }: { bot: Bot }) {
  const state = useAppState();
  const store = useAppStore();
  const offline = useOffline();
  const now = useNow(60_000);
  const computers = getBotComputers(state, bot.id);
  const pin = getPinnedMachine(state, bot);
  const choice = botHasNoComputer(bot) ? NONE : pin ? MACHINE + pin.id : AUTO;
  const { shown, button } = useMore(computers, TILES);
  const [selectedPill, setSelectedPill] = useState<{
    machineId: string;
    agentId: AgentUsageId;
  } | null>(null);
  const [resetting, setResetting] = useState(false);
  const [resetError, setResetError] = useState<string | null>(null);

  function choose(value: string): void {
    if (value === choice) return;
    if (value === AUTO) store.chooseComputer(bot.id, { kind: "auto" });
    else if (value === NONE) store.chooseComputer(bot.id, { kind: "none" });
    else store.chooseComputer(bot.id, { kind: "machine", machineId: value.slice(MACHINE.length) });
  }

  function togglePill(machineId: string, agentId: AgentUsageId): void {
    setResetError(null);
    setSelectedPill((prev) =>
      prev && prev.machineId === machineId && prev.agentId === agentId
        ? null
        : { machineId, agentId },
    );
  }

  async function markAvailable(machineId: string, agentId: AgentUsageId): Promise<void> {
    if (!store.resetMachineAgentUsage || resetting) return;
    setResetting(true);
    setResetError(null);
    const err = await store.resetMachineAgentUsage(machineId, agentId);
    setResetting(false);
    if (err) {
      setResetError(err);
    }
  }

  function tile(
    value: string,
    name: string,
    art: ReactNode,
    status: ReactNode,
    footer?: ReactNode,
  ) {
    const selected = value === choice;
    const individual = value.startsWith(MACHINE);
    return (
      <Radio key={value} value={value} className="dkTile">
        {art}
        <b>{name}</b>
        {status}
        {footer}
        {selected && individual ? <span className="srOnly">Pinned for {bot.name}</span> : null}
        <span className={cn("dkPick", individual && "isPin")} aria-hidden="true">
          {selected ? (
            individual ? (
              <img
                src="/assets/computers/pin.webp"
                alt=""
                loading="lazy"
                decoding="async"
              />
            ) : (
              <Icon name="check" size={15} />
            )
          ) : null}
        </span>
      </Radio>
    );
  }

  function machineTile(machine: Machine) {
    const status = machineConnectionStatus(machine);
    const using = botsUsingMachine(state, machine.id, bot.id);
    const usageByAgent = new Map(
      (machine.agentUsage ?? []).map((entry) => [entry.agentId, entry] as const),
    );
    const pills = machineAgentIds(machine).map((agentId) =>
      buildAgentPill(agentId, usageByAgent.get(agentId) ?? null, now),
    );
    const agentPills =
      pills.length > 0 ? (
        <div
          className="dkAgentPills"
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => event.stopPropagation()}
        >
          {pills.map((pill) => {
            const active =
              selectedPill?.machineId === machine.id && selectedPill.agentId === pill.agentId;
            return (
              <button
                key={pill.agentId}
                type="button"
                className={cn(
                  "dkAgentPill",
                  pill.tone === "warn" && "isWarn",
                  pill.tone === "err" && "isErr",
                  active && "isActive",
                )}
                aria-expanded={active}
                onClick={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  togglePill(machine.id, pill.agentId);
                }}
              >
                {pill.pillText}
              </button>
            );
          })}
        </div>
      ) : null;

    return tile(
      MACHINE + machine.id,
      machine.name,
      <Computer
        art={computerArt(machine)}
        os={machine.os}
        bots={using}
        off={status === "disconnected"}
      />,
      <span className={cn("dkStat", status === "connected" && "isOn")}>
        <i className={cn("workingDot", using.length === 0 && "isStill")} aria-hidden="true" />
        {using.length > 0
          ? names(using)
          : status === "connected"
            ? "Connected"
            : status === "disconnected"
              ? (formatMachineLastSeen(machine, now) ?? "Not connected")
              : "Checking…"}
      </span>,
      agentPills,
    );
  }

  const expandedMachine = selectedPill
    ? computers.find((m) => m.id === selectedPill.machineId) ?? null
    : null;
  const expandedPill =
    expandedMachine && selectedPill
      ? buildAgentPill(
          selectedPill.agentId,
          (expandedMachine.agentUsage ?? []).find((e) => e.agentId === selectedPill.agentId) ??
            null,
          now,
        )
      : null;

  const connected = computers.filter((machine) => machineConnectionStatus(machine) === "connected");
  const unavailable = state.machinesAvailable === false;

  return (
    <DeckSectionBox
      icon="computers"
      title="Computers"
      className="dkComputers"
      action={
        computers.length > 0 ? (
          <button type="button" className="dkText" onClick={() => store.openBotComputers(bot.id)}>
            Manage
          </button>
        ) : null
      }
    >
      {computers.length === 0 ? (
        <>
          <p className="dkEmpty">
            {unavailable
              ? "Computers aren’t available on this server yet."
              : state.machines.length > 0
                ? `${bot.name} isn’t allowed on any computer yet.`
                : `No computers yet. Add one and ${bot.name} can work on it.`}
          </p>
          {unavailable ? null : (
            <button
              type="button"
              className="pill"
              onClick={() =>
                state.machines.length > 0
                  ? store.openAppSettings("computers")
                  : store.openRoot({ name: "pair" })
              }
            >
              {state.machines.length > 0 ? "Open computers" : "Add computer"}
            </button>
          )}
        </>
      ) : (
        <>
          <RadioGroup
            className="dkTiles"
            aria-label={`Computer for ${bot.name}`}
            value={choice}
            isDisabled={offline}
            onChange={choose}
          >
            {tile(
              AUTO,
              `Let ${bot.name} choose`,
              <span className="dkPair" aria-hidden="true">
                <Computer art="desktop" bots={[]} />
                <Computer art="laptop" bots={[bot]} />
              </span>,
              <span className="dkStat">
                {connected.length > 0 ? "Any connected" : "None connected now"}
              </span>,
            )}
            {shown.map(machineTile)}
            {tile(
              NONE,
              "No computer",
              <span className="dkPc" aria-hidden="true">
                <ChromeIcon name="chat" size={72} />
              </span>,
              <span className="dkStat">Chat only</span>,
            )}
          </RadioGroup>
          {expandedMachine && expandedPill ? (
            <div className="dkAgentDetail" role="region" aria-label={`${expandedMachine.name} ${expandedPill.name} status`}>
              <div className="dkAgentDetailHead">
                <b>
                  {expandedMachine.name} · {expandedPill.name}
                </b>
                <button
                  type="button"
                  className="dkText"
                  onClick={() => setSelectedPill(null)}
                  aria-label="Close agent status"
                >
                  Close
                </button>
              </div>
              <p className="dkAgentDetailMeta">
                {agentDetailText(expandedPill, now)}
                {expandedPill.usage?.usedTokens
                  ? ` · ${formatTokenCount(expandedPill.usage.usedTokens)} tokens used by tinybots (24h)`
                  : ""}
              </p>
              {resetError ? <p className="dkAgentDetailErr">{resetError}</p> : null}
              {expandedPill.effectiveStatus === "exhausted" && store.resetMachineAgentUsage ? (
                <div className="dkAgentDetailActions">
                  <button
                    type="button"
                    className="pill"
                    disabled={offline || resetting}
                    onClick={() => void markAvailable(expandedMachine.id, expandedPill.agentId)}
                  >
                    {resetting ? "Marking…" : "Mark available"}
                  </button>
                </div>
              ) : null}
            </div>
          ) : null}
          {button}
        </>
      )}
    </DeckSectionBox>
  );
}
