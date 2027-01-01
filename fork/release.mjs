#!/usr/bin/env node
// The fork's release job. Upstream's latest stable release plus this branch's own commits,
// checked, built, signed, notarized and published as a GitHub release on the fork, so the
// Mac app updates itself from there. It runs hourly on the signing Mac, mini1, as its agent
// account's timed job, which holds no key and has the release account's program sign and
// notarize (RELEASE_PROGRAM, ALM-4279). Nothing builds on the signing Mac: the checks run on a px
// box through lane-test-seat (`--seat-gate`), the build and the packaged-app smoke on a test Mac
// over ssh (`--build-host`, the same file), and the signing Mac keeps what needs its keys and logins: git and GitHub, the conflict agent, signing,
// notarizing and publishing.
// fork/README.md has the version scheme, the failure policy and the retirement path.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { gunzipSync, gzipSync } from "node:zlib";
import { designatedRequirement } from "./sign-mac.cjs";

export const FORK_REPO = "x9x9x9x9x9x91/paseo";
export const UPSTREAM_REPO = "getpaseo/paseo";
export const RELEASE_BRANCH = "fork/release";
// Upstream pull requests that carry this branch's feature commits. Once all of them are in an
// upstream stable release, the fork has nothing left to add and retires. A pull upstream closes
// without merging gets a notice (noticeClosedPulls).
export const UPSTREAM_PULLS = [7176];
// The fork's own commits (the update feed, this job) say so in their subject; every other
// commit on the branch is a feature upstream does not have yet.
const FORK_SUBJECT = /^fork: /;
// A feature with no upstream pull says `Upstream: none` in its message. Upstream merging the
// fork's pulls does not retire the fork while one is on the branch: the handover would drop it.
const UPSTREAM_TRAILER = "Upstream";
// A feature upstream replaces with a change of its own says `Superseded-by: getpaseo/paseo#N`.
// The rebase onto the first stable release that carries pull N drops the commit, and Tim is told
// once, with the commit message's own words on what takes its place.
const SUPERSEDED_TRAILER = "Superseded-by";
// A fork release changes the app, the build config, the packaged-app smoke's deadline, the
// desktop app's update feed and paseo.json only. The daemon, the CLI and every other package stay upstream's source of the same
// tag, lockfile included. paseo.json's worktree setup is empty, as a fork lane's Paseo worktree is
// made on the agents' host, which installs and builds nothing (ALM-7835).
const ALLOWED_PATHS = [
  /^packages\/app\//,
  /^packages\/desktop\/electron-builder\.yml$/,
  /^packages\/desktop\/e2e\/packaged-app-smoke\.js$/,
  // Where the desktop app sets its update feed in code (checkFeed, ALM-8539).
  /^packages\/desktop\/src\/features\/(app-update-feed|auto-updater)(\.test)?\.ts$/,
  // Where the desktop app compares its version, `-fork.N` and all, with the daemon's (ALM-8737).
  /^packages\/desktop\/src\/daemon\/daemon-manager(\.test)?\.ts$/,
  /^fork\//,
  /^paseo\.json$/,
];
// The release job's own files and paseo.json, none of the app: a head that changes only these
// since the published release ships that same app, so it runs the gate only (onlyToolsChanged,
// ALM-4638). sign-mac.cjs signs the app, so it is not one of them.
const JOB_FILE = "fork/release.mjs";
const TOOLS_FILES = new Set([
  "fork/README.md",
  JOB_FILE,
  "fork/release.test.mjs",
  "fork/install.sh",
  "fork/com.alma.paseo-fork-release.plist",
  "fork/swap-app.sh",
  "paseo.json",
]);
// The parts of release.mjs that are the job's own: deciding, polling, rebasing, the gate's
// checks, the build host's plumbing, state and notices. Every other part (the version, Node, the
// install, the build and its environment, the feed, signing, notarizing, packing, verifying,
// publishing, and this rule itself) and every top-level statement that is no named declaration
// makes the app, so a part nobody listed counts as a change to it (appChanges).
export const TOOLS_PARTS = new Set([
  "RELEASE_BRANCH",
  "UPSTREAM_PULLS",
  "FORK_SUBJECT",
  "UPSTREAM_TRAILER",
  "SUPERSEDED_TRAILER",
  "ALLOWED_PATHS",
  "LABEL",
  "NOTIFY_SCRIPT",
  "STATE_COPY",
  "PROXY_URL",
  "AGENT_MODEL",
  "BUILD_HOSTS",
  "MAX_SEATS",
  "NO_WAIT_SEATS",
  "HOST_NO_WAIT",
  "HOST_ONE",
  "maxSeat",
  "seatName",
  "hostLine",
  "HOST_AWAY",
  "MAX_ATTEMPTS",
  "OUTSIDE_STEPS",
  "OUTSIDE_GRACE_MS",
  "NOTARY_REFUSED",
  "APP_DIR",
  "BROWSER_SPEC",
  "REAL_SPEC",
  "STATE_FILE",
  "LOCK_FILE",
  "JOB_LOG",
  "KEEP_RUNS",
  "pathsOutsideScope",
  "featureSubjects",
  "forkOnlySubjects",
  "supersededBy",
  "withoutTrailers",
  "dropFromTodo",
  "liveIsOpen",
  "notaryOutside",
  "notaryRefused",
  "notaryRefusal",
  "holdForNotary",
  "shouldSkipCandidate",
  "countFailure",
  "shellLine",
  "StepFailure",
  "HostAway",
  "NotaryRefused",
  "parseArgs",
  "now",
  "log",
  "readState",
  "writeAtomically",
  "writeState",
  "acquireLock",
  "git",
  "gh",
  "rebaseInProgress",
  "poll",
  "commitSubjects",
  "forkOnlyCommits",
  "supersededCommits",
  "upstreamPull",
  "pullInRelease",
  "upstreamPullsLanded",
  "closedPulls",
  "UPSTREAM_FLAKES",
  "flakesOn",
  "filesKept",
  "flakeBlobs",
  "staleFlakesNote",
  "skipPattern",
  "gateSteps",
  "retriedPasses",
  "browserShards",
  "browserDropped",
  "gateStep",
  "gate",
  "branchSpecs",
  "checkScope",
  "DESKTOP_SRC",
  "FEED_FILE",
  "feedSetInCode",
  "checkFeed",
  "ssh",
  "hostProbe",
  "hostAnswers",
  "withHost",
  "pickBuildHost",
  "hostRun",
  "rsync",
  "SEAT",
  "SEAT_CAP_MIN",
  "SEAT_WAIT_MIN",
  "seatLimitMs",
  "SEAT_START",
  "SEAT_RESULT",
  "SEAT_SCRIPT",
  "SEAT_NODES",
  "seatArgs",
  "readSeatLog",
  "seatPick",
  "SEAT_HOLD_LOST",
  "seatShip",
  "seatMiss",
  "CHECKED_RECORD",
  "readChecked",
  "foldPort",
  "oldPlaywright",
  "INSTALLED_ON",
  "SEAT_LOCK_STAMP",
  "installedOn",
  "markInstalled",
  "checkOnSeat",
  "seatChecks",
  "seatGate",
  "formatOnSeat",
  "seatNode",
  "fetchNode",
  "RUN_ARTIFACTS",
  "dropArtifacts",
  "shellQuote",
  "deliverArgs",
  "notify",
  "queueNotice",
  "deliverNotices",
  "tail",
  "CONFLICT_AGENT_TOOLS",
  "conflictPrompt",
  "unmergedFiles",
  "stageResolved",
  "conflictAgentArgs",
  "headlessAgent",
  "conflictAgent",
  "FIX_AGENT_TOOLS",
  "fixPrompt",
  "fixAgentArgs",
  "fixAgent",
  "resolveConflicts",
  "KEPT_REBASE_FILE",
  "KEPT_REBASE_REF",
  "readKeptRebase",
  "writeKeptRebase",
  "isAncestor",
  "keptRebase",
  "rebaseOnto",
  "leaveStoppedRebase",
  "keepUpToStop",
  "formatPort",
  "FORMAT_FOLD",
  "fixFold",
  "lintFiles",
  "packageDirs",
  "typeFiles",
  "PORT_CHECKS",
  "agentFixes",
  "newMarks",
  "fixPort",
  "keptFixes",
  "runFormatter",
  "pruneRuns",
  "retireLaunchAgent",
  "work",
  "failureNotice",
  "conflictCount",
  "releaseKey",
  "releaseNotices",
  "DONE",
  "settle",
  "settleNotes",
  "flushPendingNotices",
  "noticeClosedPulls",
  "tryWork",
  "triedExit",
  "settleKept",
  "logPlan",
  "runOnce",
  "main",
]);
const LABEL = "com.alma.paseo-fork-release";
// The build Mac runs electron-builder with this hook, which writes the signing plan the signing
// Mac signs from (sign-mac.cjs), so the app accepts upstream's signature too.
const TOOLS = path.dirname(fileURLToPath(import.meta.url));
const SIGN_HOOK = path.join(TOOLS, "sign-mac.cjs");
const NOTARY_PROFILE = process.env.PASEO_FORK_NOTARY_PROFILE ?? "substrate-notary";
// Where the keys sit in an account of their own (mini1's release account, ALM-4593), the words
// that run its program, split on whitespace: its `sign` takes the unsigned app with its plan and
// hands it back signed, notarized and stapled, its `notary-check` asks the notary as
// notaryRefusal does (ALM-4279). None where the running account's own keychain signs.
export const RELEASE_PROGRAM = (process.env.PASEO_FORK_RELEASE_PROGRAM ?? "")
  .split(/\s+/)
  .filter(Boolean);
// The release program's exit while another of its steps holds the account's keychain: the run is
// tried again next hour and counts nothing, as a busy build host.
const PROGRAM_BUSY = 75;
// Where the job runs, as its notices name it for Tim and for Alma's night run, which reads the
// run folder there: the Mac, or the account at the Mac when it is not the Mac's own (alma@mini1).
export const HERE = process.env.PASEO_FORK_HERE ?? hereName();
// Notices go through Alma's notification door on this Mac.
const NOTIFY_SCRIPT =
  process.env.PASEO_FORK_NOTIFY_SCRIPT ??
  path.join(os.homedir(), "Agents Vault/Alma/Code/scheduled-tasks/vault_notifications.py");
// Every state write is copied here too, where Alma's morning brief (paseo_fork_signals) warns once
// the job has not checked upstream for 12 hours (ALM-3645).
const STATE_COPY =
  process.env.PASEO_FORK_STATE_COPY ??
  path.join(os.homedir(), "Agents Vault/Alma/Local/Task-State/paseo-fork/state.json");
// The conflict agent talks to this Mac's model proxy: the signing Mac holds no login of its own.
const PROXY_URL = process.env.PASEO_FORK_PROXY_URL ?? "http://127.0.0.1:8318";
const AGENT_MODEL = "claude-opus-5-5";
// The test Macs the build runs on, the first that answers: macbook1, the test Mac with no Max seat
// (ALM-7757), so a half takes no Night lock and waits on no Night run, which held the plain Mac's
// lock for hours (ALM-8052); then the plain Mac, in its test account, while macbook1 is
// passed over (ALM-5418, ALM-7023). Never mini1: it is the machine room, where nothing builds or
// tests (ALM-4328).
export const BUILD_HOSTS = (
  process.env.PASEO_FORK_BUILD_HOSTS ?? "macbook1@macbook1 almatest@sincoder"
)
  .split(/[\s,]+/)
  .filter(Boolean);
// Night's Max seats, the plain Mac among them (Night's fourth since NIGHT-1926). A build host that is
// one takes each half under its Max lock (Night's ns-with-max-lock), so a Night Max leg never runs
// beside a build; any other host takes only the job's own lock (HOST_ONE). macbook1 joins here
// when Night makes it a Max seat (NIGHT-2543).
export const MAX_SEATS = new Set(["mini2", "mini3", "mini4", "sincoder"]);
// The Max seats whose lock a half takes without waiting: the plain Mac, whose CI a wait in the Max
// line (its quiet wait, its place in line, the static-run drain) would hold off (ALM-7023). There a
// held lock, a loud seat's static runs or a Max not Night's own exit 75 at once, busy, tried the next
// hour, and the hold lasts the half's own length (ALM-7170). The same guest take as cleanlane's sweep.
const NO_WAIT_SEATS = new Set(["sincoder"]);
const HOST_NO_WAIT = ["NS_MAX_LOCK_QUIET=0", "NSR_LOCK_WAIT_S=0", "NSR_POLL_S=1"];
// The job's folder on a build host, relative to its home, as ROOT is on the signing Mac.
const HOST_ROOT = "Coding/_forks/paseo-release";
const HOST_LOCK = ".local/bin/ns-with-max-lock";
// Off a Max seat, a half runs under this lock file in HOST_ROOT, taken with no wait, so a half that
// outlived its ssh (nothing there stops it) is never joined by the next run's in the same clone:
// lockf exits 75 while it is held, busy as HOST_AWAY reads it (ALM-7023).
const HOST_ONE = ["/usr/bin/lockf", "-t", "0", "release.lock"];
const HOST_PATH =
  "/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";
// The branch the candidate is pushed to on the build host's clone.
const HOST_REF = "refs/heads/fork-candidate";
// The checks run on a px box, through cleanlane's lane-test-seat in its warm copy of the build
// clone, before a build host is taken, so a red candidate never holds a Mac's Max lock (checkOnSeat,
// ALM-7728). By the full path cleanlane installs it at, whatever PATH the job runs with.
const SEAT = process.env.PASEO_FORK_SEAT ?? path.join(os.homedir(), ".local/bin/lane-test-seat");
// Past the seat's own 45 min, for a cold copy's install and browser download.
const SEAT_CAP_MIN = 60;
// The wait in line for a box: past lane-test-seat's own 30 min, as a run that gives up starts again
// at the back, and a busy line's longest wait was 81 min (01.01.2027, ALM-9065).
const SEAT_WAIT_MIN = 120;
// What the seat's run prints: its start, once a box took it, and last its result with the step
// logs, on one line. A run with no start found no seat.
const SEAT_START = "fork-seat-start";
const SEAT_RESULT = "fork-seat-result ";
// On the seat, in the copy's top folder: the job's own release.mjs from stdin, run with the copy as
// its build clone and the candidate's signing hook beside it for its import (seatGate).
const SEAT_SCRIPT = [
  `echo ${SEAT_START}`,
  'd=$(cd "$(mktemp -d)" && pwd -P) || exit 1',
  'ln -s "$PWD" "$d/build" && ln -s "$PWD/fork/sign-mac.cjs" "$d/sign-mac.cjs" && cat > "$d/release.mjs" && PASEO_FORK_ROOT="$d" node "$d/release.mjs" --seat-gate "$1" "$2"',
  "s=$?",
  'rm -rf "$d"',
  "exit $s",
].join("; ");
// Where a seat keeps a Node major it fetched for the checks, under its home (seatNode).
const SEAT_NODES = ".cache/paseo-fork";
// ns-with-max-lock's "gave up waiting", lockf's "already locked" and ssh's "could not connect":
// the host is busy or away, which is not the candidate's failure.
const HOST_AWAY = new Set([75, 255]);
// The app and its signing plan as the build host leaves them, and the signed app sent back to it.
const APP_ARCHIVE = "unsigned-app.zip";
const SIGN_PLAN = "sign-plan.json";
const SIGNED_ARCHIVE = "signed-app.zip";
// A candidate that failed this many runs waits for a new upstream release or a new commit on
// the branch instead of rebuilding every hour.
const MAX_ATTEMPTS = 3;
// The steps that talk to GitHub (its API, the push to the fork, the release upload) or Apple's
// notary. Their failure is most often the service's or the network's, which no commit on the
// branch fixes, so it counts toward MAX_ATTEMPTS only once OUTSIDE_GRACE_MS have passed since the
// first of the failed runs running at these steps: a day of GitHub or the notary down is retried
// every hour, and a fault that lasts (a token that may not upload a release) still stops the
// hourly rebuilds. The notary refusing the profile is no outage: notaryRefused.
export const OUTSIDE_STEPS = new Set(["github", "push", "publish", "notarize"]);
const OUTSIDE_GRACE_MS = 24 * 60 * 60_000;
// Apple's notary refusing the profile's sign-in, which only a new app-specific password heals
// (ALM-4009); notarytool prints it before it uploads anything.
const NOTARY_REFUSED = /HTTP status code: 40[13]\b/;
// The features' browser specs are the ones the branch adds or changes against upstream's tag,
// read from the branch each run, so no rebase or hand edit can leave a feature's spec out of
// the gate. A `.real.spec.ts` needs a real provider and is not in the browser project.
const APP_DIR = "packages/app/";
const BROWSER_SPEC = /^packages\/app\/e2e\/browser\/.+\.spec\.ts$/;
const REAL_SPEC = /\.real\.spec\.ts$/;

const ROOT = process.env.PASEO_FORK_ROOT ?? path.join(os.homedir(), "Coding/_forks/paseo-release");
const BUILD = path.join(ROOT, "build");
const STATE_FILE = path.join(ROOT, "state.json");
const LOCK_FILE = path.join(ROOT, "lock");
const RUNS = path.join(ROOT, "runs");
const JOB_LOG = path.join(ROOT, "job.log");
// The signing Mac's @electron/osx-sign, the version the build used (sign-mac.cjs).
const SIGNER = path.join(ROOT, "signer");
// The signed app a run keeps for the package half, outside its run folder, and what it is for
// (keepSigned).
const KEPT_SIGNED = path.join(ROOT, "kept-signed-app.zip");
const KEPT_RECORD = path.join(ROOT, "kept-signed.json");
// The last candidate whose checks passed on a px box, and the formatter's patch for its port
// (checkOnSeat): a run of the same candidate that met the build host busy is not checked again.
const CHECKED_RECORD = path.join(ROOT, "checked.json");
// The signing Mac's ref on a kept app's commit, so no gc takes it before its package half.
const KEPT_SIGNED_REF = "refs/fork/kept-signed";
// How long a kept signed app waits for its build host (resumeKept): a busy spell or a closed lid
// still packs it without a second signing, and a host gone for the night no longer holds the
// release from the other build hosts past the brief's 12-hour warn (ALM-8118).
const KEPT_MAX_AGE_MS = 6 * 60 * 60_000;
const KEEP_RUNS = 20;

const STABLE_TAG = /^v(\d+)\.(\d+)\.(\d+)$/;

export function parseStableTag(tag) {
  const match = STABLE_TAG.exec(tag ?? "");
  return match ? match.slice(1, 4).map(Number) : null;
}

export function compareStableTags(left, right) {
  const a = parseStableTag(left);
  const b = parseStableTag(right);
  if (!a || !b) throw new Error(`not a stable tag: ${a ? right : left}`);
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] - b[index];
  }
  return 0;
}

/**
 * The fork's version of an upstream release: `0.11.4-fork.1`, then `-fork.2` for the next
 * fork build of the same release. Semver reads it newer than every older upstream release and
 * every earlier fork build, so the app updates, and older than the stock release it is built on.
 */
export function forkVersion(upstreamTag, number) {
  return `${upstreamTag.slice(1)}-fork.${number}`;
}

export function nextForkNumber(upstreamTag, releaseTags) {
  const prefix = `${upstreamTag.slice(1)}-fork.`;
  let highest = 0;
  for (const tag of releaseTags) {
    if (!tag.startsWith(prefix)) continue;
    const number = Number(tag.slice(prefix.length));
    if (Number.isInteger(number) && number > highest) highest = number;
  }
  return highest + 1;
}

export function pathsOutsideScope(paths) {
  return paths.filter((file) => !ALLOWED_PATHS.some((pattern) => pattern.test(file)));
}

export function featureSubjects(subjects) {
  return subjects.filter((subject) => !FORK_SUBJECT.test(subject));
}

/** Subjects of the commits whose `Upstream` trailer is `none`, from `subject\tvalue` lines. */
export function forkOnlySubjects(lines) {
  return lines
    .map((line) => line.split("\t"))
    .filter(([, upstream]) => upstream?.trim().toLowerCase() === "none")
    .map(([subject]) => subject);
}

/**
 * The commits that name an upstream pull replacing them, from `sha\tsubject\tvalues` lines
 * (`Superseded-by` values, comma-separated): `{ sha, subject, pulls }`, pulls as numbers.
 */
export function supersededBy(lines) {
  return lines
    .map((line) => line.split("\t"))
    .map(([sha, subject, values = ""]) => ({
      sha,
      subject,
      pulls: values
        .split(",")
        .map((value) => new RegExp(`^${UPSTREAM_REPO}#(\\d+)$`).exec(value.trim()))
        .filter(Boolean)
        .map((match) => Number(match[1])),
    }))
    .filter((commit) => commit.pulls.length > 0);
}

/** A commit message body without its closing trailer block. */
export function withoutTrailers(body) {
  const paragraphs = body.trim().split(/\n\s*\n/);
  const last = paragraphs.at(-1)?.split("\n") ?? [];
  const trailers = last.length > 0 && last.every((line) => /^[A-Za-z][A-Za-z0-9-]*: \S/.test(line));
  return (trailers ? paragraphs.slice(0, -1) : paragraphs).join("\n\n").trim();
}

/**
 * A rebase todo with the commits in `drop` (full shas) marked `drop`. The todo names a commit by
 * an abbreviated sha, which a full one starts with.
 */
export function dropFromTodo(todo, drop) {
  return todo
    .split("\n")
    .map((line) => {
      const match = /^(pick|p) ([0-9a-f]+)(\s.*)?$/.exec(line);
      if (!match || !drop.some((sha) => sha.startsWith(match[2]))) return line;
      return `drop ${match[2]}${match[3] ?? ""}`;
    })
    .join("\n");
}

/**
 * What a run has to do: `rebase` onto a newer upstream release, `release` a branch head the
 * fork has not published yet, `gate` one that changes only the release job's own files since the
 * published release (`toolsOnly`, onlyToolsChanged), or nothing (`current`), a head the gate
 * passed (`gatedCommit`) included. A gate-only run checks the app on a px box and builds it on
 * the build host and signs, notarizes and publishes nothing, since the app it would ship is the published one
 * (ALM-4638). A branch ahead of upstream's latest release (upstream took a release back) waits for
 * upstream to catch up.
 */
export function decide({
  latestTag,
  baseTag,
  head,
  publishedCommit,
  gatedCommit = null,
  toolsOnly = false,
}) {
  const order = compareStableTags(latestTag, baseTag);
  if (order < 0) return "current";
  if (order > 0) return "rebase";
  if (publishedCommit === head || gatedCommit === head) return "current";
  return toolsOnly ? "gate" : "release";
}

const DECLARATION =
  /^(?:export\s+)?(?:(?:async\s+)?function\*?\s+|(?:const|let|var|class)\s+)([A-Za-z_$][\w$]*)/;

/**
 * release.mjs's top-level parts as oxfmt lays them out: a part starts at a line in column 0 and
 * runs to the next one, its closing brackets and a template literal's lines included. A
 * declaration is keyed by its name, any other statement by its text; comments and blank lines
 * outside a template literal are left out, since they change no run.
 */
export function topLevelParts(text) {
  const parts = new Map();
  let current = null;
  let inTemplate = false;
  for (const line of text.split("\n")) {
    if (inTemplate) {
      current?.push(line);
    } else if (line.trim() === "") {
      // a blank line changes nothing
    } else if (/^[\s)\]}]/.test(line)) {
      current?.push(line);
    } else if (/^(\/\/|\/\*)/.test(line)) {
      current = null;
    } else {
      current = [line];
      const name = DECLARATION.exec(line)?.[1];
      parts.set(name ?? `statement ${parts.size}`, current);
    }
    const ticks = line.match(/(?<!\\)\x60/g)?.length ?? 0;
    if (ticks % 2 === 1) inTemplate = !inTemplate;
  }
  const keyed = new Map();
  for (const [key, lines] of parts) {
    const body = lines.join("\n");
    keyed.set(key.startsWith("statement ") ? `statement: ${body}` : key, body);
  }
  return keyed;
}

/**
 * What of the app changes between two texts of release.mjs: each part outside TOOLS_PARTS whose
 * text differs or that one of them lacks, and each top-level statement other than a declaration
 * that is not in both. Empty when only the job's own parts changed. A name joins TOOLS_PARTS only
 * as a new part: listing one the earlier text already declared would let its change pass by
 * the very commit that makes it.
 */
export function appChanges(before, after) {
  const old = topLevelParts(before);
  const next = topLevelParts(after);
  // A layout the parts misread (a backtick outside a template literal) would fold a later part
  // into an earlier one, so a text whose declarations are not all parts counts as changed.
  const misread = [before, after].some((text, index) => {
    const parts = index === 0 ? old : next;
    return text
      .split("\n")
      .map((line) => DECLARATION.exec(line)?.[1])
      .some((name) => name && !parts.has(name));
  });
  if (misread) return ["release.mjs, read as a whole"];
  const listed = (parts) =>
    [...(parts.get("TOOLS_PARTS") ?? "").matchAll(/^\s+"([\w$]+)",?$/gm)].map((match) => match[1]);
  const tools = new Set([...listed(old), ...listed(next).filter((name) => !old.has(name))]);
  const changed = [];
  for (const key of new Set([...old.keys(), ...next.keys()])) {
    if (key === "TOOLS_PARTS" || old.get(key) === next.get(key)) continue;
    if (key.startsWith("statement: ")) changed.push(key.split("\n")[0]);
    else if (!tools.has(key)) changed.push(key);
  }
  return changed;
}

/**
 * Whether branch head `to` ships the app the published commit `from` shipped: every file changed
 * between the two is one of TOOLS_FILES, and release.mjs, when it is one, changes only its
 * TOOLS_PARTS. A head that does runs the gate only (decide). Whatever git cannot answer, an unknown
 * commit included, counts as a change.
 */
export function onlyToolsChanged(from, to, { runDir, cwd = BUILD } = {}) {
  if (!from || !to || from === to) return false;
  const quiet = { runDir, cwd, quiet: true };
  const diff = run("git", ["diff", "--name-only", "-z", "--no-renames", from, to, "--"], quiet);
  if (diff.status !== 0) return false;
  const files = diff.stdout.split("\0").filter(Boolean);
  if (!files.every((file) => TOOLS_FILES.has(file))) return false;
  if (!files.includes(JOB_FILE)) return true;
  const before = run("git", ["show", `${from}:${JOB_FILE}`], quiet);
  const after = run("git", ["show", `${to}:${JOB_FILE}`], quiet);
  if (before.status !== 0 || after.status !== 0) return false;
  return appChanges(before.stdout, after.stdout).length === 0;
}

/** Where the job runs, for its notices: `host`, or `user@host` when the account is another's. */
export function hereName(user = os.userInfo().username, host = os.hostname().split(".")[0]) {
  return user === host ? host : `${user}@${host}`;
}

/**
 * Whether Ableton Live runs on this Mac: the main's music comes first, so a run with work to do
 * waits for an hour without Live (signing, notarizing and the conflict agent run here).
 */
export function liveIsOpen(spawn = spawnSync) {
  return spawn("/usr/bin/pgrep", ["-x", "Live"], { stdio: "ignore" }).status === 0;
}

/**
 * Whether a notarize that was not accepted is the notary's (down, still in progress at the
 * timeout) rather than the app's: Apple's answer that the app is Invalid is the signing's fault,
 * and a refused sign-in (notaryRefused) lasts until Tim's step, so neither waits out the grace.
 */
export function notaryOutside(output) {
  return !notaryRefused(output) && !/status: (Invalid|Rejected)/.test(output);
}

/** Whether notarytool's output is Apple refusing the profile's sign-in (401 or 403). */
export function notaryRefused(output) {
  return NOTARY_REFUSED.test(output);
}

/**
 * Apple's answer when it refuses the job's notary profile, asked before the build host with
 * `notarytool history`, which signs in as notarize does in about a second; null when it lets the
 * job in, or when it is down or does not answer, which the notarize step itself retries
 * (ALM-4009).
 */
export function notaryRefusal(spawn = spawnSync, program = RELEASE_PROGRAM) {
  // the release program's notary-check runs the same history under its keychain's hold; its busy
  // exit is no refusal, so the build goes ahead as when Apple does not answer
  const [command, args] = program.length
    ? [program[0], [...program.slice(1), "notary-check"]]
    : ["/usr/bin/xcrun", ["notarytool", "history", "--keychain-profile", NOTARY_PROFILE]];
  const result = spawn(command, args, { encoding: "utf8", timeout: 2 * 60_000 });
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`.trim();
  return result.status !== 0 && notaryRefused(output) ? output : null;
}

/**
 * Tim's step and its ask when Apple's notary refuses the profile: a 403 is most often an Apple
 * Developer agreement waiting for him, a 401 the stored login, an app-specific password on this
 * Mac or the release account's App Store Connect key behind RELEASE_PROGRAM (ALM-4279).
 */
function notaryStep(refused, latestTag, program) {
  const lets = `so Apple's notary lets ${NOTARY_PROFILE} in and the Paseo fork builds upstream ${latestTag}`;
  if (/HTTP status code: 403\b/.test(refused)) {
    return {
      step: `sign in at developer.apple.com, Account, and accept the agreement it shows (Apple's answer below names what is missing); the stored login stays as it is`,
      ask: `Accept the Apple Developer agreement at developer.apple.com, ${lets}`,
    };
  }
  if (program.length) {
    return {
      step: `make a new App Store Connect key at appstoreconnect.apple.com (Users and Access, Integrations), take the old one out of mini1's release account and import the new one there, as docs/new-mac.md's step for Substrate's release account says (\`substrate-release import asc-key\`), which makes ${NOTARY_PROFILE} again`,
      ask: `Import a new App Store Connect key into mini1's release account, ${lets}`,
    };
  }
  return {
    step: `make a new app-specific password at appleid.apple.com (Sign-In and Security, App-Specific Passwords), then in a terminal on ${HERE} run \`xcrun notarytool store-credentials ${NOTARY_PROFILE}\` and paste it at its hidden prompt, with the same Apple ID and team as before`,
    ask: `Store a new app-specific password as ${NOTARY_PROFILE} on ${HERE}, so Apple's notary lets it in and the Paseo fork builds upstream ${latestTag}`,
  };
}

/**
 * The state a run leaves when the notary refused the profile before the build: checked, nothing
 * built or counted, the candidate's attempts kept and its run of outside failures ended, as the
 * hours of the hold were none. The release's note becomes Tim's step the first hour of a hold
 * for the candidate, an ask that needs him, never an agent, as no agent can take his step; the
 * later hours leave it his (ALM-4009, ALM-4030).
 */
export function holdForNotary(state, { ctx, refused, at, program = RELEASE_PROGRAM }) {
  const previous = state.failure?.candidate === ctx.candidate ? state.failure : null;
  const failure = { ...previous, candidate: ctx.candidate, attempts: previous?.attempts ?? 0 };
  delete failure.outsideSince;
  const fresh = previous?.step !== "notary";
  failure.step = "notary";
  failure.at = at;
  const next = { ...state, lastCheckAt: at, latestUpstream: ctx.latestTag, failure };
  if (fresh) {
    const app = state.lastPublished?.version ?? "no fork release yet";
    const { step, ask } = notaryStep(refused, ctx.latestTag, program);
    const failed = {
      needs: "tim",
      ask,
      title: `Paseo fork release waits on you: Apple's notary refuses ${NOTARY_PROFILE} (upstream ${ctx.latestTag})`,
      body: `Apple's notary refuses the stored notary profile ${NOTARY_PROFILE}, so the job builds nothing for upstream ${ctx.latestTag}: each hour it asks the notary again, and the first hour it is let in builds and publishes. The app stays on ${app}.\n\nYour step: ${step}.\n\nApple's answer:\n\n${refused}\n`,
    };
    settleNotes(next, releaseNotices({ ctx, open: state.openNotes, failed }));
  }
  return next;
}

/** A candidate is retried until MAX_ATTEMPTS of its failed runs have counted. */
export function shouldSkipCandidate(failure, candidate) {
  return failure?.candidate === candidate && failure.attempts >= MAX_ATTEMPTS;
}

/**
 * A candidate's failure record after one more failed run (`at`, an ISO time), and whether the run
 * counted. `attempts` is the runs counted against the candidate; `outsideSince` is the first of
 * its failed runs running at an outside step (StepFailure's `outside`), which counts only once
 * OUTSIDE_GRACE_MS have passed since then. A failure of the branch's own counts at once and ends
 * that run of outside failures.
 */
export function countFailure(previous, { candidate, outside, at }) {
  const failure = previous?.candidate === candidate ? { ...previous } : { candidate, attempts: 0 };
  let counted = true;
  if (outside) {
    failure.outsideSince ??= at;
    counted = Date.parse(at) - Date.parse(failure.outsideSince) >= OUTSIDE_GRACE_MS;
  } else {
    delete failure.outsideSince;
  }
  if (counted) failure.attempts += 1;
  failure.at = at;
  return { failure, counted };
}

export function nodeMajorFromWorkflow(workflow) {
  const match = /node-version:\s*["']?(\d+)/.exec(workflow);
  return match ? Number(match[1]) : null;
}

/** The release files a version publishes, as electron-builder names them. */
export function releaseFileNames(version) {
  return [
    `Paseo-${version}-arm64.dmg`,
    `Paseo-${version}-arm64.dmg.blockmap`,
    `Paseo-${version}-arm64.zip`,
    `Paseo-${version}-arm64.zip.blockmap`,
    "latest-mac.yml",
  ];
}

/** What is wrong with a release folder's files (`present` names, the manifest's text), or null. */
export function releaseFilesProblem(version, present, manifest) {
  const missing = releaseFileNames(version).filter((name) => !present.includes(name));
  if (missing.length > 0) return `missing release files: ${missing.join(", ")}`;
  if (!manifest.split("\n").includes(`version: ${version}`)) {
    return `latest-mac.yml does not name version ${version}`;
  }
  return null;
}

/** A command line for the remote shell, every word quoted as it stands. */
export function shellLine(words) {
  return words.map(shellQuote).join(" ");
}

/** codesign prints a requirement its own way (quotes, `exists` comments); compare what it says. */
export function sameRequirement(printed, expected) {
  const plain = (text) =>
    text
      .replace(/\/\*.*?\*\//g, "")
      .replaceAll('"', "")
      .replace(/\s+/g, " ")
      .trim();
  return plain(printed) === plain(expected);
}

/** A failed step; `outside` when the fault is most likely GitHub's or Apple's (OUTSIDE_STEPS). */
class StepFailure extends Error {
  constructor(step, message, logFile = null, outside = OUTSIDE_STEPS.has(step)) {
    super(message);
    this.step = step;
    this.logFile = logFile;
    this.outside = outside;
  }
}

/** No build host passed hostProbe, or the one in use went away or stayed busy: try again next hour. */
class HostAway extends Error {}

/** The build host's clone is no longer the one that built a kept signed app (resumeKept). */
class StaleTree extends StepFailure {
  constructor(message) {
    super("build-host", message);
  }
}

/** Apple's notary refused the profile before the build (notaryRefusal): a hold, never a count. */
class NotaryRefused extends StepFailure {
  constructor(refused) {
    super("notary", `Apple's notary refuses ${NOTARY_PROFILE}:\n${refused}`, null, false);
    this.refused = refused;
  }
}

function parseArgs(argv) {
  const options = { dryRun: false, branch: RELEASE_BRANCH, force: false, retire: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--force") options.force = true;
    else if (arg === "--retire") options.retire = true;
    else if (arg === "--branch") options.branch = argv[++index];
    else {
      throw new Error(
        `unknown argument ${arg}; use --dry-run, --force, --retire or --branch <name>`,
      );
    }
  }
  // A release from another branch, a second release of a released commit or a handover
  // nobody asked for would become every fork app's update.
  if ((options.branch !== RELEASE_BRANCH || options.force || options.retire) && !options.dryRun) {
    throw new Error("--branch, --force and --retire build only with --dry-run");
  }
  return options;
}

function now() {
  return new Date().toISOString();
}

function log(message) {
  const line = `${now()} ${message}\n`;
  process.stdout.write(line);
  appendFileSync(JOB_LOG, line);
}

function readState() {
  try {
    return JSON.parse(readFileSync(STATE_FILE, "utf8"));
  } catch {
    return {};
  }
}

function writeAtomically(file, text) {
  const next = `${file}.next`;
  writeFileSync(next, text);
  renameSync(next, file);
}

function writeState(state) {
  const text = `${JSON.stringify(state, null, 2)}\n`;
  writeAtomically(STATE_FILE, text);
  try {
    mkdirSync(path.dirname(STATE_COPY), { recursive: true });
    writeAtomically(STATE_COPY, text);
  } catch (error) {
    log(`state not copied to ${STATE_COPY}: ${error.message}`);
  }
}

function acquireLock() {
  try {
    const fd = openSync(LOCK_FILE, "wx");
    writeFileSync(fd, String(process.pid));
    closeSync(fd);
    return true;
  } catch {
    const holder = Number(readFileSync(LOCK_FILE, "utf8"));
    // The lock holds while its pid is still this job. An empty lock (the run died between
    // creating and writing it) or a pid another process took after a restart is stale.
    const command =
      holder > 0
        ? spawnSync("ps", ["-o", "command=", "-p", String(holder)], { encoding: "utf8" })
        : null;
    if (command?.status === 0 && command.stdout.includes("release.mjs")) return false;
    unlinkSync(LOCK_FILE);
    return acquireLock();
  }
}

/**
 * Run a command in the build clone. With a step, its output goes to that step's log in the
 * run folder (streamed, for the long steps); a non-zero exit fails the step unless `quiet`.
 */
function run(
  command,
  args,
  { step, runDir, cwd = BUILD, env = {}, input, timeoutMs, quiet, stream } = {},
) {
  const logFile = runDir && step ? path.join(runDir, `${step}.log`) : null;
  const options = { cwd, env: { ...process.env, ...env }, input, timeout: timeoutMs };
  let result;
  if (stream && logFile) {
    appendFileSync(logFile, `$ ${command} ${args.join(" ")}\n`);
    const fd = openSync(logFile, "a");
    try {
      result = spawnSync(command, args, { ...options, stdio: ["ignore", fd, fd] });
    } finally {
      closeSync(fd);
    }
  } else {
    result = spawnSync(command, args, {
      ...options,
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
    });
    if (logFile) {
      appendFileSync(
        logFile,
        `$ ${command} ${args.join(" ")}\n${result.stdout ?? ""}${result.stderr ?? ""}`,
      );
    }
  }
  if (logFile) appendFileSync(logFile, `exit=${result.status}\n`);
  if (result.status !== 0 && !quiet) {
    const reason = result.error?.message ?? `exit ${result.status}`;
    throw new StepFailure(step ?? command, `${command} ${args.join(" ")}: ${reason}`, logFile);
  }
  const stdout = typeof result.stdout === "string" ? result.stdout.trim() : "";
  const stderr = typeof result.stderr === "string" ? result.stderr.trim() : "";
  return { status: result.status, stdout, output: `${stdout}\n${stderr}`.trim() };
}

function git(args, options = {}) {
  return run("git", args, { step: "git", ...options }).stdout;
}

function gh(args, options = {}) {
  return run("gh", args, { step: "github", ...options }).stdout;
}

function rebaseInProgress(cwd = BUILD) {
  return ["rebase-merge", "rebase-apply"].some((dir) => existsSync(path.join(cwd, ".git", dir)));
}

function forkReleases(runDir) {
  const lines = gh(
    [
      "api",
      `repos/${FORK_REPO}/releases?per_page=100`,
      "--paginate",
      "--jq",
      ".[] | [.tag_name, .draft, .id, .target_commitish] | @tsv",
    ],
    { runDir },
  );
  return lines
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [tag, draft, id, target] = line.split("\t");
      return { tag, draft: draft === "true", id, target };
    });
}

/** Where upstream and the branch stand. Any failure here is GitHub or the network. */
function poll(options, runDir) {
  git(["fetch", "-q", "--prune", "--tags", "origin"], { runDir });
  git(["fetch", "-q", "--tags", "--force", "upstream"], { runDir });
  // GitHub's latest release is the newest published one that is neither draft nor prerelease.
  const latestTag = gh(["api", `repos/${UPSTREAM_REPO}/releases/latest`, "--jq", ".tag_name"], {
    runDir,
  });
  if (!parseStableTag(latestTag)) throw new Error(`upstream's latest release has tag ${latestTag}`);
  const branchRef = `origin/${options.branch}`;
  const head = git(["rev-parse", branchRef], { runDir });
  const baseTag = git(
    ["describe", "--tags", "--abbrev=0", "--match", "v[0-9]*", "--exclude", "*-*", branchRef],
    {
      runDir,
    },
  );
  const published = run(
    "gh",
    ["api", `repos/${FORK_REPO}/releases/latest`, "--jq", "[.target_commitish, .tag_name] | @tsv"],
    {
      runDir,
      quiet: true,
    },
  );
  const [publishedCommit = null, publishedVersion = null] =
    published.status === 0 ? published.stdout.split("\t") : [];
  return { latestTag, head, baseTag, publishedCommit, publishedVersion };
}

function commitSubjects(range, runDir) {
  return git(["log", "--format=%s", "--reverse", range], { runDir }).split("\n").filter(Boolean);
}

/** The fork-only features in `range`, leaving out the commits in `leaving` (full shas). */
function forkOnlyCommits(range, runDir, leaving = []) {
  const format = `%H%x09%s%x09%(trailers:key=${UPSTREAM_TRAILER},valueonly,separator=%x2C)`;
  const lines = git(["log", `--format=${format}`, "--reverse", range], { runDir })
    .split("\n")
    .filter(Boolean)
    .filter((line) => !leaving.includes(line.split("\t")[0]))
    .map((line) => line.slice(line.indexOf("\t") + 1));
  return forkOnlySubjects(lines);
}

/**
 * The commits in `range` whose Superseded-by pulls are all in `stableTag`, each with its message
 * body (trailers off), which says what takes its place.
 */
function supersededCommits(range, stableTag, runDir) {
  const format = `%H%x09%s%x09%(trailers:key=${SUPERSEDED_TRAILER},valueonly,separator=%x2C)`;
  const lines = git(["log", `--format=${format}`, "--reverse", range], { runDir });
  const leaving = supersededBy(lines.split("\n").filter(Boolean)).filter((commit) =>
    commit.pulls.every((pull) => pullInRelease(pull, stableTag, runDir)),
  );
  for (const commit of leaving) {
    commit.body = withoutTrailers(git(["log", "-1", "--format=%b", commit.sha], { runDir }));
  }
  return leaving;
}

/** An upstream pull as GitHub has it (`state` is open or closed), or null when a quiet read fails. */
function upstreamPull(pull, runDir, { quiet = false } = {}) {
  const read = run(
    "gh",
    [
      "api",
      `repos/${UPSTREAM_REPO}/pulls/${pull}`,
      "--jq",
      "[.state, .merged, .merge_commit_sha] | @tsv",
    ],
    { step: "github", runDir, quiet },
  );
  if (read.status !== 0) return null;
  const [state, merged, sha] = read.stdout.split("\t");
  return { state, merged: merged === "true", sha };
}

/** Whether upstream merged `pull` and its merge commit is in `stableTag`. */
function pullInRelease(pull, stableTag, runDir) {
  const { merged, sha } = upstreamPull(pull, runDir);
  if (!merged) return false;
  return run("git", ["merge-base", "--is-ancestor", sha, stableTag], { quiet: true }).status === 0;
}

function upstreamPullsLanded(stableTag, runDir) {
  return UPSTREAM_PULLS.every((pull) => pullInRelease(pull, stableTag, runDir));
}

/**
 * The listed pulls upstream closed without merging: `untold` still need their notice, `told`
 * already had it. `reads` pairs each pull with GitHub's `{ state, merged }`, or null when it
 * could not be read, which keeps a told pull told. A told pull that reopened drops out, so
 * closing it again is news again.
 */
export function closedPulls(reads, told = []) {
  const result = { untold: [], told: [] };
  for (const [pull, read] of reads) {
    const closed = read ? read.state === "closed" && !read.merged : told.includes(pull);
    if (closed) result[told.includes(pull) ? "told" : "untold"].push(pull);
  }
  return result;
}

/** The Node major upstream's own release workflow uses, read from its tag. */
function nodeMajor(tag, runDir) {
  const workflow = git(["show", `${tag}:.github/workflows/desktop-release.yml`], { runDir });
  const major = nodeMajorFromWorkflow(workflow);
  if (!major)
    throw new StepFailure("node", "no node-version in upstream's desktop release workflow");
  return major;
}

/** On the build host: the build runs on that Node major, installed if missing. */
function nodeEnv(major, runDir) {
  const bin = `/opt/homebrew/opt/node@${major}/bin`;
  if (!existsSync(path.join(bin, "node"))) {
    run("brew", ["install", `node@${major}`], { step: "node", runDir, timeoutMs: 20 * 60_000 });
  }
  return { PATH: `${bin}:${process.env.PATH}` };
}

// What every build needs before it starts, the handover's included.
const PREPARE_STEPS = [
  ["npm-ci", "node", ["scripts/npm-retry.mjs", "ci"]],
  // npm ci leaves electron/dist empty here; the build and its smoke test need the binary.
  ["electron", "node", ["node_modules/electron/install.js"]],
];

function runSteps(steps, { runDir, env }) {
  for (const [step, command, args] of steps) {
    const started = Date.now();
    run(command, args, { step, runDir, env, stream: true, timeoutMs: 60 * 60_000 });
    log(`  ${step} ok (${Math.round((Date.now() - started) / 1000)} s)`);
  }
}

/**
 * Upstream app tests the app-unit step leaves out by name, each a timing flake on the build Macs
 * that a retry does not cover, with the upstream tag it was measured on, the files it was measured
 * on with their git blob ids (`files`, path to id), its reason and row. An entry is left out on its
 * own tag and on any later one whose checkout keeps every one of its files as measured, so only an
 * upstream change to the test or the code it tests runs it again: green, the entry goes; red, it
 * is measured anew on that tag (flakesOn, ALM-7514, ALM-7538). An entry whose test passes and
 * leaves an error behind is red by that error, and goes only once the code no longer leaves it, as
 * one green run says nothing of an error most runs do not show (ALM-9027).
 */
export const UPSTREAM_FLAKES = [
  // tooltip.browser.test.tsx wants a focused tooltip's gap within half a pixel of its offset; on
  // sincoder upstream's own v0.20.1 measures 5 for 6, 5 of 5 runs (ALM-7522; v0.20.0, ALM-7498).
  {
    name: "keeps a focused tooltip anchored while its trigger is visible",
    tag: "v0.20.1",
    files: {
      "packages/app/src/components/ui/tooltip.tsx": "a9319e806546bde793197afca292ae9e7a9de8d6",
      "packages/app/src/components/ui/tooltip.browser.test.tsx":
        "f0a2210cab540ad3798a661fa38a5bd26d25a938",
      // The position and frame the test measures go through these two as well.
      "packages/app/src/components/ui/anchor.ts": "ae2c40d74564b9e2675fb3a77fd87875acc9eb0d",
      "packages/app/src/components/ui/floating.tsx": "9c2cc0c55b40901c0103438dad72310c435f8e36",
    },
  },
  // combobox-sheet.test.tsx's last test passes and leaves a timer of the popover's measuring behind;
  // on a busy px box it fires once the test's page is gone, an error of no test, so vitest exits 1
  // even with every test green and --retry has none to try again: the error in 2 of 10 runs on
  // v0.23, one of them with every test green (ALM-9027).
  {
    name: "keeps no popover or sheet in the tree while closed on a wide layout",
    tag: "v0.23.2",
    files: {
      "packages/app/src/components/ui/combobox.tsx": "c4a5cf2a57dc3b19a470279be472fba351470f79",
      "packages/app/src/components/ui/combobox-sheet.test.tsx":
        "f590724fdda3d59597fe75d69a079b1a4a55909a",
    },
  },
];

/**
 * The UPSTREAM_FLAKES entries a run on upstream's `tag` leaves out (`skip`, their names) and the
 * ones it runs again (`stale`): an entry is left out on the tag it was measured on, or while
 * `blobs`, the checkout's blob id of each file the entries name (flakeBlobs), equal every one of
 * its `files`; a run with no tag and no blobs leaves none out (ALM-7514, ALM-7538).
 */
export function flakesOn(tag, flakes = UPSTREAM_FLAKES, blobs = {}) {
  const left = (flake) => flake.tag === tag || filesKept(flake, blobs);
  return {
    skip: flakes.filter(left).map((flake) => flake.name),
    stale: flakes.filter((flake) => !left(flake)),
  };
}

/** Whether an entry names files and the checkout keeps each as it was measured (ALM-7538). */
function filesKept(flake, blobs) {
  const files = Object.entries(flake.files ?? {});
  return files.length > 0 && files.every(([file, blob]) => blobs[file] === blob);
}

/**
 * The blob id of each file the UPSTREAM_FLAKES entries name, as it stands in the checkout at
 * `cwd` (git hash-object), for flakesOn; a file the checkout lacks has none, so its entry runs
 * again (ALM-7538).
 */
export function flakeBlobs(flakes = UPSTREAM_FLAKES, { runDir, cwd = BUILD } = {}) {
  const files = [...new Set(flakes.flatMap((flake) => Object.keys(flake.files ?? {})))].filter(
    (file) => existsSync(path.join(cwd, file)),
  );
  if (files.length === 0) return {};
  const ids = git(["hash-object", "--", ...files], { runDir, cwd }).split("\n");
  return Object.fromEntries(files.map((file, index) => [file, ids[index]]));
}

/**
 * A vitest `--testNamePattern` that matches every test whose full name contains none of `names`,
 * so the app-unit step runs all of the app's tests but those. It refuses an empty list or an
 * empty name, either of which would match no test; gateSteps passes the flag only for a list with
 * a name in it.
 */
export function skipPattern(names) {
  if (names.length === 0 || names.some((name) => name.trim() === "")) {
    throw new Error("skipPattern needs at least one test name, and no empty one");
  }
  const escaped = names.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return `^(?!.*(?:${escaped.join("|")}))`;
}

/**
 * The checks a run makes before the build, in order, on a px box (seatGate) or, in a lane's
 * proof of the app half, on the build host. The app's unit tests try a failed
 * test once more (vitest's `--retry=1`), so one upstream timing flake does not fail a run while a
 * test that fails twice still does (ALM-4585); the verbose reporter marks each test that needed
 * its retry, for retriedPasses. A flake a retry does not cover is left out by
 * name instead (UPSTREAM_FLAKES, skipPattern, ALM-6950), on upstream's `tag` it was measured on or
 * while the checkout's `blobs` keep its files as measured (flakesOn, ALM-7514, ALM-7538); with none
 * left out, no name is passed. The app's tests run as the unit project, then the browser project
 * in `shards` runs (browserShards), each its own Chromium page, since upstream's runner shards only
 * a call with no flags and a page's renderer that runs too many browser files crashes on a busy box
 * and drops the connection (ALM-8087, ALM-8107); every run is an `app-unit` step, into the one
 * app-unit.log. A run that loses its page all the same runs once more (gateStep).
 */
export function gateSteps(specs, tag, flakes = UPSTREAM_FLAKES, blobs = {}, shards = 1) {
  const { skip: names } = flakesOn(tag, flakes, blobs);
  const skip = names.length > 0 ? [`--testNamePattern=${skipPattern(names)}`] : [];
  const appTests = (project) => [
    "app-unit",
    "npm",
    [
      "run",
      "test",
      "--workspace=@getpaseo/app",
      "--",
      ...project,
      "--retry=1",
      "--reporter=verbose",
      ...skip,
    ],
  ];
  const browser = Array.from({ length: shards }, (_, index) =>
    appTests(["--project", "browser", ...(shards > 1 ? [`--shard=${index + 1}/${shards}`] : [])]),
  );
  const steps = [
    // The browser the app's tests and the specs need, which moves with upstream's Playwright.
    ["playwright", "npx", ["playwright", "install", "chromium"]],
    ["release-tests", "node", ["--test", "fork/release.test.mjs"]],
    ["format", "npm", ["run", "format:check"]],
    ["lint", "npm", ["run", "lint"]],
    ["build-server", "npm", ["run", "build:server"]],
    ["typecheck", "npm", ["run", "typecheck"]],
    ["app-deps", "npm", ["run", "build:app-deps"]],
    appTests(["--project", "unit"]),
    ...browser,
    ["two-way-audio", "npm", ["run", "build", "--workspace=@getpaseo/expo-two-way-audio"]],
  ];
  // Without a spec named, the step would run every one of upstream's. None comes back only for
  // a branch that leaves the app alone (branchSpecs).
  if (specs.length > 0) {
    steps.push(["e2e", "npm", ["run", "test:e2e", "--workspace=@getpaseo/app", "--", ...specs]]);
  }
  return steps;
}

/**
 * The tests in the app-unit step's log that passed only on their retry, as vitest's verbose
 * reporter names them (`✓ <project> <file>:<line>:<col> > <test> (retry x1)`), so a test that
 * starts to flake is named in the run's log rather than passing unseen (ALM-4585).
 */
export function retriedPasses(stepLog) {
  return stripVTControlCharacters(stepLog)
    .split("\n")
    .filter((line) => /^\s*✓ /.test(line) && /\(retry x\d+\)/.test(line))
    .map((line) => line.replace(/^\s*✓\s+/, "").trim());
}

/**
 * What a run on upstream's `tag` says of the UPSTREAM_FLAKES entries its app-unit step runs again
 * (flakesOn's `stale`, with the checkout's `blobs`): a line for the log, and the same with what to
 * do for a failed app-unit's message, so its reader measures the test anew on `tag` or drops the
 * entry; both empty when no entry is stale (ALM-7514, ALM-7538).
 */
export function staleFlakesNote(tag, flakes = UPSTREAM_FLAKES, blobs = {}) {
  const { stale } = flakesOn(tag, flakes, blobs);
  if (stale.length === 0) return { log: "", failure: "" };
  const named = stale.map((flake) => `"${flake.name}" (measured on ${flake.tag})`).join(", ");
  const on = tag ?? "the run's tag, which its job did not name";
  const ran = `UPSTREAM_FLAKES entries app-unit ran again on ${on}: ${named}`;
  return {
    log: ran,
    failure: `${ran}; one that failed here is measured anew on ${on} and its entry given that tag and its files' blob ids there, or fixed, and one that passed leaves the list, but for one listed for an error its test leaves behind once it has passed: an unhandled error from its file is that entry failing, and a green run does not drop it while the code still leaves the error (fork/README.md, The job)`,
  };
}

/**
 * The runs gateSteps splits the app's browser project into: twice the BROWSER_SHARDS of upstream's
 * test runner (`runner`, packages/app/scripts/run-tests.mjs as it stands in the checkout, or null
 * when it has none), as a page with upstream's share of the files still loses its renderer on a
 * busy px box and half of it does not; 1 when the runner splits none (ALM-8087, ALM-8107).
 */
export function browserShards(runner) {
  const count = /^const BROWSER_SHARDS = (\d+);$/m.exec(runner ?? "");
  return count ? 2 * Math.max(1, Number(count[1])) : 1;
}

/**
 * Whether an app-unit run's output (`stepLog`, that run's part of app-unit.log) says vitest lost
 * its Chromium page and nothing else: each of its unhandled errors is vitest's `Browser connection
 * was closed`, and its summary counts no failed test file or test (ALM-8107).
 */
export function browserDropped(stepLog) {
  const text = stripVTControlCharacters(stepLog);
  const drops = text.match(/Browser connection was closed while running tests/g)?.length ?? 0;
  const errors = text.match(/ Unhandled Error ⎯/g)?.length ?? 0;
  const failed = /^\s*(?:Test Files|Tests)\s.*\b\d+ failed\b/m.test(text);
  return drops > 0 && drops === errors && !failed;
}

/**
 * One gate step. An app-unit run that lost its Chromium page and nothing else (browserDropped)
 * runs once more, named in the job's log as a test that passed on its retry is, as a page's
 * renderer can still crash on a busy px box with every test green (ALM-8107); a second drop, or a
 * failed test beside the drop, fails the step.
 */
export function gateStep(step, { runDir, env }) {
  const logFile = path.join(runDir, `${step[0]}.log`);
  const from = existsSync(logFile) ? statSync(logFile).size : 0;
  try {
    runSteps([step], { runDir, env });
    return;
  } catch (error) {
    if (step[0] !== "app-unit" || !(error instanceof StepFailure)) throw error;
    if (!browserDropped(readFileSync(logFile).subarray(from).toString("utf8"))) throw error;
  }
  const flags = step[2].slice(step[2].indexOf("--") + 1);
  const project = flags.filter(
    (arg, index) => /^--(project|shard)/.test(arg) || flags[index - 1] === "--project",
  );
  const which = project.length > 0 ? project.join(" ") : "every project";
  log(`  app-unit (${which}) lost its browser page with no test failed; running it once more`);
  try {
    runSteps([step], { runDir, env });
  } catch (error) {
    if (!(error instanceof StepFailure)) throw error;
    const again = `${error.message} (its second run: the first lost its browser page with no test failed)`;
    throw new StepFailure(error.step, again, error.logFile, error.outside);
  }
  log(`  app-unit passed on its retry: ${which}, after the first run lost its browser page`);
}

/** The checks (gateSteps) on the candidate of upstream's `tag`. */
function gate({ runDir, env, specs, tag }) {
  if (specs.length === 0) log("  e2e skipped: the branch does not change the app");
  const blobs = flakeBlobs(UPSTREAM_FLAKES, { runDir });
  const stale = staleFlakesNote(tag, UPSTREAM_FLAKES, blobs);
  if (stale.log) log(`  ${stale.log}`);
  const runner = path.join(BUILD, APP_DIR, "scripts/run-tests.mjs");
  const shards = browserShards(existsSync(runner) ? readFileSync(runner, "utf8") : null);
  const steps = gateSteps(specs, tag, UPSTREAM_FLAKES, blobs, shards);
  for (const [index, step] of steps.entries()) {
    try {
      gateStep(step, { runDir, env });
    } catch (error) {
      if (step[0] !== "app-unit" || !stale.failure || !(error instanceof StepFailure)) throw error;
      throw new StepFailure(
        error.step,
        `${error.message}\n${stale.failure}`,
        error.logFile,
        error.outside,
      );
    }
    // The app's runs share app-unit.log, so its retried tests are named once, after the last.
    if (step[0] !== "app-unit" || steps[index + 1]?.[0] === "app-unit") continue;
    // A run gateStep ran again names its retried tests in both tries' output.
    const logged = readFileSync(path.join(runDir, "app-unit.log"), "utf8");
    for (const test of new Set(retriedPasses(logged))) {
      log(`  app-unit passed on its retry: ${test}`);
    }
  }
}

/**
 * The app's browser specs the branch adds or changes against `tag`, as the e2e step names them.
 * A branch that changes the app has at least one, or the gate would publish its features untested.
 */
export function branchSpecs(tag, { runDir, cwd } = {}) {
  const changed = git(
    ["-c", "core.quotePath=false", "diff", "--name-only", "--diff-filter=d", tag, "HEAD"],
    { runDir, cwd },
  )
    .split("\n")
    .filter(Boolean);
  const specs = changed
    .filter((file) => BROWSER_SPEC.test(file) && !REAL_SPEC.test(file))
    .map((file) => file.slice(APP_DIR.length));
  if (specs.length === 0 && changed.some((file) => file.startsWith(APP_DIR))) {
    throw new StepFailure(
      "specs",
      `the branch changes the app on ${tag} but adds or changes no browser spec under ${APP_DIR}e2e/browser, so the gate would not test its features`,
    );
  }
  return specs;
}

/**
 * Fails when the branch changes a file on `tag` that is not the fork's to change. The paths are
 * read with -z, since git quotes a non-ASCII one and the quote fails every allowed path, and with
 * --no-renames, so a file moved into the app names the path it left too (ALM-4579).
 */
export function checkScope(tag, { runDir, cwd } = {}) {
  const changed = git(["diff", "--name-only", "-z", "--no-renames", tag, "HEAD"], { runDir, cwd })
    .split("\0")
    .filter(Boolean);
  const outside = pathsOutsideScope(changed);
  if (outside.length > 0) {
    throw new StepFailure(
      "scope",
      `the branch changes files outside the app and the build config: ${outside.join(", ")}`,
    );
  }
}

/** electron-builder's update feed: `owner`'s releases on the stock `latest` channel. */
function feedConfig(owner) {
  return [
    "-c.publish.releaseType=release",
    "-c.publish.channel=latest",
    `-c.publish.owner=${owner}`,
  ];
}

const DESKTOP = path.join(BUILD, "packages/desktop");
const RELEASE_DIR = path.join(DESKTOP, "release");
const BUILT_APP = path.join(RELEASE_DIR, "mac-arm64", "Paseo.app");

/** packages/desktop/package.json says `version` while `body` runs. */
function withDesktopVersion(version, body) {
  const packagePath = path.join(DESKTOP, "package.json");
  const original = readFileSync(packagePath, "utf8");
  writeFileSync(packagePath, `${JSON.stringify({ ...JSON.parse(original), version }, null, 2)}\n`);
  try {
    return body();
  } finally {
    writeFileSync(packagePath, original);
  }
}

/**
 * The build host's `npm run build:desktop` arguments: a zip target, not --dir, since
 * electron-builder writes the app's update feed (Contents/Resources/app-update.yml) only for a
 * dmg or zip target and it has to be in the app before the signing Mac seals it (the unsigned
 * zip itself is thrown away); the signing hook in place of signing; and the ad-hoc identity `-`,
 * because electron-builder 26.18.0 calls the hook only when it finds an identity, and the build
 * host holds none (ALM-4559). The plan the hook writes records no identity: the signing Mac signs
 * as the fork's (sign-mac.cjs).
 */
export function buildArgs(owner) {
  return [
    "run",
    "build:desktop",
    "--",
    "--publish",
    "never",
    "--mac",
    "zip",
    "--arm64",
    ...feedConfig(owner),
    `-c.mac.sign=${SIGN_HOOK}`,
    "-c.mac.identity=-",
    "-c.mac.notarize=false",
  ];
}

/**
 * On the build host: the Mac app, versioned, updating from `owner`'s releases, and unsigned: the
 * signing hook writes the plan the signing Mac signs from instead (sign-mac.cjs, buildArgs). The
 * app goes into the run folder as an archive for the signing Mac to fetch.
 */
function buildApp({ version, owner, runDir, env }) {
  rmSync(RELEASE_DIR, { recursive: true, force: true });
  const plan = path.join(runDir, SIGN_PLAN);
  rmSync(plan, { force: true });
  const started = Date.now();
  withDesktopVersion(version, () =>
    run("npm", buildArgs(owner), {
      step: "build",
      runDir,
      stream: true,
      timeoutMs: 120 * 60_000,
      env: { ...env, PASEO_FORK_SIGN_PLAN: plan, NODE_OPTIONS: "--max-old-space-size=8192" },
    }),
  );
  if (!existsSync(plan)) {
    throw new StepFailure("build", "the build wrote no signing plan: its signing hook never ran");
  }
  run("ditto", ["-c", "-k", "--keepParent", BUILT_APP, path.join(runDir, APP_ARCHIVE)], {
    step: "build",
    runDir,
  });
  log(`  build ok (${Math.round((Date.now() - started) / 1000)} s)`);
}

/**
 * On the build host: the app the signing Mac signed replaces the unsigned one, passes the
 * packaged-app smoke, and becomes the release's zip, dmg, blockmaps and manifest, copied into the
 * run folder.
 */
function packageApp({ version, owner, runDir, env }) {
  const app = BUILT_APP;
  // Everything the unsigned build packed goes: electron-builder skips a zip it finds "up to date",
  // which shipped the unsigned app inside the release zip.
  for (const name of readdirSync(RELEASE_DIR)) {
    rmSync(path.join(RELEASE_DIR, name), { recursive: true, force: true });
  }
  run("ditto", ["-x", "-k", path.join(runDir, SIGNED_ARCHIVE), path.dirname(app)], {
    step: "package",
    runDir,
  });
  let started = Date.now();
  run("node", ["e2e/packaged-app-smoke.js", "--app", app], {
    step: "smoke",
    runDir,
    cwd: DESKTOP,
    stream: true,
    timeoutMs: 20 * 60_000,
    env: { ...env, PASEO_DESKTOP_SMOKE_ARTIFACT_DIR: path.join(runDir, "smoke") },
  });
  log(`  smoke ok (${Math.round((Date.now() - started) / 1000)} s)`);
  started = Date.now();
  // Prepackaged, electron-builder only packs the app it is given: no rebuild, no signing.
  withDesktopVersion(version, () =>
    run(
      "npx",
      [
        "electron-builder",
        "--config",
        "electron-builder.yml",
        "--prepackaged",
        app,
        "--mac",
        "dmg",
        "zip",
        "--arm64",
        "--publish",
        "never",
        ...feedConfig(owner),
        "-c.mac.notarize=false",
      ],
      { step: "package", runDir, cwd: DESKTOP, stream: true, timeoutMs: 60 * 60_000, env },
    ),
  );
  verifyManifest({ releaseDir: RELEASE_DIR, version, runDir });
  const out = path.join(runDir, "release");
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out);
  for (const name of releaseFileNames(version)) {
    copyFileSync(path.join(RELEASE_DIR, name), path.join(out, name));
  }
  log(`  package ok (${Math.round((Date.now() - started) / 1000)} s)`);
}

/** On the build host: the manifest electron-updater reads, completed the way upstream's is. */
function verifyManifest({ releaseDir, version, runDir }) {
  const step = "verify";
  const manifestPath = path.join(releaseDir, "latest-mac.yml");
  const manifest = existsSync(manifestPath) ? readFileSync(manifestPath, "utf8") : "";
  const problem = releaseFilesProblem(version, readdirSync(releaseDir), manifest);
  if (problem) throw new StepFailure(step, problem);
  // Upstream's merge step adds the macOS minimum the updater checks; with one architecture it
  // merges the manifest with itself.
  run("node", ["scripts/merge-mac-manifest.mjs", manifestPath, manifestPath, manifestPath], {
    step,
    runDir,
  });
  // No staged rollout on the fork: the app takes the update at its next check.
  const stampArgs = ["--release-date", now(), "--rollout-hours", "0", manifestPath];
  run("node", ["scripts/stamp-rollout.mjs", ...stampArgs], { step, runDir });
  run("node", ["scripts/validate-desktop-manifests.mjs", ...stampArgs], { step, runDir });
}

const DESKTOP_SRC = "packages/desktop/src/";
const FEED_FILE = `${DESKTOP_SRC}features/app-update-feed.ts`;

/**
 * The places in the desktop app's source (`files`: path and text, tests left out by the caller)
 * that set the updater's feed in code, each as `path:line`. The feed is the one the build writes
 * into the app (app-update.yml, which verifyApp reads): a feed set in code wins over it, and a
 * fork app then takes upstream's releases in place of its own, as upstream's stock release is
 * newer by semver than the fork build of the same number and the fork's signature admits it
 * (ALM-8539). `configureAppUpdateFeed` in FEED_FILE sets one unless its caller passes `null` for
 * the repository, so a call of it that does not, a `setFeedURL` anywhere else, and a second call
 * of `setFeedURL` in FEED_FILE that no `repository` guards, is such a place.
 */
export function feedSetInCode(files) {
  const places = [];
  for (const { file, text } of files) {
    text.split("\n").forEach((line, index) => {
      if (file === FEED_FILE) {
        // Its one call, behind the caller's `null`; any other there sets a feed whatever is passed.
        const call = /\.setFeedURL\s*\(/.test(line);
        const guarded = /^\s*if \(repository\) \w+\.setFeedURL\(/.test(line);
        // A call of the function from its own file, which its declaration's line is not.
        const inner =
          /\bconfigureAppUpdateFeed\s*\(/.test(line) &&
          !/\bfunction configureAppUpdateFeed\s*\(/.test(line) &&
          !/\bconfigureAppUpdateFeed\s*\([^()]*,\s*null\s*\)/.test(line);
        if ((call && !guarded) || inner) places.push(`${file}:${index + 1}`);
        return;
      }
      const sets = /\bsetFeedURL\s*\(/.test(line);
      const configures = /\bconfigureAppUpdateFeed\s*\(/.test(line);
      const keepsBuildFeed = /\bconfigureAppUpdateFeed\s*\([^()]*,\s*null\s*\)/.test(line);
      if (sets || (configures && !keepsBuildFeed)) places.push(`${file}:${index + 1}`);
    });
  }
  return places;
}

/** Fails when the desktop app's source at HEAD sets its update feed in code (feedSetInCode). */
export function checkFeed({ runDir, cwd = BUILD } = {}) {
  const files = git(["ls-files", "-z", "--", DESKTOP_SRC], { runDir, cwd })
    .split("\0")
    .filter((file) => /\.[cm]?[jt]sx?$/.test(file) && !/\.test\.[cm]?[jt]sx?$/.test(file))
    .map((file) => ({ file, text: readFileSync(path.join(cwd, file), "utf8") }));
  const places = feedSetInCode(files);
  if (places.length > 0) {
    throw new StepFailure(
      "feed",
      `the desktop app sets its update feed in code, so it would update from there and not from the feed its build gives it: ${places.join(", ")}`,
    );
  }
}

/**
 * The app is what electron-updater expects: signed, notarized, pointing at `owner` and accepting
 * upstream's signature for its next update.
 */
function verifyApp({ app, version, owner, runDir }) {
  const step = "verify";
  const plist = path.join(app, "Contents/Info.plist");
  // Also fails an app that does not satisfy its own designated requirement.
  run("codesign", ["--verify", "--deep", "--strict", "--verbose=2", app], { step, runDir });
  const identifier = run("plutil", ["-extract", "CFBundleIdentifier", "raw", plist], {
    step,
    runDir,
  }).stdout;
  const designated = run("codesign", ["-d", "-r-", app], { step, runDir })
    .output.split("\n")
    .find((line) => line.startsWith("designated => "));
  if (!designated || !sameRequirement(designated, designatedRequirement(identifier))) {
    throw new StepFailure(
      step,
      `the app's designated requirement is not the fork's two-team one: ${designated}`,
    );
  }
  const assessment = run("spctl", ["--assess", "--type", "execute", "--verbose=4", app], {
    step,
    runDir,
  });
  if (!assessment.output.includes("Notarized Developer ID")) {
    throw new StepFailure(step, `the app is not notarized: ${assessment.output}`);
  }
  run("xcrun", ["stapler", "validate", app], { step, runDir });
  const bundleVersion = run("plutil", ["-extract", "CFBundleShortVersionString", "raw", plist], {
    step,
    runDir,
  }).stdout;
  if (bundleVersion !== version) {
    throw new StepFailure(step, `the app says version ${bundleVersion}, expected ${version}`);
  }
  const feed = readFileSync(path.join(app, "Contents/Resources/app-update.yml"), "utf8");
  if (!new RegExp(`^owner: ${owner}$`, "m").test(feed) || !/^channel: latest$/m.test(feed)) {
    throw new StepFailure(step, `the app's update feed is not ${owner}, channel latest:\n${feed}`);
  }
}

function ssh(host, line, options = {}) {
  const connect = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=20"];
  const alive = ["-o", "ServerAliveInterval=30", "-o", "ServerAliveCountMax=10"];
  return run("ssh", [...connect, ...alive, host, line], { cwd: ROOT, ...options });
}

/**
 * Whether `host` (`mini3`, `account@mac`, `mini3.local` or a tailnet name) is one of Night's Max
 * seats, whose lock a run takes: the Mac's name after any account, before any domain.
 */
export function maxSeat(host) {
  return MAX_SEATS.has(seatName(host));
}

/** The Mac's name in `host`, after any account, before any domain. */
function seatName(host) {
  return host.slice(host.lastIndexOf("@") + 1).split(".")[0];
}

/**
 * The ssh line that runs `command` (words) in the job's folder on `host`: under its Max lock on a
 * Max seat, taken with no wait on the plain Mac (NO_WAIT_SEATS), under the job's own lock
 * (HOST_ONE) anywhere else.
 */
export function hostLine(host, env, command) {
  const lock = maxSeat(host) ? `"$HOME"/${HOST_LOCK} ` : `${shellLine(HOST_ONE)} `;
  const words = NO_WAIT_SEATS.has(seatName(host)) ? [...env, ...HOST_NO_WAIT] : env;
  return `cd ${shellQuote(HOST_ROOT)} && exec env ${shellLine(words)} ${lock}${shellLine(command)}`;
}

/**
 * The line that tells a build host from one that cannot build: Xcode's actool, which the app's
 * Icon Composer icon needs (electron-builder's `icon: assets/icon.icon`), so a Mac with only the
 * command line tools is passed over like one that does not answer, never a counted failure at
 * `build` (ALM-8052); the build account logged in at the Mac's screen, on it or switched to the
 * background, since at the login window the smoke's app opens no window (ALM-8747); on a Max seat
 * its Max lock in place too.
 */
export function hostProbe(host) {
  const xcode = shellLine(["xcrun", "--find", "actool"]);
  const lock = maxSeat(host) ? ` && ${shellLine(["test", "-x", HOST_LOCK])}` : "";
  return `${xcode} >/dev/null 2>&1 && launchctl print "gui/$(id -u)" >/dev/null 2>&1${lock}`;
}

/** Whether `host` answers over ssh and can build there (hostProbe). */
function hostAnswers(host, runDir) {
  const probe = ssh(host, hostProbe(host), {
    step: "build-host",
    runDir,
    quiet: true,
    timeoutMs: 60_000,
  });
  return probe;
}

/**
 * A transfer to or from the host, or its smoke's failure. When it fails and the host no longer
 * answers or can build (hostProbe), the host went away, which is not the candidate's failure
 * (HostAway); otherwise the failure stands.
 */
function withHost(host, runDir, body) {
  try {
    return body();
  } catch (error) {
    if (error instanceof StepFailure && hostAnswers(host, runDir).status !== 0) {
      throw new HostAway(`${host} went away during ${error.step}: ${error.message}`);
    }
    throw error;
  }
}

/** The first build host that answers and can build (hostProbe); HostAway when none does. */
function pickBuildHost(runDir) {
  for (const host of BUILD_HOSTS) {
    const probe = hostAnswers(host, runDir);
    if (probe.status === 0) return host;
    const lock = maxSeat(host) ? " or no Max lock" : "";
    const why = `does not answer or has no Xcode actool or no login at its screen${lock}`;
    log(`  build host ${host} ${why} (exit ${probe.status})`);
  }
  throw new HostAway(`no build host answered (${BUILD_HOSTS.join(", ")})`);
}

/** The run folder's copy on the host, home-relative. */
function hostRun(runName) {
  return `${HOST_ROOT}/runs/${runName}`;
}

function rsync(from, to, { runDir }) {
  const remoteShell = "ssh -o BatchMode=yes -o ConnectTimeout=20";
  run("rsync", ["-a", "-e", remoteShell, from, to], {
    step: "build-host",
    runDir,
    timeoutMs: 30 * 60_000,
  });
}

/**
 * The host's clone gets the checked-out commit and upstream's tag, its tools this job's own
 * files, and its run folder what the build host's half reads (`job`).
 */
function prepareHost({ host, tag, runDir, job }) {
  const step = "build-host";
  const runName = path.basename(runDir);
  const clone = `${HOST_ROOT}/build`;
  const made = ssh(
    host,
    `mkdir -p ${shellLine([`${HOST_ROOT}/tools/fork`, hostRun(runName)])} && { test -d ${shellQuote(`${clone}/.git`)} || git init -q ${shellQuote(clone)}; }`,
    { step, runDir, quiet: true, timeoutMs: 120_000 },
  );
  if (HOST_AWAY.has(made.status)) throw new HostAway(`${host} went away (exit ${made.status})`);
  if (made.status !== 0)
    throw new StepFailure(step, `could not set up ${host} (exit ${made.status})`);
  writeFileSync(path.join(runDir, "host-job.json"), `${JSON.stringify(job, null, 2)}\n`);
  withHost(host, runDir, () => {
    git(
      [
        "push",
        "-q",
        "--force",
        "--no-verify",
        `${host}:${clone}`,
        `HEAD:${HOST_REF}`,
        `+refs/tags/${tag}:refs/tags/${tag}`,
      ],
      { runDir, timeoutMs: 60 * 60_000 },
    );
    rsync(path.join(TOOLS, "release.mjs"), `${host}:${HOST_ROOT}/tools/fork/release.mjs`, {
      runDir,
    });
    rsync(SIGN_HOOK, `${host}:${HOST_ROOT}/tools/fork/sign-mac.cjs`, { runDir });
    rsync(path.join(runDir, "host-job.json"), `${host}:${hostRun(runName)}/host-job.json`, {
      runDir,
    });
  });
}

/**
 * One half of the build on the host, under its Max lock on a Max seat or the job's own lock
 * elsewhere (hostLine), then its run
 * folder fetched back here, logs included, whatever happened. The host's own result says which
 * step failed; a smoke that failed on a host whose screen login has ended since is the host gone
 * away (withHost, ALM-8747).
 */
function runHostPhase({ host, phase, runDir, timeoutMs }) {
  const runName = path.basename(runDir);
  const started = Date.now();
  const env = [`PATH=${HOST_PATH}`, "LANG=en_US.UTF-8", "NS_LANE=guest:paseo-fork-release"];
  const command = ["node", "tools/fork/release.mjs", "--build-host", phase, runName];
  const line = hostLine(host, env, command);
  const step = `host-${phase}`;
  const result = ssh(host, line, { step, runDir, quiet: true, stream: true, timeoutMs });
  if (HOST_AWAY.has(result.status)) {
    // Its logs come back when the host still answers; nothing else is read from it.
    run(
      "rsync",
      [
        "-a",
        "-e",
        "ssh -o BatchMode=yes -o ConnectTimeout=20",
        `${host}:${hostRun(runName)}/`,
        `${runDir}/`,
      ],
      {
        step: "build-host",
        runDir,
        quiet: true,
        timeoutMs: 30 * 60_000,
      },
    );
    throw new HostAway(
      `${host} went away or stayed busy in the ${phase} half (exit ${result.status})`,
    );
  }
  withHost(host, runDir, () => rsync(`${host}:${hostRun(runName)}/`, `${runDir}/`, { runDir }));
  const resultFile = path.join(runDir, `host-result-${phase}.json`);
  const outcome = existsSync(resultFile) ? JSON.parse(readFileSync(resultFile, "utf8")) : null;
  if (outcome?.ok) {
    log(`  ${phase} on ${host} ok (${Math.round((Date.now() - started) / 1000)} s)`);
    return outcome;
  }
  if (outcome?.stale) throw new StaleTree(`${outcome.message} (on ${host})`);
  if (outcome) {
    const logFile = outcome.log ? path.join(runDir, outcome.log) : null;
    const failure = new StepFailure(outcome.step, `${outcome.message} (on ${host})`, logFile);
    if (outcome.step !== "smoke") throw failure;
    withHost(host, runDir, () => {
      throw failure;
    });
  }
  throw new StepFailure(
    step,
    `the ${phase} half on ${host} ended with exit ${result.status} and no result`,
    path.join(runDir, `${step}.log`),
  );
}

/** lane-test-seat's words for a run of the checks (seatGate) on a px box, in its copy of the build clone. */
export function seatArgs(runName, job) {
  return [
    "--linux",
    "--tree",
    "--cap",
    String(SEAT_CAP_MIN),
    "--wait",
    String(SEAT_WAIT_MIN),
    "--",
    "sh",
    "-c",
    SEAT_SCRIPT,
    "sh",
    runName,
    JSON.stringify(job),
  ];
}

/** How long the job lets lane-test-seat run: the whole wait in line, the ship (30 min) and the cap. */
export function seatLimitMs() {
  return (SEAT_WAIT_MIN + 30 + SEAT_CAP_MIN) * 60_000;
}

/**
 * What a run of the checks on a seat left in its log: whether it started on a box (SEAT_START) and
 * its result (SEAT_RESULT), whose line, the step logs inside, leaves the log.
 */
export function readSeatLog(logFile) {
  const lines = existsSync(logFile) ? readFileSync(logFile, "utf8").split("\n") : [];
  const started = lines.includes(SEAT_START);
  const at = lines.findLastIndex((line) => line.startsWith(SEAT_RESULT));
  if (at < 0) return { started, payload: null };
  const payload = JSON.parse(lines[at].slice(SEAT_RESULT.length));
  writeFileSync(logFile, lines.filter((_, index) => index !== at).join("\n"));
  return { started, payload };
}

/** lane-test-seat's pick line in its notes (`linux: <box>, load ...` or `linux: none — ...`), else null. */
export function seatPick(notesFile) {
  if (!existsSync(notesFile)) return null;
  return (
    readFileSync(notesFile, "utf8")
      .split("\n")
      .find((line) => line.startsWith("linux: ")) ?? null
  );
}

// lane-test-seat's notes on a copy it could not hold on the picked box, or a box that went quiet
// before the ship: the box's, never the tree's.
const SEAT_HOLD_LOST =
  /^tree: (no copy of this worktree held on|no hold on a copy on|\S+ did not answer for)/;

/**
 * What lane-test-seat's `tree: ` notes say of the copy on `box`: `shipped` when it reached the box
 * (`tree: <top> -> <box>:~/<copy>, ...`), `lost` when the box held no copy or went quiet before it,
 * `failed` when the ship failed otherwise, on the tree's own files as a rule (its last note).
 */
export function seatShip(notesFile, box) {
  const lines = existsSync(notesFile) ? readFileSync(notesFile, "utf8").split("\n") : [];
  const notes = lines.filter((line) => line.startsWith("tree: "));
  if (notes.some((line) => line.includes(` -> ${box}:`))) return "shipped";
  if (notes.length === 0 || notes.some((line) => SEAT_HOLD_LOST.test(line))) return "lost";
  return "failed";
}

/**
 * Why a run of the checks on a seat left no result (checkOnSeat), thrown: a missing or broken
 * lane-test-seat, a box that took the run and broke, or one cut at its cap fails at `seat`; no box
 * (`linux: none` or no pick), a copy the picked box could not hold (seatShip's `lost`) or a dropped
 * link (255) is HostAway.
 */
function seatMiss({ ran, seat, took, logFile, notesFile }) {
  // Its timeout and a seat that ends before reading the script (EPIPE) are read from its notes.
  const launch = ran.error?.code;
  if (launch && launch !== "ETIMEDOUT" && launch !== "EPIPE") {
    throw new StepFailure("seat", `lane-test-seat at ${seat} could not run: ${ran.error.message}`);
  }
  // A seat that ends before reading the script leaves EPIPE beside its own exit.
  const exit =
    ran.status === null ? (ran.error?.message ?? `signal ${ran.signal}`) : `exit ${ran.status}`;
  const pick = seatPick(notesFile);
  if (!pick || pick.startsWith("linux: none")) {
    throw new HostAway(
      `no px box ran the checks (lane-test-seat ${exit}: ${pick ?? tail(notesFile, 1)})`,
    );
  }
  const box = pick.slice("linux: ".length).split(",")[0];
  if (ran.status === 255) throw new HostAway(`the link to ${box} dropped (exit 255)`);
  if (!took && seatShip(notesFile, box) === "lost") {
    throw new HostAway(
      `${box} was picked for the checks but never got the copy (lane-test-seat ${exit})`,
    );
  }
  if (!took) {
    const why = `${box} took the checks but never started them (lane-test-seat ${exit})`;
    throw new StepFailure("seat", why, notesFile);
  }
  throw new StepFailure("seat", `the checks on ${box} ended with ${exit} and no result`, logFile);
}

/**
 * The candidate's checks (gateSteps) on a px box, through lane-test-seat in its warm copy of the
 * build clone at the candidate, before a build host is taken, so a red candidate never holds a
 * Mac's Max lock (ALM-7728). A port the rebase wrote (`formatOnto`) is formatted there first and
 * checked as formatted; the formatter's rewrite of the port's files comes back as a patch, which
 * formatPort folds into the port here, so the head the build host builds is the one checked. The
 * step logs come back into the run folder, and a red check fails the run at its step. A run no box
 * took (lane-test-seat's pick line, `linux: none`, or none at all: every px box full or away), one
 * the picked box held no copy for (seatShip's `lost`) and one whose link dropped (ssh's 255, before
 * or during the checks) are HostAway: nothing counted, the next hour tries again. No lane-test-seat
 * at its path fails at `seat`. A ship that failed otherwise, a box that had
 * the copy but never started the checks (its install failed) or one that left no result (cut at its
 * cap) fails at `seat`, so a fault there is counted and told. A port whose lint or typecheck is red
 * in its own files goes to the conflict agent (`fix`, fixPort, with `keep` as rebaseOnto's), each
 * check once a run, and is checked again from the start, the red run's seat logs kept as
 * `<step>-red-*`; a second red at that step fails the run. Returns the release's features, read
 * again after a fold.
 */
export function checkOnSeat({ keep = true, fix = fixPort, ...check }) {
  const { runDir, formatOnto } = check;
  const fixed = new Set();
  for (;;) {
    try {
      return seatChecks(check);
    } catch (error) {
      const again = !fixed.has(error.step) && fix(error, { runDir, tag: formatOnto, keep });
      if (!again) throw error;
      fixed.add(error.step);
      for (const name of ["seat.log", "seat-notes.log"]) {
        renameSync(path.join(runDir, name), path.join(runDir, `${error.step}-red-${name}`));
      }
    }
  }
}

/** One run of the candidate's checks on a px box, or its kept pass (checkOnSeat). */
function seatChecks({ runDir, checks, formatOnto, major, features, seat = SEAT }) {
  const at = { runDir };
  const port = formatOnto
    ? git(
        [
          "-c",
          "core.quotePath=false",
          "diff",
          "--name-only",
          "-z",
          "--no-renames",
          formatOnto,
          "HEAD",
        ],
        at,
      )
        .split("\0")
        .filter(Boolean)
    : [];
  // --tree ships untracked files too; the checks read the candidate's tree alone.
  git(["clean", "-q", "-f", "-d"], at);
  const job = {
    tree: git(["rev-parse", "HEAD^{tree}"], at),
    nodeMajor: major,
    checks,
    formatOnto,
    port,
  };
  // The script the seat runs is this file, which a hand run may have edited past the tree.
  const script = readFileSync(fileURLToPath(import.meta.url));
  const scriptSum = createHash("sha256").update(script).digest("hex");
  const key = { tree: job.tree, script: scriptSum, nodeMajor: major, checks, formatOnto };
  const passed = readChecked();
  if (passed && JSON.stringify(passed.key) === JSON.stringify(key)) {
    const logs = passed.run ? `, logs in runs/${passed.run}` : "";
    log(
      `  checks passed on ${passed.host} at ${passed.at}${logs} for this candidate; not run again`,
    );
    return foldPort({ runDir, formatOnto, patch: passed.patch, features });
  }
  log("  checking on a px box");
  const started = Date.now();
  // The run's output and lane-test-seat's own notes each to a file, so no note splits the result.
  const logFile = path.join(runDir, "seat.log");
  const notesFile = path.join(runDir, "seat-notes.log");
  const args = seatArgs(path.basename(runDir), job);
  writeFileSync(logFile, `$ ${seat} ${args.slice(0, args.indexOf("--") + 1).join(" ")} ...\n`);
  const [out, notes] = [openSync(logFile, "a"), openSync(notesFile, "w")];
  let ran;
  try {
    ran = spawnSync(seat, args, {
      cwd: BUILD,
      input: script,
      stdio: ["pipe", out, notes],
      timeout: seatLimitMs(),
    });
  } finally {
    closeSync(out);
    closeSync(notes);
  }
  const { started: took, payload } = readSeatLog(logFile);
  if (!payload) seatMiss({ ran, seat, took, logFile, notesFile });
  for (const [name, data] of Object.entries(payload.files)) {
    appendFileSync(path.join(runDir, path.basename(name)), gunzipSync(Buffer.from(data, "base64")));
  }
  const outcome = payload.result;
  if (!outcome.ok) {
    const failed = outcome.log ? path.join(runDir, path.basename(outcome.log)) : null;
    throw new StepFailure(outcome.step, `${outcome.message} (on ${payload.host})`, failed);
  }
  log(`  checks on ${payload.host} ok (${Math.round((Date.now() - started) / 1000)} s)`);
  const runName = path.basename(runDir);
  const record = { key, host: payload.host, at: now(), run: runName, patch: outcome.patch ?? "" };
  writeAtomically(CHECKED_RECORD, `${JSON.stringify(record, null, 2)}\n`);
  return foldPort({ runDir, formatOnto, patch: outcome.patch, features });
}

/**
 * The candidate whose checks last passed (checkOnSeat's record), or null: its key is the tree the
 * seat checked, the sha256 of the job script it ran, upstream's Node major, the checks (specs and
 * tag) and the tag a port was formatted onto, so any change to the candidate, the job script or
 * upstream's tag checks it anew; `run` names the run folder that holds its step logs. A run whose
 * build host was busy after the checks thus needs only the host the next hour (ALM-7728).
 */
export function readChecked() {
  try {
    return JSON.parse(readFileSync(CHECKED_RECORD, "utf8"));
  } catch {
    return null;
  }
}

/** The formatter's `patch` from the seat folded into the port here (formatPort); the features. */
function foldPort({ runDir, formatOnto, patch, features }) {
  if (!formatOnto) return features;
  const apply = ({ cwd }) => {
    if (!patch) return;
    run("git", ["apply", "--binary", "-"], { step: "format-port", runDir, cwd, input: patch });
  };
  formatPort(formatOnto, { runDir, format: apply });
  return featureSubjects(commitSubjects(`${formatOnto}..HEAD`, runDir));
}

/**
 * On a px seat, in lane-test-seat's copy of the build clone (checkOnSeat): the copy must hold the
 * candidate's tree; the last run's ignored files go but the installed modules, as checkoutCandidate
 * clears a build host's; a port the rebase wrote is formatted (formatOnSeat); the checks run (gate)
 * on upstream's Node major (seatNode). The result and the run's step logs are printed last, on one
 * line, for the signing Mac to take back.
 */
function seatGate(runName, jobText) {
  const runDir = path.join(RUNS, runName);
  mkdirSync(runDir, { recursive: true });
  let result = { ok: true };
  try {
    const job = JSON.parse(jobText);
    const tree = run("git", ["rev-parse", "HEAD^{tree}"], { quiet: true });
    if (tree.status !== 0 || tree.stdout !== job.tree) {
      const holds = tree.status === 0 ? `tree ${tree.stdout}` : "no git tree";
      throw new StepFailure(
        "seat",
        `the seat's copy holds ${holds}, not the candidate's ${job.tree}`,
      );
    }
    // The copy's files are its HEAD's, or the checks would read another tree than the one built.
    const changed = run("git", ["diff", "--name-only", "HEAD", "--"], { quiet: true });
    if (changed.status !== 0 || changed.stdout !== "") {
      const which = changed.status === 0 ? changed.stdout.split("\n").join(", ") : changed.output;
      throw new StepFailure("seat", `the seat's copy differs from its HEAD in ${which}`);
    }
    git(["clean", "-q", "-f", "-d", "-x", "-e", "node_modules"], { runDir });
    const node = seatNode(job.nodeMajor, { runDir });
    // The seat installed the modules on its own Node; another major installs them again, once.
    if (node && !installedOn(job.nodeMajor)) {
      runSteps([PREPARE_STEPS[0]], { runDir, env: node });
      markInstalled(job.nodeMajor);
    }
    const env = node ?? {};
    if (job.formatOnto) result.patch = formatOnSeat(job.port, { runDir, env });
    if (job.checks) gate({ runDir, env, ...job.checks });
  } catch (error) {
    const failure =
      error instanceof StepFailure ? error : new StepFailure("seat", error.stack ?? String(error));
    result = {
      ok: false,
      step: failure.step,
      message: failure.message,
      log: failure.logFile ? path.relative(runDir, failure.logFile) : null,
    };
    log(`${runName}: the checks failed at ${failure.step}: ${failure.message}`);
  }
  const files = Object.fromEntries(
    readdirSync(runDir, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map(({ name }) => [
        name,
        gzipSync(readFileSync(path.join(runDir, name))).toString("base64"),
      ]),
  );
  process.stdout.write(
    `\n${SEAT_RESULT}${JSON.stringify({ host: os.hostname(), result, files })}\n`,
  );
  return 0;
}

/**
 * On a seat: upstream's formatter over the copy, its rewrite of a file outside the port (`port`, the
 * files the branch changes on upstream's tag) put back, as formatPort puts it back, so the checks
 * read the tree the fold makes. Returns the rewrite of the port's files as a patch, empty for none.
 */
export function formatOnSeat(port, { runDir, cwd = BUILD, env = {}, format = runFormatter }) {
  const raw = (args) => {
    const got = spawnSync("git", ["-c", "core.quotePath=false", ...args], {
      cwd,
      encoding: "utf8",
      env: { ...process.env, GIT_LITERAL_PATHSPECS: "1" },
      maxBuffer: 256 * 1024 * 1024,
    });
    if (got.status !== 0) {
      throw new StepFailure(
        "format-port",
        `git ${args.join(" ")}: exit ${got.status}: ${got.stderr}`,
      );
    }
    return got.stdout;
  };
  format({ runDir, cwd, env });
  const rewritten = raw(["diff", "--name-only", "-z", "--no-renames"]).split("\0").filter(Boolean);
  const ours = new Set(port);
  const upstreams = rewritten.filter((file) => !ours.has(file));
  if (upstreams.length > 0) raw(["checkout", "-q", "--", ...upstreams]);
  const mine = rewritten.filter((file) => ours.has(file));
  return mine.length > 0 ? raw(["diff", "--binary", "--no-renames", "--", ...mine]) : "";
}

/**
 * On a seat: the env that puts upstream's Node `major` first, as nodeEnv does on a build host;
 * null when the seat's own Node, which installed the copy's modules, is that major (lane-test-seat
 * runs a tree whose Playwright predates 1.60 on Node 22, LANE-1276). Another major is fetched once
 * into SEAT_NODES (fetchNode), and the caller installs the modules again on it; for such a tree it
 * fails at `node` instead, as that Playwright's browser install hangs on Node 24.16+.
 */
export function seatNode(
  major,
  {
    runDir,
    home = os.homedir(),
    running = process.versions.node,
    fetch = fetchNode,
    cwd = BUILD,
  } = {},
) {
  if (Number(running.split(".")[0]) === Number(major)) return null;
  const old = oldPlaywright(cwd);
  if (old) {
    const why = `this tree's Playwright ${old} hangs installing browsers on Node 24.16+, so the seat runs it on Node ${running}, not upstream's Node ${major}`;
    throw new StepFailure("node", why);
  }
  const dir = path.join(home, SEAT_NODES, `node-${major}`);
  if (!existsSync(path.join(dir, "bin", "node"))) fetch(major, dir, runDir);
  return { PATH: `${path.join(dir, "bin")}:${process.env.PATH}` };
}

/** The playwright-core version the lockfile at `cwd` pins before 1.60, else null (seat.py's old_playwright). */
function oldPlaywright(cwd) {
  let lock;
  try {
    lock = JSON.parse(readFileSync(path.join(cwd, "package-lock.json"), "utf8"));
  } catch {
    return null;
  }
  const version = lock.packages?.["node_modules/playwright-core"]?.version;
  const hit = typeof version === "string" ? /^(\d+)\.(\d+)\./.exec(version) : null;
  return hit && (Number(hit[1]) < 1 || (Number(hit[1]) === 1 && Number(hit[2]) < 60))
    ? version
    : null;
}

// The modules a seat installed on upstream's Node major (seatGate): that major and the lockfile they
// came from. lane-test-seat's own stamp gets the lockfile too, so its next run installs nothing.
const INSTALLED_ON = "node_modules/.fork-seat-node";
const SEAT_LOCK_STAMP = "node_modules/.lane-tree-lock";

function installedOn(major, cwd = BUILD) {
  try {
    const lock = readFileSync(path.join(cwd, "package-lock.json"), "utf8");
    const stamp = readFileSync(path.join(cwd, INSTALLED_ON), "utf8");
    return stamp === `${major}\n${createHash("sha256").update(lock).digest("hex")}\n`;
  } catch {
    return false;
  }
}

function markInstalled(major, cwd = BUILD) {
  const lock = readFileSync(path.join(cwd, "package-lock.json"));
  const sum = createHash("sha256").update(lock).digest("hex");
  writeFileSync(path.join(cwd, INSTALLED_ON), `${major}\n${sum}\n`);
  writeFileSync(path.join(cwd, SEAT_LOCK_STAMP), lock);
}

/** Node `major`'s latest release from nodejs.org into `dir`, checked against its SHASUMS256.txt. */
function fetchNode(major, dir, runDir) {
  const system = { linux: "linux", darwin: "darwin" }[process.platform];
  const arch = { x64: "x64", arm64: "arm64" }[process.arch];
  if (!system || !arch) {
    throw new StepFailure(
      "node",
      `no Node ${major} to fetch for ${process.platform}-${process.arch}`,
    );
  }
  const base = `https://nodejs.org/dist/latest-v${major}.x`;
  const at = { step: "node", runDir, timeoutMs: 10 * 60_000 };
  const sums = run("curl", ["-fsSL", "--max-time", "60", `${base}/SHASUMS256.txt`], at).stdout;
  const entry = sums
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .find(([, name]) => name?.endsWith(`-${system}-${arch}.tar.xz`));
  if (!entry) throw new StepFailure("node", `${base} lists no ${system}-${arch} archive`);
  const [sum, name] = entry;
  const scratch = `${dir}.${process.pid}`;
  rmSync(scratch, { recursive: true, force: true });
  mkdirSync(scratch, { recursive: true });
  try {
    const archive = path.join(scratch, name);
    run("curl", ["-fsSL", "--max-time", "300", "-o", archive, `${base}/${name}`], at);
    const got = createHash("sha256").update(readFileSync(archive)).digest("hex");
    if (got !== sum) throw new StepFailure("node", `${name} reads sha256 ${got}, not ${sum}`);
    run("tar", ["-xJf", archive, "-C", scratch], at);
    rmSync(dir, { recursive: true, force: true });
    renameSync(path.join(scratch, name.replace(/\.tar\.xz$/, "")), dir);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

// The heavy files of a run folder: the app's archives, the release, signing and checking.
const RUN_ARTIFACTS = [APP_ARCHIVE, SIGNED_ARCHIVE, "release", "sign", "check"];

/** The heavy files of a run (the app's archives, the release) go once it has settled. */
function dropArtifacts({ host, runDir }) {
  for (const name of RUN_ARTIFACTS)
    rmSync(path.join(runDir, name), { recursive: true, force: true });
  if (host) {
    const paths = RUN_ARTIFACTS.map((name) => `${hostRun(path.basename(runDir))}/${name}`);
    ssh(host, shellLine(["rm", "-rf", ...paths]), { quiet: true, timeoutMs: 120_000 });
  }
}

/** The signing Mac's @electron/osx-sign, at the version the build used. */
function ensureSigner(version, runDir) {
  const manifest = path.join(SIGNER, "package.json");
  const text = `${JSON.stringify({ private: true, dependencies: { "@electron/osx-sign": version } }, null, 2)}\n`;
  const installed = path.join(SIGNER, "node_modules/@electron/osx-sign/package.json");
  if (existsSync(installed) && existsSync(manifest) && readFileSync(manifest, "utf8") === text)
    return;
  mkdirSync(SIGNER, { recursive: true });
  writeFileSync(manifest, text);
  run("npm", ["install", "--no-audit", "--no-fund", "--omit=dev"], {
    step: "signer",
    runDir,
    cwd: SIGNER,
    timeoutMs: 10 * 60_000,
  });
}

function notarize({ app, runDir }) {
  const step = "notarize";
  const archive = path.join(runDir, "notarize.zip");
  run("ditto", ["-c", "-k", "--keepParent", app, archive], { step, runDir });
  const submitted = run(
    "xcrun",
    [
      "notarytool",
      "submit",
      archive,
      "--keychain-profile",
      NOTARY_PROFILE,
      "--wait",
      "--timeout",
      "1h",
    ],
    // quiet, so Apple's answer is read whatever notarytool exits with
    { step, runDir, timeoutMs: 70 * 60_000, quiet: true },
  );
  rmSync(archive, { force: true });
  if (submitted.status !== 0 || !/status: Accepted/.test(submitted.output)) {
    throw new StepFailure(
      step,
      `Apple did not accept the app (exit ${submitted.status}):\n${submitted.output}`,
      path.join(runDir, `${step}.log`),
      notaryOutside(submitted.output),
    );
  }
  run("xcrun", ["stapler", "staple", app], { step, runDir });
}

/**
 * On the signing Mac: the app the host built, signed from its plan with the osx-sign the build
 * used, notarized, stapled and checked, then archived for the host's packaging half.
 */
function signHere({ version, owner, runDir }) {
  const step = "sign";
  const started = Date.now();
  const signDir = path.join(runDir, "sign");
  rmSync(signDir, { recursive: true, force: true });
  mkdirSync(signDir);
  run("ditto", ["-x", "-k", path.join(runDir, APP_ARCHIVE), signDir], { step, runDir });
  const app = path.join(signDir, "Paseo.app");
  const planFile = path.join(runDir, SIGN_PLAN);
  ensureSigner(JSON.parse(readFileSync(planFile, "utf8")).osxSignVersion, runDir);
  run("node", [SIGN_HOOK, "sign", app, planFile], {
    step,
    runDir,
    env: { PASEO_FORK_SIGNER: SIGNER },
    timeoutMs: 30 * 60_000,
  });
  notarize({ app, runDir });
  verifyApp({ app, version, owner, runDir });
  run("ditto", ["-c", "-k", "--keepParent", app, path.join(runDir, SIGNED_ARCHIVE)], {
    step,
    runDir,
  });
  log(`  signed, notarized and stapled here (${Math.round((Date.now() - started) / 1000)} s)`);
}

/**
 * The release program's `sign` with the zip `sent` on its stdin and its stdout in `back`, its
 * progress in `logFile`. Its busy exit (PROGRAM_BUSY) is HostAway, tried next hour. A failure is
 * read from the program's own last words as the keychain path's steps read theirs: Apple's
 * Invalid or Rejected verdict is notarize's and the candidate's; Apple taking nothing with no
 * verdict is notarize's and outside, unless `refusal` (notaryRefusal) finds the profile refused
 * now, a hold for Tim's step (NotaryRefused), since the program drops notarytool's own error; a
 * ticket that did not staple is notarize's and outside, as the keychain path's stapler is;
 * Gatekeeper or codesign refusing the signed app is verify's; the program's pinned osx-sign not
 * the build's, said by the plan's own line anywhere in the log, is signer's, whose fix is the
 * program's pin in the factory's repo; any other failure the sign step's (ALM-4279).
 */
export function signedBy({
  program,
  sent,
  back,
  logFile,
  spawn = spawnSync,
  refusal = notaryRefusal,
}) {
  appendFileSync(logFile, `$ ${program.join(" ")} sign < ${sent} > ${back}\n`);
  const fds = [openSync(sent, "r"), openSync(back, "w"), openSync(logFile, "a")];
  let result;
  try {
    result = spawn(program[0], [...program.slice(1), "sign"], {
      stdio: fds,
      timeout: 90 * 60_000,
    });
  } finally {
    for (const fd of fds) closeSync(fd);
  }
  appendFileSync(logFile, `exit=${result.status}\n`);
  if (result.status === PROGRAM_BUSY) {
    throw new HostAway("the release program's keychain is held by another of its steps");
  }
  if (result.status === 0) return;
  const said = readFileSync(logFile, "utf8");
  const last = said.match(/^substrate-release: .*$/gm)?.at(-1) ?? "";
  const why = `the release program did not sign the app (${result.error?.message ?? `exit ${result.status}`})${last ? `: ${last}` : ""}`;
  if (/Apple did not accept/.test(last)) {
    if (/"status" *: *"(Invalid|Rejected)"/.test(last)) {
      throw new StepFailure("notarize", why, logFile, false);
    }
    const refused = refusal(spawnSync, program);
    if (refused) throw new NotaryRefused(refused);
    throw new StepFailure("notarize", why, logFile, true);
  }
  if (/did not staple/.test(last)) throw new StepFailure("notarize", why, logFile, true);
  if (/Gatekeeper does not accept|does not verify after its signing/.test(last)) {
    throw new StepFailure("verify", why, logFile, false);
  }
  // the plan's refusal comes before the program's closing `the signing of … failed`
  const pinned = said.match(/^substrate-release: the plan asks for osx-sign .* is pinned here$/m);
  if (pinned) throw new StepFailure("signer", `${why} (${pinned[0]})`, logFile, false);
  throw new StepFailure("sign", why, logFile, false);
}

/**
 * On mini1: the app the host built, with its plan at the top of one zip, signed, notarized and
 * stapled by the release account's program (RELEASE_PROGRAM), whose answer is the app zipped
 * back, nothing on a refusal (signedBy); then checked here as signHere checks its own and archived
 * for the host's packaging half.
 */
function signThere({ version, owner, runDir, program = RELEASE_PROGRAM }) {
  const step = "sign";
  const started = Date.now();
  const sendDir = path.join(runDir, "sign-send");
  const signDir = path.join(runDir, "sign");
  for (const dir of [sendDir, signDir]) {
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir);
  }
  run("ditto", ["-x", "-k", path.join(runDir, APP_ARCHIVE), sendDir], { step, runDir });
  copyFileSync(path.join(runDir, SIGN_PLAN), path.join(sendDir, SIGN_PLAN));
  const sent = path.join(runDir, "sign-send.zip");
  const back = path.join(runDir, "sign-back.zip");
  run("ditto", ["-c", "-k", sendDir, sent], { step, runDir });
  try {
    signedBy({ program, sent, back, logFile: path.join(runDir, `${step}.log`) });
  } finally {
    rmSync(sendDir, { recursive: true, force: true });
    rmSync(sent, { force: true });
  }
  run("ditto", ["-x", "-k", back, signDir], { step, runDir });
  rmSync(back, { force: true });
  const app = path.join(signDir, "Paseo.app");
  verifyApp({ app, version, owner, runDir });
  run("ditto", ["-c", "-k", "--keepParent", app, path.join(runDir, SIGNED_ARCHIVE)], {
    step,
    runDir,
  });
  log(
    `  signed, notarized and stapled by the release program (${Math.round((Date.now() - started) / 1000)} s)`,
  );
}

/**
 * On the signing Mac: the release files the host packed are all there, and the app in the zip,
 * the one electron-updater installs, is the app signed here.
 */
function checkRelease({ version, owner, runDir }) {
  const releaseDir = path.join(runDir, "release");
  const present = existsSync(releaseDir) ? readdirSync(releaseDir) : [];
  const manifestPath = path.join(releaseDir, "latest-mac.yml");
  const manifest = existsSync(manifestPath) ? readFileSync(manifestPath, "utf8") : "";
  const problem = releaseFilesProblem(version, present, manifest);
  if (problem) throw new StepFailure("verify", problem);
  const checkDir = path.join(runDir, "check");
  rmSync(checkDir, { recursive: true, force: true });
  mkdirSync(checkDir);
  const zip = path.join(releaseDir, `Paseo-${version}-arm64.zip`);
  run("ditto", ["-x", "-k", zip, checkDir], { step: "verify", runDir });
  verifyApp({ app: path.join(checkDir, "Paseo.app"), version, owner, runDir });
  return releaseFileNames(version).map((name) => path.join(releaseDir, name));
}

/**
 * On the build host: the candidate checked out with the last build's git-ignored files cleared
 * (`.expo`'s typed routes, `dist`, `node_modules`), so the gate starts from a fresh checkout as
 * upstream's CI does and no earlier version's generated files reach its checks (ALM-4548).
 */
export function checkoutCandidate({ runDir, cwd = BUILD } = {}) {
  git(["checkout", "-q", "-f", "--detach", HOST_REF], { runDir, cwd });
  git(["clean", "-q", "-f", "-d", "-x"], { runDir, cwd });
}

/**
 * The build host's half of a run, `app` (the unsigned app, after the checks a lane's job names; the
 * job's own run them on a px box first, checkOnSeat) or `package`.
 */
function hostPhase(phase, runName) {
  const runDir = path.join(RUNS, runName);
  const resultFile = path.join(runDir, `host-result-${phase}.json`);
  rmSync(resultFile, { force: true });
  let result = { phase, ok: true };
  try {
    const job = JSON.parse(readFileSync(path.join(runDir, "host-job.json"), "utf8"));
    const env = nodeEnv(job.nodeMajor, runDir);
    if (phase === "app") {
      log(`${runName}: checking and building ${job.version}`);
      // A rebase left in the clone would put its commit back at a later abort.
      if (rebaseInProgress()) run("git", ["rebase", "--abort"], { runDir, quiet: true });
      checkoutCandidate({ runDir });
      runSteps(PREPARE_STEPS, { runDir, env });
      if (job.checks) gate({ runDir, env, ...job.checks });
      buildApp({ version: job.version, owner: job.owner, runDir, env });
    } else if (phase === "package") {
      log(`${runName}: packing the signed ${job.version}`);
      // A kept app's package half (resumeKept) packs in the tree that built it, or not at all.
      const built = job.head ? git(["rev-parse", "HEAD"], { runDir }) : null;
      if (built !== (job.head ?? null)) {
        throw new StaleTree(
          `the build clone is at ${built}, not the ${job.head} the kept app was built from`,
        );
      }
      packageApp({ version: job.version, owner: job.owner, runDir, env });
    } else {
      throw new StepFailure("build-host", `no build host half called ${phase}`);
    }
  } catch (error) {
    const failure =
      error instanceof StepFailure
        ? error
        : new StepFailure("build-host", error.stack ?? String(error));
    result = {
      phase,
      ok: false,
      step: failure.step,
      message: failure.message,
      log: failure.logFile ? path.relative(runDir, failure.logFile) : null,
    };
    if (failure instanceof StaleTree) result.stale = true;
    log(`${runName}: ${phase} failed at ${failure.step}: ${failure.message}`);
  }
  writeFileSync(resultFile, `${JSON.stringify(result, null, 2)}\n`);
  pruneRuns();
  return result.ok ? 0 : 1;
}

function publish({ version, target, files, notes, runDir }) {
  const step = "publish";
  const notesFile = path.join(runDir, "notes.md");
  writeFileSync(notesFile, notes);
  const repo = ["--repo", FORK_REPO];
  run(
    "gh",
    [
      "release",
      "create",
      version,
      ...repo,
      "--target",
      target,
      "--title",
      `Paseo ${version}`,
      "--notes-file",
      notesFile,
      "--draft",
    ],
    { step, runDir },
  );
  run("gh", ["release", "upload", version, ...files, ...repo, "--clobber"], {
    step,
    runDir,
    timeoutMs: 30 * 60_000,
  });
  run("gh", ["release", "edit", version, ...repo, "--draft=false", "--latest"], { step, runDir });
  // GitHub's latest release settles a few seconds after the edit.
  let latest = "";
  for (let attempt = 0; attempt < 6 && latest !== version; attempt += 1) {
    if (attempt > 0) spawnSync("sleep", ["10"]);
    latest = run("gh", ["api", `repos/${FORK_REPO}/releases/latest`, "--jq", ".tag_name"], {
      step,
      runDir,
      quiet: true,
    }).stdout;
  }
  if (latest !== version)
    throw new StepFailure(step, `the fork's latest release is ${latest}, not ${version}`);
}

function releaseNotes({ upstreamTag, features }) {
  const upstream = `[${upstreamTag}](https://github.com/${UPSTREAM_REPO}/releases/tag/${upstreamTag})`;
  const list = features.map((subject) => `- ${subject}`).join("\n");
  return `Upstream Paseo ${upstream} plus:\n\n${list}\n\nBuilt on a test Mac, signed and notarized by fork/release.mjs. The Mac app updates itself from this repository's releases.\n`;
}

function handoverNotes({ upstreamTag }) {
  const upstream = `[${upstreamTag}](https://github.com/${UPSTREAM_REPO}/releases/tag/${upstreamTag})`;
  return `Upstream Paseo ${upstream}, unchanged, and the fork's last release: upstream now carries the fork's features. Signed by the fork so a fork app takes it, it updates from upstream's releases, so the app moves on to stock Paseo by itself.\n\nBuilt on a test Mac, signed and notarized by fork/release.mjs.\n`;
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", `'\\''`)}'`;
}

/**
 * The door's words for a notice. One with an `ask` comes as an agent's ask, which Alma's night
 * run (agent-asks) takes by fork/README.md and turns into a row a lane builds; one with `needs`
 * goes as that, so Tim's step (holdForNotary) is his and no agent's (ALM-4030); the rest are
 * notes for Tim to read. A standing one is the one note its key names whatever the day,
 * rewritten by each delivery.
 */
export function deliverArgs({
  level,
  title,
  key,
  ask,
  needs = ask ? "agent" : undefined,
  standing,
}) {
  return [
    "deliver",
    "--source",
    "paseo-fork",
    "--level",
    level,
    "--title",
    title,
    "--key",
    key,
    ...(standing ? ["--standing"] : []),
    ...(needs ? ["--needs", needs] : []),
    ...(ask ? ["--ask", ask] : []),
  ];
}

/**
 * Deliver a notice through Alma's door; false when it could not take it. The door keeps one note
 * per key and day, or one per key for a standing notice, and drops bare numbers from the key.
 */
function notify(notice) {
  const args = deliverArgs(notice);
  const result = spawnSync("/usr/bin/python3", [NOTIFY_SCRIPT, ...args], {
    input: notice.body,
    encoding: "utf8",
    timeout: 120_000,
  });
  if (result.status !== 0)
    log(`notice not delivered (exit ${result.status}): ${result.stderr?.trim()}`);
  return result.status === 0;
}

/**
 * A notice goes out now, or waits in state for the next run when the door cannot take it. A
 * standing notice takes the place of one still waiting under its key, so an older run's ask
 * delivered late never rewrites the report a newer run left on the note.
 */
export function queueNotice(state, notice) {
  const waiting = (state.pendingNotices ?? []).filter(
    (queued) => !(notice.standing && queued.standing && queued.key === notice.key),
  );
  state.pendingNotices = [...waiting, notice];
}

/** Every waiting notice the door takes leaves state; true when any went out. */
function deliverNotices(state) {
  // pendingNotice is the one waiting notice a run before the list left.
  const waiting = [
    ...(state.pendingNotice ? [state.pendingNotice] : []),
    ...(state.pendingNotices ?? []),
  ];
  delete state.pendingNotice;
  const left = waiting.filter((notice) => !notify(notice));
  if (left.length > 0) state.pendingNotices = left;
  else delete state.pendingNotices;
  return left.length < waiting.length;
}

function tail(file, lines = 40) {
  if (!file || !existsSync(file)) return "";
  return readFileSync(file, "utf8").trimEnd().split("\n").slice(-lines).join("\n");
}

/**
 * What the conflict agent may run: reads, edits, git's read commands, git add, and git rm,
 * since a file upstream deleted is resolved by removing it and an unlisted command is refused
 * in a headless run (ALM-4556).
 */
export const CONFLICT_AGENT_TOOLS = [
  "Read",
  "Edit",
  "Write",
  "Glob",
  "Grep",
  "Bash(git show:*)",
  "Bash(git log:*)",
  "Bash(git diff:*)",
  "Bash(git status:*)",
  "Bash(git add:*)",
  "Bash(git rm:*)",
].join(",");

export function conflictPrompt({ commit, oldBase, newBase, files }) {
  return `You are resolving a git rebase conflict in a fork of Paseo (${FORK_REPO}).
The fork's release branch is upstream's stable tag plus a few commits of its own. They are being replayed from ${oldBase} onto upstream's new stable tag ${newBase}, and commit ${commit} stopped on conflicts in:
${files.map((file) => `- ${file}`).join("\n")}

Read the commit (git show REBASE_HEAD), what upstream changed in those files (git log -p ${oldBase}..${newBase} -- <file>), and the conflicted files. Resolve every conflict so the commit does what it did before, written against upstream's new code. Keep upstream's changes; adapt the commit, not upstream. Remove every conflict marker and git add each resolved file. A conflicted file upstream deleted is resolved with git rm <file> (never --cached, which leaves it on disk to be staged again), the commit's change to it carried to where upstream's code now lives.

Do not commit, do not run git rebase, do not install packages, build or run tests, and do not edit other files unless the commit needs it. The job runs typecheck, lint and the tests after you.

End your reply with one line: RESOLVED, or CANNOT: <one sentence why>.`;
}

function unmergedFiles(runDir, cwd = BUILD) {
  // -z, so a path git would quote (non-ASCII) comes back as its name on disk (ALM-4545).
  const listed = git(["diff", "--name-only", "-z", "--diff-filter=U"], { runDir, cwd });
  return listed.split("\0").filter(Boolean);
}

/**
 * Stages each conflicted file still in the index (unmerged, or staged and edited again) or on
 * disk; one the agent deleted and staged the removal of is in neither and is left out, since
 * git add refuses a path that matches nothing (ALM-4545).
 */
export function stageResolved(files, { runDir, cwd = BUILD } = {}) {
  const listed = git(["ls-files", "-z", "--", ...files], { runDir, cwd });
  const indexed = new Set(listed.split("\0").filter(Boolean));
  const left = files.filter((file) => indexed.has(file) || existsSync(path.join(cwd, file)));
  if (left.length > 0) git(["add", "--", ...left], { runDir, cwd });
  return left;
}

/** The conflict agent's command line for one stop, its tools CONFLICT_AGENT_TOOLS (ALM-4556). */
export function conflictAgentArgs({ commit, oldBase, newBase, files }) {
  return [
    "-p",
    conflictPrompt({ commit, oldBase, newBase, files }),
    "--model",
    AGENT_MODEL,
    "--permission-mode",
    "acceptEdits",
    "--allowedTools",
    CONFLICT_AGENT_TOOLS,
  ];
}

/** A headless agent run once, in the signing Mac's own agent config and model proxy. */
function headlessAgent(args, { step, runDir, cwd = BUILD }) {
  const configDir = path.join(ROOT, "agent-config");
  mkdirSync(configDir, { recursive: true });
  return run("claude", args, {
    step,
    runDir,
    cwd,
    quiet: true,
    timeoutMs: 40 * 60_000,
    env: {
      CLAUDE_CONFIG_DIR: configDir,
      ANTHROPIC_BASE_URL: PROXY_URL,
      ANTHROPIC_AUTH_TOKEN: "vibeproxy-dummy",
      ANTHROPIC_API_KEY: "",
    },
  });
}

/** The conflict agent run once on one stop (headlessAgent). */
function conflictAgent({ commit, oldBase, newBase, files, runDir }) {
  const args = conflictAgentArgs({ commit, oldBase, newBase, files });
  return headlessAgent(args, { step: "conflict-agent", runDir });
}

/**
 * What the conflict agent may run on a port's red check (fixPort): reads, edits and git's read
 * commands. No git add, as the fold takes its edits from the working tree (formatPort), and no
 * Write, as such a fix adds no file.
 */
export const FIX_AGENT_TOOLS = [
  "Read",
  "Edit",
  "Glob",
  "Grep",
  "Bash(git show:*)",
  "Bash(git log:*)",
  "Bash(git diff:*)",
  "Bash(git status:*)",
].join(",");

/** The conflict agent's ask on a port's red `step`, one of PORT_CHECKS, in that check's words. */
export function fixPrompt({ step, tag, files, report }) {
  const check = PORT_CHECKS.get(step);
  return `You are fixing ${check.errors} in a fork of Paseo (${FORK_REPO}).
The fork's release branch is upstream's stable tag plus a few commits of its own. They were replayed onto upstream's new stable tag ${tag} (git log ${tag}..HEAD), and upstream's ${check.what} (npm run ${step}) then failed on the result, in files those commits change:
${files.map((file) => `- ${file}`).join("\n")}

Its report, ${check.reads}:

${report}

Fix every error it names, so the code does what it did before, ${check.how}. Read how the commits changed the code (git log -p ${tag}..HEAD -- <file>) and how upstream writes the same thing nearby. ${check.never}

Edit only files the fork's commits change (git diff --name-only ${tag} HEAD): an edit to any other file is thrown away. Do not commit or stage anything, and do not install packages, build, lint, typecheck or run tests. The job folds your edits into those commits and runs lint, typecheck and the tests after you.

The last line of your reply is FIXED, or CANNOT: <one sentence why>.`;
}

/** The conflict agent's command line for a port's red check, its tools FIX_AGENT_TOOLS. */
export function fixAgentArgs(ask) {
  return [
    "-p",
    fixPrompt(ask),
    "--model",
    AGENT_MODEL,
    "--permission-mode",
    "acceptEdits",
    "--allowedTools",
    FIX_AGENT_TOOLS,
  ];
}

/** The conflict agent run once on a port's red check (headlessAgent), its log `<step>-port.log`. */
function fixAgent({ step, tag, files, report, runDir, cwd }) {
  const args = fixAgentArgs({ step, tag, files, report });
  return headlessAgent(args, { step: `${step}-port`, runDir, cwd });
}

/**
 * One headless agent attempt per conflicting stop of the rebase. `done` false is a conflict, a
 * counted attempt whose next run carries on from the kept rebase (failureNotice, ALM-4655);
 * `resolved` counts the stops the agent got past, which the kept rebase carries (keptRebase);
 * `keepPart` false says HEAD no longer replays the branch up to the stop. A rebase that failed
 * with no stop is a failed rebase step, so it is never kept as whole.
 */
function resolveConflicts({ oldBase, newBase, runDir, cwd = BUILD, askAgent = conflictAgent }) {
  // A rebase that failed before it stopped on a commit is no conflict, and nothing to keep as done.
  if (!rebaseInProgress(cwd)) {
    const logFile = runDir ? path.join(runDir, "rebase.log") : null;
    throw new StepFailure(
      "rebase",
      `the rebase from ${oldBase} toward ${newBase} failed without stopping on a commit`,
      logFile,
    );
  }
  let resolved = 0;
  // No cap on the stops: each pass returns or moves the rebase on to a later commit, so the loop
  // ends with the rebase, and a release that stops on more commits than a cap is ported in one
  // run (ALM-7169).
  while (rebaseInProgress(cwd)) {
    const files = unmergedFiles(runDir, cwd);
    if (files.length === 0) return { done: false, resolved, keepPart: true };
    const stopped = git(["rev-parse", "REBASE_HEAD"], { runDir, cwd });
    const commit = stopped.slice(0, 9);
    log(`  conflict agent on ${commit}: ${files.join(", ")}`);
    const reply = askAgent({ commit, oldBase, newBase, files, runDir, cwd });
    const markers = run("git", ["grep", "-l", "-E", "^(<<<<<<<|>>>>>>>) ", "--", ...files], {
      runDir,
      cwd,
      quiet: true,
    }).stdout;
    if (reply.status !== 0 || !/RESOLVED\s*$/.test(reply.stdout) || markers) {
      return { done: false, resolved, keepPart: true };
    }
    stageResolved(files, { runDir, cwd });
    const before = git(["rev-parse", "HEAD"], { runDir, cwd });
    run("git", ["rebase", "--continue"], {
      step: "rebase",
      runDir,
      cwd,
      quiet: true,
      env: { GIT_EDITOR: "true" },
    });
    // A continue that stops on a later commit's conflicts has still committed this one. One that
    // moved HEAD but still stops on this commit is neither, and keeps no part (keepUpToStop).
    const after = rebaseInProgress(cwd)
      ? run("git", ["rev-parse", "-q", "--verify", "REBASE_HEAD"], { runDir, cwd, quiet: true })
          .stdout
      : "";
    if (after === stopped) {
      const moved = git(["rev-parse", "HEAD"], { runDir, cwd }) !== before;
      return { done: false, resolved, keepPart: !moved };
    }
    resolved += 1;
  }
  return { done: !rebaseInProgress(cwd), resolved, keepPart: true };
}

/** The build clone's kept rebase: its record in the clone's git dir, its result held by a ref. */
const KEPT_REBASE_FILE = "fork-kept-rebase.json";
const KEPT_REBASE_REF = "refs/fork/kept-rebase";

/** The rebase an earlier run kept in the clone at `cwd`, or null (keptRebase). */
export function readKeptRebase(cwd = BUILD) {
  try {
    return JSON.parse(readFileSync(path.join(cwd, ".git", KEPT_REBASE_FILE), "utf8"));
  } catch {
    return null;
  }
}

function writeKeptRebase(record, { runDir, cwd }) {
  git(["update-ref", KEPT_REBASE_REF, record.result], { runDir, cwd });
  writeAtomically(path.join(cwd, ".git", KEPT_REBASE_FILE), `${JSON.stringify(record, null, 2)}\n`);
}

function isAncestor(commit, of, { runDir, cwd }) {
  return (
    run("git", ["merge-base", "--is-ancestor", commit, of], { runDir, cwd, quiet: true }).status ===
    0
  );
}

/**
 * The kept rebase a run starts from, or null to rebase from the old base. A kept rebase maps the
 * branch's commits from `base` up to `source` onto `onto` as `result`, and holds while the run
 * rebases onto the same tag from the same base, the branch still runs through `source`, and
 * leaves out the same commits up to it: the conflicts the agent resolved there are not ported
 * again, so a failed try keeps its port and the next try differs only by the commits since
 * (ALM-4637). A branch rewritten below `source` (a fork commit amended for a fresh port) has
 * left it and rebases from scratch.
 */
export function keptRebase(kept, { onto, base, head, drop, runDir, cwd = BUILD }) {
  if (!kept || kept.onto !== onto || kept.base !== base) return null;
  const exists = run("git", ["cat-file", "-e", `${kept.result}^{commit}`], {
    runDir,
    cwd,
    quiet: true,
  });
  if (exists.status !== 0 || !isAncestor(kept.source, head, { runDir, cwd })) return null;
  const upTo = (shas) =>
    shas
      .filter((sha) => isAncestor(sha, kept.source, { runDir, cwd }))
      .sort()
      .join(",");
  return upTo(drop) === upTo(kept.drop ?? []) ? kept : null;
}

/**
 * Replays the branch onto `newBase`, leaving out the commits in `drop` (full shas). It starts
 * from the rebase an earlier run kept when that one holds (keptRebase), and keeps its own, the
 * whole of it or the commits replayed before the stop it could not get past, for the next run;
 * `keep` false (a dry run) reads the kept rebase without writing one.
 */
export function rebaseOnto({
  newBase,
  oldBase,
  head,
  runDir,
  drop = [],
  keep = true,
  cwd = BUILD,
  askAgent,
}) {
  const at = { runDir, cwd };
  const onto = git(["rev-parse", `${newBase}^{commit}`], at);
  const base = git(["rev-parse", `${oldBase}^{commit}`], at);
  const kept = keptRebase(readKeptRebase(cwd), { onto, base, head, drop, ...at });
  let resolvedBy = kept?.resolvedBy ?? null;
  // The checks the agent fixed in the kept port (fixPort) stay fixed in what is replayed onto it.
  const fixes = agentFixes(kept);
  const agentFixed = fixes.length > 0 ? { agentFixed: fixes } : {};
  const record = (source, result) => {
    if (!keep) return false;
    const upTo = drop.filter((sha) => isAncestor(sha, source, at));
    writeKeptRebase({ onto, base, source, result, drop: upTo, resolvedBy, ...agentFixed }, at);
    return true;
  };
  if (kept) {
    log(`  the rebase kept by an earlier run carries the branch up to ${kept.source.slice(0, 9)}`);
  }
  if (kept?.source === head) {
    git(["checkout", "-q", "-f", "--detach", kept.result], at);
    return { resolvedBy };
  }
  const start = kept ? kept.result : onto;
  git(["checkout", "-q", "-f", "--detach", head], at);
  const rebase = [
    "rebase",
    ...(drop.length > 0 ? ["-i"] : []),
    "--onto",
    start,
    kept?.source ?? base,
  ];
  // The todo is edited by this file (--edit-todo), so the rebase asks nobody.
  const editor = `${shellQuote(process.execPath)} ${shellQuote(fileURLToPath(import.meta.url))} --edit-todo`;
  const env =
    drop.length > 0 ? { GIT_SEQUENCE_EDITOR: editor, PASEO_FORK_DROP: drop.join(",") } : {};
  if (run("git", rebase, { step: "rebase", ...at, quiet: true, env }).status === 0) {
    record(head, git(["rev-parse", "HEAD"], at));
    return { resolvedBy };
  }
  const resolution = resolveConflicts({ oldBase, newBase, ...at, askAgent });
  if (resolution.resolved > 0) resolvedBy = "agent";
  if (resolution.done) {
    record(head, git(["rev-parse", "HEAD"], at));
    return { resolvedBy };
  }
  const { keepPart } = resolution;
  return { conflict: leaveStoppedRebase({ start, base, head, kept, record, keepPart, ...at }) };
}

/**
 * The conflict a rebase the agent could not finish stopped on, read where it stopped last (not
 * the first stop when the agent got further), with the rebase kept up to there and aborted;
 * `keptUpTo` is the branch commit the next run's kept part ends on (this run's, else the earlier
 * run's it started from, or null), and `aborted` says no rebase was left in progress to read.
 */
function leaveStoppedRebase({ start, base, head, kept, record, keepPart, runDir, cwd }) {
  const at = { runDir, cwd };
  const stopped = rebaseInProgress(cwd);
  const files = stopped ? unmergedFiles(runDir, cwd) : [];
  const diff = stopped ? run("git", ["diff"], { ...at, quiet: true }).stdout.slice(0, 6000) : "";
  let keptUpTo = null;
  if (stopped) {
    if (keepPart) keptUpTo = keepUpToStop({ start, base, head, record, ...at });
    run("git", ["rebase", "--abort"], { ...at, quiet: true });
  }
  return { files, diff, keptUpTo: keptUpTo ?? kept?.source ?? null, aborted: !stopped };
}

/**
 * Keeps what a stopped rebase replayed: the branch up to the commit before the one it stopped on,
 * as HEAD has it, and returns that commit, or null when it keeps nothing. Only a branch with no
 * merge between its base and head replays in that order.
 */
function keepUpToStop({ start, base, head, record, runDir, cwd }) {
  const at = { runDir, cwd };
  const replayed = git(["rev-parse", "HEAD"], at);
  const before = run("git", ["rev-parse", "-q", "--verify", "REBASE_HEAD^"], {
    ...at,
    quiet: true,
  }).stdout;
  const merges = git(["rev-list", "--merges", "--count", `${base}..${head}`], at);
  if (replayed === start || !before || merges !== "0" || !record(before, replayed)) return null;
  log(`  kept the rebase up to ${before.slice(0, 9)} for the next run`);
  return before;
}

/**
 * On the build host, after the install: formats a port the job's rebase wrote with upstream's own
 * formatter at `tag` (`npm run format`), as the gate's format check reads it, since the conflict
 * agent works where there is no node_modules and may run no formatter, so a port it wrote by hand
 * can fail that check (ALM-5239). What the formatter rewrites in a file the branch changes on
 * `tag` is folded into the last branch commit that changes that file, so no later commit replays
 * over it and every commit keeps its message and author, but for one whose whole change the
 * formatter undoes, which leaves the port; a file the branch leaves alone stays as upstream has it,
 * for the check to judge. Returns HEAD, a new commit when anything was folded. `as` names the
 * rewrite in its step and lines: the formatter's, or the conflict agent's fix of a red check
 * (fixPort).
 */
export function formatPort(
  tag,
  { runDir, cwd = BUILD, env = {}, format = runFormatter, as = FORMAT_FOLD } = {},
) {
  const at = { runDir, cwd };
  // Paths go to git as they are: a bracket or a leading colon is no pattern, and no list is trimmed.
  const literal = { ...at, env: { GIT_LITERAL_PATHSPECS: "1" } };
  const names = (args) => {
    const listed = spawnSync("git", ["-c", "core.quotePath=false", ...args], {
      cwd,
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
    });
    if (listed.status !== 0) {
      const why = `exit ${listed.status}: ${listed.stderr?.trim() ?? ""}`;
      throw new StepFailure(as.step, `git ${args.join(" ")}: ${why}`);
    }
    return listed.stdout.split("\0").filter(Boolean);
  };
  const port = new Set(names(["diff", "--name-only", "-z", "--no-renames", tag, "HEAD"]));
  format({ runDir, cwd, env });
  const rewritten = names(["diff", "--name-only", "-z", "--no-renames"]);
  const upstreams = rewritten.filter((file) => !port.has(file));
  if (upstreams.length > 0) git(["checkout", "-q", "--", ...upstreams], literal);
  const ours = rewritten.filter((file) => port.has(file));
  if (ours.length === 0) return git(["rev-parse", "HEAD"], at);
  // The folds are committed as the port's own committer, which the build host has no config for.
  const [name, email] = git(["log", "-1", "--format=%cn%x00%ce", "HEAD"], at).split("\0");
  const identity = {
    GIT_LITERAL_PATHSPECS: "1",
    GIT_AUTHOR_NAME: name,
    GIT_AUTHOR_EMAIL: email,
    GIT_COMMITTER_NAME: name,
    GIT_COMMITTER_EMAIL: email,
  };
  const quiet = ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false"];
  const into = new Map();
  for (const file of ours) {
    const last = git(["log", "-1", "--format=%H", `${tag}..HEAD`, "--", file], literal);
    into.set(last, [...(into.get(last) ?? []), file]);
  }
  for (const [commit, files] of into) {
    git([...quiet, "commit", "-q", "--no-verify", "-m", `fixup! ${commit}`, "--", ...files], {
      ...at,
      env: identity,
    });
  }
  const formatted = git(["rev-parse", "HEAD^{tree}"], at);
  const folding = {
    step: as.step,
    ...at,
    quiet: true,
    env: { ...identity, GIT_SEQUENCE_EDITOR: ":", GIT_EDITOR: ":" },
  };
  let squash = run("git", [...quiet, "rebase", "-q", "-i", "--autosquash", tag], folding);
  // A commit whose whole change the formatter undoes folds to nothing, which git refuses to
  // amend: that commit leaves the port, the commit being amended dropped and the fold carried on.
  const emptied = () =>
    rebaseInProgress(cwd) &&
    run("git", ["diff", "--cached", "--quiet", "HEAD^"], { ...at, quiet: true }).status === 0;
  for (let left = into.size; squash.status !== 0 && left > 0 && emptied(); left--) {
    log(`  the port's ${git(["log", "-1", "--format=%h %s", "HEAD"], at)} ${as.nothing}`);
    git(["reset", "-q", "--soft", "HEAD^"], at);
    squash = run("git", [...quiet, "rebase", "--continue"], folding);
  }
  if (squash.status !== 0) {
    run("git", ["rebase", "--abort"], { ...at, quiet: true });
    throw new StepFailure(
      as.step,
      `folding ${as.rewrite} of ${ours.join(", ")} into the port failed: ${squash.output}`,
      runDir ? path.join(runDir, `${as.step}.log`) : null,
    );
  }
  if (git(["rev-parse", "HEAD^{tree}"], at) !== formatted) {
    throw new StepFailure(as.step, `the folded port is not ${as.tree}`);
  }
  log(`  ${as.done}: ${ours.join(", ")}`);
  return git(["rev-parse", "HEAD"], at);
}

/** How formatPort names the rewrite it folds: the formatter's, or the agent's fix of a red `step`. */
const FORMAT_FOLD = {
  step: "format-port",
  rewrite: "the formatter's rewrite",
  nothing: "formats to nothing",
  tree: "the formatted tree",
  done: "formatted the port",
};
function fixFold(step) {
  return {
    step: `${step}-port`,
    rewrite: `the agent's ${step} fix`,
    nothing: "is fixed to nothing",
    tree: "the tree the agent left",
    done: `fixed the port's ${step}`,
  };
}

/**
 * The files the errors in oxlint's report lie in, as its frames name them (`,-[<file>:<line>:<col>]`
 * under an `x` line, a warning's `!` left out), each once.
 */
export function lintFiles(report) {
  const files = new Set();
  let error = false;
  for (const line of stripVTControlCharacters(report).split("\n")) {
    const mark = /^\s*([x×!⚠])\s/.exec(line)?.[1];
    if (mark) error = mark === "x" || mark === "×";
    const frame = /^\s*(?:,-|╭─)\[(.+):\d+:\d+\]\s*$/.exec(line)?.[1];
    if (frame && error) files.add(frame);
  }
  return [...files];
}

/**
 * The folder of each package of the checkout at `cwd` by its name, the top's own as ".": npm names
 * the package above a workspace script's output, and tsgo names a file from that folder (typeFiles).
 */
export function packageDirs(cwd = BUILD) {
  const named = (dir) => {
    try {
      return JSON.parse(readFileSync(path.join(cwd, dir, "package.json"), "utf8")).name;
    } catch {
      return null;
    }
  };
  const packages = path.join(cwd, "packages");
  const under = existsSync(packages) ? readdirSync(packages).map((dir) => `packages/${dir}`) : [];
  const dirs = [".", ...under].map((dir) => [named(dir), dir]);
  return new Map(dirs.filter(([name]) => typeof name === "string"));
}

/**
 * The files the errors in a typecheck's report lie in, from the repo's top, each once: tsgo names
 * a file from its package's folder (`<file>(<line>,<col>): error TS<n>`), the package npm's header
 * above it names (`> <package>@<version> <script>`) and `dirs` places (packageDirs). Null when an
 * error stands under no package `dirs` knows, as its file is then nobody's to guess.
 */
export function typeFiles(report, dirs) {
  const files = new Set();
  let dir = null;
  for (const line of stripVTControlCharacters(report).split("\n")) {
    const header = /^> (\S+)@\d\S* \S+$/.exec(line)?.[1];
    if (header) dir = dirs.get(header) ?? null;
    const named = /^(\S.*?)\(\d+,\d+\): error TS\d+/.exec(line)?.[1];
    if (named && dir === null) return null;
    if (named) files.add(path.posix.normalize(`${dir}/${named}`));
  }
  return [...files];
}

/**
 * The checks whose red in a port's own files goes to the conflict agent (fixPort): how each one's
 * report names the files its errors lie in (`files`, with the build clone's `cwd`), what an edit
 * that silences it adds (`silenced`, refused in a fix of any of them unless the edit found it there
 * in the same words), and its words in the agent's ask (fixPrompt). Typecheck is
 * one as lint is, since the agent ports where nothing checks its types.
 */
const PORT_CHECKS = new Map([
  [
    "lint",
    {
      files: (report) => lintFiles(report),
      silenced: /\b(?:oxlint|eslint)-disable/,
      errors: "lint errors",
      what: "linter",
      reads:
        "whose line numbers are of the files as upstream's formatter leaves them and can be a few lines off here",
      how: "written as upstream's lint rules ask; .oxlintrc.json holds them, its limits on nesting depth, complexity and length too, so read it and trip no other rule with the fix",
      never: "Never silence a rule: no disable comment, no change to the lint config.",
    },
  ],
  [
    "typecheck",
    {
      files: (report, cwd) => typeFiles(report, packageDirs(cwd)),
      silenced: /@ts-(?:ignore|expect-error|nocheck)\b/,
      errors: "type errors",
      what: "typecheck",
      reads:
        "whose paths start at the folder of the package checked (packages/app for the app) and whose line numbers are of the files as upstream's formatter leaves them and can be a few lines off here",
      how: "with types that say what the code holds",
      never:
        "Never silence the checker: no any, no cast that only hides the error, no @ts-ignore, @ts-expect-error or @ts-nocheck, no change to a tsconfig.",
    },
  ],
]);

/**
 * The checks whose red the conflict agent fixed in a kept port (fixPort), as its record says:
 * `agentFixed`, or `lintFixed` in a record this rule's first form wrote, read until that port's
 * release is out.
 */
function agentFixes(kept) {
  return kept?.agentFixed ?? (kept?.lintFixed ? ["lint"] : []);
}

/**
 * The silencing comments an edit brings in, of its `git diff -U0`: each added line's text from
 * where `mark` matches to its end that no line taken away from the same file held in the same
 * words, one for one, the file headers left out. A line edited or moved with its comment as it was
 * brings none; a rule added to that comment, or a comment traded for another, does. File by file,
 * as the fold puts back an edit to a file that is upstream's (formatPort), so a comment taken out
 * there excuses none put into the port.
 */
export function newMarks(diff, mark) {
  const files = [];
  let inHunk = false;
  for (const line of diff.split("\n")) {
    const at = line.search(mark);
    if (line.startsWith("diff --git ")) {
      files.push({ "+": [], "-": [] });
      inHunk = false;
    } else if (line.startsWith("@@")) {
      inHunk = files.length > 0;
    } else if (inHunk && at >= 0) {
      files.at(-1)[line[0]]?.push(line.slice(at).trim());
    }
  }
  return files.flatMap(({ "+": added, "-": gone }) =>
    added.filter((text) => {
      const held = gone.indexOf(text);
      if (held >= 0) gone.splice(held, 1);
      return held < 0;
    }),
  );
}

/**
 * A port the rebase wrote onto `tag` with a check red on the px box (`error`, checkOnSeat's; one of
 * PORT_CHECKS), every error in a file the branch changes on `tag`: the conflict agent gets the
 * report once in the build clone, since such code is on no branch for a commit to fix, and its
 * edits are folded into the last commits that change those files, as formatPort folds the
 * formatter's (ALM-8516). The kept rebase then holds that head and names the check (`keep`, as
 * rebaseOnto's; `agentFixed`), so the next run starts from the fix and the release's note tells Tim
 * of it (releaseNotices). Returns the files of the report, for the checks to run again, or null
 * with the port as it was: no port, another step's failure, an error in a file that is upstream's,
 * or an agent whose reply's last line is not FIXED, whose edit brings in a comment that silences a
 * check (newMarks) or changes nothing of the port.
 */
export function fixPort(
  error,
  { runDir, tag, keep = true, cwd = BUILD, askAgent = fixAgent } = {},
) {
  const step = error?.step;
  const check = PORT_CHECKS.get(step);
  if (!tag || !check) return null;
  const at = { runDir, cwd };
  const report = existsSync(error.logFile ?? "") ? readFileSync(error.logFile, "utf8") : "";
  const files = check.files(report, cwd) ?? [];
  const diff = ["-c", "core.quotePath=false", "diff", "--name-only", "-z", "--no-renames"];
  const port = new Set(
    git([...diff, tag, "HEAD"], at)
      .split("\0")
      .filter(Boolean),
  );
  if (files.length === 0 || !files.every((file) => port.has(file))) return null;
  log(`  ${step} is red in the port's ${files.join(", ")}: the conflict agent fixes it once`);
  const before = git(["rev-parse", "HEAD"], at);
  const fix = () => {
    // The report's end, where a long one sums up, within what a command line carries.
    const reply = askAgent({ step, tag, files, report: report.slice(-40_000), runDir, cwd });
    const said = reply.stdout.trim().split("\n").at(-1).slice(0, 300);
    // A check silenced, this one or another, is no fix, whatever the reply says: the edit goes
    // and the red stands. A comment the edit found and left in its own words silences nothing new.
    const edit = run("git", ["diff", "-U0"], { ...at, quiet: true }).stdout;
    const silenced = [...PORT_CHECKS.values()].some(
      (each) => newMarks(edit, each.silenced).length > 0,
    );
    if (reply.status === 0 && /^\W*FIXED\W*$/.test(said) && !silenced) return;
    git(["reset", "-q", "--hard"], at);
    const why = silenced ? "its edit silences a check with a comment" : said;
    log(`  the conflict agent fixed no ${step} (exit ${reply.status}): ${why}`);
  };
  const head = formatPort(tag, { ...at, format: fix, as: fixFold(step) });
  if (head === before) return null;
  const kept = keep ? readKeptRebase(cwd) : null;
  if (kept?.result === before) {
    const agentFixed = [...new Set([...agentFixes(kept), step])];
    writeKeptRebase({ ...kept, result: head, agentFixed }, at);
  }
  return files;
}

/**
 * The checks whose red the conflict agent fixed in the port onto `tag`, this run or an earlier one,
 * as its kept rebase says (fixPort); none in a dry run, which keeps none.
 */
function keptFixes(tag, { dryRun }) {
  return tag && !dryRun ? agentFixes(readKeptRebase()) : [];
}

function runFormatter({ runDir, cwd, env }) {
  run("npm", ["run", "format"], {
    step: "format-port",
    runDir,
    cwd,
    env,
    stream: true,
    timeoutMs: 30 * 60_000,
  });
}

/**
 * The newest KEEP_RUNS run folders stay for their logs, and of their heavy files (RUN_ARTIFACTS)
 * only those of the newest run that has any: a dry run keeps its release for a look until the
 * next one ends, and the older dry run's 1.8 GiB goes then (ALM-5078). runOnce prunes before and
 * after the work, a real run having dropped its own by then (tryWork); the build host prunes its
 * own run folders at the end of each half (hostPhase).
 */
export function pruneRuns(runs = RUNS) {
  const names = readdirSync(runs).sort();
  const cut = Math.max(0, names.length - KEEP_RUNS);
  for (const old of names.slice(0, cut)) {
    rmSync(path.join(runs, old), { recursive: true, force: true });
  }
  const kept = names.slice(cut);
  const heavy = (name) => RUN_ARTIFACTS.some((file) => existsSync(path.join(runs, name, file)));
  const newest = kept.findLastIndex(heavy);
  for (const name of kept.slice(0, Math.max(0, newest))) {
    for (const file of RUN_ARTIFACTS) {
      rmSync(path.join(runs, name, file), { recursive: true, force: true });
    }
  }
}

function retireLaunchAgent() {
  const plist = path.join(os.homedir(), "Library/LaunchAgents", `${LABEL}.plist`);
  if (existsSync(plist)) renameSync(plist, `${plist}.retired-${now().slice(0, 10)}`);
}

/**
 * Build, verify and publish the checked-out tree as the fork's next release. A `handover` is
 * the last one: upstream's own tag, updating from upstream's releases, with no `checks` (its
 * own release workflow ran them). The checks run on a px box (checkOnSeat), the build on a build
 * host, the signing and notarizing here, the packing there again, and the release files come back
 * here. A `gateOnly` run ends after the checks and the unsigned build: the head ships the
 * published app, so nothing is signed, notarized or published (decide, ALM-4638).
 */
function release({
  ctx,
  options,
  runDir,
  features,
  checks = null,
  handover = false,
  gateOnly = false,
  formatOnto = null,
}) {
  // A draft is what an earlier run of this job left when it died mid-publish.
  const ours = (entry) => /-fork\.\d+$/.test(entry.tag);
  if (!options.dryRun && !gateOnly) {
    for (const draft of forkReleases(runDir).filter((entry) => entry.draft && ours(entry))) {
      gh(["api", "-X", "DELETE", `repos/${FORK_REPO}/releases/${draft.id}`], { runDir });
    }
  }
  const tags = forkReleases(runDir).map((entry) => entry.tag);
  ctx.version = forkVersion(ctx.latestTag, nextForkNumber(ctx.latestTag, tags));
  const owner = (handover ? UPSTREAM_REPO : FORK_REPO).split("/")[0];
  // Every build ends at notarize, so a refused profile stops it before the build host.
  const refused = gateOnly ? null : notaryRefusal();
  if (refused) throw new NotaryRefused(refused);
  const major = nodeMajor(ctx.latestTag, runDir);
  if (checks || formatOnto) {
    features = checkOnSeat({ runDir, checks, formatOnto, major, features, keep: !options.dryRun });
  }
  ctx.agentFixed = keptFixes(formatOnto, options);
  ctx.host = pickBuildHost(runDir);
  let what = "";
  if (gateOnly) what = ", the gate only";
  else if (handover) what = `, updating from ${owner}`;
  log(`  building ${ctx.version}${what} on ${ctx.host}`);
  const version = ctx.version;
  const job = { version, owner, nodeMajor: major };
  prepareHost({ host: ctx.host, tag: ctx.latestTag, runDir, job });
  runHostPhase({ host: ctx.host, phase: "app", runDir, timeoutMs: 4 * 60 * 60_000 });
  if (gateOnly) {
    log(`  checked and built ${ctx.version} unsigned; the app stays ${ctx.publishedVersion}`);
    return;
  }
  if (RELEASE_PROGRAM.length) signThere({ version, owner, runDir });
  else signHere({ version, owner, runDir });
  // From here a busy build host keeps the signed app for the next run's package half.
  const keep = options.dryRun ? null : () => keepSigned({ ctx, runDir, job, handover, features });
  packAndPublish({ ctx, options, runDir, owner, handover, features, keep });
}

/**
 * The signed app in the run folder packed on the build host (the package half), checked here and
 * published. When the host is away or busy for the package half, `keep` keeps the signed app for
 * the next run (keepSigned) before the run gives up for the hour; a keep that fails is logged and
 * the host's HostAway still ends the run, so a busy host counts nothing (ALM-7536).
 */
export function packAndPublish({ ctx, options, runDir, owner, handover, features, keep = null }) {
  const version = ctx.version;
  const signed = path.join(runDir, SIGNED_ARCHIVE);
  try {
    withHost(ctx.host, runDir, () =>
      rsync(signed, `${ctx.host}:${hostRun(path.basename(runDir))}/${SIGNED_ARCHIVE}`, { runDir }),
    );
    runHostPhase({ host: ctx.host, phase: "package", runDir, timeoutMs: 2 * 60 * 60_000 });
  } catch (error) {
    if (error instanceof HostAway && keep) {
      // A keep that fails leaves the busy host what ends the run, never a counted failure.
      try {
        keep();
      } catch (failed) {
        log(`  could not keep the signed ${version}: ${failed.message}`);
      }
    }
    throw error;
  }
  const files = checkRelease({ version, owner, runDir });
  log(`  signed, notarized and verified ${ctx.version}`);
  if (options.dryRun) {
    log(`  dry run, not published: ${path.join(runDir, "release")}`);
    return;
  }
  // The release's commit has to be on the fork before GitHub can tag it.
  const target = git(["rev-parse", "HEAD"], { runDir });
  if (handover) {
    // Upstream's tagged commit need not be on any fork branch; the release's own tag carries
    // it there, and the branch stays where its last feature release left it. Forced, because
    // a run that died before creating the release can have left the tag on an older commit.
    git(["push", "--force", "origin", `${target}:refs/tags/${ctx.version}`], {
      step: "push",
      runDir,
    });
  } else if (target !== ctx.head) {
    const lease = `--force-with-lease=${options.branch}:${ctx.head}`;
    git(["push", lease, "origin", `HEAD:refs/heads/${options.branch}`], { step: "push", runDir });
  }
  publish({
    version: ctx.version,
    target,
    files,
    notes: handover
      ? handoverNotes({ upstreamTag: ctx.latestTag })
      : releaseNotes({ upstreamTag: ctx.latestTag, features }),
    runDir,
  });
  ctx.publishedCommit = target;
  log(`  published https://github.com/${FORK_REPO}/releases/tag/${ctx.version}`);
}

/** The kept signed app's record (keepSigned), or null when there is none whole. */
export function readKept() {
  try {
    const kept = JSON.parse(readFileSync(KEPT_RECORD, "utf8"));
    return existsSync(KEPT_SIGNED) ? kept : null;
  } catch {
    return null;
  }
}

/** The kept signed app and its record go. */
export function dropKept() {
  rmSync(KEPT_RECORD, { force: true });
  rmSync(KEPT_SIGNED, { force: true });
  rmSync(`${KEPT_SIGNED}.next`, { force: true });
  spawnSync("git", ["update-ref", "-d", KEPT_SIGNED_REF], { cwd: BUILD, stdio: "ignore" });
}

/**
 * A candidate signed, notarized and verified whose package half met the build host away or
 * busy keeps its signed app outside the run folder, which tryWork drops: the zip, a ref on its
 * commit, and a record of what it is (the candidate, its version, the build host whose clone
 * built it, the host's job), so the next run packs it (resumeKept) and builds again only for a
 * changed candidate (ALM-7529). The record goes last, so a run that dies mid-way keeps none.
 */
export function keepSigned({ ctx, runDir, job, handover, features }) {
  rmSync(KEPT_RECORD, { force: true });
  const next = `${KEPT_SIGNED}.next`;
  copyFileSync(path.join(runDir, SIGNED_ARCHIVE), next, constants.COPYFILE_FICLONE);
  renameSync(next, KEPT_SIGNED);
  const head = git(["rev-parse", "HEAD"], { runDir });
  git(["update-ref", KEPT_SIGNED_REF, head], { runDir });
  const kept = {
    candidate: ctx.candidate,
    version: ctx.version,
    head,
    host: ctx.host,
    job: { ...job, head },
    handover,
    features,
    superseded: ctx.superseded ?? [],
    resolvedBy: ctx.resolvedBy ?? null,
    agentFixed: ctx.agentFixed ?? [],
    at: now(),
  };
  writeAtomically(KEPT_RECORD, `${JSON.stringify(kept, null, 2)}\n`);
  log(`  kept the signed ${ctx.version} for the next run's package half`);
}

/**
 * The run of a candidate an earlier run signed and kept (keepSigned): only the package half,
 * on the build host whose clone built the app, then the check and the publishing. Null, the
 * kept app dropped, when its version is no longer the next, its commit is gone, its host is no
 * longer one of BUILD_HOSTS (so a retired host strands no candidate, ALM-7536), it was kept
 * KEPT_MAX_AGE_MS ago or more (a record with no readable time counted so) and another build host
 * answers (so a host away or busy holds the release from the other build hosts only that long,
 * and an app no other host could take is not signed again for nothing, ALM-8118), or the host's
 * clone has moved on (StaleTree), so the run builds the candidate afresh on the first build host
 * that answers; a host still away or busy keeps it for the next hour. Any other end drops it, as
 * a fresh build's run drops its signed app.
 */
export function resumeKept({ ctx, options, runDir, kept }) {
  const ours = (entry) => /-fork\.\d+$/.test(entry.tag);
  for (const draft of forkReleases(runDir).filter((entry) => entry.draft && ours(entry))) {
    gh(["api", "-X", "DELETE", `repos/${FORK_REPO}/releases/${draft.id}`], { runDir });
  }
  const tags = forkReleases(runDir).map((entry) => entry.tag);
  const version = forkVersion(ctx.latestTag, nextForkNumber(ctx.latestTag, tags));
  const there = run("git", ["cat-file", "-e", `${kept.head}^{commit}`], { quiet: true });
  const listed = BUILD_HOSTS.includes(kept.host);
  const stale = version !== kept.version || there.status !== 0 || !listed;
  // NaN for a record with no readable time, which fails the comparison and so counts as aged.
  const aged = !stale && !(Date.now() - Date.parse(kept.at) < KEPT_MAX_AGE_MS);
  const since = kept.at ?? "an unknown time";
  // An aged app goes only for another build host that answers: with none, it would be signed
  // again for nothing.
  const taker = aged
    ? BUILD_HOSTS.find((host) => host !== kept.host && hostAnswers(host, runDir).status === 0)
    : undefined;
  if (stale || taker) {
    let why = `the next release is ${version}`;
    if (there.status !== 0) why = `its commit ${kept.head} is gone`;
    else if (!listed) why = `${kept.host} is no longer a build host`;
    else if (taker) why = `it waited on ${kept.host} since ${since} and ${taker} answers`;
    log(`  the kept signed ${kept.version} goes, as ${why}; building afresh`);
    dropKept();
    return null;
  }
  if (aged) {
    const none = "no other build host answers";
    log(`  the kept signed ${version} waits on ${kept.host} since ${since}: ${none}`);
  }
  if (hostAnswers(kept.host, runDir).status !== 0) {
    const why = "does not answer or cannot build now";
    throw new HostAway(`${kept.host}, whose clone built the kept ${version}, ${why}`);
  }
  Object.assign(ctx, {
    version,
    host: kept.host,
    superseded: kept.superseded,
    resolvedBy: kept.resolvedBy,
    agentFixed: kept.agentFixed ?? [],
  });
  log(`  packing the kept signed ${version} on ${ctx.host}, signed by an earlier run`);
  try {
    git(["checkout", "-q", "-f", "--detach", kept.head], { runDir });
    copyFileSync(KEPT_SIGNED, path.join(runDir, SIGNED_ARCHIVE), constants.COPYFILE_FICLONE);
    prepareHost({ host: ctx.host, tag: ctx.latestTag, runDir, job: kept.job });
    const { handover, features } = kept;
    packAndPublish({ ctx, options, runDir, owner: kept.job.owner, handover, features });
  } catch (error) {
    if (error instanceof HostAway) throw error;
    dropKept();
    if (error instanceof StaleTree) {
      log(`  ${error.message}; building afresh`);
      return null;
    }
    throw error;
  }
  dropKept();
  return kept.handover ? "retired" : "published";
}

/**
 * Upstream carries the fork's features, so the fork hands the app back and stops. Its last
 * release is upstream's tag as it is, updating from upstream's releases: a fork app takes it
 * because the fork signed it, and it takes stock Paseo next because its designated requirement
 * names upstream's team too (sign-mac.cjs). Upstream's release workflow already checked the tag.
 */
function retire({ ctx, options, runDir, reason }) {
  // A feature release always targets a commit on top of upstream's, so a latest release on
  // upstream's own commit is a handover an earlier run published without recording it. Read
  // from its tag (poll fetched the fork's tags): the handover pushes its tag before creating the
  // release, and GitHub does not promise target_commitish for a release on an existing tag.
  const upstreamCommit = git(["rev-parse", `${ctx.latestTag}^{commit}`], { runDir });
  const latestTagged = ctx.publishedVersion
    ? run("git", ["rev-parse", "-q", "--verify", `refs/tags/${ctx.publishedVersion}^{commit}`], {
        runDir,
        quiet: true,
      }).stdout
    : "";
  if (!options.retire && latestTagged === upstreamCommit) {
    ctx.version = ctx.publishedVersion;
    log(`  ${reason}: the handover ${ctx.version} is already out`);
    return "retired";
  }
  log(`  ${reason}: handing the app back to upstream`);
  git(["checkout", "-q", "-f", "--detach", ctx.latestTag], { runDir });
  release({ ctx, options, runDir, handover: true });
  return "retired";
}

function work({ ctx, options, plan, runDir }) {
  // A run that died mid-rebase leaves it in progress; the next one starts clean.
  if (rebaseInProgress()) run("git", ["rebase", "--abort"], { runDir, quiet: true });
  if (options.retire) return retire({ ctx, options, runDir, reason: "--retire" });
  // A candidate an earlier run signed and kept runs only its package half (resumeKept).
  const kept = options.dryRun ? null : readKept();
  if (kept?.candidate === ctx.candidate) {
    const resumed = resumeKept({ ctx, options, runDir, kept });
    if (resumed) return resumed;
  }
  const range = `${ctx.baseTag}..${ctx.head}`;
  // The commits upstream's release replaces leave with the rebase; a branch already on that
  // release (rebased by hand) is replayed in place without them.
  ctx.superseded = supersededCommits(range, ctx.latestTag, runDir);
  const leaving = ctx.superseded.map((commit) => commit.sha);
  const rebasing = plan === "rebase" || leaving.length > 0;
  // With no pull left to wait for, only fork-only features remain and the rebase carries them.
  if (
    plan === "rebase" &&
    UPSTREAM_PULLS.length > 0 &&
    upstreamPullsLanded(ctx.latestTag, runDir)
  ) {
    const forkOnly = forkOnlyCommits(range, runDir, leaving);
    if (forkOnly.length > 0) {
      throw new StepFailure(
        "retire",
        `upstream ${ctx.latestTag} carries the fork's pulls, but ${forkOnly.join("; ")} has no upstream pull, so the fork keeps the app. Take the merged features' commits off ${RELEASE_BRANCH} and their pulls out of UPSTREAM_PULLS; the next run rebases the rest onto ${ctx.latestTag}.`,
      );
    }
    const reason = `upstream ${ctx.latestTag} carries the fork's pulls`;
    return retire({ ctx, options, runDir, reason });
  }
  if (rebasing) {
    const rebased = rebaseOnto({
      newBase: ctx.latestTag,
      oldBase: ctx.baseTag,
      head: ctx.head,
      runDir,
      drop: leaving,
      keep: !options.dryRun,
    });
    if (rebased.conflict) {
      ctx.conflict = rebased.conflict;
      return "conflict";
    }
    ctx.resolvedBy = rebased.resolvedBy;
  } else {
    git(["checkout", "-q", "-f", "--detach", ctx.head], { runDir });
  }
  const features = featureSubjects(commitSubjects(`${ctx.latestTag}..HEAD`, runDir));
  if (features.length === 0 && !rebasing) {
    throw new StepFailure("branch", `${options.branch} has no feature commit on ${ctx.latestTag}`);
  }
  if (features.length === 0) {
    // The rebase dropped every feature commit as already upstream: the same as a merged pull.
    return retire({ ctx, options, runDir, reason: `no feature commit left on ${ctx.latestTag}` });
  }
  checkScope(ctx.latestTag, { runDir });
  checkFeed({ runDir });
  const checks = { specs: branchSpecs(ctx.latestTag, { runDir }), tag: ctx.latestTag };
  // A replay that leaves out a superseded commit makes a new app, whatever the head changed.
  const gateOnly = plan === "gate" && !rebasing;
  // A port the rebase wrote is formatted on the px box before the checks (checkOnSeat).
  const formatOnto = rebasing ? ctx.latestTag : null;
  release({ ctx, options, runDir, features, checks, gateOnly, formatOnto });
  return gateOnly ? "gated" : "published";
}

/**
 * A failed run's notice, a conflict the agent could not resolve included, with the agent's ask
 * that Alma's night run takes. The night run takes the newest ask of a subject for the older ones
 * and reads the subject off the ask's line, so the line names only what stays the same for one
 * candidate (the step, upstream's tag, the branch head) and the job's log; the body names the
 * run's own folder, which each run's rewrite of the release's note changes.
 */
export function failureNotice({
  outcome,
  error,
  ctx,
  attempts,
  counted = true,
  outsideSince,
  previous,
  runDir,
  jobLog = JOB_LOG,
  runs = RUNS,
}) {
  const head = ctx.head.slice(0, 9);
  const from = `from ${jobLog} and the run folder under ${runs}/ this notice names`;
  if (outcome === "conflict") {
    let where = `conflicted in ${ctx.conflict.files.join(", ")}`;
    if (ctx.conflict.aborted) {
      where =
        "stopped, and the rebase was no longer in progress when the job looked, so no conflict is shown";
    } else if (ctx.conflict.files.length === 0) {
      where =
        "stopped with no file left unmerged (a commit came out empty, which can mean upstream already has it)";
    }
    return {
      step: "rebase",
      title: `Paseo fork: upstream ${ctx.latestTag} conflicts with the fork's commits`,
      body: `Rebasing the fork's commits onto upstream ${ctx.latestTag} ${where}, and the conflict agent could not finish it in this run. The app stays on ${previous}. ${conflictCount({ ctx, attempts, head })}\n\nRun log: ${runDir} on ${HERE}.\n\n${ctx.conflict.diff}\n`,
      ask: `Find why upstream ${ctx.latestTag} conflicts with the fork's commits on branch ${head} ${from}, and fix it on ${RELEASE_BRANCH}`,
    };
  }
  const step = error.step ?? "job";
  // A retirement held by a fork-only feature is a hand step, no bug: commits leave the
  // published branch, which is Tim's word (README, Retirement). A step outside the branch
  // (OUTSIDE_STEPS) is retried by the job itself, so its ask says a service's fault needs nothing;
  // the notary refusing the profile is Tim's step (notaryRefused).
  let ask = `Find why the fork release failed at ${step} for upstream ${ctx.latestTag} with branch ${head} ${from}, and fix it on ${RELEASE_BRANCH}`;
  if (step === "retire") {
    ask = `Find which merged features' commits leave ${RELEASE_BRANCH} and which pulls leave UPSTREAM_PULLS for upstream ${ctx.latestTag} with branch ${head} ${from}, by fork/README.md's Retirement; taking commits off the published branch is Tim's word`;
  } else if (step === "signer" && /is pinned here/.test(error.message ?? "")) {
    // mini1's release program signs with the osx-sign it pins, not the build's (signedBy)
    ask = `Find which @electron/osx-sign upstream ${ctx.latestTag} builds with ${from}: the release account's program on mini1 signs only with the version it pins, so the fix is OSX_SIGN_VERSION in the factory's scripts/agent-host/substrate-release, landed and installed on mini1 by root's update (Tim's paste), never a commit on ${RELEASE_BRANCH}`;
  } else if (step === "notarize" && notaryRefused(error.message ?? "")) {
    // Refused after the check before the build let the run in: the next run's check holds it.
    ask = `Find why Apple's notary refused ${NOTARY_PROFILE} at notarize for upstream ${ctx.latestTag} with branch ${head} ${from}; a refused sign-in is Tim's step (a new app-specific password for a 401, the developer agreement for a 403) and needs no fix on ${RELEASE_BRANCH}, so name it as his step`;
  } else if (error.outside) {
    ask = `Find why the fork release failed at ${step} for upstream ${ctx.latestTag} with branch ${head} ${from}; GitHub or Apple's notary down needs no fix, since the job runs the step again every hour, and anything else is fixed on ${RELEASE_BRANCH} or named as Tim's step`;
  }
  const count = counted
    ? `This was attempt ${attempts} of ${MAX_ATTEMPTS} for upstream ${ctx.latestTag} with branch ${head}; after that the job waits for a new upstream release or a new commit on ${RELEASE_BRANCH}.`
    : `The ${step} step talks to GitHub or Apple, so this run is not counted against upstream ${ctx.latestTag} with branch ${head}: the job runs it again every hour, and counts such failures only once they have gone on for a day (since ${outsideSince}).`;
  return {
    step,
    title: `Paseo fork release failed at ${step} (upstream ${ctx.latestTag})`,
    body: `${error.message}\n\nThe app stays on ${previous}. ${count}\n\nRun log: ${runDir} on ${HERE}.\n\n${tail(error.logFile)}\n`,
    ask,
  };
}

/**
 * A conflict's try, counted like any failure's (countFailure), and where the next run starts: the
 * rebase kept up to the stop (keptRebase), so a try that ends at a conflict is no final word until
 * the last (ALM-4655).
 */
function conflictCount({ ctx, attempts, head }) {
  const keptUpTo = ctx.conflict.keptUpTo?.slice(0, 9);
  const tried = `This was attempt ${attempts} of ${MAX_ATTEMPTS} for upstream ${ctx.latestTag} with branch ${head}`;
  if (attempts < MAX_ATTEMPTS) {
    const from = keptUpTo
      ? `carries on from the rebase kept up to ${keptUpTo}, so it may finish on its own`
      : "rebases again from the start";
    return `${tried}: the job's next run on ${ctx.latestTag} ${from}; after attempt ${MAX_ATTEMPTS} the job waits for a new upstream release or a new commit on ${RELEASE_BRANCH}.`;
  }
  const after = keptUpTo
    ? `; a commit added to the branch carries on from the rebase kept up to ${keptUpTo}`
    : "";
  return `${tried}, so the job now waits for a new upstream release or a new commit on ${RELEASE_BRANCH}${after}.`;
}

/**
 * An upstream release's note, the one key every run on it delivers under. The door drops a bare
 * number from a key, so the tag's dots become a word and v0.13.1 and v0.13.2 stay two notes.
 */
export function releaseKey(tag) {
  return `release ${tag.replaceAll(".", "dot")}`;
}

/**
 * The release notes a run leaves (ALM-3379): one standing note per upstream release, which each
 * failed run rewrites as its newest ask, so a release that fails for days is one note, never one
 * per attempt. `open` is the releases whose note is an open ask. A failure (`failed`, its
 * failureNotice) rewrites the built release's note and settles an older release's as a report;
 * a published or retired run rewrites each open note as a report that needs nobody, the built
 * release's saying what went out, a resolved conflict and the agent's fix of a red check (fixPort) included. A `gated` run rewrites only the
 * built release's note, as a report that the app stays the published one, and leaves an older
 * release's open. Returns the notices and the releases left open.
 */
export function releaseNotices({ ctx, open = [], failed, gated = false, runDir }) {
  const built = ctx.latestTag;
  if (gated) {
    const head = ctx.head.slice(0, 9);
    const notices = open.includes(built)
      ? [
          {
            level: "info",
            standing: true,
            key: releaseKey(built),
            title: `Paseo fork: branch ${head} passed its checks, the app unchanged`,
            body: `Branch ${head} on upstream ${built} changes only the release job's own files since ${ctx.publishedVersion}, so the job checked and built it and published nothing: your app stays on ${ctx.publishedVersion}, with no update to take.\n\nRun log: ${runDir} on ${HERE}.\n`,
          },
        ]
      : [];
    return { notices, open: open.filter((tag) => tag !== built) };
  }
  const notices = open
    .filter((tag) => tag !== built)
    .map((tag) => ({
      level: "info",
      standing: true,
      key: releaseKey(tag),
      title: `Paseo fork: upstream ${tag} got no fork release, ${built} came out first`,
      body: failed
        ? `Upstream ${built} came out before a fork release of ${tag} passed its checks, so the job builds ${built} now; its own note stands for this one.\n`
        : `Upstream ${built} came out before a fork release of ${tag} passed its checks, so the job built ${built} instead, and ${ctx.version} is out.\n`,
    }));
  if (failed) {
    const { title, body, ask, needs } = failed;
    const notice = { level: "warn", standing: true, key: releaseKey(built), title, body, ask };
    notices.push(needs ? { ...notice, needs } : notice);
    return { notices, open: [built] };
  }
  const fixes = ctx.agentFixed ?? [];
  if (open.includes(built) || ctx.resolvedBy || fixes.length > 0) {
    let conflict = ctx.resolvedBy
      ? ` Upstream ${built} conflicted with the fork's commits, and the conflict agent resolved it before every check passed.`
      : "";
    if (fixes.length > 0) {
      conflict += ` Upstream ${built}'s ${fixes.join(" and ")} refused code in the fork's commits as they stand on it, and the conflict agent fixed it before every check passed.`;
    }
    notices.push({
      level: "info",
      standing: true,
      key: releaseKey(built),
      title: `Paseo fork ${ctx.version} is out on upstream ${built}`,
      body: `The fork release of upstream ${built} passed every check and ${ctx.version} is published; your app takes it at its next update.${conflict}\n\nRun log: ${runDir} on ${HERE}.\n`,
    });
  }
  return { notices, open: [] };
}

// The outcomes of a run that did what it had to.
const DONE = new Set(["published", "retired", "gated"]);

/** Record the run and tell Tim what needs him: a failure, a conflict, a retirement. */
function settle({ outcome, error, ctx, state, runDir }) {
  const stamp = now();
  const next = { ...state, lastCheckAt: stamp, latestUpstream: ctx.latestTag };
  const previous = state.lastPublished?.version ?? "no fork release yet";
  if (outcome === "published") {
    next.lastOkAt = stamp;
    next.lastPublished = {
      version: ctx.version,
      commit: ctx.publishedCommit,
      upstreamTag: ctx.latestTag,
      at: stamp,
    };
    delete next.failure;
    delete next.gated;
    settleNotes(next, releaseNotices({ ctx, open: state.openNotes, runDir }));
    for (const commit of ctx.superseded ?? []) {
      const pulls = commit.pulls.map((pull) => `https://github.com/${UPSTREAM_REPO}/pull/${pull}`);
      queueNotice(next, {
        level: "info",
        key: `superseded ${commit.sha}`,
        title: `Paseo fork ${ctx.version}: "${commit.subject}" left the fork with upstream ${ctx.latestTag}`,
        body: `Upstream ${ctx.latestTag} carries ${pulls.join(", ")}, which the commit names as what replaces it, so the rebase dropped it and ${ctx.version} is built without it. What the commit says about it:\n\n${commit.body}\n`,
      });
    }
    log(`published ${ctx.version}`);
  } else if (outcome === "retired") {
    next.lastOkAt = stamp;
    next.lastPublished = {
      version: ctx.version,
      commit: ctx.publishedCommit,
      upstreamTag: ctx.latestTag,
      at: stamp,
    };
    next.retired = { upstreamTag: ctx.latestTag, handover: ctx.version, at: stamp };
    delete next.failure;
    delete next.gated;
    settleNotes(next, releaseNotices({ ctx, open: state.openNotes, runDir }));
    retireLaunchAgent();
    const handover = `https://github.com/${FORK_REPO}/releases/tag/${ctx.version}`;
    queueNotice(next, {
      level: "info",
      key: `retired ${ctx.latestTag}`,
      title: `Quote is in upstream Paseo ${ctx.latestTag}: your app goes back to stock by itself`,
      body: `Upstream Paseo ${ctx.latestTag} includes the fork's features, so the fork has nothing left to add. Its release job on ${HERE} published one last release, ${ctx.version}: upstream's ${ctx.latestTag}, signed by the fork so your app accepts it, and updating from upstream's releases. Your app installs it at its next update, then stock Paseo ${ctx.latestTag} at the one after, with nothing to do on your side; the daemon and your chats keep running. The job has stopped.\n\nLast release: ${handover}\n`,
    });
    log(`retired on ${ctx.latestTag} with ${ctx.version}`);
  } else if (outcome === "gated") {
    // The head the next run reads as current (decide), the published release left as it is.
    next.gated = { commit: ctx.head, upstreamTag: ctx.latestTag, at: stamp };
    delete next.failure;
    settleNotes(next, releaseNotices({ ctx, open: state.openNotes, gated: true, runDir }));
    log(`gated ${ctx.head.slice(0, 9)}: the app stays ${previous}`);
  } else if (error instanceof NotaryRefused) {
    Object.assign(next, holdForNotary(state, { ctx, refused: error.refused, at: stamp }));
    log(`held: Apple's notary refuses ${NOTARY_PROFILE}, so ${ctx.candidate} waits on Tim's step`);
  } else {
    const { failure, counted } = countFailure(state.failure, {
      candidate: ctx.candidate,
      outside: outcome !== "conflict" && Boolean(error?.outside),
      at: stamp,
    });
    const failed = failureNotice({
      outcome,
      error,
      ctx,
      attempts: failure.attempts,
      counted,
      outsideSince: failure.outsideSince,
      previous,
      runDir,
    });
    failure.step = failed.step;
    next.failure = failure;
    settleNotes(next, releaseNotices({ ctx, open: state.openNotes, failed, runDir }));
    log(`${outcome}: ${failed.title}`);
  }
  deliverNotices(next);
  writeState(next);
  return DONE.has(outcome) ? 0 : 1;
}

/** The release notes go out after whatever waits, and state keeps the releases left open. */
function settleNotes(state, { notices, open }) {
  for (const notice of notices) queueNotice(state, notice);
  if (open.length > 0) state.openNotes = open;
  else delete state.openNotes;
}

function flushPendingNotices(state) {
  if (deliverNotices(state)) writeState(state);
}

/**
 * A listed pull upstream closed without merging never lands, so the feature it carries has
 * lost its way upstream while the job goes on releasing it. Tim gets one notice per pull with
 * the hand step; `state.closedPulls` holds the pulls he was told about. The run goes on as before.
 */
function noticeClosedPulls({ state, options, runDir }) {
  if (options.dryRun) return;
  const reads = UPSTREAM_PULLS.map((pull) => {
    const read = upstreamPull(pull, runDir, { quiet: true });
    if (!read) log(`could not read upstream pull #${pull}`);
    return [pull, read];
  });
  const { untold, told } = closedPulls(reads, state.closedPulls ?? []);
  for (const pull of untold) {
    log(`upstream closed #${pull} without merging it`);
    const delivered = notify({
      level: "warn",
      // The door drops a bare number from a key; glued to a word, it keeps two pulls apart.
      key: `closed pr${pull}`,
      title: `Paseo fork: upstream closed #${pull} without merging it`,
      body: `Upstream closed https://github.com/${UPSTREAM_REPO}/pull/${pull} without merging it, so the fork's feature it carries does not reach upstream through it. The release job goes on rebasing and publishing the fork with that feature, and while #${pull} stays in UPSTREAM_PULLS, upstream merging the fork's other pulls does not retire the fork.\n\nThe hand step: on ${RELEASE_BRANCH}, give the feature's commit the trailer "${UPSTREAM_TRAILER}: none" (in place of "${UPSTREAM_TRAILER}: ${UPSTREAM_REPO}#${pull}" when it has that, added when it has no trailer), and take ${pull} out of UPSTREAM_PULLS in fork/release.mjs. Without the trailer, the handover would drop the feature once upstream merges the other pulls. When upstream carries the change in a pull of its own, put that pull in UPSTREAM_PULLS in place of ${pull} instead.\n\nfork/README.md, Retirement, has the rest.\n`,
    });
    if (delivered) told.push(pull);
  }
  // Kept in order, so the same pulls read in another order are not a change.
  told.sort((left, right) => left - right);
  const before = JSON.stringify(state.closedPulls ?? []);
  if (told.length > 0) state.closedPulls = told;
  else delete state.closedPulls;
  // Written now, so a run that dies in its build does not tell Tim again.
  if (JSON.stringify(told) !== before) writeState(state);
}

/**
 * work(), a failure read as a StepFailure. Null when the build host was away or busy, which is
 * not the candidate's failure: nothing is counted, and the morning brief speaks if it lasts. The
 * run's heavy files go, a signed app kept for its package half aside (keepSigned).
 */
function tryWork({ ctx, options, plan, runDir }) {
  try {
    return { outcome: work({ ctx, options, plan, runDir }), failure: null };
  } catch (error) {
    if (error instanceof HostAway) {
      log(`${error.message}; trying again next hour`);
      return null;
    }
    const failure =
      error instanceof StepFailure ? error : new StepFailure("job", error.stack ?? String(error));
    return { outcome: "failed", failure };
  } finally {
    // A dry run keeps its release files for a look; a real one has published them or failed.
    if (!options.dryRun) dropArtifacts({ host: ctx.host, runDir });
  }
}

/**
 * What this run does (decide): a head the gate passed is current, and --force or --retire makes
 * a current or gate-only head a release.
 */
function planRun({ ctx, options, state, runDir }) {
  ctx.gatedCommit = state.gated?.commit ?? null;
  ctx.toolsOnly =
    ctx.head !== ctx.gatedCommit && onlyToolsChanged(ctx.publishedCommit, ctx.head, { runDir });
  const decided = decide(ctx);
  const again = decided === "current" || decided === "gate";
  return (options.force || options.retire) && again ? "release" : decided;
}

function logPlan(plan, { ctx, options }) {
  const head = ctx.head.slice(0, 9);
  if (options.retire) log(`rehearsing the handover on upstream ${ctx.latestTag}`);
  else if (plan === "rebase")
    log(`upstream ${ctx.latestTag} is out; the branch is on ${ctx.baseTag}`);
  else if (plan === "gate")
    log(`branch ${head} changes only the job's files since ${ctx.publishedVersion}; gate only`);
  else log(`branch ${head} on ${ctx.baseTag} has no release yet`);
}

/**
 * The kept signed app (keepSigned) at a run's start, under the job's lock so no keep is under
 * way: whatever a keep or drop that died or failed mid-way left with no whole record (a zip, its
 * half-copied `.next`, a record, the ref) goes, so it never outlives the next run (ALM-7536); and
 * once the run knows its candidate, a kept app for another goes too, as a new head or upstream
 * release builds anew (ALM-7529). The kept record when it stays, else null.
 */
export function settleKept(candidate = null) {
  const kept = readKept();
  if (kept && (candidate === null || kept.candidate === candidate)) return kept;
  if (kept) {
    const gone = `${kept.candidate} is no longer the candidate`;
    log(`dropping the kept signed ${kept.version}: ${gone}`);
  } else {
    const files = [KEPT_SIGNED, `${KEPT_SIGNED}.next`, KEPT_RECORD].some((file) =>
      existsSync(file),
    );
    const ref = spawnSync("git", ["rev-parse", "-q", "--verify", KEPT_SIGNED_REF], {
      cwd: BUILD,
      stdio: "ignore",
    });
    if (files || ref.status === 0) log("dropping a kept signed app left with no whole record");
  }
  dropKept();
  return null;
}

/**
 * A run's exit from what tryWork gave. A build host busy or away (null) exits 0, as the Live-open
 * wait does: nothing failed and nothing is counted, so launchd and Tim's Jobs page say failed only
 * for a run that failed (ALM-8000); a host away for long still speaks in the morning brief, as no
 * lastCheckAt is written. A dry run exits on its outcome, 1 with the host away, as it proved
 * nothing a hand run asks of it; a real one as `settleRun` gives.
 */
export function triedExit(tried, { dryRun, settleRun }) {
  if (!tried) return dryRun ? 1 : 0;
  if (dryRun) return DONE.has(tried.outcome) ? 0 : 1;
  return settleRun(tried);
}

/** One run past the lock: poll, decide, and do the work if there is any. */
function runOnce(options, state) {
  if (!existsSync(path.join(BUILD, ".git"))) {
    log(`no build clone at ${BUILD}; run fork/install.sh`);
    return 1;
  }
  const runDir = path.join(RUNS, now().replaceAll(":", "-"));
  mkdirSync(runDir, { recursive: true });
  // A zip or ref an earlier run left with no record goes before anything can fail (settleKept).
  if (!options.dryRun) settleKept();
  let ctx;
  try {
    ctx = poll(options, runDir);
  } catch (error) {
    // GitHub or the network. No state change: the morning brief speaks if it lasts.
    log(`could not poll: ${error.message}`);
    return 1;
  }
  noticeClosedPulls({ state, options, runDir });
  ctx.candidate = `${ctx.latestTag}@${ctx.head}`;
  if (!options.dryRun) settleKept(ctx.candidate);
  const plan = planRun({ ctx, options, state, runDir });
  const skip = !options.dryRun && shouldSkipCandidate(state.failure, ctx.candidate);
  if (plan === "current" || skip) {
    rmSync(runDir, { recursive: true, force: true });
    if (skip) log(`${ctx.candidate} failed ${MAX_ATTEMPTS} runs; waiting for a change`);
    if (!options.dryRun)
      writeState({ ...state, lastCheckAt: now(), latestUpstream: ctx.latestTag });
    return 0;
  }
  if (!options.dryRun && liveIsOpen()) {
    // Nothing counted and nothing failed: the same candidate is tried the next hour.
    rmSync(runDir, { recursive: true, force: true });
    log(`Ableton Live is open; ${ctx.candidate} waits for an hour without it`);
    writeState({ ...state, lastCheckAt: now(), latestUpstream: ctx.latestTag });
    return 0;
  }
  logPlan(plan, { ctx, options });
  pruneRuns();
  const tried = tryWork({ ctx, options, plan, runDir });
  // Once more, now a dry run has its release files: the older dry run's go (ALM-5078).
  pruneRuns();
  if (tried && options.dryRun) {
    const { outcome, failure } = tried;
    log(`dry run: ${outcome}${failure ? ` at ${failure.step}: ${failure.message}` : ""}`);
  }
  return triedExit(tried, {
    dryRun: options.dryRun,
    settleRun: ({ outcome, failure }) => settle({ outcome, error: failure, ctx, state, runDir }),
  });
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  mkdirSync(RUNS, { recursive: true });
  if (!acquireLock()) {
    log("an earlier run is still going");
    return 0;
  }
  try {
    const state = readState();
    // A notice the door could not take goes out first, a retired job's last one included.
    if (!options.dryRun) flushPendingNotices(state);
    if (state.retired) {
      log(`retired on ${state.retired.upstreamTag}; nothing to do`);
      return 0;
    }
    return runOnce(options, state);
  } catch (error) {
    log(`failed: ${error.stack ?? error}`);
    return 1;
  } finally {
    unlinkSync(LOCK_FILE);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode, ...rest] = process.argv.slice(2);
  if (mode === "--build-host") {
    // The build host's half, started over ssh by the signing Mac's run (runHostPhase).
    process.exitCode = hostPhase(rest[0], rest[1]);
  } else if (mode === "--seat-gate") {
    // The checks on a px box, started through lane-test-seat by the signing Mac's run (checkOnSeat).
    process.exitCode = seatGate(rest[0], rest[1]);
  } else if (mode === "--edit-todo") {
    // git's sequence editor for a rebase that drops superseded commits (rebaseOnto).
    const drop = (process.env.PASEO_FORK_DROP ?? "").split(",").filter(Boolean);
    writeFileSync(rest[0], dropFromTodo(readFileSync(rest[0], "utf8"), drop));
  } else {
    process.exitCode = main();
  }
}
