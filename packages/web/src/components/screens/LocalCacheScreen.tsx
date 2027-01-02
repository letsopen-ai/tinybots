import { useCallback, useEffect, useState } from "react";
import { useAppStore } from "@/lib/AppContext";
import {
  cacheFeatureEnabled,
  getLocalCacheStatus,
  type LocalCacheStatus,
} from "@/lib/local-cache";
import { Button } from "../ui/button";

const dateFormatter = new Intl.DateTimeFormat(undefined, {
  day: "numeric",
  month: "short",
  year: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 KB";
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function reasonLabel(status: LocalCacheStatus): string | null {
  if (status.reason) {
    switch (status.reason) {
      case "quota":
        return "Paused after the browser storage quota was reached.";
      case "user_clear":
        return "Cleared on this page. New activity is not cached until you reopen the app.";
      case "auth_401":
      case "logout":
      case "device_revoked":
        return "Cleared when this device signed out.";
      case "unavailable":
        return "Local cache is unavailable in this browser context (for example private browsing).";
      case "open_failed":
        return "The browser blocked local cache storage.";
      default:
        return `Local cache is paused (${status.reason}).`;
    }
  }
  if (!status.enabled) return "Local cache is turned off. The app uses the network path.";
  if (!status.available) return "Local cache is unavailable in this browser context.";
  return null;
}

export function LocalCacheScreen() {
  const store = useAppStore();
  const [status, setStatus] = useState<LocalCacheStatus | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [includeDrafts, setIncludeDrafts] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  const loadStatus = useCallback(async () => {
    try {
      setStatus(await getLocalCacheStatus());
    } catch {
      setStatus(null);
    }
  }, []);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  async function confirmClear() {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await store.clearLocalCache({ includeDrafts });
      setMessage(
        includeDrafts
          ? "Local cache and unsent drafts were cleared. This page will not cache new activity until you reopen the app."
          : "Local cache cleared. This page will not cache new activity until you reopen the app.",
      );
      setConfirming(false);
      setIncludeDrafts(false);
      await loadStatus();
    } catch {
      setError("Could not clear local cache. Close other tabs and try again.");
    } finally {
      setBusy(false);
    }
  }

  async function toggleEnabled() {
    const next = !cacheFeatureEnabled();
    store.setLocalCacheEnabled(next);
    setMessage(next ? "Local cache turned on." : "Local cache turned off. The app uses the network path.");
    setError("");
    await loadStatus();
  }

  const reason = status ? reasonLabel(status) : null;
  return (
    <div className="item localCacheSettings">
      <p>
        This browser keeps a rebuildable copy of confirmed chat messages, chat titles and bot
        display details so a slow or unreachable network can show a read-only copy. The copy is
        safe to delete: server updates always replace it, and clearing it never deletes chats on
        the server.
      </p>
      {status ? (
        <dl className="localCacheStatus">
          <div>
            <dt>Storage used</dt>
            <dd>{formatBytes(status.approxBytes)}</dd>
          </div>
          <div>
            <dt>Cached chats</dt>
            <dd>{status.histories}</dd>
          </div>
          <div>
            <dt>Cached messages</dt>
            <dd>{status.messages}</dd>
          </div>
          <div>
            <dt>Last synced</dt>
            <dd>{status.lastSyncAt ? dateFormatter.format(status.lastSyncAt) : "Not yet"}</dd>
          </div>
        </dl>
      ) : null}
      {reason ? <p role="status">{reason}</p> : null}
      <div className="choices">
        <Button className="pill" isDisabled={busy} onPress={() => void toggleEnabled()}>
          {cacheFeatureEnabled() ? "Turn off local cache" : "Turn on local cache"}
        </Button>
        {!confirming ? (
          <Button
            className="pill danger"
            isDisabled={busy}
            onPress={() => {
              setConfirming(true);
              setIncludeDrafts(false);
              setMessage("");
              setError("");
            }}
          >
            Clear local cache…
          </Button>
        ) : null}
      </div>

      {confirming ? (
        <section aria-label="Confirm clearing local cache">
          <p>
            <b>Delete this browser&apos;s local cache?</b>
          </p>
          <p>This deletes the rebuildable copy in tinybots-cache-v1:</p>
          <ul>
            <li>cached chat copies and confirmed messages</li>
            <li>the cached chat list and bot display details</li>
            <li>the cached UI position and cache status</li>
          </ul>
          <p>It keeps:</p>
          <ul>
            <li>signed-in cookies</li>
            <li>appearance and lastBotAvatar</li>
            <li>unsent drafts, unless you tick the separate option below</li>
            <li>the trusted approval key (tinybots-approval-key)</li>
            <li>push subscription and notification permission</li>
            <li>server chats, settings and credentials</li>
          </ul>
          <p>
            Your current chat stays on screen. Server chats, settings and the app on your other
            devices are not changed.
          </p>
          <label className="localCacheDraftOption">
            <input
              type="checkbox"
              checked={includeDrafts}
              disabled={busy}
              onChange={(event) => setIncludeDrafts(event.target.checked)}
            />
            Also delete unsent drafts (cannot be undone)
          </label>
          {includeDrafts ? (
            <p role="alert">
              Unsent drafts are not stored on the server and cannot be recovered after deletion.
            </p>
          ) : null}
          <div className="choices">
            <Button className="pill" isDisabled={busy} onPress={() => setConfirming(false)}>
              Cancel
            </Button>
            <Button className="pill danger" isDisabled={busy} onPress={() => void confirmClear()}>
              {busy ? "Clearing…" : "Clear local cache"}
            </Button>
          </div>
        </section>
      ) : null}
      <p role="status" aria-live="polite">
        {busy ? "Clearing local cache…" : message}
      </p>
      {error ? <p role="alert">{error}</p> : null}
    </div>
  );
}
