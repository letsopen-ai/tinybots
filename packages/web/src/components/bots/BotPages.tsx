import { useEffect, useId, useState } from "react";
import { Dialog, Modal, ModalOverlay } from "react-aria-components";
import { MAX_BOT_NAME_CHARS, MAX_BOT_PERSONALITY_CHARS, MAX_MEMORY_CHARS } from "@tinybots/protocol";
import { Button } from "@/components/ui/button";
import { useAppState, useAppStore } from "@/lib/AppContext";
import { usePasskeyPromptOpen } from "@/lib/passkey-prompt";
import {
  botHasNoComputer,
  CLOUD_CONNECTION_IDS,
  canUseMachine,
  type Machine,
  computersForBot,
  hasCliAccess,
  machineToolSummary,
  modelLabelForBot,
  statusOf,
  type Bot,
  type BotSettingsPage,
  type CloudConnectionId,
  type MemoryItem,
  type ModelConnection,
} from "@/lib/api";
import { soulDraft, soulDraftLocks, soulDraftProblem, soulDraftText } from "@/lib/soul-draft";
import { avatarForTheme, getBotTheme } from "@/lib/theme";
import { cn } from "@/lib/utils";
import { ChromeIcon, type ChromeIconName } from "../Art";
import { BotActor } from "../BotActor";
import { MachineStatus } from "../BotBits";
import { askingReadTools, ReadTools, ToolNotes } from "../ReadTools";
import { StepRules } from "../StepRules";
import { Icon } from "../Icon";
import { OutlawAvatar, OutlawPill } from "../OutlawAura";
import { LineupBotPicker } from "../LineupBotPicker";
import { RoutinesScreen } from "../screens/RoutinesScreens";
import { DreamStatus } from "./DreamStatus";
import { SoulEditor } from "./SoulEditor";
import { SoulHistory } from "./SoulHistory";
import {
  MemoryFull,
  MemoryRow,
  isGlobalMemory,
  useNewMemory,
  type MemoryKind,
} from "./SharedMemoryScreen";

export const BOT_SETTINGS_PAGES: ReadonlyArray<{
  page: BotSettingsPage;
  label: string;
  icon: ChromeIconName;
}> = [
  { page: "identity", label: "Identity", icon: "chat" },
  { page: "model", label: "Model", icon: "model" },
  { page: "memory", label: "Memory", icon: "memory" },
  { page: "access", label: "Access", icon: "permissions" },
  { page: "routines", label: "Routines", icon: "routines" },
  { page: "limits", label: "Run limits", icon: "usage" },
];

export function botSettingsPageLabel(page: BotSettingsPage): string {
  return BOT_SETTINGS_PAGES.find((item) => item.page === page)?.label ?? "Identity";
}

const MEMORY_KINDS: readonly MemoryKind[] = ["preference", "fact", "convention"];
const POLICIES: ReadonlyArray<{ value: string; label: string }> = [
  { value: "off", label: "Off" },
  { value: "ask", label: "Ask" },
  { value: "allow", label: "Allow" },
];

/** Limits text by Unicode code points, matching the server and the counter. */
function clampCodePoints(value: string, max: number): string {
  const chars = [...value];
  return chars.length > max ? chars.slice(0, max).join("") : value;
}

function connectionUsable(connection: ModelConnection): boolean {
  return (
    connection.apiStatus === "ready" ||
    connection.apiStatus === "connected" ||
    connection.apiStatus === "key_stored" ||
    (!connection.apiStatus &&
      connection.state !== "off" &&
      connection.state !== "settings")
  );
}

function currentModel(connection: ModelConnection): string {
  return connection.model ?? connection.config?.modelId ?? "Default model";
}

function IdentityPage({ bot }: { bot: Bot }) {
  const state = useAppState();
  const store = useAppStore();
  const screen = state.modalStack.at(-1);
  const startAtHistory = screen?.name === "bots" && "soulHistory" in screen;
  const [name, setName] = useState(bot.name);
  const [personality, setPersonality] = useState(bot.personality);
  const [sections, setSections] = useState(() => soulDraft(bot.soul, bot.soulLocks ?? []));
  /** The soul this draft started from. */
  const [base, setBase] = useState({ botId: bot.id, soul: bot.soul, version: bot.soulVersion });
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setName(bot.name);
    setPersonality(bot.personality);
    setMessage("");
  }, [bot.id, bot.name, bot.personality]);

  const soul = soulDraftText(sections);
  const problem = soulDraftProblem(sections);
  const stale =
    base.botId === bot.id &&
    base.soul !== bot.soul &&
    soul !== base.soul &&
    soul.trim() !== bot.soul;

  function loadSoul(): void {
    setSections(soulDraft(bot.soul, bot.soulLocks ?? []));
    setBase({ botId: bot.id, soul: bot.soul, version: bot.soulVersion });
  }

  // A newer soul replaces the text here, unless the owner is in the middle of an edit.
  const locks = JSON.stringify(bot.soulLocks ?? []);
  useEffect(() => {
    if (!stale) loadSoul();
  }, [bot.id, bot.soul, bot.soulVersion, locks]);

  async function save(): Promise<void> {
    if (problem || !soul.trim()) {
      setMessage(problem ?? "Write a soul first.");
      return;
    }
    if (stale) return;
    setBusy(true);
    const nextName = name.trim();
    const saved = await Promise.resolve(
      store.saveSoul(bot.id, {
        personality,
        soul,
        soulVersion: base.version,
        soulLocks: soulDraftLocks(sections),
      }),
    );
    if (saved && nextName && nextName !== bot.name) {
      const renamed = await Promise.resolve(store.renameBot(bot.id, nextName));
      if (!renamed) {
        setBusy(false);
        setMessage("Enter a name to save.");
        return;
      }
    }
    setBusy(false);
    setMessage(saved ? "Identity saved." : "Could not save the soul. Check the length limits.");
  }

  const personalityCount = [...personality].length;

  return (
    <div className="botPage">
      <div className="botPagePreview">
        <OutlawAvatar outlaw={bot.outlawMode} size="lg" shape="rounded">
          <BotActor
            botId={getBotTheme(bot.theme).id}
            mode="idle"
            className="botPagePreviewActor"
          />
        </OutlawAvatar>
        <div className="grow">
          <b>
            {name.trim() || bot.name}
            {bot.outlawMode ? <OutlawPill /> : null}
          </b>
          <small>{personality.trim() || "Assistant"}</small>
          <span className="botPageChip">{getBotTheme(bot.theme).label}</span>
        </div>
      </div>

      <label className="botPageField">
        <span>Bot name</span>
        <input
          aria-label="Bot name"
          maxLength={MAX_BOT_NAME_CHARS}
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
      </label>

      <label className="botPageField">
        <span>Personality</span>
        <input
          aria-label="Bot personality"
          maxLength={MAX_BOT_PERSONALITY_CHARS}
          placeholder="A few words about how this bot feels"
          value={personality}
          onChange={(event) =>
            setPersonality(clampCodePoints(event.target.value, MAX_BOT_PERSONALITY_CHARS))
          }
        />
        <small className="botPageCount">
          {personalityCount} / {MAX_BOT_PERSONALITY_CHARS}
        </small>
      </label>

      <div className="botPageSection">Plush &amp; accent</div>
      <LineupBotPicker
        value={bot.theme}
        onChange={(theme) => store.setTheme(bot.id, theme)}
        ariaLabel={`Theme for ${bot.name}`}
      />

      <SoulEditor key={bot.id} sections={sections} onChange={setSections} />

      {stale ? (
        <div className="botPageStatus" role="status">
          The soul changed while you were writing. Your text is still here, but saving it would undo
          that change.{" "}
          <Button className="pill" onPress={loadSoul}>
            Show the new soul
          </Button>
        </div>
      ) : null}
      {message ? (
        <p className="botPageStatus" role="status">
          {message}
        </p>
      ) : null}
      <div className="botPageActions">
        <Button
          className="pill primary"
          onPress={() => void save()}
          isDisabled={busy || stale || !soul.trim()}
        >
          Save changes
        </Button>
      </div>

      <SoulHistory bot={bot} startOpen={startAtHistory} />

      <DeleteBot key={bot.id} bot={bot} />
    </div>
  );
}

function DeleteBot({ bot }: { bot: Bot }) {
  const store = useAppStore();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function remove(): Promise<void> {
    setBusy(true);
    setError("");
    // When this works, the bot is gone and this page closes by itself.
    setError((await store.deleteBot(bot.id)) ?? "");
    setBusy(false);
  }

  if (!confirming) {
    return (
      <Button className="pill wide danger" onPress={() => setConfirming(true)}>
        Delete bot
      </Button>
    );
  }
  return (
    <div className="notice" role="alert">
      <b>Delete {bot.name}?</b> This stops its work and deletes its chats, memories and routines.
      Shared memory stays. This cannot be undone.
      {error ? <p className="botPageError">{error}</p> : null}
      <div className="actions">
        <Button className="pill danger" onPress={() => void remove()} isDisabled={busy}>
          {busy ? "Deleting…" : `Delete ${bot.name}`}
        </Button>
        <Button className="pill" onPress={() => setConfirming(false)} isDisabled={busy}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

/** Where Codex can run for this bot, also while those computers are away. */
function codexPlaces(machines: readonly Machine[]): string {
  if (machines.length === 0) return "No computer with Codex yet";
  const online = machines.filter((machine) => machine.online !== false);
  const names = (online.length > 0 ? online : machines).map((machine) => machine.name).join(", ");
  return online.length > 0 ? `On ${names}` : `On ${names} · computer offline`;
}

/**
 * Always shown, so it does not vanish with the computer. A live bot has no switch
 * for this: it may use Codex whenever a computer it can use offers it.
 */
function CodexRow({ bot }: { bot: Bot }) {
  const state = useAppState();
  const store = useAppStore();
  const usable = state.machines.filter((machine) => canUseMachine(machine, bot.id));
  if (state.mode === "live") {
    const places = codexPlaces(usable.filter((machine) => machine.agentIds?.includes("codex")));
    return (
      <div className="botPageSwitchRow" data-testid="codex-row">
        <span className="grow">
          <b>Codex</b>
          <small>{places}</small>
          <small>{bot.name} can hand it a project when a computer offers it.</small>
        </span>
      </div>
    );
  }
  return (
    <button
      type="button"
      className="botPageSwitchRow"
      role="switch"
      aria-checked={bot.delegateToCodex}
      aria-label="Delegate to Codex"
      onClick={() => store.setDelegateToCodex(bot.id, !bot.delegateToCodex)}
    >
      <span className="grow">
        <b>Delegate to Codex</b>
        <small>{codexPlaces(usable.filter(hasCliAccess))}</small>
      </span>
      <span className="switch" aria-hidden="true" />
    </button>
  );
}

function ModelPage({ bot }: { bot: Bot }) {
  const state = useAppState();
  const store = useAppStore();

  function pick(id: CloudConnectionId, usable: boolean): void {
    if (usable) {
      store.selectModel(bot.id, id);
      return;
    }
    store.openAppSettings("providers");
  }

  return (
    <div className="botPage">
      <div className="botPageCurrent">
        <ChromeIcon name="model" size={30} />
        <div className="grow">
          <b>{modelLabelForBot(bot, state.cloud)}</b>
          <small>{bot.name} uses this connection for every chat</small>
        </div>
      </div>

      <div className="botPageList" aria-label={`Connections for ${bot.name}`}>
        {CLOUD_CONNECTION_IDS.map((id) => {
          const connection = state.cloud[id];
          const unavailable = id === "gateway" && state.aiGateway?.available === false;
          const usable = connectionUsable(connection) && !unavailable;
          const selected = bot.modelSet !== false && bot.model === id;
          return (
            <div
              className={cn("botPageRow", selected && "active")}
              key={id}
              data-testid={`bot-model-${id}`}
            >
              <button
                type="button"
                className="botPagePick"
                aria-pressed={selected}
                aria-label={`Use ${connection.name} for ${bot.name}`}
                disabled={unavailable}
                aria-disabled={unavailable}
                onClick={() => pick(id, usable)}
              >
                <span className={cn("botPageTick", selected && "on")}>
                  {selected ? <Icon name="check" size={15} /> : null}
                </span>
                <span className="grow">
                  <b>{connection.name}</b>
                  <small>
                    {unavailable
                      ? state.aiGateway?.notice ??
                        "Cloudflare AI Gateway needs the Worker AI binding. Configure an AI binding in Cloudflare."
                      : usable
                        ? `${statusOf(connection)} · ${currentModel(connection)}`
                        : statusOf(connection)}
                  </small>
                </span>
                {usable ? null : <Icon name="right" size={16} />}
              </button>
            </div>
          );
        })}
      </div>

      <CodexRow bot={bot} />

      <div className="botPageActions">
        <Button className="pill" onPress={() => store.openAppSettings("providers")}>
          <ChromeIcon name="connectors" size={24} />
          Manage connections
        </Button>
      </div>
    </div>
  );
}

function BotMemoryPage({ bot }: { bot: Bot }) {
  const state = useAppState();
  const store = useAppStore();
  const draft = useNewMemory({ scope: "bot", botId: bot.id });

  useEffect(() => {
    store.loadMemories(bot.id);
  }, [bot.id, store]);

  const own = state.memories
    .filter(
      (memory: MemoryItem) =>
        !isGlobalMemory(memory) && memory.ownerBotId === bot.id,
    )
    .slice()
    .sort((a, b) => a.createdAt - b.createdAt);
  const inherited = state.memories
    .filter((memory) => isGlobalMemory(memory) && !memory.deleted)
    .slice()
    .sort((a, b) => a.createdAt - b.createdAt);

  if (state.memoriesAvailable === false) {
    return (
      <div className="botPage">
        <p className="botsEmpty">Memory is not available on this server yet.</p>
      </div>
    );
  }

  return (
    <div className="botPage">
      <button
        type="button"
        className="botPageSwitchRow"
        role="switch"
        aria-checked={bot.autoMemory}
        aria-label="Automatic memory"
        onClick={() => store.setAutoMemory(bot.id, !bot.autoMemory)}
      >
        <span className="grow">
          <b>Automatic memory</b>
          <small>Save useful details for {bot.name}.</small>
          <small>Turning this on starts with new messages. Earlier ones are not read.</small>
        </span>
        <span className="switch" aria-hidden="true" />
      </button>
      <DreamStatus bot={bot} />

      <div className="botPageCard">
        <label className="botPageField">
          <span>Memory</span>
          <textarea
            aria-label="New memory"
            rows={2}
            maxLength={MAX_MEMORY_CHARS}
            placeholder="One short sentence"
            value={draft.text}
            onChange={(event) => draft.write(event.target.value)}
          />
        </label>
        <div className="botPageCardRow">
          <div className="choices" role="group" aria-label="Memory kind">
            {MEMORY_KINDS.map((option) => (
              <button
                type="button"
                key={option}
                className={`pill${draft.kind === option ? " primary" : ""}`}
                aria-pressed={draft.kind === option}
                onClick={() => draft.setKind(option)}
              >
                {option}
              </button>
            ))}
          </div>
          <span className="botPageChip">Only {bot.name}</span>
          <Button
            className="pill primary small"
            onPress={() => void draft.add("Memory saved.")}
            isDisabled={draft.busy || !draft.text.trim()}
          >
            Save memory
          </Button>
          {draft.looksRandom ? (
            <Button
              className="pill small"
              onPress={() => void draft.add("Memory saved.", true)}
              isDisabled={draft.busy}
            >
              Save anyway
            </Button>
          ) : null}
        </div>
        {draft.message ? (
          <p className="botPageStatus" role="status">
            {draft.message}
          </p>
        ) : null}
      </div>

      <MemoryFull count={own.filter((memory) => !memory.deleted).length} />

      <h3 className="botPageTitle">
        Memories for {bot.name} <small>{own.filter((memory) => !memory.deleted).length}</small>
      </h3>
      {own.length === 0 ? (
        <p className="botsEmpty">No saved memories yet.</p>
      ) : (
        <ul className="sharedMemoryList" aria-label={`Memories for ${bot.name}`}>
          {own.map((memory) => (
            <MemoryRow key={memory.id} memory={memory} scopeLabel={`Only ${bot.name}`} />
          ))}
        </ul>
      )}

      <h3 className="botPageTitle">
        Shared with all bots <small>Read-only</small>
      </h3>
      {inherited.length === 0 ? (
        <p className="botsEmpty">No shared memories yet.</p>
      ) : (
        <ul className="sharedMemoryList" aria-label="Inherited shared memories">
          {inherited.map((memory) => (
            <li className="sharedMemoryRow readOnly" key={memory.id}>
              <div className="sharedMemoryMeta">
                <span className="sharedMemoryKind">{memory.kind ?? "fact"}</span>
                <span className="sharedMemoryScope">All bots</span>
              </div>
              <b className="sharedMemoryText">{memory.text}</b>
            </li>
          ))}
        </ul>
      )}

      <div className="botPageActions">
        <Button className="pill" onPress={() => store.openBots("shared")}>
          <ChromeIcon name="memory" size={24} />
          Shared memory
        </Button>
      </div>
    </div>
  );
}

function AccessPage({ bot }: { bot: Bot }) {
  const state = useAppState();
  const store = useAppStore();
  const computers = computersForBot(state.machines, state.bots, bot.id);
  const pinned = state.machines.find((machine) => machine.id === bot.pin);
  const noComputer = botHasNoComputer(bot);
  const connectors = state.connectors ?? [];
  const [pendingKeys, setPendingKeys] = useState<ReadonlySet<string>>(() => new Set());
  const promptOpen = usePasskeyPromptOpen();
  const [outlawConfirmOpen, setOutlawConfirmOpen] = useState(false);
  const [outlawBusy, setOutlawBusy] = useState(false);
  const [outlawError, setOutlawError] = useState<string | null>(null);
  const outlawTitleId = useId();

  async function toggleOutlawMode(): Promise<void> {
    if (outlawBusy) return;
    setOutlawError(null);
    if (bot.outlawMode) {
      setOutlawBusy(true);
      try {
        const failure = await store.setBotOutlawMode(bot.id, false);
        if (failure) setOutlawError(failure);
      } finally {
        setOutlawBusy(false);
      }
      return;
    }
    setOutlawConfirmOpen(true);
  }

  async function confirmEnableOutlawMode(): Promise<void> {
    if (outlawBusy) return;
    setOutlawBusy(true);
    setOutlawError(null);
    try {
      const failure = await store.setBotOutlawMode(bot.id, true);
      if (failure) {
        setOutlawError(failure);
      } else {
        setOutlawConfirmOpen(false);
      }
    } finally {
      setOutlawBusy(false);
    }
  }

  async function toggleConnector(connectorId: string, enabled: boolean): Promise<void> {
    const key = `conn:${connectorId}`;
    if (pendingKeys.has(key)) return;
    setPendingKeys((prev) => new Set(prev).add(key));
    try {
      const connector = connectors.find((entry) => entry.id === connectorId);
      await store.setConnectorBotEnabled(
        connectorId,
        bot.id,
        enabled,
        enabled && connector ? askingReadTools(connector, bot.id) : undefined,
      );
    } finally {
      setPendingKeys((prev) => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
    }
  }

  async function changeToolPolicy(
    connectorId: string,
    toolName: string,
    policy: string,
  ): Promise<void> {
    const key = `tool:${connectorId}:${toolName}`;
    if (pendingKeys.has(key)) return;
    setPendingKeys((prev) => new Set(prev).add(key));
    try {
      await store.setConnectorToolPolicy(connectorId, bot.id, toolName, policy);
    } finally {
      setPendingKeys((prev) => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
    }
  }

  return (
    <div className="botPage">
      <h3 className="botPageTitle">Computers</h3>
      <div className="botPageCurrent">
        <Icon name={noComputer ? "laptop" : "pin"} size={16} />
        <span className="grow">
          {noComputer
            ? "No computer"
            : pinned
              ? `Pinned to ${pinned.name}`
              : `${bot.name} chooses per task`}
        </span>
        {noComputer ? (
          <button
            type="button"
            className="botPageLink"
            aria-label={`Let ${bot.name} choose a computer`}
            onClick={() => store.chooseComputer(bot.id, { kind: "auto" })}
          >
            Let {bot.name} choose
          </button>
        ) : pinned ? (
          <button
            type="button"
            className="botPageLink"
            aria-label={`Let ${bot.name} choose a computer`}
            onClick={() => store.chooseComputer(bot.id, { kind: "auto" })}
          >
            Let {bot.name} choose
          </button>
        ) : (
          <button
            type="button"
            className="botPageLink"
            aria-label={`Use no computer for ${bot.name}`}
            onClick={() => store.chooseComputer(bot.id, { kind: "none" })}
          >
            No computer
          </button>
        )}
      </div>
      {computers.length === 0 ? (
        <p className="botsEmpty">No computers yet.</p>
      ) : (
        <div className="botPageList" aria-label={`Allowed computers for ${bot.name}`}>
          {computers.map((machine) => {
            const isPinned = bot.pin === machine.id;
            return (
              <div
                className="botPageRow"
                key={machine.id}
                data-testid={`bot-computer-${machine.id}`}
              >
                <ChromeIcon name="computers" size={30} />
                <div className="grow">
                  <b>{machine.name}</b>
                  <small className="botPageStatusLine">
                    <MachineStatus machine={machine} />
                    <span>{machineToolSummary(machine)}</span>
                  </small>
                </div>
                <button
                  type="button"
                  className={cn("botPagePin", isPinned && "on")}
                  aria-pressed={isPinned}
                  aria-label={`${isPinned ? "Unpin" : "Pin"} ${machine.name} for ${bot.name}`}
                  onClick={() => store.togglePin(bot.id, machine.id)}
                >
                  <Icon name="pin" size={15} />
                  {isPinned ? "Pinned" : "Pin"}
                </button>
              </div>
            );
          })}
        </div>
      )}

      <StepRules bot={bot} />

      <h3 className="botPageTitle">Connectors</h3>
      {connectors.length === 0 ? (
        <p className="botsEmpty">No connectors yet.</p>
      ) : (
        connectors.map((connector) => {
          const setting = connector.bots.find((entry) => entry.botId === bot.id);
          const enabled = setting?.enabled ?? false;
          const connectorKey = `conn:${connector.id}`;
          const connectorWaiting = pendingKeys.has(connectorKey);
          const connectorWaitingPasskey = connectorWaiting && promptOpen;
          return (
            <div
              className="botPageCard"
              key={connector.id}
              data-testid={`bot-connector-${connector.id}`}
            >
              <div className="botPageRow flat">
                <ChromeIcon name="connectors" size={30} />
                <div className="grow">
                  <b>{connector.name}</b>
                  <small>
                    {connectorWaitingPasskey
                      ? "Waiting for your passkey…"
                      : `${enabled ? "On" : "Off"} · ${connector.tools.length} tools`}
                  </small>
                </div>
                <button
                  type="button"
                  className="botPageSwitch"
                  role="switch"
                  aria-checked={enabled}
                  aria-label={`${connector.name} for ${bot.name}`}
                  disabled={connectorWaiting}
                  onClick={() => void toggleConnector(connector.id, !enabled)}
                >
                  <span className="switch" aria-hidden="true" />
                </button>
              </div>
              <ReadTools connector={connector} bot={bot} />
              {enabled ? <ToolNotes connector={connector} /> : null}
              {enabled
                ? connector.tools.map((tool) => {
                    const policy = setting?.tools[tool.name] ?? "ask";
                    const toolKey = `tool:${connector.id}:${tool.name}`;
                    const toolWaiting = pendingKeys.has(toolKey);
                    const toolWaitingPasskey = toolWaiting && promptOpen;
                    return (
                      <div className="botPageTool" key={tool.name}>
                        <span className="grow">
                          <b>{tool.name}</b>
                          <small>
                            {toolWaitingPasskey
                              ? "Waiting for your passkey…"
                              : tool.readonly
                                ? "Read-only"
                                : "Write"}
                          </small>
                        </span>
                        <div
                          className="choices"
                          role="group"
                          aria-label={`${tool.name} policy for ${bot.name}`}
                        >
                          {POLICIES.map((option) => (
                            <button
                              type="button"
                              key={option.value}
                              className={`pill${policy === option.value ? " primary" : ""}`}
                              aria-pressed={policy === option.value}
                              disabled={toolWaiting}
                              onClick={() =>
                                void changeToolPolicy(connector.id, tool.name, option.value)
                              }
                            >
                              {option.label}
                            </button>
                          ))}
                        </div>
                      </div>
                    );
                  })
                : null}
            </div>
          );
        })
      )}

      <div className="botPageActions">
        <Button className="pill" onPress={() => store.openAppSettings("computers")}>
          <ChromeIcon name="computers" size={24} />
          Manage computers
        </Button>
        <Button className="pill" onPress={() => store.openAppSettings("connectors")}>
          <ChromeIcon name="connectors" size={24} />
          Manage connectors
        </Button>
      </div>

      <h3 className="botPageTitle">Outlaw mode</h3>
      <div className="outlawSettingsRow">
        <button
          type="button"
          className="botPageSwitchRow"
          role="switch"
          aria-checked={bot.outlawMode === true}
          aria-label="Outlaw mode"
          disabled={outlawBusy}
          onClick={() => void toggleOutlawMode()}
        >
          <span className="grow">
            <b>
              Outlaw mode {bot.outlawMode ? <OutlawPill /> : null}
            </b>
            <small>
              {outlawBusy && promptOpen
                ? "Waiting for your passkey…"
                : "This bot can do anything without asking you: pay, send, delete, change accounts, and use your computers."}
            </small>
          </span>
          <span className="switch" aria-hidden="true" />
        </button>
        {outlawError ? (
          <p className="botPageError" role="alert">
            {outlawError}
          </p>
        ) : null}
      </div>

      {outlawConfirmOpen ? (
        <ModalOverlay
          isOpen
          isDismissable={!outlawBusy}
          onOpenChange={(open) => {
            if (!open) setOutlawConfirmOpen(false);
          }}
          className="modalOverlay"
        >
          <Modal className="appModal confirmModal bottomSheet">
            <Dialog aria-labelledby={outlawTitleId} className="dialog">
              <div className="confirmBody">
                <h2 id={outlawTitleId}>Turn on Outlaw mode for {bot.name}?</h2>
                <p>
                  While Outlaw mode is on, {bot.name} will skip these approvals and keep acting
                  without waiting for you:
                </p>
                <ul className="outlawConfirmList">
                  <li>
                    <b>ask_owner_first</b> steps — paying, sending, deleting, and account changes
                  </li>
                  <li>
                    <b>Connector ask tools</b> — tools normally set to ask before running
                  </li>
                  <li>
                    <b>Computer safety-net checks</b> — recursive deletes and matched screen actions
                    on paired computers
                  </li>
                </ul>
                <p className="outlawConfirmNote">
                  Every auto-approved step is still validated and recorded in activity. Not bypassed:
                  secrets (<code>request_secret</code> still shows its card), passkey checks,
                  changing this Outlaw mode setting, and your account security.
                </p>
                {outlawError ? (
                  <p className="botPageError" role="alert">
                    {outlawError}
                  </p>
                ) : null}
                <div className="confirmActions">
                  <Button
                    className="pill primary"
                    isDisabled={outlawBusy}
                    onPress={() => void confirmEnableOutlawMode()}
                  >
                    {outlawBusy && promptOpen ? "Waiting for passkey…" : "Turn on Outlaw mode"}
                  </Button>
                  <Button
                    className="pill"
                    isDisabled={outlawBusy}
                    onPress={() => setOutlawConfirmOpen(false)}
                  >
                    Cancel
                  </Button>
                </div>
              </div>
            </Dialog>
          </Modal>
        </ModalOverlay>
      ) : null}
    </div>
  );
}

function LimitsPage({ bot }: { bot: Bot }) {
  const store = useAppStore();
  const [tokenLimit, setTokenLimit] = useState("");
  const [moneyLimit, setMoneyLimit] = useState("");
  const [workBusy, setWorkBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);

  // A cost cap only counts runs whose cost is known, so say when some are not.
  const usage = useAppState().usage ?? null;
  const hasCostCap = bot.runMoneyLimitUsd !== null && bot.runMoneyLimitUsd !== undefined;
  const costCapMissesRuns =
    hasCostCap &&
    (usage?.bots.find((summary) => summary.botId === bot.id)?.last7.missingCostCount ?? 0) > 0;

  useEffect(() => {
    if (hasCostCap) store.loadUsage();
  }, [store, hasCostCap]);

  async function toggleWorkEnabled(): Promise<void> {
    if (workBusy) return;
    setWorkBusy(true);
    setError("");
    const failure = await store.setWorkEnabled(bot.id, !(bot.workEnabled === true));
    setWorkBusy(false);
    if (failure) setError(failure);
  }

  const savedKey = `${bot.id}:${bot.runTokenLimit ?? ""}:${bot.runMoneyLimitUsd ?? ""}`;
  useEffect(() => {
    setTokenLimit(
      bot.runTokenLimit === null || bot.runTokenLimit === undefined
        ? ""
        : String(bot.runTokenLimit),
    );
    setMoneyLimit(
      bot.runMoneyLimitUsd === null || bot.runMoneyLimitUsd === undefined
        ? ""
        : String(bot.runMoneyLimitUsd),
    );
    setError("");
    setMessage("");
  }, [savedKey]);

  async function save(): Promise<void> {
    setError("");
    setMessage("");
    let parsedTokens: number | null = null;
    if (tokenLimit.trim()) {
      const value = Number(tokenLimit);
      if (!Number.isInteger(value) || value < 1) {
        setError("Token cap must be a positive whole number, or blank for no cap.");
        return;
      }
      parsedTokens = value;
    }
    let parsedMoney: number | null = null;
    if (moneyLimit.trim()) {
      const value = Number(moneyLimit);
      if (!Number.isFinite(value) || value <= 0) {
        setError("Cost cap must be a positive number, or blank for no cap.");
        return;
      }
      parsedMoney = value;
    }
    setBusy(true);
    const failure = await Promise.resolve(
      store.updateBotLimits(bot.id, {
        runTokenLimit: parsedTokens,
        runMoneyLimitUsd: parsedMoney,
      }),
    );
    setBusy(false);
    if (failure) {
      setError(failure);
      return;
    }
    setMessage("Limits saved.");
  }

  return (
    <div className="botPage">
      <label className="botPageField">
        <span>Token cap</span>
        <input
          type="number"
          min={1}
          step={1}
          inputMode="numeric"
          aria-label="Per-run token cap"
          placeholder="No cap"
          value={tokenLimit}
          onChange={(event) => setTokenLimit(event.target.value)}
        />
      </label>
      <label className="botPageField">
        <span>Cost cap (USD)</span>
        <input
          type="number"
          min={0}
          step="any"
          inputMode="decimal"
          aria-label="Per-run cost cap in USD"
          placeholder="No cap"
          value={moneyLimit}
          onChange={(event) => setMoneyLimit(event.target.value)}
        />
      </label>
      {costCapMissesRuns ? (
        <p className="botPageStatus" role="note">
          The cost cap can&apos;t stop some of this bot&apos;s runs, because they have no reported
          or set price. Set a price in Usage &amp; budget.
        </p>
      ) : null}
      <button
        type="button"
        className="botPageSwitchRow"
        role="switch"
        aria-checked={bot.workEnabled === true}
        aria-label="Background Work"
        disabled={workBusy}
        onClick={() => void toggleWorkEnabled()}
      >
        <span className="grow">
          <b>Background Work</b>
          <small>Run multi-step tasks in separate Work threads while chat stays responsive.</small>
        </span>
        <span className="switch" aria-hidden="true" />
      </button>
      {error ? (
        <p className="botPageError" role="alert">
          {error}
        </p>
      ) : null}
      {message ? (
        <p className="botPageStatus" role="status">
          {message}
        </p>
      ) : null}
      <div className="botPageActions">
        <Button className="pill primary" onPress={() => void save()} isDisabled={busy}>
          Save limits
        </Button>
        <Button className="pill" onPress={() => store.openAppSettings("usage")}>
          <ChromeIcon name="usage" size={24} />
          Usage &amp; budget
        </Button>
      </div>
    </div>
  );
}

/** One real page inside an expanded bot in the Bots accordion. */
export function BotPage({
  bot,
  page,
  hideHead,
}: {
  bot: Bot;
  page: BotSettingsPage;
  /** Mobile: the screen header already names the page. */
  hideHead?: boolean;
}) {
  const label = botSettingsPageLabel(page);
  return (
    <section
      className="botsPage"
      aria-label={`${bot.name} ${label}`}
      data-testid="bot-page"
    >
      {hideHead ? null : (
        <div className="botsPageHead">
          <OutlawAvatar outlaw={bot.outlawMode} size="md">
            <img src={avatarForTheme(bot.theme)} alt="" />
          </OutlawAvatar>
          <div>
            <b>
              {bot.name}
              {bot.outlawMode ? <OutlawPill /> : null}
            </b>
            <h3>{label}</h3>
          </div>
        </div>
      )}
      {page === "identity" ? <IdentityPage bot={bot} /> : null}
      {page === "model" ? <ModelPage bot={bot} /> : null}
      {page === "memory" ? <BotMemoryPage bot={bot} /> : null}
      {page === "access" ? <AccessPage bot={bot} /> : null}
      {page === "routines" ? <RoutinesScreen botId={bot.id} hideBotTabs /> : null}
      {page === "limits" ? <LimitsPage bot={bot} /> : null}
    </section>
  );
}
