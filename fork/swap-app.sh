#!/bin/bash
# swap-app.sh: puts a fork build in place of the Paseo app in /Applications with no hand on it,
# for a Mac whose app took stock Paseo (ALM-8539): a stock app never takes a fork build by itself.
#
#   swap-app.sh <version>      run by a chat on that Mac: downloads the fork's release, checks it
#                              is the fork's signed build of that version, and hands the swap to
#                              launchd as a one-shot. The chat may die when the app quits: a job
#                              of launchd's is no child of the app's daemon.
#   swap-app.sh --one-shot     launchd's part: asks the app to quit, waits a bounded time for it,
#                              moves the old app aside and the new one in, and opens it.
#
# When the app does not quit in time or a move fails, the old app is back in place and opened;
# the two ends that are not whole say so (not-opened, broken). $STATE holds one word saying how
# far it got, and no other output is kept:
#   verified   the download is the fork's build       handed     launchd has the one-shot
#   quitting   the app was asked to quit              swapping   the app is gone, the moves run
#   done       the fork app is in place and opened    already    it was the fork's build already
#   quit-timeout  the app did not quit in time; the old app is still in place, opened again
#   restored   a move or the last check failed; the old app is back in place, opened
#   refused    no app in /Applications, or the download is not the fork's build of that version
#   not-opened the moves ended, whichever way, and no app stood open after 2 min of asking
#   broken     the old app could not be put back: it is in $WORK/old.app, the only end left half
# A second run while a one-shot runs, or after broken or a one-shot that died at swapping, changes
# nothing and ends 3.
# The old app goes to the Trash, or stays in $WORK/old.app until the next run where the Trash
# refuses the move. After broken or such a swapping, a hand moves $WORK/old.app back to /Applications and removes
# $STATE. Run it from a file: the one-shot is a copy of the script itself.
set -u

APP="/Applications/Paseo.app"
MAIN="$APP/Contents/MacOS/Paseo"
WORK="$HOME/Library/Caches/paseo-fork-swap"
STATE="$WORK/state"
LABEL="sh.paseo.fork-swap"
REPO="x9x9x9x9x9x91/paseo"
# Tests name another team, to see the old app put back, and a short wait.
TEAM="${PASEO_SWAP_TEAM:-HKM8HFGKC6}"
WAIT="${PASEO_SWAP_WAIT:-90}"

say() { printf '%s\n' "$1" > "$STATE"; }
team_of() { /usr/bin/codesign -dv "$1" 2>&1 | /usr/bin/sed -n 's/^TeamIdentifier=//p'; }
version_of() {
  /usr/bin/plutil -extract CFBundleShortVersionString raw "$1/Contents/Info.plist" 2> /dev/null
}
main_pids() { /usr/bin/pgrep -U "$(id -u)" -f "^$MAIN" 2> /dev/null; }
# Opens the app and stays until one instance has stood for 5 s, 2 min at most: an app still on
# its way out takes an open for itself and then goes, leaving none.
open_app() {
  local tries=0 before
  while [ "$tries" -lt 24 ]; do
    before="$(main_pids)"
    [ -n "$before" ] || /usr/bin/open "$APP"
    sleep 5
    [ -n "$before" ] && [ "$(main_pids)" = "$before" ] && return 0
    tries=$((tries + 1))
  done
  return 1
}
# The last step of every end: `word` stands only once the app is open.
finish() {
  if open_app; then say "$1"; else say not-opened; fi
}
leave() { /bin/launchctl bootout "gui/$(id -u)/$LABEL" > /dev/null 2>&1; exit "$1"; }

one_shot() {
  local waited=0 pid
  say quitting
  # SIGTERM is the app's own quit, which stops the daemon it started (registerExternalQuitSignals);
  # it needs no permission, where an Apple event from a launchd job may wait on a prompt.
  for pid in $(main_pids); do kill -TERM "$pid" 2> /dev/null; done
  while [ -n "$(main_pids)" ]; do
    if [ "$waited" -ge "$WAIT" ]; then
      finish quit-timeout
      leave 1
    fi
    sleep 1
    waited=$((waited + 1))
  done
  say swapping
  rm -rf "$WORK/old.app"
  if ! mv "$APP" "$WORK/old.app"; then
    finish restored
    leave 1
  fi
  if mv "$WORK/new/Paseo.app" "$APP" && [ "$(team_of "$APP")" = "$TEAM" ]; then
    mv "$WORK/old.app" "$HOME/.Trash/Paseo-replaced-$(date +%Y%m%d-%H%M%S).app" 2> /dev/null
    finish "done"
    leave 0
  fi
  rm -rf "$APP"
  if [ -e "$APP" ] || ! mv "$WORK/old.app" "$APP"; then
    say broken
    leave 1
  fi
  finish restored
  leave 1
}

hand_over() {
  local version="$1" zip="$WORK/new.zip" plist="$WORK/$LABEL.plist"
  mkdir -p "$WORK" || exit 1
  # Its download and its moves are the loaded one-shot's: a second run would change them under it.
  # A job loaded and not running died before its end, so it is taken out and this run goes on.
  if /bin/launchctl print "gui/$(id -u)/$LABEL" 2> /dev/null | grep -q "state = running"; then
    echo "swap-app.sh: a swap is under way" >&2
    exit 3
  fi
  /bin/launchctl bootout "gui/$(id -u)/$LABEL" > /dev/null 2>&1
  # The old app's only copy may be in $WORK/old.app, which a new run would remove: after broken,
  # and after a one-shot that died at its moves.
  case "$(cat "$STATE" 2> /dev/null)" in
    broken | swapping)
      echo "swap-app.sh: the last swap ended at its moves, the old app may be in $WORK/old.app" >&2
      exit 3
      ;;
  esac
  if [ ! -d "$APP" ]; then
    say refused
    exit 1
  fi
  if [ "$(team_of "$APP")" = "$TEAM" ] && [ "$(version_of "$APP")" = "$version" ]; then
    say already
    exit 0
  fi
  rm -rf "$WORK/new" "$zip"
  mkdir -p "$WORK/new"
  if ! /usr/bin/curl -fsL --connect-timeout 20 --max-time 900 -o "$zip" \
    "https://github.com/$REPO/releases/download/$version/Paseo-$version-arm64.zip" \
    || ! /usr/bin/ditto -x -k "$zip" "$WORK/new" \
    || ! /usr/bin/codesign --verify --deep --strict \
      -R='anchor apple generic and certificate leaf[subject.OU] = "HKM8HFGKC6"' \
      "$WORK/new/Paseo.app" 2> /dev/null \
    || [ "$(version_of "$WORK/new/Paseo.app")" != "$version" ]; then
    rm -rf "$WORK/new" "$zip"
    say refused
    exit 1
  fi
  rm -f "$zip"
  say verified
  cp "$0" "$WORK/swap-app.sh" || exit 1
  cat > "$plist" << EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array>
    <string>/bin/bash</string><string>$WORK/swap-app.sh</string><string>--one-shot</string>
  </array>
  <key>EnvironmentVariables</key><dict>
    <key>PASEO_SWAP_TEAM</key><string>$TEAM</string>
    <key>PASEO_SWAP_WAIT</key><string>$WAIT</string>
  </dict>
  <key>RunAtLoad</key><true/>
</dict></plist>
EOF
  say handed
  if ! /bin/launchctl bootstrap "gui/$(id -u)" "$plist"; then
    say refused
    exit 1
  fi
}

case "${1:-}" in
  --one-shot) one_shot ;;
  "" | -*)
    echo "usage: swap-app.sh <version>" >&2
    exit 2
    ;;
  *) hand_over "$1" ;;
esac
