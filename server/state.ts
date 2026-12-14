import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export const OUTCOMES = ["fixed", "no change", "working", "waiting", "left alone", "refused"] as const;
export type Outcome = (typeof OUTCOMES)[number];

export interface TrackedPr {
  url: string;
  removed: boolean;
  /** Added or tracked by the user, so it is listed as theirs whoever wrote it. */
  manual?: boolean;
  upkeep: boolean;
  /** Upkeep that also re-requests review once the fix is pushed. */
  loop?: boolean;
  /** Reviews and comments older than this are not sent to the agent. */
  upkeepSince: number;
  /** Blocker keys already sent, so one problem is sent once. */
  sent: string[];
  /** Events sent for the head commit `sendsAt`; upkeep turns itself off at the cap. */
  sends?: number;
  sendsAt?: string;
  /** The newest message: its head commit, when the PR was read for it, and the id on its first line. */
  last?: { sha: string; at: number; id?: string };
  /** What the agent's report said about a blocker, by key; `sha` is the head commit the report was about. */
  said?: Record<string, { as: Outcome; note: string; sha: string }>;
  /** Upkeep turned itself off at the cap. */
  capped?: boolean;
  lastFixAt: number | null;
}

export interface TrackedIssue { url: string; removed: boolean; manual?: boolean }

export interface AgentState {
  workspaceId: string;
  cursor: { epoch: string; seq: number } | null;
  /** The upkeep message whose report the scan is reading: every agent message up to the next user message. */
  event?: { url: string; id: string };
  prs: TrackedPr[];
  issues?: TrackedIssue[];
  issuesBackfilled?: boolean;
}

export interface State { agents: Record<string, AgentState> }

const dir = () => join(process.env.PASEO_HOME || join(homedir(), ".paseo"), "plugin-data", "session-prs");

/** Empty state only when there is no file yet; an unreadable file is moved aside, never overwritten. */
export async function loadState(): Promise<State> {
  const file = join(dir(), "state.json");
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { agents: {} };
    throw error;
  }
  try {
    const state = JSON.parse(text) as State;
    if (state && typeof state.agents === "object" && state.agents !== null && !Array.isArray(state.agents)) return state;
  } catch { /* moved aside below */ }
  await rename(file, `${file}.corrupt-${Date.now()}`);
  return { agents: {} };
}

let saving: Promise<void> = Promise.resolve();
let seq = 0;

/** Writes go one at a time, each through its own temp file, so the last call's state is what stays. */
export function saveState(state: State): Promise<void> {
  const text = JSON.stringify(state, null, 2);
  const run = saving.catch(() => {}).then(async () => {
    await mkdir(dir(), { recursive: true });
    const tmp = join(dir(), `state.json.${process.pid}.${++seq}.tmp`);
    await writeFile(tmp, text);
    await rename(tmp, join(dir(), "state.json"));
  });
  saving = run;
  return run;
}

export function track<T extends { url: string; removed: boolean; manual?: boolean }>(list: T[], item: T, manual: boolean): boolean {
  const existing = list.find((entry) => entry.url.toLowerCase() === item.url.toLowerCase());
  if (!existing) { list.push(manual ? { ...item, manual } : item); return true; }
  if (manual && (existing.removed || !existing.manual)) { existing.removed = false; existing.manual = true; return true; }
  return false;
}

/** One session keeps a PR's upkeep: among the sessions `live` accepts, the one that turned it on last. */
export function singleUpkeep(state: State, live: (agentId: string) => boolean): boolean {
  const owner = new Map<string, TrackedPr>();
  let changed = false;
  for (const [agentId, agent] of Object.entries(state.agents)) {
    if (!live(agentId)) continue;
    for (const pr of agent.prs) {
      if (!pr.upkeep || pr.removed) continue;
      const held = owner.get(pr.url.toLowerCase());
      const loser = held && held.upkeepSince >= pr.upkeepSince ? pr : held;
      if (loser) { loser.upkeep = false; changed = true; }
      if (loser !== pr) owner.set(pr.url.toLowerCase(), pr);
    }
  }
  return changed;
}

export const newPr =(url: string): TrackedPr => ({ url, removed: false, upkeep: false, upkeepSince: 0, sent: [], lastFixAt: null });
