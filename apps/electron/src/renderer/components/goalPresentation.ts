import type { NarrationRunItem, RunItem } from '../model/runItem';

const GOAL_CLEAR_TOKENS = new Set(['clear', 'stop', 'off', 'reset', 'none', 'cancel']);

type GoalState = { active: boolean; objective: string };

const emptyGoal: GoalState = { active: false, objective: '' };
const goalByItems = new WeakMap<readonly RunItem[], GoalState>();
const objectiveByItem = new WeakMap<NarrationRunItem, string | null>();
const GOAL_ERROR = 'Goal cleared after an unrecoverable error';
const GOAL_TERMINAL_PREFIXES = ['✔ Goal achieved (', "✘ Goal couldn't be achieved ("];

function foldGoal(items: readonly RunItem[], initial: GoalState, start = 0): GoalState {
  let { active, objective } = initial;
  for (let index = start; index < items.length; index++) {
    const item = items[index]!;
    if (item.type === 'narration' && item.role === 'user') {
      const match = /^\s*\/goal(?:\s+([\s\S]*))?\s*$/i.exec(item.text);
      const args = match?.[1]?.trim();
      if (args && !item.delivery) {
        active = !GOAL_CLEAR_TOKENS.has(args.toLocaleLowerCase());
        if (active) objective = args;
      }
      continue;
    }
    if (item.type === 'command' && item.name.trim().split(/\s/, 1)[0]?.toLocaleLowerCase() === '/goal') {
      const output = item.output.trim().toLocaleLowerCase();
      if (output.startsWith('goal active:') || output.startsWith('goal set:')) {
        active = !item.isError;
        const reported = item.output.trim().replace(/^goal (?:active|set):\s*/i, '').trim();
        objective = output.startsWith('goal active:')
          ? reported.replace(/ \((?:not yet evaluated|\d+ turns?)\)(?:\nLast check: [\s\S]*)?$/, '')
          : reported;
      }
      else if (
        output.startsWith('no goal set')
        || output.startsWith('goal cleared:')
        || output.includes('only available in trusted workspaces')
        || output.includes("can't run while hooks are restricted")
        || output.startsWith('goal condition is limited')
      ) active = false;
      continue;
    }
    if (
      item.type === 'narration'
      && (item.text.includes(GOAL_ERROR)
        || GOAL_TERMINAL_PREFIXES.some(prefix => item.text.startsWith(prefix)))
    ) active = false;
  }
  if (!active || !objective.trim()) return emptyGoal;
  return active === initial.active && objective === initial.objective ? initial : { active, objective };
}

/** Project the visible Goal lifecycle once per transcript snapshot. */
export function composerGoalState(items: readonly RunItem[]): GoalState {
  const previous = goalByItems.get(items);
  if (previous) return previous;
  const goal = foldGoal(items, emptyGoal);
  goalByItems.set(items, goal);
  return goal;
}

/** Carry Goal state across a reducer change that preserves existing Goal rows. */
export function extendComposerGoalState(previous: readonly RunItem[], items: readonly RunItem[]): void {
  const goal = composerGoalState(previous);
  goalByItems.set(items, items.length === previous.length ? goal : foldGoal(items, goal, previous.length));
}

/** Streaming can only introduce a completion marker at the prefix or across the new chunk. */
export function goalTextDeltaChangesState(previous: string, delta: string): boolean {
  if (GOAL_TERMINAL_PREFIXES.some(prefix => previous.length < prefix.length
      && (previous + delta.slice(0, prefix.length)).startsWith(prefix))) return true;
  return (previous.slice(1 - GOAL_ERROR.length) + delta).includes(GOAL_ERROR);
}

export function goalMessageObjective(text: string): string | null {
  const match = /^\s*\/goal\s+([\s\S]+?)\s*$/i.exec(text);
  const objective = match?.[1];
  return objective && !GOAL_CLEAR_TOKENS.has(objective.toLowerCase()) ? objective : null;
}

/** The bubble and its caption share the same immutable row unless the display text differs. */
export function goalRowObjective(item: NarrationRunItem): string | null {
  const cached = objectiveByItem.get(item);
  if (cached !== undefined) return cached;
  const objective = goalMessageObjective(item.text);
  objectiveByItem.set(item, objective);
  return objective;
}
