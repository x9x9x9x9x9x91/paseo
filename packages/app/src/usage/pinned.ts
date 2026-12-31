import type { TFunction } from "i18next";
import { i18n } from "@/i18n/i18next";
import {
  formatPct,
  formatDisplayPct,
  formatProviderUsageLabel,
  formatShortAmount,
  formatUsageAccountName,
} from "./format";
import type { UsageMeterOwner } from "./meter";
import {
  displayPercent,
  resolveBalance,
  resolveBalanceAmount,
  resolveUsageSnapshot,
} from "./model";
import {
  effectiveUsagePins,
  hasAmountLine,
  sameUsagePin,
  usageReportsOn,
  type UsagePin,
  type UsagePreferences,
} from "./preferences";
import { usageSourceTags } from "./source-tags";
import { windowTone } from "./tone";
import type { UsageBalance, UsageReportEntry, UsageTone, UsageWindow } from "./types";

/** One pinned window or balance of one account, as the sidebar Usage item shows it. */
export interface PinnedUsageValue {
  key: string;
  /** Accessible description, including the source, account, name and value. */
  label: string;
  /** What the line shows: a window's percent ("31%") or a balance's amount ("$14/$50"). */
  valueText: string;
  /** The short name ("5h"), empty for none, or the full label when the source sends none. */
  shortLabel: string;
  /** Bare period token ("5h", "wk", "mo") used when full short labels overflow the sidebar row. */
  compactLabel: string;
  /** A window's share, under the user's used/remaining preference. Balances have no meter. */
  meter: { percent: number; tone: UsageTone } | null;
}

/** One account's pinned values, under its source's icon: its windows, then its balances. */
export interface PinnedUsageSource {
  key: string;
  icon: string | null;
  /** Tells this account from its source's others; null when the source's icon is enough. */
  tag: string | null;
  /** The displayed values are retained from before a failed refresh. */
  hasError: boolean;
  /** Its amounts stand on a line of their own under the others', each with its name (ALM-9025). */
  ownLine?: boolean;
  /** Each of its meters stands on a line of its own, in this owner's colour (ALM-9024). */
  meterOwner?: UsageMeterOwner;
  values: PinnedUsageValue[];
}

/**
 * What the sidebar Usage item shows: a placeholder until its host and first report list settle,
 * then the pinned values, or a plain Usage entry when none has data.
 */
export type UsageSidebarItemState =
  | { kind: "loading" }
  /** `complete` once the report list has loaded; before that, more sources may still arrive. */
  | { kind: "summary"; sources: readonly PinnedUsageSource[]; complete: boolean }
  | { kind: "entry" };

export function resolveUsageSidebarItem(input: {
  /** A host still connecting, or a report list still loading, may change which host is read. */
  hostPending: boolean;
  /** The host's report list has loaded once, or there is nothing to load. */
  reportsSettled: boolean;
  sources: readonly PinnedUsageSource[];
}): UsageSidebarItemState {
  if (input.sources.length > 0) {
    return { kind: "summary", sources: input.sources, complete: input.reportsSettled };
  }
  if (input.hostPending || !input.reportsSettled) return { kind: "loading" };
  return { kind: "entry" };
}

/** What the sidebar Usage item needs to know of one host to choose between hosts. */
export interface UsageHostPins {
  serverId: string;
  /** The host's report list has loaded once, or there is nothing to load. */
  settled: boolean;
  hasPinned: boolean;
}

/**
 * With no usable pick, the host the sidebar Usage item reads: the preferred one, unless its loaded
 * reports hold no pinned value and another host's do, so a workspace on a host without usage
 * sources keeps the summary (ALM-9023). `pending` while a list still loading may change the answer.
 */
export function resolvePinnedUsageHost(input: {
  preferred: UsageHostPins;
  others: readonly UsageHostPins[];
  /** Another host is on its first connection and may yet have pinned values. */
  othersConnecting: boolean;
}): { serverId: string; pending: boolean } {
  const { preferred, others, othersConnecting } = input;
  if (preferred.hasPinned) return { serverId: preferred.serverId, pending: false };
  if (!preferred.settled) return { serverId: preferred.serverId, pending: true };
  const fallback = others.find((host) => host.hasPinned);
  if (fallback) return { serverId: fallback.serverId, pending: false };
  return {
    serverId: preferred.serverId,
    pending: othersConnecting || others.some((host) => !host.settled),
  };
}

/** Changes whenever the summary's text could take a different width. */
export function pinnedUsageMeasureKey(sources: readonly PinnedUsageSource[]): string {
  return sources
    .map((source) =>
      [
        source.key,
        source.tag ?? "",
        source.hasError ? "error" : "",
        ...source.values.map((value) =>
          [value.valueText, value.shortLabel, value.compactLabel].join(" "),
        ),
      ].join("\u0000"),
    )
    .join("\u0001");
}

/**
 * How much of each value the summary has room for. The first four are one line, richest first;
 * `wrapped` is the values alone on up to two lines, once even they do not fit on one.
 */
export type PinnedUsageLayout = "meters" | "labels" | "compact" | "values" | "wrapped";

// A meter narrower than this is a sliver that reads as noise rather than a share.
export const MIN_METER_WIDTH = 16;
/** The space between a meter and its text. */
export const METER_GAP = 4;

const DURATION_TOKEN_PATTERN = /^\d+[smhd]$/i;

function normalizePeriodToken(token: string): string | null {
  const lower = token.toLowerCase();
  if (lower === "wk" || lower === "weekly") return "wk";
  if (lower === "mo" || lower === "monthly") return "mo";
  if (DURATION_TOKEN_PATTERN.test(token)) return lower;
  return null;
}

/**
 * Extracts a bare period token ("5h", "wk", "mo") from a window's short label so tight sidebar
 * rows can keep shorthands visible instead of dropping every label when one window is scoped.
 */
function compactShortLabel(shortLabel: string): string {
  const trimmed = shortLabel.trim();
  if (trimmed === "") return "";
  const exact = normalizePeriodToken(trimmed);
  if (exact !== null) return exact;
  const parts = trimmed.split(/\s+/);
  if (parts.length > 1) {
    const first = normalizePeriodToken(parts[0]!);
    if (first !== null) return first;
    const last = normalizePeriodToken(parts[parts.length - 1]!);
    if (last !== null) return last;
  }
  return "";
}

/**
 * The richest layout that fits on one line: every window's meter, else its short label, else its
 * bare period shorthand, else the values alone. Meters are all or none; a line never mixes them.
 * Only when the values alone overflow does the summary wrap onto a second line.
 * Null until every width is measured: the line stays hidden rather than show a guess that changes
 * its content or height on the next frame.
 */
export function choosePinnedUsageLayout(input: {
  available: number | null;
  labelsWidth: number | null;
  compactWidth: number | null;
  valuesWidth: number | null;
  meterCount: number;
}): PinnedUsageLayout | null {
  const { available, labelsWidth, compactWidth, valuesWidth, meterCount } = input;
  if (available === null || labelsWidth === null || compactWidth === null || valuesWidth === null) {
    return null;
  }
  if (meterCount > 0 && labelsWidth + meterCount * (MIN_METER_WIDTH + METER_GAP) <= available) {
    return "meters";
  }
  if (labelsWidth <= available) return "labels";
  if (compactWidth <= available && compactWidth > valuesWidth) return "compact";
  if (valuesWidth <= available) return "values";
  return "wrapped";
}

/**
 * The factory's two pools, whose meters stand one under the other, Claude's and Fable's in Claude's
 * colour and ChatGPT's below, so each tells whose it is and is long enough to read (ALM-9024). They
 * keep the Usage window's card order, so a pool the user drags up stands first. Every other
 * source's meters share a line, coloured by how full they are.
 */
const METER_OWNERS: ReadonlyMap<string, UsageMeterOwner> = new Map([
  ["claude-pool", "claude"],
  ["codex-pool", "chatgpt"],
]);

function describe(entry: UsageReportEntry, windowLabel: string): string {
  return `${formatUsageAccountName(entry)} ${windowLabel}`;
}

function pinnedWindow(
  entry: UsageReportEntry,
  window: UsageWindow,
  preferences: UsagePreferences,
  t: TFunction,
): PinnedUsageValue | null {
  const percent = displayPercent(window, preferences.displayAs);
  if (percent === null) return null;
  const name = formatProviderUsageLabel(window.id, window.label, t);
  const shortLabel = window.shortLabel ?? name;
  return {
    key: `${entry.id}/${window.id}`,
    label: `${describe(entry, name)} ${formatDisplayPct(percent, preferences.displayAs, undefined, t)}`,
    valueText: formatPct(percent),
    shortLabel,
    compactLabel: compactShortLabel(shortLabel),
    meter: { percent, tone: windowTone(window) },
  };
}

/**
 * What the sidebar shows of a balance, as its card row reads it but in a few characters. Null when
 * the balance has no amount to show, such as a limit with nothing used or left.
 */
function shortBalanceText(balance: UsageBalance): string | null {
  const amount = resolveBalanceAmount(balance);
  const format = (value: number) => formatShortAmount(value, balance.unit);
  switch (amount?.kind) {
    case "ofLimit":
      return amount.used != null ? `${format(amount.used)}/${format(amount.limit)}` : null;
    case "remaining":
      return format(amount.remaining);
    case "used":
      return format(amount.used);
    case undefined:
      return null;
  }
}

/** Whether pinning the balance shows anything in the sidebar, so its card row offers the pin. */
export function canPinBalance(balance: UsageBalance): boolean {
  return shortBalanceText(balance) !== null;
}

function pinnedBalance(
  entry: UsageReportEntry,
  balance: UsageBalance,
  t: TFunction,
): PinnedUsageValue | null {
  const valueText = shortBalanceText(balance);
  if (valueText === null) return null;
  const name = formatProviderUsageLabel(balance.id, balance.label, t);
  const shortLabel = balance.shortLabel ?? name;
  return {
    key: `${entry.id}/balance/${balance.id}`,
    label: `${describe(entry, name)} ${resolveBalance(balance, t).amountText}`,
    valueText,
    shortLabel,
    compactLabel: compactShortLabel(shortLabel),
    meter: null,
  };
}

/**
 * What a source with an amount line shows when its read failed and no earlier one is kept, as after
 * a start of the daemon: that it failed, where its amounts would stand, so the line never goes
 * without a word (ALM-9025). Null for any other source, or when the user pinned none of its amounts.
 */
function failedAmountLine(
  entry: UsageReportEntry,
  pins: UsagePreferences["pins"],
  t: TFunction,
): PinnedUsageValue | null {
  if (entry.report.status !== "error" || !hasAmountLine(entry.sourceId)) return null;
  if (pins !== null && !pins.some((pin) => pin.sourceId === entry.sourceId)) return null;
  return {
    key: `${entry.id}/failed`,
    label: formatUsageAccountName(entry),
    valueText: "",
    shortLabel: t("providerUsage.refreshFailed"),
    compactLabel: "",
    meter: null,
  };
}

/**
 * The sidebar Usage item's summary: one group per account in card order, each with its pinned
 * windows and then its pinned balances, in its report's order. Accounts turned off or with nothing
 * to show are left out.
 */
export function resolvePinnedUsage(
  reports: readonly UsageReportEntry[],
  preferences: UsagePreferences,
  t: TFunction = i18n.t,
): PinnedUsageSource[] {
  const pins = effectiveUsagePins(preferences, reports);
  const shown = usageReportsOn(reports, preferences).flatMap((entry) => {
    const snapshot = resolveUsageSnapshot(entry);
    if (!snapshot) {
      const failed = failedAmountLine(entry, preferences.pins, t);
      return failed ? [{ entry, values: [failed] }] : [];
    }
    const { sourceId } = entry;
    const pinned = (pin: UsagePin) => pins.some((existing) => sameUsagePin(existing, pin));
    const windows = snapshot.report.windows
      .filter((window) => pinned({ sourceId, windowId: window.id }))
      .map((window) => pinnedWindow(entry, window, preferences, t));
    const balances = (snapshot.report.balances ?? [])
      .filter((balance) => pinned({ sourceId, balanceId: balance.id }))
      .map((balance) => pinnedBalance(entry, balance, t));
    const values = [...windows, ...balances].filter((value) => value !== null);
    if (values.length === 0) return [];
    return [{ entry, values }];
  });
  // Only the accounts the sidebar draws can be mistaken for each other.
  const tags = usageSourceTags(shown.map((source) => source.entry));
  return shown.map(({ entry, values }) => ({
    key: entry.id,
    icon: entry.icon ?? null,
    tag: tags.get(entry.id) ?? null,
    hasError: entry.report.status === "error",
    ownLine:
      hasAmountLine(entry.sourceId) && values.every((value) => value.meter === null)
        ? true
        : undefined,
    meterOwner: values.every((value) => value.meter !== null)
      ? METER_OWNERS.get(entry.sourceId)
      : undefined,
    values,
  }));
}
