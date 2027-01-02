export const DEFAULT_ARCHIVE_RETENTION_DAYS = 60;
export const MIN_ARCHIVE_RETENTION_DAYS = 1;
export const MAX_ARCHIVE_RETENTION_DAYS = 3650;

export interface ApiArchiveRetentionSettings {
  /** Days after archival before deletion. Defaults to 60. Null keeps chats forever. */
  retentionDays: number | null;
}

/** Both PUT and PATCH require the single retention setting. */
export type ApiArchiveRetentionPatch = ApiArchiveRetentionSettings;

export interface ApiArchiveSessionRequest {
  /** Required to archive a chat that still has active origin-chat scheduled tasks. */
  confirmDeleteScheduledTasks?: boolean;
  /**
   * Exact IDs of active bound scheduled tasks the owner confirmed deleting.
   * When active bound tasks exist, every currently active task ID must be included
   * or the server refuses with 409 `scheduled_tasks_bound`.
   */
  confirmedRoutineIds?: string[];
}
