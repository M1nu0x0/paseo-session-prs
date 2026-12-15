import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const prViewSchema = z.object({
  url: z.string(),
  repo: z.string(),
  number: z.number(),
  title: z.string().nullable(),
  state: z.enum(["OPEN", "MERGED", "CLOSED", "UNKNOWN"]),
  isDraft: z.boolean(),
  updatedAt: z.string().nullable(),
  additions: z.number().nullable(),
  deletions: z.number().nullable(),
  ci: z.enum(["success", "failure", "pending", "none"]),
  conflict: z.boolean(),
  failing: z.array(z.string()),
  upkeep: z.boolean(),
  upkeepLoop: z.boolean(),
  /** Null with upkeep off. Watching: nothing open. Review: nothing open and a review is asked for. Queued: something to send once the session is free. Asked: sent, the agent is on it. Waiting: the agent needs the user. Stuck: the agent left it. */
  upkeepState: z.enum(["watching", "review", "queued", "asked", "waiting", "stuck"]).nullable(),
  /** The agent's own words about that state, from its report. */
  upkeepNote: z.string().nullable(),
  /** Another session that has upkeep on for this pull request. */
  upkeepBy: z.string().nullable(),
  autoMerge: z.boolean(),
  lastFixAt: z.number().nullable(),
  author: z.string().nullable(),
  group: z.enum(["mine", "review", "mentioned"]),
  error: z.string().nullable(),
});
export type PrView = z.output<typeof prViewSchema>;

export const issueViewSchema = z.object({
  url: z.string(),
  repo: z.string(),
  number: z.number(),
  title: z.string().nullable(),
  state: z.enum(["OPEN", "CLOSED", "UNKNOWN"]),
  stateReason: z.string().nullable(),
  updatedAt: z.string().nullable(),
  labels: z.array(z.string()),
  assignees: z.array(z.string()),
  linkedPrs: z.array(z.object({ number: z.number(), url: z.string(), title: z.string().nullable(), state: z.string(), isDraft: z.boolean(), repo: z.string() })),
  author: z.string().nullable(),
  group: z.enum(["mine", "mentioned"]),
  error: z.string().nullable(),
});
export type IssueView = z.output<typeof issueViewSchema>;

export const agentPrsSchema = z.object({ agentId: z.string(), title: z.string().nullable(), workspaceId: z.string(), prs: z.array(prViewSchema), issues: z.array(issueViewSchema) });
export type AgentPrs = z.output<typeof agentPrsSchema>;

const target = z.object({ agentId: z.string(), url: z.string() });
const ok = z.object({ ok: z.boolean(), error: z.string().nullable() });

export const listRpc = defineRpc({ name: "prs.list", input: z.object({}), output: z.object({ agents: z.array(agentPrsSchema) }) });
export const addRpc = defineRpc({ name: "prs.add", input: target.extend({ workspaceId: z.string() }), output: ok });
export const removeRpc = defineRpc({ name: "prs.remove", input: target, output: ok });
export const upkeepRpc = defineRpc({ name: "prs.upkeep", input: target.extend({ on: z.boolean(), loop: z.boolean().default(false) }), output: ok });
export const autoMergeRpc = defineRpc({ name: "prs.auto_merge", input: target.extend({ on: z.boolean() }), output: ok });
export const refreshRpc = defineRpc({ name: "prs.refresh", input: z.object({}), output: ok });
export const issueAddRpc = defineRpc({ name: "issues.add", input: target.extend({ workspaceId: z.string() }), output: ok });
export const issueRemoveRpc = defineRpc({ name: "issues.remove", input: target, output: ok });

export interface PrRef { owner: string; repo: string; number: number; url: string }

const URL_OF = { pull: /https:\/\/github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)\/pull\/(\d+)/g, issues: /https:\/\/github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)\/issues\/(\d+)/g };

function findRefs(text: string, kind: keyof typeof URL_OF): PrRef[] {
  const found = new Map<string, PrRef>();
  for (const [, owner, repo, num] of text.matchAll(URL_OF[kind])) {
    const number = Number(num);
    if (!owner || !repo || !Number.isSafeInteger(number) || number < 1) continue;
    const url = `https://github.com/${owner}/${repo}/${kind}/${number}`;
    found.set(url.toLowerCase(), { owner, repo, number, url });
  }
  return [...found.values()];
}

/** GitHub pull request URLs in `text`, canonical and deduplicated; issue URLs never match. */
export const findPrUrls = (text: string) => findRefs(text, "pull");
export const findIssueUrls = (text: string) => findRefs(text, "issues");

const single = (refs: PrRef[]) => refs.length === 1 ? refs[0]! : null;
export const parsePrUrl = (text: string) => single(findPrUrls(text.trim()));
export const parseIssueUrl = (text: string) => single(findIssueUrls(text.trim()));

/** How every upkeep message starts. Nothing written by other people is ever on that first line. */
export const EVENT_MARK = "[pr-upkeep 1] ";
const EVENT_LINE = /^\[pr-upkeep 1\] ([A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100})#([1-9][0-9]{0,8}) @[0-9a-f]{7,40} checks=(\d{1,3}) conflict=(yes|no) feedback=(\d{1,3}) loop=(?:on|off)(?: id=([a-z0-9]{1,12}))?(?: threads=(\d{1,3}) approvals=(\d{1,3}))?\n/;

/** `id` tells one message for a PR from the next; messages from before reports were read have none. */
/** `threads` (unresolved review threads) and `approvals` (on the newest commit) describe the whole PR; older messages have neither. */
export interface UpkeepEvent { pr: string; url: string; id: string | null; checks: number; comments: number; conflict: boolean; threads?: number; approvals?: number }

/** What the first line of an upkeep message says, or null for any other message. */
export function parseEvent(raw: string): UpkeepEvent | null {
  const line = EVENT_LINE.exec(raw.trimStart());
  return line && { pr: `${line[1]}#${line[2]}`, url: `https://github.com/${line[1]}/pull/${line[2]}`, id: line[6] ?? null, checks: Number(line[3]), comments: Number(line[5]), conflict: line[4] === "yes", ...(line[7] ? { threads: Number(line[7]), approvals: Number(line[8]) } : {}) };
}

export type Group = PrView["group"];

/**
 * Where an item is listed. Mine: one of the user's accounts wrote it or is assigned, or the user added it by hand
 * or has upkeep on. Review: one of those accounts was asked to review it. Anything else was only mentioned.
 * An item GitHub has not answered for yet counts as mine, so it is never hidden unread.
 */
export function groupOf(tracked: { manual?: boolean; upkeep?: boolean }, known: { author: string | null; assignees: readonly string[]; reviewers?: readonly string[] } | null, accounts: readonly string[]): Group {
  if (tracked.manual || tracked.upkeep || !known || accounts.length === 0) return "mine";
  const me = (login: string | null) => !!login && accounts.some((account) => account.toLowerCase() === login.toLowerCase());
  if (me(known.author) || known.assignees.some(me)) return "mine";
  return known.reviewers?.some(me) ? "review" : "mentioned";
}

export const SORTS = ["status", "updated", "repo"] as const;
export type SortKey = (typeof SORTS)[number];

export const RANK_LABELS = ["Blocker", "CI Running", "No Blocker", "Draft", "Unknown", "Merged·Closed"] as const;
export const DONE_RANK = 5;

/** Status: what needs attention first (failing or conflicting, then running, then green), unreadable, then closed. Within one status the order is by repository and number, so a push or a comment moves nothing. */
export function rank(pr: PrView): number {
  if (pr.state === "MERGED" || pr.state === "CLOSED") return 5;
  if (pr.state === "UNKNOWN") return 4;
  if (pr.ci === "failure" || pr.conflict) return 0;
  if (pr.ci === "pending") return 1;
  return pr.isDraft ? 3 : 2;
}

const recent = (a: { updatedAt: string | null }, b: { updatedAt: string | null }) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "");
const byRepo = (a: { repo: string; number: number }, b: { repo: string; number: number }) => a.repo.localeCompare(b.repo) || b.number - a.number;

export function sortPrs(prs: readonly PrView[], key: SortKey): PrView[] {
  const order = { status: (a: PrView, b: PrView) => rank(a) - rank(b) || byRepo(a, b), updated: recent, repo: byRepo }[key];
  return [...prs].sort(order);
}

export const ISSUE_RANK_LABELS = ["Open", "Unknown", "Closed"] as const;
export const ISSUE_DONE_RANK = 2;
export const issueRank = (issue: IssueView) => issue.state === "OPEN" ? 0 : issue.state === "UNKNOWN" ? 1 : 2;

export function sortIssues(issues: readonly IssueView[], key: SortKey): IssueView[] {
  const order = { status: (a: IssueView, b: IssueView) => issueRank(a) - issueRank(b) || byRepo(a, b), updated: recent, repo: byRepo }[key];
  return [...issues].sort(order);
}

/** `owner/repo`, or just `repo` when every item shown shares that owner. */
export function shortRepo(repo: string, all: readonly { repo: string }[]): string {
  const owner = repo.split("/")[0] ?? "";
  return all.every((item) => item.repo.split("/")[0] === owner) ? repo.slice(owner.length + 1) : repo;
}
