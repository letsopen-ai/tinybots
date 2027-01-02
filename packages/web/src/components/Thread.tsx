import { useEffect, useMemo, useRef, useState } from "react";
import {
  parseStreamingReply,
  type ApiMemoryUse,
  type ApiMessageOutcome,
  type ReplyBlock,
} from "@tinybots/protocol";
import { Button } from "@/components/ui/button";
import { useAppState, useAppStore } from "@/lib/AppContext";
import {
  cloudIssue,
  machineConnectionStatus,
  machineStatusText,
  noneConnected,
  type Bot,
  type CloudConnectionId,
  type MemoryReceipt,
  type Message,
} from "@/lib/api";
import { createDraftSuggester } from "@/lib/artifact-bridge";
import { selectWorksV2 } from "@/lib/deck";
import { getActiveBot, getActiveSession, getPinnedMachine, memoryById } from "@/lib/store";
import { placeMemoryReceipts } from "@/lib/memory-receipts";
import { ActivityPanel } from "./ActivityPanel";
import { Markdown } from "./Markdown";
import { ReplyBlocks, ReplyContent } from "./ReplyContent";
import { SpecPreview } from "./SpecPreview";
import { BotActor } from "./BotActor";
import { OutlawAvatar } from "./OutlawAura";
import { StateMascot } from "./BotBits";
import { Icon, type IconName } from "./Icon";
import { ApprovalCard } from "./ApprovalCard";
import { MemoryNotice } from "./MemoryBatch";
import { SoulNotice } from "./SoulNotice";
import { SecretCard } from "./SecretCard";
import { ImageGallery, ImageLightboxProvider } from "./BotImages";
import { MessageAttachments } from "./ChatAttachments";
import { WorkResultCard } from "./WorkResultCard";
import { AgentActivityCard } from "./AgentActivityCard";
import { MessageMetadata } from "./MessageMetadata";
import { MessageTimestamp } from "./MessageTimestamp";
import { hasMessageMetadata } from "@/lib/message-meta";
import {
  latestUserMessageIdsByRun,
  runIdsWithVisibleAssistantReply,
  visibleMessageOutcome,
} from "@/lib/chat-outcome";

function MemoryReceiptStrip({ receipt }: { receipt: MemoryReceipt }) {
  const state = useAppState();
  const store = useAppStore();
  if (state.mode === "live" && state.memoriesAvailable === false) return null;
  const memory = memoryById(state, receipt.memoryId);
  const memoryText = memory?.text ?? receipt.memoryText ?? "";
  if (!receipt.action && !memory) return null;
  const forgotten = receipt.action === "forgotten" || (!receipt.action && memory?.deleted);
  const restored = receipt.action === "restored";
  const label = forgotten ? "Forgotten" : restored ? "Restored" : "Remembered";
  return (
    <div className={`saved${forgotten ? " deleted" : ""}`}>
      <Icon name="memory" size={17} />
      <span>
        {forgotten ? (
          <>
            <b>{label}</b>
            {receipt.action ? ` ${memoryText}` : null}
          </>
        ) : (
          <>
            <b>{label}:</b> {memoryText}
          </>
        )}
      </span>
      {forgotten ? (
        <Button size="sm" onPress={() => store.restoreMemory(receipt.memoryId)}>
          Restore
        </Button>
      ) : (
        <Button size="sm" onPress={() => store.undoMemory(receipt.memoryId)}>
          Undo
        </Button>
      )}
    </div>
  );
}

function FlightTicket() {
  return (
    <div className="ticket">
      <div className="scene" />
      <div className="route">
        <div>
          SFO
          <small>San Francisco</small>
        </div>
        <span />
        <div>
          HND
          <small>Tokyo Haneda</small>
        </div>
      </div>
      <div className="flight">
        <span>
          Departure<b>Tomorrow, 6:20 PM</b>
        </span>
        <span>
          Flight<b>TB 104</b>
        </span>
        <span>
          Cabin<b>Economy</b>
        </span>
      </div>
    </div>
  );
}

/** The icon of a message outcome. A user interrupt is a plain stop; anything
 * that ended on its own without an answer is a warning. */
function outcomeIcon(status: ApiMessageOutcome["status"]): IconName {
  if (status === "notice") return "clock";
  if (status === "failed" || status === "stopped") return "warning";
  return "stop";
}

/** Only endings the owner did not ask for can be tried again. */
function outcomeCanRetry(outcome: ApiMessageOutcome): boolean {
  if (outcome.status === "notice" || outcome.status === "interrupted") return false;
  return outcome.by !== "user";
}

function MessageEntry({
  message,
  displayOutcome,
  botId,
  botName,
  isLast,
  sessionId,
  onReplyAction,
  onReplyClick,
  forms,
  receipts,
  isNew,
  memoryUse,
  streaming,
}: {
  message: Message;
  displayOutcome?: ApiMessageOutcome | undefined;
  botId: string;
  botName: string;
  isLast: boolean;
  sessionId: string;
  onReplyAction: (message: string) => void;
  onReplyClick?:
    | ((elementId: string, text: string, blockId?: string, option?: number) => void)
    | undefined;
  forms?: Parameters<typeof ReplyBlocks>[0]["forms"];
  receipts: MemoryReceipt[];
  /** It came in while this chat was open, not with the chat's history. */
  isNew?: boolean;
  memoryUse?: ApiMemoryUse | undefined;
  /**
   * Set while the reply is still being written. The finished message takes over
   * this same element, so its cards are updated in place instead of remounted.
   */
  streaming?:
    | { blocks?: ReplyBlock[]; spec?: { text: string; done: boolean } }
    | undefined;
}) {
  const store = useAppStore();
  const [suggestDraft] = useState(createDraftSuggester);
  const action = displayOutcome?.status === "notice" ? displayOutcome.action : undefined;
  const mine = message.role === "user";
  const imageOnly =
    !mine &&
    (message.images?.length ?? 0) > 0 &&
    message.text.length === 0 &&
    streaming?.spec === undefined &&
    message.blocks === undefined &&
    message.rich === undefined &&
    message.richFallback === undefined;
  return (
    <div
      id={`thread-message-${message.id}`}
      className={`entry${mine ? " mine" : ""}${streaming ? " streamingEntry" : ""}`}
      aria-live={streaming ? "polite" : undefined}
    >
      <div
        className={`bubble${imageOnly ? " imageOnlyBubble" : ""}${
          streaming ? " streamingBubble" : ""
        }${streaming && message.text && !streaming.spec ? " withText" : ""}`}
      >
        {message.role === "assistant" ? (
          <>
            {message.images?.length ? (
              <ImageGallery botId={botId} images={message.images} />
            ) : null}
            {streaming?.blocks !== undefined || message.blocks !== undefined ? (
              <ReplyBlocks
                blocks={streaming?.blocks ?? message.blocks ?? []}
                {...(streaming ? { live: true } : {})}
                artifactHost={{
                  botId,
                  botName,
                  isNew: isNew === true,
                  onSuggest: (text) => {
                    const session = store
                      .getState()
                      .sessions.find((candidate) => candidate.id === sessionId);
                    if (session) store.setDraft(sessionId, suggestDraft(session.draft, text));
                  },
                }}
                onReplyAction={onReplyAction}
                {...(onReplyClick
                  ? {
                      onReplyClick: (
                        blockId: string,
                        elementId: string,
                        text: string,
                        option?: number,
                      ) => onReplyClick(elementId, text, blockId, option),
                    }
                  : {})}
                {...(forms ? { forms } : {})}
              />
            ) : message.rich !== undefined || message.richFallback !== undefined ? (
              <ReplyContent
                botId={botId}
                payload={message.rich}
                prose={message.text}
                fallback={message.richFallback}
                onReplyAction={onReplyAction}
                {...(onReplyClick
                  ? {
                      onReplyClick: (elementId: string, text: string, option?: number) =>
                        onReplyClick(elementId, text, undefined, option),
                    }
                  : {})}
              />
            ) : message.text ? (
              <Markdown text={message.text} />
            ) : null}
            {streaming?.spec ? <SpecPreview key={message.runId} {...streaming.spec} /> : null}
          </>
        ) : (
          <>
            {message.attachments?.length ? (
              <MessageAttachments botId={botId} attachments={message.attachments} />
            ) : null}
            {message.text}
          </>
        )}
      </div>
      {mine && message.delivery === "sending" ? (
        <div className="messageMeta sending" role="status">
          <Icon name="retry" size={13} className="metaSpin" />
          <span>Sending…</span>
        </div>
      ) : mine && message.delivery === "failed" ? (
        <div className="messageMeta failed">
          <span className="metaStatus" role="status">
            <Icon name="warning" size={14} />
            <span>{message.deliveryError || "Not sent."}</span>
          </span>
          <button
            type="button"
            className="metaAction retry"
            onClick={() => store.retryMessage(sessionId, message.id)}
          >
            <Icon name="retry" size={13} />
            <span>Retry</span>
          </button>
          <button
            type="button"
            className="metaAction delete"
            onClick={() => store.discardFailedMessage(sessionId, message.id)}
          >
            <Icon name="trash" size={13} />
            <span>Delete</span>
          </button>
        </div>
      ) : null}
      {displayOutcome ? (
        <div className={`outcome ${displayOutcome.status}`} role="status">
          <Icon name={outcomeIcon(displayOutcome.status)} size={14} />
          <span>{displayOutcome.text}</span>
          {action ? (
            <button
              type="button"
              className="metaAction"
              onClick={() => store.sendMessage(action.message, sessionId)}
            >
              {action.label}
            </button>
          ) : outcomeCanRetry(displayOutcome) ? (
            <button
              type="button"
              className="metaAction retry"
              onClick={() => store.retryMessage(sessionId, message.id)}
            >
              <Icon name="retry" size={13} />
              <span>Try again</span>
            </button>
          ) : null}
        </div>
      ) : null}
      {message.ticket && isLast ? <FlightTicket /> : null}
      {receipts.map((receipt) => (
        <MemoryReceiptStrip key={receipt.id} receipt={receipt} />
      ))}
      {message.createdAt > 0 || hasMessageMetadata(message.toolUse, memoryUse, message.usage) ? (
        <div className="messageInfo">
          {message.createdAt > 0 ? <MessageTimestamp at={message.createdAt} /> : null}
          <MessageMetadata
            toolUse={message.toolUse}
            memoryUse={memoryUse}
            usage={message.usage}
          />
        </div>
      ) : null}
    </div>
  );
}

function welcomeLine(bot: Bot): string {
  if (bot.delegateToCodex) return "Ask me to review a project, find a file or check your screen.";
  if (bot.id === "sunny") return "Ask me to check a flight, find a file or read your screen.";
  return "Ask me to find a file, read your screen or run a command.";
}

/**
 * Joyful first-run moment for a thread with no messages, receipts or runs.
 * Plain static DOM only: no effects, timers or requests, so the live chat can
 * never wait on it.
 */
function WelcomeThread({ bot }: { bot: Bot }) {
  return (
    <div className="emptyThread">
      <OutlawAvatar outlaw={bot.outlawMode} size="lg">
        <BotActor
          botId={bot.theme}
          mode="idle"
          className="emptyThreadActor"
          outlaw={bot.outlawMode}
        />
      </OutlawAvatar>
      <h2>Hi, I’m {bot.name}.</h2>
      <p>{welcomeLine(bot)}</p>
    </div>
  );
}

/** Shown while an opened chat's history is still on its way. */
function LoadingThread({ bot }: { bot: Bot }) {
  return (
    <div className="emptyThread chatLoading">
      <OutlawAvatar outlaw={bot.outlawMode} size="lg">
        <BotActor
          botId={bot.theme}
          mode="working"
          className="chatLoadingActor"
          outlaw={bot.outlawMode}
        />
      </OutlawAvatar>
      <p role="status">Loading chat…</p>
    </div>
  );
}

function recoveryConnection(reason: string): CloudConnectionId | null {
  if (reason.startsWith("gateway")) return "gateway";
  if (reason.startsWith("chatgpt")) return "chatgpt";
  if (reason.startsWith("custom") || reason === "endpoint_unreachable" || reason === "key_rejected") {
    return "custom";
  }
  if (reason.startsWith("opencode_go")) return "opencode";
  if (reason.startsWith("openrouter")) return "openrouter";
  return null;
}

export function Thread() {
  const state = useAppState();
  const store = useAppStore();
  const bot = getActiveBot(state);
  const session = getActiveSession(state);
  const run = session.run ?? null;
  const pin = getPinnedMachine(state, bot);
  const issue = cloudIssue(state.cloud[bot.model]);
  const noCloud = noneConnected(state.cloud);
  const lastMessageIndex = session.messages.length - 1;
  const blocked = session.blockedResult;
  const liveBlocks = useMemo(
    () =>
      session.streamSpec
        ? parseStreamingReply(session.streamText ?? "", session.streamSpec)
        : undefined,
    [session.streamText, session.streamSpec],
  );
  const threadRef = useRef<HTMLDivElement>(null);
  const followRef = useRef(true);
  const openedRef = useRef<{ sessionId: string; at: number } | null>(null);
  const lastSessionRef = useRef<string | null>(null);
  const lastMessageCountRef = useRef(0);
  const lastStreamTextRef = useRef<string | undefined>(undefined);
  const lastStreamSpecRef = useRef<string | undefined>(undefined);
  const lastPendingApprovalRef = useRef<string | null>(null);
  const lastFocusApprovalRef = useRef<string | null>(null);
  const queuedCount = session.queuedMessages?.length ?? 0;
  const lastQueuedCountRef = useRef(0);
  const originWorks = selectWorksV2(state, bot.id).all.filter(
    (work) => work.originSessionId === session.id,
  );
  const workCount = originWorks.length;
  const lastWorkCountRef = useRef(0);
  const pendingApprovalId =
    session.approvals?.find((approval) => approval.status === "pending")?.id ?? null;
  const focusApprovalId = state.focusApprovalId ?? null;

  // A notification click can land on an approval that was already answered;
  // scroll to its card so the result is visible instead of only the chat end.
  useEffect(() => {
    if (!focusApprovalId || lastFocusApprovalRef.current === focusApprovalId) return;
    if (!session.loaded) return;
    const element = threadRef.current;
    if (!element) return;
    if (scrollApprovalToTop(element, focusApprovalId)) {
      lastFocusApprovalRef.current = focusApprovalId;
    }
  }, [focusApprovalId, session.id, session.loaded, session.approvals]);

  useEffect(() => {
    const element = threadRef.current;
    if (!element) return;
    if (lastSessionRef.current !== session.id) {
      lastSessionRef.current = session.id;
      followRef.current = true;
      lastMessageCountRef.current = session.messages.length;
      lastStreamTextRef.current = session.streamText;
      lastStreamSpecRef.current = session.streamSpec?.text;
      lastPendingApprovalRef.current = pendingApprovalId;
      lastQueuedCountRef.current = queuedCount;
      lastWorkCountRef.current = workCount;
      // Opening a session that waits for the owner lands on the approval, so
      // the card is never left above the activity panel or off screen.
      if (!pendingApprovalId || !scrollApprovalToTop(element, pendingApprovalId)) {
        element.scrollTop = element.scrollHeight;
      }
      return;
    }
    const countIncreased = session.messages.length > lastMessageCountRef.current;
    const lastMessage = session.messages.at(-1);
    const sentByUser = countIncreased && lastMessage?.role === "user";
    const streamChanged =
      session.streamText !== lastStreamTextRef.current ||
      session.streamSpec?.text !== lastStreamSpecRef.current;
    const pendingChanged = pendingApprovalId !== lastPendingApprovalRef.current;
    const queuedChanged = queuedCount !== lastQueuedCountRef.current;
    const workCountIncreased = workCount > lastWorkCountRef.current;
    lastMessageCountRef.current = session.messages.length;
    lastStreamTextRef.current = session.streamText;
    lastStreamSpecRef.current = session.streamSpec?.text;
    lastPendingApprovalRef.current = pendingApprovalId;
    lastQueuedCountRef.current = queuedCount;
    lastWorkCountRef.current = workCount;
    if (sentByUser || (pendingChanged && pendingApprovalId)) followRef.current = true;
    if (
      followRef.current &&
      (countIncreased ||
        streamChanged ||
        queuedChanged ||
        workCountIncreased ||
        session.loaded === true ||
        (pendingChanged && pendingApprovalId !== null))
    ) {
      if (
        pendingChanged &&
        pendingApprovalId &&
        scrollApprovalToTop(element, pendingApprovalId)
      ) {
        return;
      }
      element.scrollTop = element.scrollHeight;
    }
  }, [
    session.id,
    session.messages,
    session.streamText,
    session.streamSpec,
    session.loaded,
    pendingApprovalId,
    queuedCount,
    workCount,
  ]);

  const handleThreadScroll = () => {
    const element = threadRef.current;
    if (!element) return;
    followRef.current =
      element.scrollHeight - element.scrollTop - element.clientHeight <= 80;
  };

  const showMemoryReceipts = !(state.mode === "live" && state.memoriesAvailable === false);
  // Receipts sit under the visible message that anchors them. A receipt whose
  // anchor is on an older, not-yet-loaded page stays hidden until that page
  // arrives; only live notices from outside this chat trail the thread.
  const { byMessageId: receiptsByMessageId, trailing: trailingReceipts } = placeMemoryReceipts(
    showMemoryReceipts ? session.memoryReceipts : [],
    session.messages,
  );
  // Keep messages in their authoritative array order even when a client clock
  // is behind the server. Only approval cards are inserted by timestamp.
  // The newest reply the history came with. Server times only, so a wrong clock
  // here changes nothing. A later page of older messages stays old.
  if (openedRef.current?.sessionId !== session.id) openedRef.current = null;
  if (openedRef.current === null && session.loaded !== false) {
    const replies = session.messages.filter((message) => message.role === "assistant");
    openedRef.current = {
      sessionId: session.id,
      at: Math.max(0, ...replies.map((message) => message.createdAt)),
    };
  }
  const openedAt = openedRef.current?.at ?? Number.POSITIVE_INFINITY;
  let previousMessageAt = Number.NEGATIVE_INFINITY;
  const messageEntries = session.messages.map((message, index) => {
    const at = Math.max(message.createdAt, previousMessageAt);
    previousMessageAt = at;
    return {
      kind: "message" as const,
      at,
      tie: index,
      message,
      index,
    };
  });
  const approvalEntries = (session.approvals ?? []).map((approval, index) => ({
    kind: "approval" as const,
    at: approval.createdAt,
    tie: session.messages.length + index,
    approval,
  }));
  // Built only from the Hub's own requests, never from anything a bot wrote.
  const secretEntries = (session.secretRequests ?? []).map((request, index) => ({
    kind: "secret" as const,
    at: request.createdAt,
    tie: session.messages.length + approvalEntries.length + index,
    request,
  }));
  const workEntries = originWorks.map((work, index) => {
    const originMsg = work.originMessageId
      ? messageEntries.find((entry) => entry.message.id === work.originMessageId)
      : undefined;
    return {
      kind: "work" as const,
      at: originMsg ? originMsg.at : work.createdAt,
      tie: originMsg
        ? originMsg.tie + 0.5 + index * 0.001
        : session.messages.length + approvalEntries.length + secretEntries.length + index,
      work,
    };
  });
  // Built only from the app's own record of soul changes, never from a reply.
  const soulEntries = (session.soulReceipts ?? []).map((receipt, index) => {
    const origin = messageEntries.find((entry) => entry.message.id === receipt.messageId);
    return {
      kind: "soul" as const,
      at: origin?.at ?? receipt.at,
      tie: (origin?.tie ?? session.messages.length) + 0.25 + index * 0.001,
      receipt,
    };
  });
  const batchEntries = (session.memoryBatches ?? []).map((receipt, index) => ({
    kind: "memory" as const,
    at: receipt.at,
    tie: session.messages.length + 0.5 + index * 0.001,
    receipt,
  }));
  const orderedEntries = [
    ...messageEntries,
    ...approvalEntries,
    ...secretEntries,
    ...workEntries,
    ...soulEntries,
    ...batchEntries,
  ].sort((a, b) => a.at - b.at || a.tie - b.tie);

  const sampleLabel = bot.delegateToCodex
    ? "Ask Codex to review my project"
    : bot.id === "sunny"
      ? "Check me in"
      : "Find the latest draft";
  const samplePrompt = bot.delegateToCodex
    ? "Review my project with Codex."
    : bot.id === "sunny"
      ? "Check me in. I prefer window seats on evening flights."
      : "Find the latest draft in my project folder.";
  const sampleIcon = bot.delegateToCodex
    ? "cli"
    : httpSampleIcon(bot.id);

  function openRecovery(): void {
    if (!blocked) return;
    if (blocked.reason === "bot_busy" && blocked.activeRun?.sourceSessionId) {
      store.selectSession(blocked.activeRun.sourceSessionId);
      return;
    }
    if (blocked.reason === "invalid_request") {
      if (session.draft.trim()) store.sendMessage(session.draft, session.id);
      return;
    }
    if (blocked.reason === "daily_limit") {
      store.openScreen({ name: "usage" });
      return;
    }
    if (blocked.reason === "too_many_runs") {
      if (session.draft.trim()) store.sendMessage(session.draft, session.id);
      return;
    }
    const connection = recoveryConnection(blocked.reason);
    store.openBots("bot", bot.id, "model");
    if (connection) store.openScreen({ name: "cloud", connectionId: connection });
  }

  const runsWithVisibleReply = useMemo(
    () => runIdsWithVisibleAssistantReply(session),
    [
      session.messages,
      session.streamRunId,
      session.streamText,
      session.streamSpec,
      session.liveImages,
    ],
  );
  const latestUserMessageIds = useMemo(
    () => latestUserMessageIdsByRun(session.messages),
    [session.messages],
  );
  // A run's stored reply takes the key its stream was drawn under, so React
  // keeps the same cards on screen instead of building them again.
  const replyKeys = new Map<string, string>();
  const storedRunIds = new Set<string>();
  for (const message of session.messages) {
    if (message.role !== "assistant" || !message.runId || storedRunIds.has(message.runId)) continue;
    storedRunIds.add(message.runId);
    replyKeys.set(message.id, replyKey(message.runId));
  }
  const showStream =
    Boolean(session.streamText || session.streamSpec || session.liveImages?.length) &&
    !(session.streamRunId && storedRunIds.has(session.streamRunId));

  // Nothing to show yet: no history, receipts, live reply or run.
  const blank =
    session.messages.length === 0 &&
    session.memoryReceipts.length === 0 &&
    session.taskReceipts.length === 0 &&
    (session.approvals?.length ?? 0) === 0 &&
    (session.secretRequests?.length ?? 0) === 0 &&
    workEntries.length === 0 &&
    soulEntries.length === 0 &&
    batchEntries.length === 0 &&
    (session.queuedMessages?.length ?? 0) === 0 &&
    (session.liveImages?.length ?? 0) === 0 &&
    !session.streamText &&
    !session.streamSpec &&
    !session.sending &&
    !session.cacheTruncated &&
    !run &&
    !blocked;
  // The welcome is for a genuinely empty thread only. A loading session shows
  // the loading character instead, so no request ever waits on the welcome.
  const loading = blank && session.loaded === false;
  const welcome = blank && !loading;

  return (
    <ImageLightboxProvider>
    <div
      id="thread"
      role="log"
      aria-label={`${session.title} with ${bot.name}`}
      ref={threadRef}
      onScroll={handleThreadScroll}
    >
      <div className="today" hidden={blank}>
        Today
      </div>
      {!blank && session.hasOlder ? (
        <div className="threadEarlier">
          <Button
            size="sm"
            variant="surface"
            isDisabled={session.loadingOlder === true}
            onPress={() => store.loadOlderHistory(session.id)}
          >
            {session.loadingOlder === true ? "Loading earlier messages…" : "Load earlier messages"}
          </Button>
        </div>
      ) : null}
      {!blank && session.messages.some((message) => message.unverified) ? (
        <div className="threadUnverifiedNotice" role="note" data-testid="unverified-history-note">
          Earlier messages from this device&apos;s cache haven&apos;t been confirmed with the cloud yet.
        </div>
      ) : null}
      {welcome ? <WelcomeThread bot={bot} /> : null}
      {loading ? <LoadingThread bot={bot} /> : null}
      {state.mode === "live" && (state.online === false || state.reconnecting) ? (
        <div className="offlineNotice" role="status">
          {state.online === false ? "Offline — reconnecting when your connection returns." : "Reconnecting to the live stream…"}
        </div>
      ) : null}
      {session.cacheTruncated ? (
        <div className="offlineNotice cacheTruncatedNotice" role="status">
          Showing recent cached messages only — earlier messages can be loaded when online.
        </div>
      ) : null}
      {[
        ...orderedEntries.map((entry) => {
          if (entry.kind === "message") {
            const { message, index } = entry;
            const receipts = receiptsByMessageId.get(message.id) ?? [];
            return (
              <MessageEntry
                key={replyKeys.get(message.id) ?? message.id}
                message={message}
                displayOutcome={visibleMessageOutcome(
                  message,
                  runsWithVisibleReply,
                  message.runId ? latestUserMessageIds.get(message.runId) : undefined,
                )}
                botId={bot.id}
                botName={bot.name}
                isLast={index === lastMessageIndex}
                isNew={message.createdAt > openedAt}
                sessionId={session.id}
                onReplyAction={(text) => store.sendMessage(text, session.id)}
                onReplyClick={
                  state.mode === "live"
                    ? (elementId, text, blockId, option) =>
                        store.clickReply(session.id, message.id, elementId, text, blockId, option)
                    : undefined
                }
                forms={
                  state.mode === "live"
                    ? {
                        answer: (blockId, elementId) =>
                          session.messages.findLast(
                            (candidate) =>
                              candidate.formRef?.messageId === message.id &&
                              candidate.formRef.blockId === blockId &&
                              candidate.formRef.elementId === elementId,
                          )?.formRef?.values,
                        submit: (blockId, elementId, values, submissionId) =>
                          store.submitForm(session.id, message.id, {
                            blockId,
                            elementId,
                            values,
                            submissionId,
                          }),
                      }
                    : undefined
                }
                receipts={receipts}
                memoryUse={
                  replyKeys.has(message.id)
                    ? session.memoryUses?.find((use) => use.runId === message.runId)
                    : undefined
                }
              />
            );
          }
          if (entry.kind === "secret") {
            return (
              <div className="entry approvalEntry" key={entry.request.id}>
                <SecretCard request={entry.request} />
              </div>
            );
          }
          if (entry.kind === "soul") {
            return (
              <div className="entry soulNoticeEntry" key={`soul-${entry.receipt.changeId}`}>
                <SoulNotice bot={bot} receipt={entry.receipt} />
              </div>
            );
          }
          if (entry.kind === "memory") {
            return (
              <div className="entry soulNoticeEntry" key={`memory-${entry.receipt.batchId}`}>
                <MemoryNotice bot={bot} receipt={entry.receipt} />
              </div>
            );
          }
          if (entry.kind === "work") {
            return (
              <div className="entry workCardEntry" key={`work-${entry.work.id}`}>
                <WorkResultCard work={entry.work} />
              </div>
            );
          }
          return (
            <div className="entry approvalEntry" key={approvalKey(entry.approval.id)}>
              <ApprovalCard approval={entry.approval} />
            </div>
          );
        }),
        ...Object.values(session.agentActivities ?? {}).map((activity) => (
          <div className="entry agentActivityEntry" key={`agent-${activity.callId}`}>
            <AgentActivityCard
              botId={bot.id}
              activity={activity}
              onControl={(action) => store.agentControl(bot.id, activity.callId, action)}
            />
          </div>
        )),
        showStream ? (
          <MessageEntry
            key={replyKey(session.streamRunId)}
            message={{
              id: "streaming",
              role: "assistant",
              text: session.streamText ?? "",
              createdAt: 0,
              ...(session.streamRunId ? { runId: session.streamRunId } : {}),
              ...(session.liveImages?.length ? { images: session.liveImages } : {}),
            }}
            botId={bot.id}
            botName={bot.name}
            isLast={false}
            sessionId={session.id}
            onReplyAction={ignoreReplyAction}
            receipts={[]}
            streaming={{
              ...(liveBlocks ? { blocks: liveBlocks } : {}),
              ...(session.streamSpec ? { spec: session.streamSpec } : {}),
            }}
          />
        ) : null,
      ]}

      {trailingReceipts.map((receipt) => (
        <div className="entry receiptEntry" key={receipt.id}>
          <MemoryReceiptStrip receipt={receipt} />
        </div>
      ))}

      {session.taskReceipts.map((receipt) => (
        <div className="entry receiptEntry" key={receipt.id}>
          <div className={`bubble taskReceipt${receipt.kind === "completed" ? " completed" : ""}`}>
            {receipt.kind === "completed" ? (
              <StateMascot bot={bot} state="done" className="receiptActor" />
            ) : null}
            <span>
              {receipt.kind === "completed" ? <small className="receiptKind">Completed</small> : null}
              {receipt.text}
            </span>
          </div>
        </div>
      ))}

      {run ? (
        <ActivityPanel run={run} bot={bot} activeSession={session} />
      ) : null}

      {blocked ? (
        <div className="notice blocked" role="alert">
          <b>Nothing ran</b> {blocked.message}
          <Button className="pill primary" onPress={openRecovery}>
            {blocked.recovery}
            <Icon name="right" size={15} />
          </Button>
        </div>
      ) : session.blocked && issue ? (
        <div className="notice blocked" role="alert">
          <b>Nothing ran</b>{" "}
          {noCloud ? "No cloud connection is configured. Set one up" : issue} in Bots → Model,
          then send again.
          <Button
            className="pill primary"
            onPress={() => store.openBots("bot", bot.id, "model")}
          >
            Open Model
            <Icon name="right" size={15} />
          </Button>
        </div>
      ) : null}

      {session.sample &&
      session.messages.length === 2 &&
      !run &&
      !session.blocked ? (
        <div className="suggest">
          <Button
            className="pill primary"
            onPress={() => store.sendMessage(samplePrompt, session.id)}
          >
            <Icon name={sampleIcon} size={17} />
            {sampleLabel}
            <Icon name="right" size={15} />
          </Button>
        </div>
      ) : null}

      {pin && machineConnectionStatus(pin) === "disconnected" && !run && !issue ? (
        <div className="notice">
          {pin.name}: {machineStatusText(pin)}. It stays pinned for {bot.name}.
        </div>
      ) : null}
    </div>
    </ImageLightboxProvider>
  );
}

function replyKey(runId: string | undefined): string {
  return `reply-${runId ?? "streaming"}`;
}

/** A streaming card's buttons are disabled; nothing is sent from one. */
function ignoreReplyAction(): void {}

function approvalKey(id: string): string {
  return `approval-${id}`;
}

function findApprovalCard(thread: HTMLElement, approvalId: string): HTMLElement | null {
  const selectorId = approvalId.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return thread.querySelector<HTMLElement>(`[data-approval-id="${selectorId}"]`);
}

function scrollApprovalToTop(thread: HTMLElement, approvalId: string): boolean {
  const card = findApprovalCard(thread, approvalId);
  if (!card) return false;
  const offset = card.getBoundingClientRect().top - thread.getBoundingClientRect().top;
  thread.scrollTop = Math.max(0, thread.scrollTop + offset - 12);
  return true;
}

function httpSampleIcon(botId: string): "plane" | "folder" {
  return botId === "sunny" ? "plane" : "folder";
}
