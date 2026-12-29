import type { ApiWorkSwitchOptions, WorkExecutor, WorkLocalAgent } from "@tinybots/protocol";
import type { WorkRow } from "./store";
import { localAgentStates, type RoutingMachineCapabilities } from "./executor";

/** A running Work is stopped first, and starts again with the new agent. */
export const isSwitchableWork = (state: string): boolean =>
  state === "queued" || state === "running" || state === "paused" || state === "stopped";

/** The computer that has this Work's files: where its last agent ran, or was going to. */
export function workComputerId(
  sql: SqlStorage,
  work: Pick<WorkRow, "id" | "target_machine_id">,
): string | null {
  const job = sql
    .exec<{ machine_id: string }>(
      `SELECT machine_id FROM bot_work_jobs WHERE work_id = ?
        ORDER BY started_at DESC, call_id DESC LIMIT 1`,
      work.id,
    )
    .toArray()[0];
  return job?.machine_id ?? work.target_machine_id;
}

/**
 * Who could take over. `machine` comes from the computers this bot may use, so
 * a missing one means no access, whatever the reason.
 */
export function workSwitchOptions(
  executor: string,
  computerId: string | null,
  machine: RoutingMachineCapabilities | null,
  now: number,
): ApiWorkSwitchOptions {
  const none = (problem: string): ApiWorkSwitchOptions => ({
    computer: machine?.name ?? null,
    agents: [],
    problem,
  });
  if (computerId === null) return none("This Work has not used a computer.");
  if (!machine) return none("This bot can't use that computer now.");
  if (!machine.online) return none(`${machine.name} is offline.`);
  if (machine.paused) return none(`${machine.name} is paused.`);
  const agents = localAgentStates(machine, now).filter(({ agent }) => agent !== executor);
  return agents.length > 0
    ? { computer: machine.name, agents, problem: null }
    : none(`${machine.name} has no other agent.`);
}

/**
 * Told to every run after an owner's switch: the thread still holds the older
 * routing, which says to keep to the first agent.
 */
export function workSwitchNote(input: {
  from: string;
  to: WorkExecutor | WorkLocalAgent;
  computer: string | null;
}): string {
  const on = input.computer ? ` on ${input.computer}` : "";
  return (
    `[App note: The owner switched this Work from ${input.from} to ${input.to}${on}. ` +
    `This replaces every earlier executor routing. Use agent_${input.to}${on} in the same folder as before, ` +
    "and no other local agent. If it is unavailable or hits a limit, call ask_owner. " +
    "The earlier agent may have left partial edits, so check the folder first. " +
    `The app gives ${input.to} the brief, the owner's messages and the earlier answers.]`
  );
}
