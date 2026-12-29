import { useState } from "react";
import { Button } from "@/components/ui/button";
import { useAppStore } from "@/lib/AppContext";
import { usePasskeyPromptOpen } from "@/lib/passkey-prompt";
import { Icon } from "../Icon";

export function ExportScreen() {
  const store = useAppStore();
  const promptOpen = usePasskeyPromptOpen();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function download(): Promise<void> {
    setBusy(true);
    setError("");
    setError((await store.exportData()) ?? "");
    setBusy(false);
  }

  return (
    <>
      <h3>What is in the file</h3>
      <div className="item exportContents">
        <ul>
          <li>
            <b>Chats</b> as Markdown and JSON, one file per chat under its bot’s folder
          </li>
          <li>
            <b>Bots</b> with their settings: name, colour, selected model connection and model,
            automatic memory and pin
          </li>
          <li>
            <b>Memories</b> with scope, kind, text and timestamps
          </li>
          <li>
            <b>Routines</b> with schedule, time zone, prompt, state and last result
          </li>
          <li>
            <b>Machine notes</b> with their computer and authoring bot
          </li>
        </ul>
        <p>Secrets, device data, connection keys and tokens are never included.</p>
      </div>
      <Button
        className="pill primary wide"
        onPress={() => void download()}
        isDisabled={busy}
      >
        <Icon name="up" size={17} />
        {!busy ? "Download export" : promptOpen ? "Waiting for your passkey…" : "Preparing your file…"}
      </Button>
      {error ? (
        <p className="passkeyError" role="alert">
          {error}
        </p>
      ) : null}
    </>
  );
}
