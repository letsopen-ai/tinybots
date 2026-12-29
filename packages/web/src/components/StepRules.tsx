import { useEffect, useState } from "react";
import { STEP_KIND_LABELS, type ApiStepRule } from "@tinybots/protocol";
import { useAppState, useAppStore } from "@/lib/AppContext";
import type { Bot } from "@/lib/api";

/** What the owner always allows this bot to do in an app, with a way to take it back. */
export function StepRules({ bot }: { bot: Bot }) {
  const store = useAppStore();
  const { machines } = useAppState();
  const [rules, setRules] = useState<ApiStepRule[]>([]);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let current = true;
    void store.loadStepRules(bot.id).then((loaded) => {
      if (current && loaded) setRules(loaded);
    });
    return () => {
      current = false;
    };
  }, [store, bot.id]);

  async function remove(rule: ApiStepRule): Promise<void> {
    setBusy(true);
    const left = await store.removeStepRule(bot.id, rule);
    if (left) setRules(left);
    setBusy(false);
  }

  if (rules.length === 0) return null;
  return (
    <>
      <h3 className="botPageTitle">Always allowed steps</h3>
      <div className="botPageList" aria-label={`Always allowed steps for ${bot.name}`}>
        {rules.map((rule) => {
          const computer = machines.find((machine) => machine.id === rule.machineId)?.name;
          const what = `${STEP_KIND_LABELS[rule.kind]} in ${rule.app}`;
          return (
            <div className="botPageRow" key={`${rule.machineId}:${rule.app}:${rule.kind}`}>
              <div className="grow">
                <b>{what}</b>
                <small>On {computer ?? "a removed computer"}, without asking</small>
              </div>
              <button
                type="button"
                className="botPageLink"
                aria-label={`Ask again before: ${what}`}
                disabled={busy}
                onClick={() => void remove(rule)}
              >
                Ask again
              </button>
            </div>
          );
        })}
      </div>
    </>
  );
}
