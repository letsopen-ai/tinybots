import { useEffect, useId, useState } from "react";
import type { ApiRoutine } from "@tinybots/protocol";
import { Dialog, Modal, ModalOverlay } from "react-aria-components";
import { useAppState, useAppStore } from "@/lib/AppContext";
import type { Session } from "@/lib/api";
import { activeBoundRoutinesForSession } from "@/lib/routines";
import { Button } from "@/components/ui/button";
import { Icon } from "./Icon";

export function useArchiveChat(options: {
  session: Session;
  onArchived?: () => void;
  onError?: (message: string) => void;
}) {
  const state = useAppState();
  const store = useAppStore();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  const boundTasks = activeBoundRoutinesForSession(state.routines, options.session.id);

  useEffect(() => {
    if (confirmOpen && !busy && boundTasks.length === 0) {
      setConfirmOpen(false);
    }
  }, [boundTasks.length, busy, confirmOpen]);

  async function execute(
    confirmDeleteScheduledTasks: boolean,
    confirmedRoutineIds?: string[],
  ): Promise<boolean> {
    setBusy(true);
    const ok = confirmDeleteScheduledTasks
      ? await store.archiveSession(options.session.id, {
          confirmDeleteScheduledTasks: true,
          confirmedRoutineIds: confirmedRoutineIds ?? [],
        })
      : await store.archiveSession(options.session.id);
    setBusy(false);
    if (ok) {
      setConfirmOpen(false);
      options.onArchived?.();
      return true;
    }
    const latestBound = activeBoundRoutinesForSession(
      store.getState().routines,
      options.session.id,
    );
    if (latestBound.length > 0) {
      setConfirmOpen(true);
      return false;
    }
    setConfirmOpen(false);
    options.onError?.(store.getState().toast ?? "Could not archive this chat.");
    return false;
  }

  function requestArchive(): void {
    if (busy) return;
    if (boundTasks.length > 0) {
      setConfirmOpen(true);
      return;
    }
    void execute(false);
  }

  function cancelArchive(): void {
    if (busy) return;
    setConfirmOpen(false);
  }

  function confirmArchive(): void {
    if (busy) return;
    const ids = boundTasks.map((task) => task.id);
    if (ids.length === 0) {
      setConfirmOpen(false);
      return;
    }
    void execute(true, ids);
  }

  return {
    boundTasks,
    confirmOpen,
    busy,
    requestArchive,
    cancelArchive,
    confirmArchive,
  };
}

export function ArchiveChatConfirmDialog({
  isOpen,
  sessionTitle,
  tasks,
  busy,
  onCancel,
  onConfirm,
}: {
  isOpen: boolean;
  sessionTitle: string;
  tasks: readonly ApiRoutine[];
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const titleId = useId();
  const descId = useId();
  const count = tasks.length;
  if (!isOpen || count === 0) return null;
  const confirmLabel =
    count === 1 ? "Archive and delete task" : `Archive and delete ${count} tasks`;

  return (
    <ModalOverlay
      isOpen={isOpen}
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
      isDismissable={!busy}
      className="modalOverlay archiveConfirmOverlay"
    >
      <Modal className="appModal modalCompact archiveConfirmModal">
        <Dialog
          role="alertdialog"
          aria-labelledby={titleId}
          aria-describedby={descId}
          className="dialog"
        >
          <div className="modalHead">
            <h2 id={titleId}>Archive “{sessionTitle}”?</h2>
            <button
              type="button"
              className="round"
              aria-label="Close"
              disabled={busy}
              onClick={onCancel}
            >
              <Icon name="x" size={19} />
            </button>
          </div>
          <div className="content archiveConfirmBody">
            <p id={descId}>
              This chat has{" "}
              <b>
                {count} active scheduled {count === 1 ? "task" : "tasks"}
              </b>
              . Archiving it will permanently delete {count === 1 ? "this task" : "these tasks"}:
            </p>
            <ul className="archiveConfirmList">
              {tasks.map((task) => (
                <li key={task.id}>
                  <b>{task.name}</b>
                  <small>{task.scheduleText}</small>
                </li>
              ))}
            </ul>
            <div className="archiveConfirmActions">
              <Button className="pill" autoFocus isDisabled={busy} onPress={onCancel}>
                Cancel
              </Button>
              <Button
                className="pill danger"
                isDisabled={busy || count === 0}
                onPress={onConfirm}
              >
                {confirmLabel}
              </Button>
            </div>
          </div>
        </Dialog>
      </Modal>
    </ModalOverlay>
  );
}
