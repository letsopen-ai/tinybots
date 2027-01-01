//! Local history retention policy shared across desktop history stores.
//!
//! Enforces both a maximum age window (default 30 days) and a maximum total
//! byte size (default 300 MB / MiB, matching the desktop UI's `formatBytes`),
//! evicting the oldest entries first whenever either limit is exceeded.

/// Default maximum age for local desktop history: 30 days in milliseconds.
pub const DEFAULT_HISTORY_MAX_AGE_MS: u64 = 30 * 24 * 60 * 60 * 1000;

/// Default maximum total size for local desktop history: 300 MB (300 MiB,
/// binary megabytes matching the desktop app's `formatBytes`).
pub const DEFAULT_HISTORY_MAX_BYTES: u64 = 300 * 1024 * 1024;

/// Retention limits for a local history store.
///
/// Whichever limit is tighter applies first, removing the oldest records until
/// all retained records are within `max_age_ms` and their total size fits
/// within `max_total_bytes`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HistoryRetention {
    pub max_age_ms: u64,
    pub max_total_bytes: u64,
}

impl Default for HistoryRetention {
    fn default() -> Self {
        Self {
            max_age_ms: DEFAULT_HISTORY_MAX_AGE_MS,
            max_total_bytes: DEFAULT_HISTORY_MAX_BYTES,
        }
    }
}

impl HistoryRetention {
    pub const fn new(max_age_ms: u64, max_total_bytes: u64) -> Self {
        Self {
            max_age_ms,
            max_total_bytes,
        }
    }

    /// Inclusive oldest timestamp (ms since Unix epoch) retained at `now_ms`.
    pub const fn cutoff_ms(&self, now_ms: u64) -> u64 {
        now_ms.saturating_sub(self.max_age_ms)
    }

    /// Filters a sequence of `(timestamp_ms, line)` JSONL entries (lines
    /// without trailing newlines) according to this policy and returns the
    /// retained JSONL content in original input order.
    ///
    /// Entries older than `cutoff_ms(now_ms)` are dropped first. Among the
    /// remaining entries, higher timestamps are treated as newer, and for equal
    /// timestamps the later entry in the input iterator is treated as newer.
    /// Entries are kept newest-first while their cumulative encoded size
    /// (`line.len() + 1` bytes each for the trailing `\n`) fits within
    /// `max_total_bytes`; once adding the next-newest entry would exceed the
    /// budget, all remaining older entries are evicted.
    pub fn retain_jsonl<'a, I>(&self, entries: I, now_ms: u64) -> String
    where
        I: IntoIterator<Item = (u64, &'a str)>,
    {
        self.retain_jsonl_to_target(entries, now_ms, self.max_total_bytes)
    }

    /// Like `retain_jsonl`, but evicts down to `target_bytes` (clamped to
    /// `max_total_bytes`) instead of the hard budget. The newest eligible
    /// record is always kept while it fits `max_total_bytes`, even when it is
    /// larger than the softer target; callers use a smaller target to leave
    /// headroom without risking the newest record.
    pub fn retain_jsonl_to_target<'a, I>(&self, entries: I, now_ms: u64, target_bytes: u64) -> String
    where
        I: IntoIterator<Item = (u64, &'a str)>,
    {
        if self.max_total_bytes == 0 {
            return String::new();
        }

        let cutoff = self.cutoff_ms(now_ms);
        let mut candidates: Vec<(usize, u64, &'a str)> = entries
            .into_iter()
            .enumerate()
            .filter(|&(_, (timestamp, _))| timestamp >= cutoff)
            .map(|(index, (timestamp, line))| (index, timestamp, line))
            .collect();

        // Sort newest-first: higher timestamp first, then later input index.
        candidates.sort_by(|left, right| right.1.cmp(&left.1).then_with(|| right.0.cmp(&left.0)));

        let target = target_bytes.min(self.max_total_bytes);
        let mut used_bytes: u64 = 0;
        let mut selected: Vec<(usize, &'a str)> = Vec::new();
        for (position, (index, _, line)) in candidates.into_iter().enumerate() {
            let line_bytes = (line.len() as u64).saturating_add(1);
            let Some(next_used) = used_bytes.checked_add(line_bytes) else {
                break;
            };
            let limit = if position == 0 {
                // Headroom is optional for the newest record: keep it whenever
                // the hard budget allows, even if it alone exceeds the target.
                self.max_total_bytes
            } else {
                target
            };
            if next_used > limit {
                break;
            }
            used_bytes = next_used;
            selected.push((index, line));
        }

        // Restore original input order so log order and tie-breaking stay intact.
        selected.sort_by_key(|&(index, _)| index);

        let mut out = String::with_capacity(usize::try_from(used_bytes).unwrap_or(0));
        for (_, line) in selected {
            out.push_str(line);
            out.push('\n');
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_are_30_days_and_300_mb() {
        let policy = HistoryRetention::default();
        assert_eq!(DEFAULT_HISTORY_MAX_AGE_MS, 30 * 24 * 60 * 60 * 1000);
        assert_eq!(DEFAULT_HISTORY_MAX_BYTES, 300 * 1024 * 1024);
        assert_eq!(policy.max_age_ms, DEFAULT_HISTORY_MAX_AGE_MS);
        assert_eq!(policy.max_total_bytes, DEFAULT_HISTORY_MAX_BYTES);
    }

    #[test]
    fn age_limit_drops_old_entries_even_when_size_is_ample() {
        let policy = HistoryRetention::new(1_000, 1024 * 1024);
        let now = 10_000;
        assert_eq!(policy.cutoff_ms(now), 9_000);

        let entries = [
            (8_999, r#"{"id":"expired"}"#),
            (9_000, r#"{"id":"boundary"}"#),
            (9_500, r#"{"id":"fresh"}"#),
        ];

        let retained = policy.retain_jsonl(entries, now);
        assert_eq!(retained, "{\"id\":\"boundary\"}\n{\"id\":\"fresh\"}\n");
    }

    #[test]
    fn size_limit_evicts_oldest_first_and_handles_exact_fit_boundary() {
        let l1 = r#"{"id":1}"#; // 8 + 1 = 9 bytes
        let l2 = r#"{"id":2}"#; // 9 bytes
        let l3 = r#"{"id":3}"#; // 9 bytes
        let line_bytes = (l1.len() + 1) as u64;
        assert_eq!(line_bytes, 9);

        // Exact fit for 2 newest records.
        let exact = HistoryRetention::new(10_000, line_bytes * 2);
        let entries = [(100, l1), (200, l2), (300, l3)];
        let retained = exact.retain_jsonl(entries, 500);
        assert_eq!(retained, format!("{l2}\n{l3}\n"));
        assert_eq!(retained.len() as u64, exact.max_total_bytes);

        // One byte shy of 2 records keeps only the newest 1 (and does not skip
        // over the medium entry to keep a tiny older entry).
        let tight = HistoryRetention::new(10_000, line_bytes * 2 - 1);
        let entries_with_tiny_old = [(100, "{}"), (200, l2), (300, l3)];
        let retained_tight = tight.retain_jsonl(entries_with_tiny_old, 500);
        assert_eq!(retained_tight, format!("{l3}\n"));
    }

    #[test]
    fn whichever_limit_is_tighter_wins() {
        let now = 50_000;
        let entries = [
            (10_000, r#"{"n":1}"#), // expired when max_age_ms == 5_000
            (46_000, r#"{"n":2}"#), // fresh, 8 bytes with newline
            (47_000, r#"{"n":3}"#), // fresh, 8 bytes with newline
            (48_000, r#"{"n":4}"#), // fresh, 8 bytes with newline
        ];

        // Age drops n=1 while size budget (32 bytes) would fit all 4.
        let age_tighter = HistoryRetention::new(5_000, 32);
        assert_eq!(
            age_tighter.retain_jsonl(entries, now),
            "{\"n\":2}\n{\"n\":3}\n{\"n\":4}\n"
        );

        // Size (16 bytes = 2 lines) drops n=1 and n=2 while age (100_000) would keep all 4.
        let size_tighter = HistoryRetention::new(100_000, 16);
        assert_eq!(
            size_tighter.retain_jsonl(entries, now),
            "{\"n\":3}\n{\"n\":4}\n"
        );

        // Both apply together: age drops n=1, size (16 bytes) also drops n=2.
        let both = HistoryRetention::new(5_000, 16);
        assert_eq!(both.retain_jsonl(entries, now), "{\"n\":3}\n{\"n\":4}\n");
    }

    #[test]
    fn equal_timestamps_keep_later_lines_when_only_some_fit() {
        let l1 = r#"{"seq":1}"#; // 10 bytes with newline
        let l2 = r#"{"seq":2}"#;
        let l3 = r#"{"seq":3}"#;
        let policy = HistoryRetention::new(10_000, 20);

        let retained = policy.retain_jsonl([(500, l1), (500, l2), (500, l3)], 1_000);
        assert_eq!(retained, format!("{l2}\n{l3}\n"));
    }

    #[test]
    fn original_input_order_is_preserved_even_when_timestamps_are_unsorted() {
        let a = r#"{"k":"a"}"#; // 10 bytes
        let b = r#"{"k":"b"}"#;
        let c = r#"{"k":"c"}"#;
        let d = r#"{"k":"d"}"#;
        let policy = HistoryRetention::new(10_000, 20);

        // Newest two are timestamp 300 (index 0) and 250 (index 2); output must keep index 0 before index 2.
        let entries = [(300, a), (100, b), (250, c), (200, d)];
        let retained = policy.retain_jsonl(entries, 1_000);
        assert_eq!(retained, format!("{a}\n{c}\n"));
    }

    #[test]
    fn zero_budget_and_oversized_single_record_return_empty() {
        let zero = HistoryRetention::new(10_000, 0);
        assert_eq!(zero.retain_jsonl([(100, "{}")], 100), "");

        // Newest record is 25 bytes (> 10 byte budget), so even though an older
        // 3-byte record exists, nothing is retained.
        let oversized = HistoryRetention::new(10_000, 10);
        let entries = [(100, "{}"), (200, r#"{"payload":"too-large!!"}"#)];
        assert_eq!(oversized.retain_jsonl(entries, 300), "");
    }

    #[test]
    fn softer_target_never_drops_a_newest_record_that_fits_the_hard_budget() {
        // Newest line is 950 bytes with its newline: it fits the 1,000 byte
        // hard budget but not the 900 byte headroom target.
        let large = "x".repeat(948); // 948 + '\n' = 949 bytes
        let large_bytes = (large.len() + 1) as u64;
        assert_eq!(large_bytes, 949);
        let policy = HistoryRetention::new(10_000, 1_000);

        // With an older small entry present, the soft target still keeps the
        // newest record instead of emptying the log.
        let entries = [(100, r#"{"old":1}"#), (200, large.as_str())];
        let retained = policy.retain_jsonl_to_target(entries, 300, 900);
        assert_eq!(retained, format!("{large}\n"));

        // Normal records still prune down to the soft target.
        let entries = [(100, r#"{"id":1}"#), (200, r#"{"id":2}"#), (300, r#"{"id":3}"#)];
        let retained = policy.retain_jsonl_to_target(entries, 400, 20);
        assert_eq!(retained, "{\"id\":2}\n{\"id\":3}\n");

        // A newest record over the hard budget is still dropped.
        let over = "y".repeat(1_100);
        let entries = [(100, r#"{"id":1}"#), (200, over.as_str())];
        assert_eq!(policy.retain_jsonl_to_target(entries, 300, 900), "");
    }
}
