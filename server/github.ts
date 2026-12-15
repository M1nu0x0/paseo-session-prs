import { homedir } from "node:os";
import { execCommand } from "@getpaseo/plugin/server";
import type { IssueView, PrRef } from "../shared/prs";

/** `association` is GitHub's `authorAssociation`: the author's tie to the repository (OWNER, MEMBER, COLLABORATOR, NONE, …). */
export interface GhComment { id: number; author: string; isBot: boolean; association: string; at: string; url: string; body: string }
/** `rootId` is the thread's first comment, the one replies attach to; `recent` are its newest, oldest first. */
export interface GhThread { id: string; isResolved: boolean; resolvedBy?: string; path: string; line: number | null; rootId: number; recent: GhComment[] }
/** `sha` is the commit the review was written on. */
export interface GhReview extends GhComment { state: string; sha?: string }
/** `name` is `workflow / job` for an Actions run, so same-named jobs of two workflows stay apart. */
export interface GhCheck { name: string; conclusion: string; suite?: number; id?: number }

export interface GhPr {
  url: string;
  title: string;
  author: string;
  assignees: string[];
  /** People asked to review; teams are not listed. */
  reviewers: string[];
  state: "OPEN" | "MERGED" | "CLOSED";
  isDraft: boolean;
  updatedAt: string;
  additions: number;
  deletions: number;
  mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  headSha: string;
  baseRef: string;
  autoMerge: boolean;
  rollup: string | null;
  checks: GhCheck[];
  /** The rollup has more contexts than `checks` holds. */
  checksTruncated: boolean;
  /** Fetched with threads, reviews and comments; without them those lists are empty, not known to be empty. */
  feedback?: boolean;
  threads: GhThread[];
  reviews: GhReview[];
  comments: GhComment[];
}

export type GhIssue = Omit<IssueView, "repo" | "number" | "error" | "group">;

export const GH_ENV = { ...process.env, PATH: `${process.env.PATH ?? ""}:${process.env.HOME ?? ""}/.local/bin:/opt/homebrew/bin:/usr/local/bin`, GH_PROMPT_DISABLED: "1" };
const BATCH = 20;

const AUTHOR = "author { login __typename }";
const PR_FIELDS = `url title ${AUTHOR} assignees(first: 10) { nodes { login } } reviewRequests(first: 20) { nodes { requestedReviewer { ... on User { login } } } } state isDraft updatedAt additions deletions mergeable headRefOid baseRefName autoMergeRequest { enabledAt }
  commits(last: 1) { nodes { commit { statusCheckRollup { state contexts(first: 100) { totalCount nodes { __typename
    ... on CheckRun { databaseId name conclusion status checkSuite { databaseId workflowRun { workflow { name } } } } ... on StatusContext { context state } } } } } } }`;
/** Only PRs with upkeep on pay for these: they are what makes the query expensive. */
const FEEDBACK_FIELDS = `reviewThreads(last: 50) { nodes { id isResolved resolvedBy { login } path line first: comments(first: 1) { nodes { databaseId } } comments(last: 10) { nodes { databaseId ${AUTHOR} authorAssociation createdAt url body } } } }
  reviews(last: 20) { nodes { databaseId ${AUTHOR} authorAssociation state submittedAt url body commit { oid } } }
  comments(last: 20) { nodes { databaseId ${AUTHOR} authorAssociation createdAt url body } }`;
const LINKED_PR = "number url title state isDraft repository { nameWithOwner }";
/** PRs that close the issue, then PRs that only mention it. */
const ISSUE_FIELDS =`url title ${AUTHOR} state stateReason updatedAt labels(first: 10) { nodes { name } } assignees(first: 5) { nodes { login } }
  closedByPullRequestsReferences(first: 5, includeClosedPrs: true) { nodes { ${LINKED_PR} } }
  timelineItems(itemTypes: [CROSS_REFERENCED_EVENT], last: 20) { nodes { ... on CrossReferencedEvent { source { ... on PullRequest { ${LINKED_PR} } } } } }`;

// The home directory as cwd, so gh never picks up a repository's or directory's own account and config.
export async function gh(args: string[]): Promise<string> {
  const result = await execCommand("gh", args, { env: GH_ENV, cwd: homedir(), timeout: 30_000, maxBuffer: 16 * 1024 * 1024 });
  return result.stdout;
}

/** Every account signed in to gh on this host; empty when gh is too old to say. */
export async function signedIn(): Promise<string[]> {
  try {
    const out = JSON.parse(await gh(["auth", "status", "--json", "hosts"])) as { hosts?: Record<string, { login?: string; state?: string }[]> };
    return (out.hosts?.["github.com"] ?? []).filter((account) => account.state === "success" && account.login).map((account) => account.login!);
  } catch {
    return [];
  }
}

export const errorText = (error: unknown) => (error as { stderr?: string }).stderr?.trim() || (error instanceof Error ? error.message : String(error));

interface Fetched<T> { viewer: string | null; found: Map<string, T>; errors: Map<string, string> }

/**
 * One aliased GraphQL query per 20 refs. A ref GitHub could not return lands in `errors`, never in
 * `found`, so the caller keeps what it last knew when a call fails as a whole.
 */
async function fetchBatched<T>(refs: PrRef[], field: (ref: PrRef) => string, convert: (node: any) => T): Promise<Fetched<T>> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const found = new Map<string, T>();
  const errors = new Map<string, string>();
  let viewer: string | null = null;
  for (let start = 0; start < refs.length; start += BATCH) {
    const chunk = refs.slice(start, start + BATCH);
    const body = chunk.map((ref, i) => `p${i}: repository(owner: ${JSON.stringify(ref.owner)}, name: ${JSON.stringify(ref.repo)}) { ${field(ref)} }`).join("\n");
    // `message` is a whole-request failure such as HTTP 401, which gh prints to stdout too.
    let out: { data?: Record<string, unknown> | null; errors?: { path?: string[]; message: string }[]; message?: string };
    try {
      out = JSON.parse(await gh(["api", "graphql", "-f", `query=query { viewer { login }\n${body} }`]));
    } catch (error) {
      // gh exits non-zero when any alias fails; its stdout still carries the partial data.
      try {
        out = JSON.parse((error as { stdout?: string }).stdout ?? "");
      } catch {
        chunk.forEach((ref) => errors.set(ref.url, errorText(error)));
        continue;
      }
    }
    const data = out.data ?? {};
    const general = out.errors?.find((e) => !e.path?.length)?.message ?? out.message;
    viewer = (data.viewer as { login?: string } | undefined)?.login ?? viewer;
    chunk.forEach((ref, i) => {
      const repo = data[`p${i}`] as Record<string, unknown> | null | undefined;
      const node = repo ? Object.values(repo)[0] : null;
      const error = out.errors?.find((e) => e.path?.[0] === `p${i}`)?.message;
      if (node) found.set(ref.url, convert(node));
      if (!node || error) errors.set(ref.url, error ?? general ?? "Not found");
    });
  }
  return { viewer, found, errors };
}

export function fetchPrs(refs: PrRef[], withFeedback: (ref: PrRef) => boolean): Promise<Fetched<GhPr>> {
  return fetchBatched(refs, (ref) => `pullRequest(number: ${ref.number}) { ${PR_FIELDS}${withFeedback(ref) ? `\n${FEEDBACK_FIELDS}` : ""} }`, toPr);
}

export function fetchIssues(refs: PrRef[]): Promise<Fetched<GhIssue>> {
  return fetchBatched(refs, (ref) => `issue(number: ${ref.number}) { ${ISSUE_FIELDS} }`, toIssue);
}

/** GitHub's login for a deleted account; `comment()` also uses it when the author is missing. */
export const GHOST = "ghost";

/* eslint-disable @typescript-eslint/no-explicit-any */
function comment(node: any): GhComment {
  return { id: node?.databaseId ?? 0, author: node?.author?.login ?? GHOST, isBot: node?.author?.__typename === "Bot", association: node?.authorAssociation ?? "", at: node?.createdAt ?? node?.submittedAt ?? "", url: node?.url ?? "", body: node?.body ?? "" };
}

function check(c: any): GhCheck {
  if (c.__typename !== "CheckRun") return { name: c.context ?? "", conclusion: c.state ?? "" };
  const workflow = c.checkSuite?.workflowRun?.workflow?.name;
  return { name: workflow ? `${workflow} / ${c.name}` : c.name ?? "", conclusion: c.status === "COMPLETED" ? c.conclusion ?? "" : "PENDING", suite: c.checkSuite?.databaseId, id: c.databaseId };
}

export function toPr(node: any): GhPr {
  const rollup = node.commits?.nodes?.[0]?.commit?.statusCheckRollup ?? null;
  const contexts = rollup?.contexts?.nodes ?? [];
  return {
    url: node.url,
    title: node.title,
    author: node.author?.login ?? "",
    assignees: (node.assignees?.nodes ?? []).map((a: any) => a.login),
    reviewers: (node.reviewRequests?.nodes ?? []).map((r: any) => r?.requestedReviewer?.login).filter(Boolean),
    state: node.state,
    isDraft: !!node.isDraft,
    updatedAt: node.updatedAt ?? "",
    additions: node.additions ?? 0,
    deletions: node.deletions ?? 0,
    mergeable: node.mergeable ?? "UNKNOWN",
    headSha: node.headRefOid ?? "",
    baseRef: node.baseRefName ?? "",
    autoMerge: !!node.autoMergeRequest,
    rollup: rollup?.state ?? null,
    checks: contexts.map(check),
    checksTruncated: (rollup?.contexts?.totalCount ?? 0) > contexts.length,
    threads: (node.reviewThreads?.nodes ?? []).map((t: any) => ({ id: t.id ?? "", isResolved: !!t.isResolved, resolvedBy: t.resolvedBy?.login ?? "", path: t.path ?? "", line: t.line ?? null, rootId: t.first?.nodes?.[0]?.databaseId ?? 0, recent: (t.comments?.nodes ?? []).map(comment) })),
    reviews: (node.reviews?.nodes ?? []).map((r: any) => ({ ...comment(r), state: r.state, sha: r.commit?.oid ?? "" })),
    comments: (node.comments?.nodes ?? []).map(comment),
    feedback: Array.isArray(node.reviewThreads?.nodes),
  };
}

export function toIssue(node: any): GhIssue {
  return {
    url: node.url,
    title: node.title ?? null,
    author: node.author?.login ?? null,
    state: node.state === "OPEN" || node.state === "CLOSED" ? node.state : "UNKNOWN",
    stateReason: node.stateReason ?? null,
    updatedAt: node.updatedAt ?? null,
    labels: (node.labels?.nodes ?? []).map((l: any) => l.name),
    assignees: (node.assignees?.nodes ?? []).map((a: any) => a.login),
    linkedPrs: linkedPrs([...(node.closedByPullRequestsReferences?.nodes ?? []), ...(node.timelineItems?.nodes ?? []).map((event: any) => event?.source)]),
  };
}

function linkedPrs(nodes: any[]): GhIssue["linkedPrs"] {
  const byUrl = new Map<string, GhIssue["linkedPrs"][number]>();
  for (const p of nodes) {
    if (!p?.url || typeof p.number !== "number" || byUrl.has(p.url)) continue;
    byUrl.set(p.url, { number: p.number, url: p.url, title: p.title ?? null, state: p.state ?? "", isDraft: !!p.isDraft, repo: p.repository?.nameWithOwner ?? "" });
  }
  return [...byUrl.values()];
}
