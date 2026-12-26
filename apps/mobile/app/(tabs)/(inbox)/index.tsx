import { HeaderAction } from "../../../src/HeaderAction.tsx";
import { useIsFocused, useRouter } from "expo-router";
import { SymbolView } from "../../../src/SymbolView.tsx";
import { useEffect, useMemo, useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  SectionList,
  StyleSheet,
  Text,
  View,
} from "react-native";

import {
  browserStyles,
  ConnectionIndicator,
  OfflineCacheIndicator,
  spacing,
  ThreadRow,
  useBrowserColors,
} from "../../../src/browserRows.tsx";
import { ConnectComputerCard } from "../../../src/ConnectComputerCard.tsx";
import {
  collectLiveThreadKeys,
  groupInboxThreads,
  listEnvironmentThreads,
  recentInboxThreads,
  getRowStatus,
} from "../../../src/inbox.ts";
import { useMobileEnvironments } from "../../../src/mobileEnvironments.tsx";
import { isSelectedThread } from "../../../src/threadSplit.ts";
import { ThreadSplitView, useThreadSplitSelection } from "../../../src/ThreadSplitView.tsx";

/** Shows the unified triage list and the selected conversation when the window can fit both. */
export default function InboxScreen() {
  const router = useRouter();
  const { environments, connections, browserShells, isLoading, storageError, refresh } =
    useMobileEnvironments();
  const colors = useBrowserColors();
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [collapsedGroupKeys, setCollapsedGroupKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [nowMs, setNowMs] = useState(Date.now);
  const isFocused = useIsFocused();
  const { wide, selected, select } = useThreadSplitSelection();
  const [view, setView] = useState<"Recent" | "Action" | "Grouped">("Recent");
  const threads = useMemo(() => {
    const machines = environments.map(({ id }) => ({ id, shell: browserShells.get(id)?.data }));
    const visibleThreadKeys = collectLiveThreadKeys(machines);
    // A parent in a cached shell must not hide a delegated thread with live activity.
    const liveThreadKeys = collectLiveThreadKeys(
      machines.filter(({ id }) => browserShells.get(id)?.cachedAtMs === undefined),
    );
    return environments.flatMap((environment) =>
      listEnvironmentThreads(
        environment,
        browserShells.get(environment.id)?.data,
        undefined,
        browserShells.get(environment.id)?.cachedAtMs === undefined
          ? liveThreadKeys
          : visibleThreadKeys,
      ),
    );
  }, [environments, browserShells]);
  const actionCount = useMemo(
    () => threads.filter((thread) => getRowStatus(thread).section === "Needs Action").length,
    [threads],
  );
  const allSections = useMemo(() => {
    if (view === "Recent") return recentInboxThreads(threads);
    const grouped = groupInboxThreads(threads);
    return view === "Action" ? grouped.filter(({ tone }) => tone === "action") : grouped;
  }, [threads, view]);
  const sections = useMemo(
    () =>
      allSections.map((section) =>
        section.tone === "group" && collapsedGroupKeys.has(section.key)
          ? { ...section, memberCount: section.data.length, data: [] }
          : { ...section, memberCount: section.data.length },
      ),
    [allSections, collapsedGroupKeys],
  );
  const toggleGroupCollapsed = (key: string) => {
    setCollapsedGroupKeys((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };
  const hasLiveMachine = environments.some(
    ({ id }) => connections[id]?.threadSession !== undefined,
  );
  const hasShell = environments.some(({ id }) => browserShells.get(id)?.data !== undefined);
  const isSyncing = environments.some(
    ({ id }) => connections[id]?.status === "connecting" && !browserShells.get(id)?.data,
  );
  const hasMachines = environments.length > 0;
  const unread = environments.reduce(
    (total, { id }) => total + (connections[id]?.notifications?.unread ?? 0),
    0,
  );

  useEffect(() => {
    if (!isFocused) return;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, [isFocused]);

  async function refreshInbox() {
    setIsRefreshing(true);
    try {
      await refresh();
      setNowMs(Date.now());
    } finally {
      setIsRefreshing(false);
    }
  }

  return (
    <ThreadSplitView wide={wide} selected={selected}>
      {hasMachines && (
        <HeaderAction
          placement="right"
          icon="square.and.pencil"
          accessibilityLabel="New thread"
          disabled={!hasLiveMachine}
          onPress={() => router.navigate("/new-thread")}
        />
      )}
      <SectionList
        contentInsetAdjustmentBehavior="automatic"
        style={[browserStyles.screen, { backgroundColor: colors.background }]}
        contentContainerStyle={browserStyles.content}
        alwaysBounceVertical
        sections={sections}
        extraData={{ nowMs, selected, collapsedGroupKeys }}
        keyboardShouldPersistTaps={wide ? "handled" : undefined}
        stickySectionHeadersEnabled={false}
        refreshing={isRefreshing}
        onRefresh={hasMachines ? () => void refreshInbox() : undefined}
        keyExtractor={(thread) => JSON.stringify([thread.environmentId, thread.id])}
        renderItem={({ item, section }) => (
          <ThreadRow
            thread={item}
            nowMs={nowMs}
            cachedAtMs={browserShells.get(item.environmentId)?.cachedAtMs}
            selected={wide ? isSelectedThread(selected, item) : undefined}
            onPress={wide ? () => select(item) : undefined}
            showGroupBadge={section.tone !== "group"}
            showEnvironment={environments.length > 1}
          />
        )}
        renderSectionHeader={({ section }) =>
          section.tone === "group" ? (
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded: !collapsedGroupKeys.has(section.key) }}
              onPress={() => toggleGroupCollapsed(section.key)}
              style={styles.groupSectionHeader}
            >
              <SymbolView
                name={collapsedGroupKeys.has(section.key) ? "chevron.right" : "chevron.down"}
                size={11}
                weight="semibold"
                tintColor={colors.muted}
              />
              <SymbolView name="list.bullet.indent" size={13} tintColor={colors.muted} />
              <Text numberOfLines={1} style={[styles.groupSectionTitle, { color: colors.text }]}>
                {section.title}
              </Text>
              <Text style={[styles.groupSectionCount, { color: colors.muted }]}>
                {section.memberCount}
              </Text>
            </Pressable>
          ) : (
            <Text
              accessibilityRole="header"
              style={[
                browserStyles.heading,
                {
                  color:
                    section.tone === "action"
                      ? colors.action
                      : section.tone === "active"
                        ? colors.accent
                        : colors.muted,
                },
              ]}
            >
              {section.title}
            </Text>
          )
        }
        ListHeaderComponent={
          hasMachines ? (
            <View style={styles.summary}>
              <View style={styles.machineBar}>
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  contentContainerStyle={styles.machines}
                >
                  {environments.map(({ id, label }) => {
                    const cachedAtMs = browserShells.get(id)?.cachedAtMs;
                    return (
                      <Pressable
                        key={id}
                        accessibilityRole="link"
                        onPress={() =>
                          router.push({
                            pathname: "/workspaces/[environmentId]",
                            params: { environmentId: id },
                          })
                        }
                        style={({ pressed }) => [styles.machine, { opacity: pressed ? 0.6 : 1 }]}
                      >
                        <SymbolView name="desktopcomputer" size={22} tintColor={colors.muted} />
                        <View style={styles.machineLabel}>
                          <Text
                            numberOfLines={1}
                            style={[styles.machineName, { color: colors.text }]}
                          >
                            {label}
                          </Text>
                          {cachedAtMs === undefined ? (
                            <ConnectionIndicator status={connections[id]?.status} />
                          ) : (
                            <OfflineCacheIndicator updatedAtMs={cachedAtMs} nowMs={nowMs} />
                          )}
                        </View>
                      </Pressable>
                    );
                  })}
                </ScrollView>
                <Pressable
                  accessibilityRole="link"
                  accessibilityLabel={unread ? `Notifications, ${unread} unread` : "Notifications"}
                  onPress={() => router.push("/(tabs)/(inbox)/notifications")}
                  style={({ pressed }) => [
                    styles.notifications,
                    { backgroundColor: pressed ? colors.raised : colors.card },
                  ]}
                >
                  <SymbolView name="bell" size={22} tintColor={colors.text} />
                  {unread > 0 && (
                    <View style={[styles.unread, { backgroundColor: colors.danger }]} />
                  )}
                </Pressable>
              </View>
              <View style={[styles.filters, { backgroundColor: colors.card }]}>
                {(["Recent", "Action", "Grouped"] as const).map((name) => (
                  <Pressable
                    key={name}
                    accessibilityRole="tab"
                    accessibilityState={{ selected: view === name }}
                    onPress={() => setView(name)}
                    style={[styles.filter, view === name && { backgroundColor: colors.raised }]}
                  >
                    <Text
                      style={[
                        styles.filterText,
                        { color: view === name ? colors.text : colors.muted },
                      ]}
                    >
                      {name === "Action" && actionCount ? `Action (${actionCount})` : name}
                    </Text>
                  </Pressable>
                ))}
              </View>
            </View>
          ) : undefined
        }
        ListEmptyComponent={
          isLoading || (!hasShell && isSyncing) ? (
            <ActivityIndicator style={browserStyles.empty} accessibilityLabel="Loading threads" />
          ) : storageError ? (
            <Text accessibilityRole="alert" style={[browserStyles.empty, { color: colors.text }]}>
              {storageError}
            </Text>
          ) : view === "Action" && hasShell && hasMachines ? (
            <Text style={[browserStyles.empty, { color: colors.muted }]}>
              No threads need your attention.
            </Text>
          ) : !hasMachines ? (
            <ConnectComputerCard />
          ) : (
            <View style={styles.empty}>
              <Text style={[styles.emptyTitle, { color: colors.text }]}>
                {hasShell ? "No threads yet" : "Waiting for your machines"}
              </Text>
              <Text style={[styles.emptyBody, { color: colors.muted }]}>
                {hasLiveMachine
                  ? "Start a thread in KingsCode on your computer and follow it here."
                  : "Threads will update as your machines come online."}
              </Text>
            </View>
          )
        }
      />
    </ThreadSplitView>
  );
}

const styles = StyleSheet.create({
  summary: { gap: spacing.md },
  machineBar: { flexDirection: "row", alignItems: "center", gap: spacing.sm },
  machines: { gap: spacing.xl },
  machine: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.md,
    minHeight: 48,
    maxWidth: 265,
  },
  machineLabel: { flexShrink: 1, gap: 2 },
  machineName: { fontSize: 15, fontWeight: "600" },
  notifications: {
    height: 46,
    width: 46,
    borderRadius: 23,
    alignItems: "center",
    justifyContent: "center",
  },
  unread: { position: "absolute", top: 8, right: 9, height: 9, width: 9, borderRadius: 5 },
  filters: { flexDirection: "row", borderRadius: 14, padding: 3 },
  filter: {
    flex: 1,
    minHeight: 42,
    borderRadius: 11,
    justifyContent: "center",
    alignItems: "center",
  },
  filterText: { fontSize: 14, fontWeight: "600", textAlign: "center" },
  empty: { alignItems: "center", gap: spacing.sm, paddingTop: spacing.xxl * 2 },
  emptyTitle: { fontSize: 20, fontWeight: "700" },
  emptyBody: { fontSize: 15, lineHeight: 21, textAlign: "center", maxWidth: 300 },
  groupSectionHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.xs,
    paddingTop: spacing.xl,
    paddingBottom: spacing.sm,
    paddingHorizontal: spacing.xs,
  },
  groupSectionTitle: { fontSize: 14, fontWeight: "600", flex: 1 },
  groupSectionCount: { fontSize: 13, fontWeight: "500" },
});
