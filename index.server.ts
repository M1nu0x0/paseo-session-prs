import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execCommand, type PluginHandlerContext, type PluginServerContext } from "@getpaseo/plugin/server";
import { ciState, failedChecks, fixEvent, MAX_SENDS, nextStep, parseReport, reviewersOf, sendsFor, upkeepState } from "./server/upkeep";
import { errorText, fetchIssues, fetchPrs, gh, GH_ENV, signedIn, type GhIssue, type GhPr } from "./server/github";
import { loadState, newPr, saveState, singleUpkeep, track, type AgentState, type State } from "./server/state";
import { addRpc, upkeepRpc, autoMergeRpc, findIssueUrls, findPrUrls, groupOf, issueAddRpc, issueRemoveRpc, listRpc, parseEvent, parseIssueUrl, parsePrUrl, refreshRpc, removeRpc, type IssueView, type PrRef, type PrView } from "./shared/prs";

const POLL_MS = 60_000;
/** The host cuts an RPC at 30 seconds; work still running after this goes on in the background. */
const RPC_WAIT_MS = 20_000;
// The desktop app runs plugins inside its own bundle, which ships the CLI; a standalone daemon has `paseo` on PATH.
const RESOURCES = (process as { resourcesPath?: string }).resourcesPath;
const BUNDLED_CLI = RESOURCES ? join(RESOURCES, "bin", "paseo") : "";
const paseoCli = (args: string[]) => execCommand(process.env.PASEO_CLI || (BUNDLED_CLI && existsSync(BUNDLED_CLI) ? BUNDLED_CLI : "paseo"), args, { env: GH_ENV, timeout: 20_000 });

type PaseoApi = PluginHandlerContext["paseo"];
const NOT_MINE = "This pull request is not yours. Track it first.";
const CAPPED = `Upkeep turned itself off after ${MAX_SENDS} messages without a new commit. Check what is left, then turn it on again.`;
type Cursor = NonNullable<AgentState["cursor"]>;

const within = (promise: Promise<unknown>, ms: number) => Promise.race([promise.then(() => {}, () => {}), new Promise<void>((resolve) => setTimeout(resolve, ms))]);
/** What is left of the RPC budget for a handler that started at `start`. */
const left = (start: number) => Math.max(0, start + RPC_WAIT_MS - Date.now());
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Runs `job` now, or once more right after the run in flight, so no caller gets a result older than its call. */
function coalesced(job: () => Promise<void>): () => Promise<void> {
  let running: Promise<void> | null = null;
  let queued: Promise<void> | null = null;
  const run = (): Promise<void> => {
    if (!running) {
      running = job().finally(() => { running = null; });
      return running;
    }
    queued ??= running.then(() => { queued = null; return run(); }, () => { queued = null; return run(); });
    return queued;
  };
  return run;
}

export default function contribute(server: PluginServerContext) {
  let state: State = { agents: {} };
  let writable = false;
  const ready = loadState().then((loaded) => { state = loaded; writable = true; }, (error) => console.error("[session-prs] state.json is unreadable; nothing will be saved", error));
  const prs = new Map<string, GhPr>();
  const issues = new Map<string, GhIssue>();
  const ghErrors = new Map<string, string>();
  const fixErrors = new Map<string, string>();
  /** Agents whose turn had ended at the last poll and that were sent nothing since. */
  const idle = new Set<string>();
  const titles = new Map<string, string>();
  /** When each PR was last read from GitHub. */
  const readAt = new Map<string, number>();
  let viewer = "";
  /** gh's other signed-in accounts: a PR written under any of them is the user's own. */
  let accounts: string[] | null = null;
  const me = () => [viewer, ...(accounts ?? [])].filter(Boolean);
  let stopped = false;

  const save = () => writable ? saveState(state).catch((error) => console.error("[session-prs] save failed", error)) : Promise.resolve();
  const findPr = (agentId: string, url: string) => state.agents[agentId]?.prs.find((pr) => same(pr.url, url));
  const findIssue = (agentId: string, url: string) => state.agents[agentId]?.issues?.find((issue) => same(issue.url, url));
  const agentOf = (agentId: string, workspaceId: string) => state.agents[agentId] ??= { workspaceId, cursor: null, prs: [], issues: [] };

  /** Reads the agent's timeline from its saved cursor and tracks every PR and issue URL in it, except in the plugin's own events. */
  async function scanOnce(agentId: string, { workspaceId, paseo }: { workspaceId: string; paseo: PaseoApi }) {
    const agent = agentOf(agentId, workspaceId);
    agent.workspaceId = workspaceId;
    const agentIssues = agent.issues ??= [];
    // State from before the Issues tab read past the issue URLs; read those sessions once more from the start.
    let cursor: Cursor | null = agent.issuesBackfilled ? agent.cursor : null;
    const before = JSON.stringify(agent);
    let added = false;
    for (let page = 0; page < 50; page++) {
      const result = await paseo.agents.ref(agentId).timeline.refetch({ direction: "after", projection: "canonical", limit: 200, ...(cursor ? { cursor } : {}) });
      if (result.error) break;
      agent.issuesBackfilled = true;
      if (cursor && (result.reset || result.staleCursor)) { cursor = null; continue; }
      for (const entry of result.entries) {
        const item = entry.item as { type?: string; text?: unknown };
        if (item.type === "user_message" && typeof item.text === "string") {
          const event = parseEvent(item.text);
          if (event?.id) agent.event = { url: event.url, id: event.id };
          else delete agent.event;
          if (event) continue;
        }
        if (item.type === "assistant_message" && typeof item.text === "string" && agent.event) {
          const tracked = findPr(agentId, agent.event.url);
          // Only the newest message's report counts: an older one answered a list the PR has moved on from.
          if (tracked?.last?.id === agent.event.id) for (const { key, as, note } of parseReport(item.text, tracked.sent)) (tracked.said ??= {})[key] = { as, note, sha: tracked.last.sha };
        }
        const text = JSON.stringify(entry.item);
        for (const ref of findPrUrls(text)) added = track(agent.prs, newPr(ref.url), false) || added;
        for (const ref of findIssueUrls(text)) added = track(agentIssues, { url: ref.url, removed: false }, false) || added;
      }
      const next = result.endCursor ?? null;
      if (next) agent.cursor = cursor = next;
      if (!result.hasNewer || !next) break;
    }
    if (JSON.stringify(agent) !== before) await save();
    if (added) void poll();
  }

  type Scanner = { latest: { workspaceId: string; paseo: PaseoApi }; run: () => Promise<void> };
  const scanners = new Map<string, Scanner>();
  function scan(agentId: string, workspaceId: string, paseo: PaseoApi): Promise<void> {
    let scanner = scanners.get(agentId);
    if (!scanner) {
      const created: Scanner = { latest: { workspaceId, paseo }, run: () => Promise.resolve() };
      created.run = coalesced(() => scanOnce(agentId, created.latest));
      scanners.set(agentId, created);
      scanner = created;
    }
    scanner.latest = { workspaceId, paseo };
    return scanner.run();
  }

  const refOf = (ref: PrRef | null) => ({ repo: ref ? `${ref.owner}/${ref.repo}` : "", number: ref?.number ?? 0 });

  function prView(agentId: string): PrView[] {
    return (state.agents[agentId]?.prs ?? []).filter((pr) => !pr.removed).map((tracked) => {
      const known = prs.get(tracked.url) ?? null;
      const upkeep = tracked.upkeep && known?.feedback && viewer ? upkeepState(tracked, known, viewer, idle.has(agentId)) : null;
      const other = Object.entries(state.agents).find(([id, agent]) => id !== agentId && agent.prs.some((pr) => pr.upkeep && !pr.removed && same(pr.url, tracked.url)))?.[0];
      return {
        url: tracked.url,
        ...refOf(parsePrUrl(tracked.url)),
        upkeepState: upkeep?.state ?? null,
        upkeepNote: upkeep?.note ?? null,
        upkeepBy: other ? titles.get(other) ?? other.slice(0, 8) : null,
        title: known?.title ?? null,
        state: known?.state ?? "UNKNOWN",
        isDraft: known?.isDraft ?? false,
        updatedAt: known?.updatedAt ?? null,
        additions: known?.additions ?? null,
        deletions: known?.deletions ?? null,
        ci: known ? ciState(known) : "none",
        conflict: known?.mergeable === "CONFLICTING",
        failing: known ? failedChecks(known).map((check) => check.name) : [],
        upkeep: !!tracked.upkeep,
        upkeepLoop: !!tracked.upkeep && !!tracked.loop,
        autoMerge: known?.autoMerge ?? false,
        lastFixAt: tracked.lastFixAt,
        author: known?.author || null,
        group: groupOf(tracked, known, me()),
        error: [ghErrors.get(tracked.url), fixErrors.get(tracked.url), tracked.capped && CAPPED].filter(Boolean).join(" · ") || null,
      };
    });
  }

  function issueView(agentId: string): IssueView[] {
    return (state.agents[agentId]?.issues ?? []).filter((issue) => !issue.removed).map((tracked) => {
      const known = issues.get(tracked.url) ?? null;
      return {
        url: tracked.url,
        ...refOf(parseIssueUrl(tracked.url)),
        title: known?.title ?? null,
        state: known?.state ?? "UNKNOWN",
        stateReason: known?.stateReason ?? null,
        updatedAt: known?.updatedAt ?? null,
        labels: known?.labels ?? [],
        assignees: known?.assignees ?? [],
        linkedPrs: known?.linkedPrs ?? [],
        author: known?.author ?? null,
        group: groupOf(tracked, known, me()) === "mine" ? "mine" as const : "mentioned" as const,
        error: ghErrors.get(tracked.url) ?? null,
      };
    });
  }

  /** Each session's model: `paseo ls` gives `provider` as "claude/claude-opus-5-5". */
  const models = new Map<string, string>();
  async function agentStatuses(): Promise<Map<string, string>> {
    const { stdout } = await paseoCli(["ls", "--json"]);
    const agents = JSON.parse(stdout) as { id: string; status: string; provider?: string }[];
    for (const agent of agents) models.set(agent.id, agent.provider?.split("/").at(-1) ?? "");
    return new Map(agents.map((agent) => [agent.id, agent.status]));
  }

  async function send(agentId: string, prompt: string) {
    const dir = await mkdtemp(join(tmpdir(), "session-prs-"));
    try {
      const file = join(dir, "prompt.txt");
      await writeFile(file, prompt);
      await paseoCli(["send", agentId, "--prompt-file", file, "--behavior", "queue", "--no-wait"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  /** Sends each upkeep PR's new blockers to its agent once that agent is idle. */
  async function dispatch(statuses: Map<string, string>) {
    const due: { agentId: string; url: string; since: number; sha: string; at: number; id: string; asked: number; keys: string[]; prompt: string }[] = [];
    let changed = singleUpkeep(state, (agentId) => statuses.has(agentId));
    for (const [agentId, agent] of Object.entries(state.agents)) {
      if (!statuses.has(agentId)) continue;
      for (const tracked of agent.prs) {
        if (!tracked.upkeep || tracked.removed) continue;
        const pr = prs.get(tracked.url);
        // Fetched before upkeep was on: reviews are missing, not absent; the next poll has them.
        if (!pr?.feedback) continue;
        const open = nextStep(tracked, pr, viewer);
        if (typeof open === "string") {
          tracked.upkeep = false;
          if (open === "capped") tracked.capped = true;
          changed = true;
          continue;
        }
        if (!open.length) continue;
        const at = readAt.get(tracked.url) ?? Date.now();
        const id = at.toString(36);
        due.push({ agentId, url: tracked.url, since: tracked.upkeepSince, sha: pr.headSha, at, id, asked: tracked.lastFixAt ?? 0, keys: open.map((b) => b.key), prompt: fixEvent(pr, open, { reviewers: tracked.loop ? reviewersOf(pr, viewer) : null, sent: tracked.sent, said: tracked.said, id, model: models.get(agentId) }) });
      }
    }
    // The PR asked longest ago goes first, so one PR that keeps getting new blockers cannot hold the others back for good.
    due.sort((a, b) => a.asked - b.asked);
    const sentTo = new Set<string>();
    for (const item of due) {
      // One prompt per agent per poll: the next PR waits until this fix turn ends.
      if (stopped || statuses.get(item.agentId) !== "idle" || sentTo.has(item.agentId)) continue;
      const tracked = findPr(item.agentId, item.url);
      if (!tracked?.upkeep || tracked.removed || tracked.upkeepSince !== item.since) continue;
      try {
        await send(item.agentId, item.prompt);
        fixErrors.delete(item.url);
      } catch (error) {
        fixErrors.set(item.url, `Upkeep could not send: ${errorText(error)}`);
        continue;
      }
      sentTo.add(item.agentId);
      idle.delete(item.agentId);
      // Upkeep was turned off and on during the send; the new setting starts from nothing sent.
      if (tracked.upkeepSince !== item.since) continue;
      tracked.sent.push(...item.keys.filter((key) => !tracked.sent.includes(key)));
      // The message asks about every open item again, so what was reported about them before no longer stands.
      for (const key of item.keys) delete tracked.said?.[key];
      tracked.last = { sha: item.sha, at: item.at, id: item.id };
      tracked.sends = sendsFor(tracked, item.sha) + 1;
      tracked.sendsAt = item.sha;
      tracked.lastFixAt = Date.now();
      changed = true;
    }
    if (changed) await save();
  }

  function apply<T>(result: { found: Map<string, T>; errors: Map<string, string> }, into: Map<string, T>) {
    for (const [url, item] of result.found) { into.set(url, item); ghErrors.delete(url); }
    for (const [url, message] of result.errors) ghErrors.set(url, message);
  }

  /** Set by the refresh button: the next poll also reads merged and closed items, so a reopened one shows as open again. */
  let all = false;

  const pollOnce = async () => {
    await ready;
    if (stopped) return;
    const everything = all;
    all = false;
    if (everything || !accounts) accounts = await signedIn();
    const statuses = await agentStatuses().catch((error) => { console.error("[session-prs] paseo ls failed", errorText(error)); return null; });
    const live = (agentId: string) => !statuses || statuses.has(agentId);
    if (statuses) {
      idle.clear();
      for (const [agentId, status] of statuses) if (status === "idle") idle.add(agentId);
    }
    const prRefs = new Map<string, PrRef>();
    const issueRefs = new Map<string, PrRef>();
    const feedback = new Set<string>();
    for (const [agentId, agent] of Object.entries(state.agents)) {
      if (!live(agentId)) continue;
      for (const tracked of agent.prs) {
        const ref = parsePrUrl(tracked.url);
        if (tracked.removed || !ref || !everything && (prs.get(tracked.url)?.state ?? "OPEN") !== "OPEN") continue;
        // A PR that was only mentioned is read once; the refresh button reads it again.
        if (!everything && groupOf(tracked, prs.get(tracked.url) ?? null, me()) === "mentioned") continue;
        prRefs.set(ref.url, ref);
        if (tracked.upkeep) feedback.add(ref.url);
      }
      for (const tracked of agent.issues ?? []) {
        const ref = parseIssueUrl(tracked.url);
        if (!tracked.removed && ref && (everything || issues.get(tracked.url)?.state !== "CLOSED")) issueRefs.set(ref.url, ref);
      }
    }
    if (prRefs.size) {
      const asked = Date.now();
      const result = await fetchPrs([...prRefs.values()], (ref) => feedback.has(ref.url));
      viewer = result.viewer ?? viewer;
      apply(result, prs);
      for (const url of result.found.keys()) readAt.set(url, asked);
    }
    if (issueRefs.size) apply(await fetchIssues([...issueRefs.values()]), issues);
    if (viewer && statuses) await dispatch(statuses);
  };
  const poll = coalesced(() => pollOnce().catch((error) => console.error("[session-prs] poll failed", errorText(error))));

  const ok = { ok: true, error: null };
  const fail = (error: string) => ({ ok: false, error });

  server.handle(listRpc, async (_input, { paseo }) => {
    const start = Date.now();
    await ready;
    const live = [];
    const known = new Set<string>();
    let complete = false;
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      // Paseo lists the session that last did something first; by creation, a working session does not reorder the panel.
      const { entries, pageInfo } = await paseo.agents.list({ filter: { includeArchived: true }, sort: [{ key: "created_at", direction: "asc" }], page: { limit: 200, ...(cursor ? { cursor } : {}) } });
      for (const entry of entries) { known.add(entry.agent.id); if (entry.agent.title) titles.set(entry.agent.id, entry.agent.title); }
      live.push(...entries.map((entry) => entry.agent).filter((agent) => !agent.archivedAt && agent.workspaceId));
      if (!pageInfo.hasMore || !pageInfo.nextCursor) { complete = true; break; }
      cursor = pageInfo.nextCursor;
    }
    // Sessions Paseo no longer has, archived ones aside, leave the state file; only a full listing can tell.
    const gone = complete ? Object.keys(state.agents).filter((id) => !known.has(id)) : [];
    for (const id of gone) { delete state.agents[id]; scanners.delete(id); }
    if (gone.length) await save();
    // A long first scan goes on after the reply and resumes from its cursor.
    await within(Promise.all(live.filter((agent) => !state.agents[agent.id]?.issuesBackfilled).map((agent) => scan(agent.id, agent.workspaceId!, paseo))), left(start));
    return { agents: live.map((agent) => ({ agentId: agent.id, title: agent.title ?? null, workspaceId: agent.workspaceId!, prs: prView(agent.id), issues: issueView(agent.id) })) };
  });

  server.handle(addRpc, async ({ agentId, workspaceId, url }) => {
    const start = Date.now();
    await ready;
    const ref = parsePrUrl(url);
    if (!ref) return fail(parseIssueUrl(url) ? "That is an issue URL. Add it in the Issues tab." : "Not a GitHub pull request URL.");
    track(agentOf(agentId, workspaceId).prs, newPr(ref.url), true);
    await save();
    await within(poll(), left(start));
    return ok;
  });

  server.handle(removeRpc, async ({ agentId, url }) => {
    await ready;
    const tracked = findPr(agentId, url);
    if (tracked) { tracked.removed = true; tracked.upkeep = false; await save(); }
    return ok;
  });

  server.handle(issueAddRpc, async ({ agentId, workspaceId, url }) => {
    const start = Date.now();
    await ready;
    const ref = parseIssueUrl(url);
    if (!ref) return fail(parsePrUrl(url) ? "That is a pull request URL. Add it in the PRs tab." : "Not a GitHub issue URL.");
    track(agentOf(agentId, workspaceId).issues ??= [], { url: ref.url, removed: false }, true);
    await save();
    await within(poll(), left(start));
    return ok;
  });

  server.handle(issueRemoveRpc, async ({ agentId, url }) => {
    await ready;
    const tracked = findIssue(agentId, url);
    if (tracked) { tracked.removed = true; await save(); }
    return ok;
  });

  server.handle(upkeepRpc, async ({ agentId, url, on, loop }) => {
    const start = Date.now();
    await ready;
    const tracked = findPr(agentId, url);
    if (!tracked || tracked.removed) return fail("This pull request is not tracked.");
    if (on && groupOf(tracked, prs.get(tracked.url) ?? null, me()) !== "mine") return fail(NOT_MINE);
    tracked.upkeep = on;
    tracked.loop = on && loop;
    fixErrors.delete(tracked.url);
    delete tracked.capped;
    // Turning it on while it is on is the menu's refresh: everything still open is sent again.
    // Turning it on here takes the PR from any other session that had it.
    if (on) { tracked.upkeepSince = Date.now(); tracked.sent = []; tracked.sends = 0; delete tracked.last; delete tracked.said; singleUpkeep(state, () => true); }
    await save();
    if (on) await within(poll(), left(start));
    return ok;
  });

  server.handle(autoMergeRpc, async ({ agentId, url, on }) => {
    const start = Date.now();
    await ready;
    const tracked = findPr(agentId, url);
    const ref = parsePrUrl(url);
    if (!tracked || tracked.removed || !ref) return fail("This pull request is not tracked.");
    if (on && groupOf(tracked, prs.get(tracked.url) ?? null, me()) !== "mine") return fail(NOT_MINE);
    try {
      await gh(["pr", "merge", ref.url, ...(on ? ["--auto", "--squash"] : ["--disable-auto"])]);
    } catch (error) {
      return fail(errorText(error));
    }
    await within(poll(), left(start));
    return ok;
  });

  server.handle(refreshRpc, async () => {
    all = true;
    await within(poll(), RPC_WAIT_MS);
    return ok;
  });

  const offTurn = server.addHook("agent.turn.after", async ({ agent }, { paseo }) => {
    await ready;
    if (agent.workspaceId && !agent.background) await scan(agent.id, agent.workspaceId, paseo).catch((error) => console.error("[session-prs] scan failed", errorText(error)));
  });

  const timer = setInterval(() => void poll(), POLL_MS);
  void poll();
  return () => { stopped = true; clearInterval(timer); offTurn(); };
}
