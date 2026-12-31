import { useMemo } from "react";
import { View, type StyleProp, type ViewStyle } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { clampPct } from "./format";
import type { UsageTone } from "./types";

/** Whose bar it is, for a meter that says that with its colour instead of how full it is. */
export type UsageMeterOwner = "claude" | "chatgpt";

// Claude's own orange, the accent of the theme named after it.
const CLAUDE_ORANGE = "#d97757";

function fillOwnerStyle(owner: UsageMeterOwner) {
  return owner === "claude" ? styles.fillClaude : styles.fillOk;
}

function fillToneStyle(tone: UsageTone) {
  switch (tone) {
    case "warning":
      return styles.fillWarning;
    case "danger":
      return styles.fillDanger;
    default:
      return styles.fillOk;
  }
}

/**
 * A window's share as a bar, coloured by its tone. `quiet` fills it with a surface colour instead,
 * for summaries where a row of coloured bars would be noise, and `owner` with its owner's colour
 * however full it is. The caller sizes the track.
 */
export function UsageMeter({
  percent,
  tone,
  quiet = false,
  owner,
  style,
}: {
  percent: number;
  tone: UsageTone;
  quiet?: boolean;
  owner?: UsageMeterOwner;
  style?: StyleProp<ViewStyle>;
}) {
  const fillWidth = clampPct(percent);
  const fillStyle = useMemo<StyleProp<ViewStyle>>(() => {
    const colored = owner ? fillOwnerStyle(owner) : fillToneStyle(tone);
    return [styles.fill, quiet ? styles.fillQuiet : colored, { width: `${fillWidth}%` }];
  }, [fillWidth, owner, quiet, tone]);
  return (
    <View style={[styles.track, style]}>
      <View style={fillStyle} />
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  track: {
    height: 6,
    borderRadius: 3,
    backgroundColor: theme.colors.surface3,
    overflow: "hidden",
  },
  // Follows the track, so a caller that sizes the track sizes the bar.
  fill: {
    height: "100%",
    borderRadius: theme.borderRadius.full,
  },
  fillQuiet: {
    backgroundColor: theme.colors.surface4,
  },
  fillOk: {
    backgroundColor: theme.colors.statusSuccess,
  },
  fillClaude: {
    backgroundColor: CLAUDE_ORANGE,
  },
  fillWarning: {
    backgroundColor: theme.colors.statusWarning,
  },
  fillDanger: {
    backgroundColor: theme.colors.statusDanger,
  },
}));
