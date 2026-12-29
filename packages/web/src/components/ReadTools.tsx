import { useState } from "react";
import type { ApiConnector } from "@tinybots/protocol";
import { Button } from "@/components/ui/button";
import { useAppStore } from "@/lib/AppContext";
import { usePasskeyPromptOpen } from "@/lib/passkey-prompt";
import type { Bot } from "@/lib/api";

/** The tools that only read, by the connector's own word, and still ask for this bot. */
export function askingReadTools(connector: ApiConnector, botId: string): string[] {
  const policies = connector.bots.find((entry) => entry.botId === botId)?.tools ?? {};
  return connector.tools
    .filter((tool) => tool.readonly && (policies[tool.name] ?? "ask") === "ask")
    .map((tool) => tool.name);
}

/** Lists the read-only tools that get Allow, before the switch or with one button after it. */
export function ReadTools({ connector, bot }: { connector: ApiConnector; bot: Bot }) {
  const store = useAppStore();
  const promptOpen = usePasskeyPromptOpen();
  const [busy, setBusy] = useState(false);
  const names = askingReadTools(connector, bot.id);
  if (names.length === 0) return null;
  const enabled = connector.bots.find((entry) => entry.botId === bot.id)?.enabled ?? false;
  const count = names.length === 1 ? "1 read-only tool" : `${names.length} read-only tools`;

  async function allow(): Promise<void> {
    setBusy(true);
    await store.allowConnectorReadTools(connector.id, bot.id, names);
    setBusy(false);
  }

  return (
    <div className="readTools">
      <small>
        {enabled
          ? `${count} still ask first: `
          : `Turning this on also lets ${bot.name} use ${count} without asking: `}
        {names.join(", ")}.
        {enabled ? "" : " A tool you set yourself keeps your choice."}
      </small>
      {enabled ? (
        <Button className="pill" onPress={() => void allow()} isDisabled={busy}>
          {busy && promptOpen ? "Waiting for your passkey…" : "Allow all read-only tools"}
        </Button>
      ) : null}
    </div>
  );
}

/** Says what tinybots could not take over from the connector's tool list. */
export function ToolNotes({ connector }: { connector: ApiConnector }) {
  const notes = connector.toolNotes;
  if (!notes) return null;
  const parts = [
    ...(notes.leftOut > 0
      ? [`${notes.leftOut} or more ${notes.leftOut === 1 ? "tool was" : "tools were"} left out`]
      : []),
    ...(notes.withoutInputs > 0
      ? [
          `${notes.withoutInputs} ${
            notes.withoutInputs === 1 ? "tool is" : "tools are"
          } listed without inputs, because the description of them is too big`,
        ]
      : []),
  ];
  return <p role="status">{parts.join(". ")}.</p>;
}
