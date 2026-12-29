import { useState } from "react";
import { modelWindowProblem } from "@tinybots/protocol";
import { Button } from "@/components/ui/button";
import { useAppStore } from "@/lib/AppContext";
import type { ModelConnection } from "@/lib/api";

const asText = (value: number | undefined): string => (value === undefined ? "" : String(value));

/** "" is null, "200,000" is 200000, and anything else is not a number. */
function asTokens(text: string): number | null {
  const digits = text.replace(/[\s,_]/g, "");
  if (digits === "") return null;
  return /^\d+$/.test(digits) ? Number(digits) : Number.NaN;
}

/** Context and reply size for a model that tinybots does not know, or knows wrong. */
export function ModelWindowForm({ connection }: { connection: ModelConnection }) {
  const store = useAppStore();
  const [context, setContext] = useState(asText(connection.config?.contextWindow));
  const [reply, setReply] = useState(asText(connection.config?.maxTokens));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);

  async function save(): Promise<void> {
    const wanted = { contextWindow: asTokens(context), maxTokens: asTokens(reply) };
    const problem = modelWindowProblem(wanted);
    setSaved(false);
    setError(problem ?? "");
    if (problem) return;
    setBusy(true);
    const failure = await store.saveModelWindow(connection.id, wanted);
    setBusy(false);
    setError(failure ?? "");
    setSaved(!failure);
  }

  return (
    <details className="modelWindow">
      <summary>Model size</summary>
      <p>
        Leave these blank to use the sizes tinybots knows. Your own sizes count for every model on
        this connection, from the next message on.
      </p>
      <label>
        Context, in tokens
        <input
          aria-label="Context in tokens"
          inputMode="numeric"
          value={context}
          placeholder="Automatic"
          onChange={(event) => setContext(event.target.value)}
        />
      </label>
      <label>
        Longest reply, in tokens
        <input
          aria-label="Longest reply in tokens"
          inputMode="numeric"
          value={reply}
          placeholder="Automatic"
          onChange={(event) => setReply(event.target.value)}
        />
      </label>
      {error ? <p role="alert">{error}</p> : null}
      {saved ? <p role="status">Model size saved.</p> : null}
      <Button className="pill wide" onPress={() => void save()} isDisabled={busy}>
        Save model size
      </Button>
    </details>
  );
}
