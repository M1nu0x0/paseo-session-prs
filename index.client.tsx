import { useState, useSyncExternalStore, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginTimelineItemProps, PluginWorkspacePanelProps, PluginButtonRegistration, PluginClientContext } from "@getpaseo/plugin/client";
import { openExternalUrl, useTabState, useTranslation } from "@getpaseo/plugin/client";
import { Icon, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { addRpc, upkeepRpc, autoMergeRpc, DONE_RANK, ISSUE_DONE_RANK, issueAddRpc, issueRank, issueRemoveRpc, ISSUE_RANK_LABELS, listRpc, refreshRpc, removeRpc, parseEvent, rank, RANK_LABELS, shortRepo, SORTS, sortIssues, sortPrs, type AgentPrs, type IssueView, type PrView, type SortKey } from "./shared/prs";
import { z } from "zod";
import { messages } from "./client/messages";

const PANEL = "session-prs";
const ISSUES_PANEL = "session-issues";
const REFRESH_MS = 10_000;

type Result = { ok: boolean; error: string | null };
type Call = (promise: Promise<Result>) => Promise<boolean>;
/** The finished group of a tab: shut until opened, and it stays as left. */
type Done = { shown: boolean; toggle: () => void };

export default function contribute(client: PluginClientContext) {
  let agents: AgentPrs[] = [];
  const listeners = new Set<() => void>();
  const pills = new Map<string, PluginButtonRegistration>();
  let disposed = false;
  let requested = 0;
  let applied = 0;

  const open = (workspaceId: string) => client.openPanel(PANEL, { workspaceId, location: "explorer" });

  async function refresh() {
    const id = ++requested;
    let next: AgentPrs[];
    try { ({ agents: next } = await client.rpc(listRpc, {})); } catch { return; }
    // A reply that arrives after a newer one, or after the plugin is unloaded, is dropped.
    if (disposed || id < applied) return;
    applied = id;
    agents = next;
    listeners.forEach((listener) => listener());
    for (const agent of agents) {
      const mine = agent.prs.filter((pr) => pr.group === "mine");
      const failing = mine.some((pr) => pr.state === "OPEN" && (pr.ci === "failure" || pr.conflict));
      const button = { title: "Session PRs", label: `PR ${mine.length}${failing ? " ✕" : ""}`, icon: "GitPullRequest", visible: agent.prs.length > 0 };
      const pill = pills.get(agent.agentId);
      if (pill) pill.update(button);
      else pills.set(agent.agentId, client.addComposerPill({ id: PANEL, workspaceId: agent.workspaceId, agentId: agent.agentId, button: { ...button, behavior: { kind: "action", onPress: () => open(agent.workspaceId) } } }));
    }
    for (const [agentId, pill] of pills) {
      if (!agents.some((agent) => agent.agentId === agentId)) { pill.remove(); pills.delete(agentId); }
    }
  }

  function useWorkspaceAgents(workspaceId: string): AgentPrs[] {
    const snapshot = useSyncExternalStore(
      (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
      () => agents,
    );
    return snapshot.filter((agent) => agent.workspaceId === workspaceId);
  }

  function useCall(): Call {
    const toast = useToast();
    const { t } = useTranslation(messages);
    return async (promise) => {
      const result = await promise.catch((error: unknown) => ({ ok: false, error: String(error) }));
      if (!result.ok) toast.show(result.error ?? t("failed"), { variant: "error" });
      await refresh();
      return result.ok;
    };
  }

  function useOpenUrl() {
    const toast = useToast();
    const { t } = useTranslation(messages);
    return (url: string) => void openExternalUrl(url).catch((error: unknown) => toast.show(t("browserFailed", { error: String(error) }), { variant: "error" }));
  }

  function Shell({ theme, tab, children }: { theme: PluginTheme; tab: PluginWorkspacePanelProps["tab"]; children: (sort: SortKey, call: Call, done: Done) => ReactNode }) {
    const [view, setView] = useTabState(tab, viewSchema, { sort: "status" as SortKey, done: false });
    const call = useCall();
    const { t } = useTranslation(messages);
    const c = theme.colors;
    return (
      <ScrollView style={{ flex: 1, backgroundColor: c.surface0 }} contentContainerStyle={{ padding: 12, gap: 8 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 12, borderBottomWidth: 1, borderBottomColor: c.border }}>
          {SORTS.map((key) => (
            <Pressable key={key} onPress={() => setView({ ...view, sort: key })} style={{ height: 28, justifyContent: "center", paddingHorizontal: 4, borderBottomWidth: 2, borderBottomColor: view.sort === key ? c.foreground : "transparent" }}>
              <Text style={{ color: view.sort === key ? c.foreground : c.foregroundMuted, fontSize: 12, fontWeight: view.sort === key ? "500" : "400" }}>{t(`sort.${key}`)}</Text>
            </Pressable>
          ))}
          <View style={{ flex: 1 }} />
          <Pressable accessibilityLabel={t("refresh")} onPress={() => void call(client.rpc(refreshRpc, {}))}>
            <Icon name="RefreshCw" size={14} color={c.foregroundMuted} />
          </Pressable>
        </View>
        {children(view.sort, call, { shown: view.done, toggle: () => setView({ ...view, done: !view.done }) })}
      </ScrollView>
    );
  }

  function SessionTitle({ session, count, theme }: { session: AgentPrs; count: number; theme: PluginTheme }) {
    const c = theme.colors;
    return (
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, marginTop: 8 }}>
        <Icon name="MessageSquare" size={12} color={c.foregroundMuted} />
        <Text style={{ flex: 1, color: c.foregroundMuted, fontSize: 12, fontWeight: "600" }} numberOfLines={1}>{session.title ?? session.agentId.slice(0, 8)}</Text>
        <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>{count}</Text>
      </View>
    );
  }

  function GroupLabel({ label, count, first, theme }: { label: string; count: number; first: boolean; theme: PluginTheme }) {
    return (
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, marginTop: first ? 0 : 8 }}>
        {label} <Text style={{ fontFamily: MONO }}>{count}</Text>
      </Text>
    );
  }

  function Fold({ label, count, shown, onToggle, theme }: { label: string; count: number; shown: boolean; onToggle: () => void; theme: PluginTheme }) {
    const c = theme.colors;
    return (
      <Pressable accessibilityRole="button" accessibilityState={{ expanded: shown }} onPress={onToggle} style={{ flexDirection: "row", alignItems: "center", gap: 4, marginTop: 8 }}>
        <Icon name={shown ? "ChevronDown" : "ChevronRight"} size={12} color={c.foregroundMuted} />
        <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>{label} <Text style={{ fontFamily: MONO }}>{count}</Text></Text>
      </Pressable>
    );
  }

  function AddInput({ placeholder, theme, onSubmit }: { placeholder: string; theme: PluginTheme; onSubmit: (url: string) => Promise<boolean> }) {
    const [draft, setDraft] = useState("");
    const c = theme.colors;
    return (
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, borderColor: c.border, borderWidth: 1, borderStyle: "dashed", borderRadius: 8, paddingHorizontal: 12 }}>
        <Icon name="Plus" size={14} color={c.foregroundMuted} />
        <TextInput
          value={draft}
          onChangeText={setDraft}
          placeholder={placeholder}
          placeholderTextColor={c.foregroundMuted}
          onSubmitEditing={() => { const url = draft; void onSubmit(url).then((added) => { if (added) setDraft((now) => now === url ? "" : now); }); }}
          style={{ flex: 1, color: c.foreground, fontSize: 12, paddingVertical: 8 }}
        />
      </View>
    );
  }

  function MenuItem({ icon, label, onPress, color, theme }: { icon: string; label: string; onPress: () => void; color?: string; theme: PluginTheme }) {
    const c = theme.colors;
    return (
      <Pressable onPress={onPress} style={{ flexDirection: "row", alignItems: "center", gap: 8, height: 32, paddingHorizontal: 12 }}>
        <Icon name={icon} size={14} color={color ?? c.foregroundMuted} />
        <Text style={{ color: color ?? c.foreground, fontSize: 13 }}>{label}</Text>
      </Pressable>
    );
  }

  /** Items the signed-in account neither wrote nor is assigned to: one line each, shut until opened, with no actions but track and dismiss. */
  function Mentioned({ items, all, theme, onTrack, onDismiss }: { items: (PrView | IssueView)[]; all: readonly { repo: string }[]; theme: PluginTheme; onTrack: (url: string) => void; onDismiss: (url: string) => void }) {
    const [shown, setShown] = useState(false);
    const openUrl = useOpenUrl();
    const { t } = useTranslation(messages);
    const c = theme.colors;
    if (items.length === 0) return null;
    return (
      <View style={{ gap: 4, marginTop: 8 }}>
        <Pressable onPress={() => setShown(!shown)} style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
          <Icon name={shown ? "ChevronDown" : "ChevronRight"} size={12} color={c.foregroundMuted} />
          <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>{t("mentioned")} <Text style={{ fontFamily: MONO }}>{items.length}</Text></Text>
        </Pressable>
        {shown && items.map((item) => (
          <View key={item.url} style={{ flexDirection: "row", alignItems: "center", gap: 12, paddingVertical: 4, paddingHorizontal: 12 }}>
            <Pressable onPress={() => openUrl(item.url)} style={{ flex: 1 }}>
              <Text style={{ color: c.foregroundMuted, fontSize: 12 }} numberOfLines={1}>{item.title ?? `${item.repo}#${item.number}`}</Text>
              <Text style={{ color: c.foregroundMuted, fontSize: 11, fontFamily: MONO }} numberOfLines={1}>{shortRepo(item.repo, all)} #{item.number}{item.author ? `  ${item.author}` : ""}</Text>
            </Pressable>
            <Pressable onPress={() => onTrack(item.url)} hitSlop={6}><Text style={{ color: c.foreground, fontSize: 12 }}>{t("track")}</Text></Pressable>
            <Pressable onPress={() => onDismiss(item.url)} hitSlop={6}><Text style={{ color: c.foregroundMuted, fontSize: 12 }}>{t("dismiss")}</Text></Pressable>
          </View>
        ))}
      </View>
    );
  }

  function Panel({ workspaceId, theme, tab }: PluginWorkspacePanelProps) {
    const sessions = useWorkspaceAgents(workspaceId);
    const { t } = useTranslation(messages);
    const c = theme.colors;
    return (
      <Shell theme={theme} tab={tab}>
        {(sort, call, done) => (
          <>
            {sessions.length === 0 && <Text style={{ color: c.foregroundMuted, padding: 8 }}>{t("noSessions")}</Text>}
            {sessions.map((session) => {
              const mine = sortPrs(session.prs.filter((pr) => pr.group === "mine"), sort);
              const finished = mine.filter((pr) => rank(pr) === DONE_RANK);
              return (
              <View key={session.agentId} style={{ gap: 8 }}>
                {sessions.length > 1 && <SessionTitle session={session} count={mine.length} theme={theme} />}
                {mine.filter((pr) => rank(pr) !== DONE_RANK).map((pr, i, list) => (
                  <View key={pr.url} style={{ gap: 8 }}>
                    {sort === "status" && (i === 0 || rank(list[i - 1]!) !== rank(pr)) && <GroupLabel label={RANK_LABELS[rank(pr)]!} count={list.filter((other) => rank(other) === rank(pr)).length} first={i === 0} theme={theme} />}
                    <PrRow pr={pr} all={session.prs} theme={theme} agentId={session.agentId} workspaceId={session.workspaceId} call={call} />
                  </View>
                ))}
                {sortPrs(session.prs.filter((pr) => pr.group === "review"), sort).map((pr, i, list) => (
                  <View key={pr.url} style={{ gap: 8 }}>
                    {i === 0 && <GroupLabel label={t("reviewRequested")} count={list.length} first={false} theme={theme} />}
                    <PrRow pr={pr} all={session.prs} theme={theme} agentId={session.agentId} workspaceId={session.workspaceId} call={call} />
                  </View>
                ))}
                {session.prs.length === 0 && <Text style={{ color: c.foregroundMuted, fontSize: 12, padding: 8 }}>{t("noPrs")}</Text>}
                <AddInput placeholder={t("addPr")} theme={theme} onSubmit={(url) => call(client.rpc(addRpc, { agentId: session.agentId, workspaceId: session.workspaceId, url }))} />
                {finished.length > 0 && <Fold label={RANK_LABELS[DONE_RANK]} count={finished.length} shown={done.shown} onToggle={done.toggle} theme={theme} />}
                {done.shown && finished.map((pr) => <PrRow key={pr.url} pr={pr} all={session.prs} theme={theme} agentId={session.agentId} workspaceId={session.workspaceId} call={call} />)}
                <Mentioned items={session.prs.filter((pr) => pr.group === "mentioned")} all={session.prs} theme={theme} onTrack={(url) => void call(client.rpc(addRpc, { agentId: session.agentId, workspaceId: session.workspaceId, url }))} onDismiss={(url) => void call(client.rpc(removeRpc, { agentId: session.agentId, url }))} />
              </View>
              );
            })}
          </>
        )}
      </Shell>
    );
  }

  function PrRow({ pr, all, theme, agentId, workspaceId, call }: { pr: PrView; all: PrView[]; theme: PluginTheme; agentId: string; workspaceId: string; call: Call }) {
    const [menu, setMenu] = useState(false);
    const [arming, setArming] = useState(false);
    const openUrl = useOpenUrl();
    const { t } = useTranslation(messages);
    const c = theme.colors;
    const open = pr.state === "OPEN";
    const own = pr.group === "mine";
    const live = open || pr.state === "UNKNOWN";
    const blocked = open && (pr.ci === "failure" || pr.conflict);
    const pending = open && !blocked && pr.ci === "pending";
    const lamp = blocked ? c.statusDanger : pending ? c.statusWarning : c.border;
    const reason = [open && pr.failing.length && (pr.failing.length > 2 ? t("checksFailedMore", { names: pr.failing.slice(0, 2).join(", "), more: pr.failing.length - 2 }) : t("checksFailed", { names: pr.failing.join(", ") })), open && pr.conflict && "conflict"].filter(Boolean).join(" · ");
    const done = pr.state === "MERGED" ? t("merged") : pr.state === "CLOSED" ? t("closed") : null;
    const [, prefix, subject] = /^([a-z]+(?:\([^)]*\))?!?:)\s*(.*)$/s.exec(pr.title ?? "") ?? [null, null, pr.title ?? `${pr.repo}#${pr.number}`];
    const elsewhere = !pr.upkeep && open ? pr.upkeepBy : null;
    const flags = [pr.upkeep && { icon: pr.upkeepLoop ? "Repeat" : "Wrench", label: pr.upkeepLoop ? "Upkeep loop" : "Upkeep" }, elsewhere && { icon: "Wrench", label: t("upkeepElsewhere", { session: elsewhere }) }, pr.autoMerge && { icon: "GitMerge", label: "Auto-merge" }].filter((flag) => !!flag);
    const stateColor = pr.upkeepState === "stuck" ? c.statusDanger : pr.upkeepState === "waiting" ? c.statusWarning : c.foregroundMuted;
    const meta = { color: c.foregroundMuted, fontSize: 12, fontFamily: MONO, fontVariant: ["tabular-nums" as const] };
    const target = { agentId, url: pr.url };
    const act = (promise: () => Promise<Result>) => () => { setMenu(false); setArming(false); void call(promise()); };
    const merge = act(() => client.rpc(autoMergeRpc, { ...target, on: !pr.autoMerge }));

    return (
      <View style={{ borderRadius: 8, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1, opacity: live ? 1 : 0.55, overflow: "hidden" }}>
        <View style={{ flexDirection: "row", gap: 8, padding: 12 }}>
          <View style={{ width: 8, height: 8, borderRadius: 4, marginTop: 6, borderWidth: pending ? 2 : 0, borderColor: lamp, backgroundColor: pending ? undefined : lamp }} />
          <View style={{ flex: 1, gap: 4 }}>
            <Pressable onPress={() => openUrl(pr.url)}>
              <Text style={{ color: c.foreground, fontSize: 13, fontWeight: "500", lineHeight: 20 }} numberOfLines={2}>
                {prefix && <Text style={{ color: c.foregroundMuted, fontWeight: "400" }}>{prefix} </Text>}
                {subject}
              </Text>
            </Pressable>
            <Text style={meta} numberOfLines={1}>
              {shortRepo(pr.repo, all)} #{pr.number}
              {pr.additions !== null && <Text>  <Text style={{ color: c.statusSuccess }}>+{pr.additions}</Text> <Text style={{ color: c.statusDanger }}>−{pr.deletions}</Text></Text>}
              {done && `  ${done}`}
              {open && !blocked && pr.ci === "pending" && `  ${t("ciRunning")}`}
            </Text>
            {reason !== "" && <Text style={{ color: c.statusDanger, fontSize: 12 }} numberOfLines={1}>{reason}</Text>}
            {flags.length > 0 && (
              <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 12 }}>
                {flags.map((flag) => (
                  <View key={flag.label} style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                    <Icon name={flag.icon} size={12} color={c.foregroundMuted} />
                    <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>{flag.label}</Text>
                  </View>
                ))}
                {pr.upkeep && pr.upkeepState && <Text style={{ color: stateColor, fontSize: 12 }}>{t(`upkeepState.${pr.upkeepState}`)}</Text>}
                {pr.upkeep && pr.lastFixAt && <Text style={meta}>{t("fixRequested", { time: clock(pr.lastFixAt) })}</Text>}
              </View>
            )}
            {pr.upkeep && pr.upkeepNote && <Text style={{ color: stateColor, fontSize: 12 }} numberOfLines={2}>{pr.upkeepNote}</Text>}
            {pr.error && <Text style={{ color: c.statusDanger, fontSize: 12 }} numberOfLines={2}>{pr.error}</Text>}
          </View>
          <Pressable accessibilityLabel={t("prMenu")} onPress={() => { setMenu(!menu); setArming(false); }} hitSlop={8} style={{ width: 24, height: 24, alignItems: "center", justifyContent: "center", borderRadius: 4, backgroundColor: menu ? c.surface2 : undefined }}>
            <Icon name="EllipsisVertical" size={14} color={c.foregroundMuted} />
          </Pressable>
        </View>
        {menu && (
          <View style={{ borderTopColor: c.border, borderTopWidth: 1, backgroundColor: c.surface0, paddingVertical: 4 }}>
            {!own && <MenuItem icon="Plus" label={t("track")} onPress={act(() => client.rpc(addRpc, { ...target, workspaceId }))} theme={theme} />}
            {open && own && (pr.upkeep
              ? <>
                  <MenuItem icon="RefreshCw" label={t("upkeepRefresh")} onPress={act(() => client.rpc(upkeepRpc, { ...target, on: true, loop: pr.upkeepLoop }))} theme={theme} />
                  <MenuItem icon="CircleOff" label={pr.upkeepLoop ? t("upkeepLoopOff") : t("upkeepOff")} onPress={act(() => client.rpc(upkeepRpc, { ...target, on: false }))} theme={theme} />
                </>
              : <>
                  <MenuItem icon="Wrench" label={elsewhere ? t("upkeepMove", { session: elsewhere }) : t("upkeepOn")} onPress={act(() => client.rpc(upkeepRpc, { ...target, on: true }))} theme={theme} />
                  <MenuItem icon="Repeat" label={elsewhere ? t("upkeepLoopMove", { session: elsewhere }) : t("upkeepLoopOn")} onPress={act(() => client.rpc(upkeepRpc, { ...target, on: true, loop: true }))} theme={theme} />
                </>)}
            {open && own && <MenuItem icon="GitMerge" label={pr.autoMerge ? t("autoMergeOff") : arming ? t("autoMergeConfirm") : t("autoMergeOn")} onPress={pr.autoMerge || arming ? merge : () => setArming(true)} theme={theme} />}
            {(open || !own) && <View style={{ height: 1, backgroundColor: c.border, marginVertical: 4 }} />}
            <MenuItem icon="Trash2" label={t("remove")} color={c.statusDanger} onPress={act(() => client.rpc(removeRpc, target))} theme={theme} />
          </View>
        )}
      </View>
    );
  }

  function IssuesPanel({ workspaceId, theme, tab }: PluginWorkspacePanelProps) {
    const sessions = useWorkspaceAgents(workspaceId);
    const { t } = useTranslation(messages);
    const c = theme.colors;
    return (
      <Shell theme={theme} tab={tab}>
        {(sort, call, done) => (
          <>
            {sessions.length === 0 && <Text style={{ color: c.foregroundMuted, padding: 8 }}>{t("noSessions")}</Text>}
            {sessions.map((session) => {
              const mine = sortIssues(session.issues.filter((issue) => issue.group === "mine"), sort);
              const finished = mine.filter((issue) => issueRank(issue) === ISSUE_DONE_RANK);
              return (
              <View key={session.agentId} style={{ gap: 8 }}>
                {sessions.length > 1 && <SessionTitle session={session} count={mine.length} theme={theme} />}
                {mine.filter((issue) => issueRank(issue) !== ISSUE_DONE_RANK).map((issue, i, list) => (
                  <View key={issue.url} style={{ gap: 8 }}>
                    {sort === "status" && (i === 0 || issueRank(list[i - 1]!) !== issueRank(issue)) && <GroupLabel label={ISSUE_RANK_LABELS[issueRank(issue)]!} count={list.filter((other) => issueRank(other) === issueRank(issue)).length} first={i === 0} theme={theme} />}
                    <IssueRow issue={issue} all={session.issues} prs={session.prs} theme={theme} agentId={session.agentId} call={call} />
                  </View>
                ))}
                {session.issues.length === 0 && <Text style={{ color: c.foregroundMuted, fontSize: 12, padding: 8 }}>{t("noIssues")}</Text>}
                <AddInput placeholder={t("addIssue")} theme={theme} onSubmit={(url) => call(client.rpc(issueAddRpc, { agentId: session.agentId, workspaceId: session.workspaceId, url }))} />
                {finished.length > 0 && <Fold label={ISSUE_RANK_LABELS[ISSUE_DONE_RANK]} count={finished.length} shown={done.shown} onToggle={done.toggle} theme={theme} />}
                {done.shown && finished.map((issue) => <IssueRow key={issue.url} issue={issue} all={session.issues} prs={session.prs} theme={theme} agentId={session.agentId} call={call} />)}
                <Mentioned items={session.issues.filter((issue) => issue.group === "mentioned")} all={session.issues} theme={theme} onTrack={(url) => void call(client.rpc(issueAddRpc, { agentId: session.agentId, workspaceId: session.workspaceId, url }))} onDismiss={(url) => void call(client.rpc(issueRemoveRpc, { agentId: session.agentId, url }))} />
              </View>
              );
            })}
          </>
        )}
      </Shell>
    );
  }

  function IssueRow({ issue, all, prs, theme, agentId, call }: { issue: IssueView; all: IssueView[]; prs: PrView[]; theme: PluginTheme; agentId: string; call: Call }) {
    const [menu, setMenu] = useState(false);
    const [tree, setTree] = useState(false);
    const openUrl = useOpenUrl();
    const { t } = useTranslation(messages);
    const c = theme.colors;
    const closed = issue.state === "CLOSED";
    const done = !closed ? null : issue.stateReason === "NOT_PLANNED" ? t("closedNotPlanned") : issue.stateReason === "DUPLICATE" ? t("closedDuplicate") : t("completed");
    const meta = { color: c.foregroundMuted, fontSize: 12, fontFamily: MONO, fontVariant: ["tabular-nums" as const] };
    return (
      <View style={{ borderRadius: 8, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1, opacity: closed ? 0.55 : 1, overflow: "hidden" }}>
        <View style={{ flexDirection: "row", gap: 8, padding: 12 }}>
          <View style={{ marginTop: 3 }}>
            <Icon name={closed ? "CircleCheck" : "CircleDot"} size={14} color={c.foregroundMuted} />
          </View>
          <View style={{ flex: 1, gap: 4 }}>
            <Pressable onPress={() => openUrl(issue.url)}>
              <Text style={{ color: c.foreground, fontSize: 13, fontWeight: "500", lineHeight: 20 }} numberOfLines={2}>{issue.title ?? `${issue.repo}#${issue.number}`}</Text>
            </Pressable>
            <Text style={meta} numberOfLines={1}>
              {shortRepo(issue.repo, all)} #{issue.number}
              {done && `  ${done}`}
              {issue.assignees.length > 0 && `  ${issue.assignees.join(", ")}`}
            </Text>
            {issue.labels.length > 0 && (
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 4 }}>
                {issue.labels.map((label) => (
                  <Text key={label} style={{ color: c.foregroundMuted, fontSize: 11, borderWidth: 1, borderColor: c.border, borderRadius: 4, paddingHorizontal: 6, paddingVertical: 1 }}>{label}</Text>
                ))}
              </View>
            )}
            {issue.linkedPrs.length > 0 && (
              <Pressable onPress={() => setTree(!tree)} style={{ flexDirection: "row", alignItems: "center", gap: 4, alignSelf: "flex-start" }}>
                <Icon name={tree ? "ChevronDown" : "ChevronRight"} size={12} color={c.foregroundMuted} />
                <Icon name="GitPullRequest" size={12} color={c.foregroundMuted} />
                <Text style={meta}>{t("linkedPrs", { n: issue.linkedPrs.length })}</Text>
              </Pressable>
            )}
            {issue.error && <Text style={{ color: c.statusDanger, fontSize: 12 }} numberOfLines={2}>{issue.error}</Text>}
          </View>
          <Pressable accessibilityLabel={t("issueMenu")} onPress={() => setMenu(!menu)} hitSlop={8} style={{ width: 24, height: 24, alignItems: "center", justifyContent: "center", borderRadius: 4, backgroundColor: menu ? c.surface2 : undefined }}>
            <Icon name="EllipsisVertical" size={14} color={c.foregroundMuted} />
          </Pressable>
        </View>
        {tree && (
          <View style={{ marginLeft: 18, marginRight: 12, marginBottom: 12 }}>
            {issue.linkedPrs.map((linked, index) => {
              const last = index === issue.linkedPrs.length - 1;
              const tracked = prs.find((pr) => pr.url.toLowerCase() === linked.url.toLowerCase());
              const open = linked.state === "OPEN";
              const blocked = open && !!tracked && (tracked.ci === "failure" || tracked.conflict);
              const pending = open && !blocked && tracked?.ci === "pending";
              const lamp = blocked ? c.statusDanger : pending ? c.statusWarning : c.border;
              const status = linked.state === "MERGED" ? t("merged") : linked.state === "CLOSED" ? t("closed") : linked.isDraft ? "Draft" : blocked ? "Blocker" : pending ? t("ciRunning") : null;
              return (
                <Pressable key={linked.url} onPress={() => openUrl(linked.url)} style={{ flexDirection: "row", gap: 8, paddingTop: 8 }}>
                  <View style={{ position: "absolute", left: 0, top: 0, width: 1, backgroundColor: c.border, ...(last ? { height: TREE_ELBOW + 1 } : { bottom: 0 }) }} />
                  <View style={{ width: 12, height: 1, marginTop: TREE_ELBOW - 8, backgroundColor: c.border }} />
                  <View style={{ flex: 1, flexDirection: "row", gap: 8, opacity: open ? 1 : 0.55 }}>
                  <View style={{ width: 8, height: 8, borderRadius: 4, marginTop: 6, borderWidth: pending ? 2 : 0, borderColor: lamp, backgroundColor: pending ? undefined : lamp }} />
                  <View style={{ flex: 1, gap: 2 }}>
                    <Text style={{ color: c.foreground, fontSize: 12, lineHeight: 18 }} numberOfLines={2}>{linked.title ?? `#${linked.number}`}</Text>
                    <Text style={meta} numberOfLines={1}>
                      {linked.repo === issue.repo ? "" : `${shortRepo(linked.repo, all)} `}#{linked.number}
                      {status && `  ${status}`}
                    </Text>
                  </View>
                  </View>
                </Pressable>
              );
            })}
          </View>
        )}
        {menu && (
          <View style={{ borderTopColor: c.border, borderTopWidth: 1, backgroundColor: c.surface0, paddingVertical: 4 }}>
            <MenuItem icon="Trash2" label={t("remove")} color={c.statusDanger} onPress={() => { setMenu(false); void call(client.rpc(issueRemoveRpc, { agentId, url: issue.url })); }} theme={theme} />
          </View>
        )}
      </View>
    );
  }

  function FixPrompt({ item, theme }: PluginTimelineItemProps<z.output<typeof fixPromptSchema>>) {
    const [expanded, setExpanded] = useState(false);
    const { t } = useTranslation(messages);
    const c = theme.colors;
    const event = parseEvent(item.data.text);
    const summary = !event ? "Upkeep" : [
      `Upkeep · ${event.pr ?? "PR"}`,
      event.checks && t("cardChecks", { n: event.checks }),
      event.conflict && "conflict",
      event.comments && t("cardComments", { n: event.comments }),
      event.threads !== undefined && t("cardStatus", { threads: event.threads, approvals: event.approvals ?? 0 }),
    ].filter(Boolean).join(" · ");
    return (
      <View style={{ borderColor: c.border, borderWidth: 1, borderRadius: 8, backgroundColor: c.surface1, marginVertical: 4 }}>
        <Pressable onPress={() => setExpanded(!expanded)} style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 12, paddingVertical: 8 }}>
          <Icon name={expanded ? "ChevronDown" : "ChevronRight"} size={14} color={c.foregroundMuted} />
          <Icon name="Wrench" size={14} color={c.foregroundMuted} />
          <Text style={{ color: c.foreground, fontSize: 13 }} numberOfLines={1}>
            {summary}
          </Text>
        </Pressable>
        {expanded && <Text selectable style={{ color: c.foregroundMuted, fontSize: 12, paddingHorizontal: 12, paddingBottom: 8 }}>{item.data.text}</Text>}
      </View>
    );
  }

  const offTransformer = client.addTimelineTransformer({
    id: "pr-upkeep",
    query: { itemType: "user_message" },
    transform: ({ item }) => parseEvent(item.text) ? { items: [{ type: "plugin", kind: "pr-upkeep", version: 1, data: { text: item.text } }] } : undefined,
  });
  const offRenderer = client.addTimelineRenderer({ kind: "pr-upkeep", version: 1, schema: fixPromptSchema, Component: FixPrompt });
  const offPanel = client.addWorkspacePanel({ id: PANEL, title: "PRs", icon: "GitPullRequest", locations: ["explorer"], Component: Panel });
  const offIssuesPanel = client.addWorkspacePanel({ id: ISSUES_PANEL, title: "Issues", icon: "CircleDot", locations: ["explorer"], Component: IssuesPanel });
  const offCommand = client.addCommandCenterItem({ id: PANEL, title: messages.message("openPrs"), icon: "GitPullRequest", context: "workspace", keywords: ["pr", "pull request"], onSelect: ({ workspace }) => open(workspace.ref.id) });
  const offIssuesCommand = client.addCommandCenterItem({ id: ISSUES_PANEL, title: messages.message("openIssues"), icon: "CircleDot", context: "workspace", keywords: ["issue", "이슈"], onSelect: ({ workspace }) => client.openPanel(ISSUES_PANEL, { workspaceId: workspace.ref.id, location: "explorer" }) });

  void refresh();
  const timer = setInterval(refresh, REFRESH_MS);
  return () => {
    disposed = true;
    clearInterval(timer);
    offPanel();
    offIssuesPanel();
    offCommand();
    offIssuesCommand();
    offTransformer();
    offRenderer();
    pills.forEach((pill) => pill.remove());
    pills.clear();
  };
}

const viewSchema = z.object({ sort: z.enum(["status", "updated", "repo"]), done: z.boolean().default(false) });
const fixPromptSchema = z.object({ text: z.string() });

/** Where a tree branch turns right: the PR row's padding plus half its first line, so it meets the status dot. */
const TREE_ELBOW = 18;
const MONO ="ui-monospace, SFMono-Regular, Menlo, monospace";
/** Time of day, with the date when it was not today. */
const clock = (at: number) => new Date(at).toLocaleString(undefined, { ...(new Date(at).toDateString() === new Date().toDateString() ? {} : { month: "numeric", day: "numeric" }), hour: "2-digit", minute: "2-digit", hour12: false });
