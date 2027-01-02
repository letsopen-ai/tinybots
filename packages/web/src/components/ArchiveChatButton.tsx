import type { Session } from "@/lib/api";
import { ArchiveChatConfirmDialog, useArchiveChat } from "./ArchiveChatConfirm";
import { Icon } from "./Icon";

export function ArchiveChatButton({ session }: { session: Session }) {
  const archive = useArchiveChat({ session });

  return (
    <>
      <button
        type="button"
        className="archiveChat"
        title="Archive chat"
        aria-label={`Archive chat ${session.title}`}
        disabled={archive.busy}
        onClick={() => archive.requestArchive()}
      >
        <Icon name="archive" size={18} />
      </button>
      <ArchiveChatConfirmDialog
        isOpen={archive.confirmOpen}
        sessionTitle={session.title}
        tasks={archive.boundTasks}
        busy={archive.busy}
        onCancel={archive.cancelArchive}
        onConfirm={archive.confirmArchive}
      />
    </>
  );
}
