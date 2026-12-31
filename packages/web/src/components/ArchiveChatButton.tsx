import { useState } from "react";
import { useAppStore } from "@/lib/AppContext";
import type { Session } from "@/lib/api";
import { Icon } from "./Icon";

export function ArchiveChatButton({ session }: { session: Session }) {
  const store = useAppStore();
  const [busy, setBusy] = useState(false);

  return (
    <button
      type="button"
      className="archiveChat"
      title="Archive chat"
      aria-label={`Archive chat ${session.title}`}
      disabled={busy}
      onClick={async () => {
        setBusy(true);
        await store.archiveSession(session.id);
        setBusy(false);
      }}
    >
      <Icon name="archive" size={18} />
    </button>
  );
}
