import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  appChanges,
  branchSpecs,
  browserDropped,
  browserShards,
  buildArgs,
  checkFeed,
  checkoutCandidate,
  checkScope,
  closedPulls,
  CONFLICT_AGENT_TOOLS,
  compareStableTags,
  conflictAgentArgs,
  conflictPrompt,
  countFailure,
  decide,
  deliverArgs,
  dropFromTodo,
  failureNotice,
  feedSetInCode,
  featureSubjects,
  forkOnlySubjects,
  forkVersion,
  gateSteps,
  HERE,
  hereName,
  holdForNotary,
  hostLine,
  hostProbe,
  FIX_AGENT_TOOLS,
  fixAgentArgs,
  fixPrompt,
  lintFiles,
  liveIsOpen,
  maxSeat,
  newMarks,
  nextForkNumber,
  nodeMajorFromWorkflow,
  notaryOutside,
  notaryRefusal,
  notaryRefused,
  onlyToolsChanged,
  OUTSIDE_STEPS,
  parseStableTag,
  pruneRuns,
  pathsOutsideScope,
  queueNotice,
  readKeptRebase,
  releaseFileNames,
  releaseFilesProblem,
  releaseKey,
  releaseNotices,
  retriedPasses,
  seatArgs,
  seatLimitMs,
  seatNode,
  signedBy,
  sameRequirement,
  shellLine,
  shouldSkipCandidate,
  skipPattern,
  stageResolved,
  supersededBy,
  TOOLS_PARTS,
  topLevelParts,
  typeFiles,
  triedExit,
  UPSTREAM_FLAKES,
  flakesOn,
  flakeBlobs,
  staleFlakesNote,
  withoutTrailers,
} from "./release.mjs";
import {
  FORK_IDENTITY,
  designatedRequirement,
  optionsFromPlan,
  sign as signHook,
  signPlan,
} from "./sign-mac.cjs";

test("only plain vX.Y.Z tags are stable", () => {
  assert.deepEqual(parseStableTag("v0.11.4"), [0, 11, 4]);
  assert.equal(parseStableTag("v0.12.0-beta.2"), null);
  assert.equal(parseStableTag("desktop-macos-v0.12.0-beta.1"), null);
  assert.equal(parseStableTag("0.11.4-fork.1"), null);
});

test("stable tags compare numerically", () => {
  assert.ok(compareStableTags("v0.12.0", "v0.11.4") > 0);
  assert.ok(compareStableTags("v0.11.10", "v0.11.9") > 0);
  assert.equal(compareStableTags("v0.11.4", "v0.11.4"), 0);
});

test("fork builds of one upstream release count up from 1", () => {
  assert.equal(forkVersion("v0.11.4", 1), "0.11.4-fork.1");
  assert.equal(nextForkNumber("v0.11.4", []), 1);
  assert.equal(nextForkNumber("v0.11.4", ["0.11.4-fork.1", "0.11.4-fork.9", "0.11.4-fork.10"]), 11);
  assert.equal(nextForkNumber("v0.11.5", ["0.11.4-fork.3"]), 1);
  assert.equal(nextForkNumber("v0.11.4", ["0.11.40-fork.2", "0.11.4-fork.x"]), 1);
});

test("a run rebases on a newer upstream release and releases an unpublished head", () => {
  const base = { latestTag: "v0.11.4", baseTag: "v0.11.4", head: "abc" };
  assert.equal(decide({ ...base, publishedCommit: "abc" }), "current");
  assert.equal(decide({ ...base, publishedCommit: "old" }), "release");
  assert.equal(decide({ ...base, publishedCommit: null }), "release");
  assert.equal(decide({ ...base, latestTag: "v0.11.5", publishedCommit: "abc" }), "rebase");
  // upstream took its release back: the fork's release stands until upstream catches up
  assert.equal(decide({ ...base, latestTag: "v0.11.3", publishedCommit: "old" }), "current");
});

test("a head that changes only the job's own files runs the gate once, and never on a new tag", () => {
  const base = { latestTag: "v0.11.4", baseTag: "v0.11.4", head: "abc", publishedCommit: "old" };
  assert.equal(decide({ ...base, toolsOnly: true }), "gate");
  assert.equal(decide({ ...base, toolsOnly: true, gatedCommit: "abc" }), "current");
  assert.equal(decide({ ...base, toolsOnly: true, gatedCommit: "older" }), "gate");
  assert.equal(decide({ ...base, toolsOnly: false, gatedCommit: "older" }), "release");
  assert.equal(decide({ ...base, latestTag: "v0.11.5", toolsOnly: true }), "rebase");
});

const JOB = readFileSync(fileURLToPath(new URL("./release.mjs", import.meta.url)), "utf8");

/** release.mjs with `from` replaced by `to` once, where `from` stands once. */
function jobWith(from, to, text = JOB) {
  assert.equal(text.split(from).length, 2, `once in release.mjs: ${from}`);
  return text.replace(from, to);
}

test("release.mjs reads as its declarations, every one of the job's own parts one of them", () => {
  const parts = topLevelParts(JOB);
  const declared = [...JOB.matchAll(/^(?:export )?(?:async )?(?:function|const|class) (\w+)/gm)];
  assert.deepEqual(
    declared.map(([, name]) => name).filter((name) => !parts.has(name)),
    [],
  );
  assert.deepEqual(
    [...TOOLS_PARTS].filter((name) => !parts.has(name)),
    [],
  );
  // the conflict prompt's lines in column 0 stay in its template literal
  assert.match(parts.get("conflictPrompt"), /End your reply with one line/);
  assert.deepEqual(appChanges(JOB, JOB), []);
});

test("a change to the job's own parts or comments changes no app, one to its build or release does", () => {
  const retry = jobWith(`"--retry=1"`, `"--retry=2"`);
  assert.deepEqual(appChanges(JOB, retry), []);
  const flakes = jobWith(
    `export const UPSTREAM_FLAKES = [\n`,
    `export const UPSTREAM_FLAKES = [\n  { name: "another flake", tag: "v0.20.2" },\n`,
  );
  assert.deepEqual(appChanges(JOB, flakes), []);
  const retagged = jobWith(
    `trigger is visible",\n    tag: "v0.20.1",`,
    `trigger is visible",\n    tag: "v0.20.2",`,
  );
  assert.deepEqual(appChanges(JOB, retagged), []);
  const reblobbed = jobWith(`"a9319e806546bde793197afca292ae9e7a9de8d6"`, `"${"0".repeat(40)}"`);
  assert.deepEqual(appChanges(JOB, reblobbed), []);
  const pattern = jobWith("return `^(?!.*(?:", "return `^(?!(?:");
  assert.deepEqual(appChanges(JOB, pattern), []);
  const comment = jobWith("// The fork's own commits", "// The fork's very own commits");
  assert.deepEqual(appChanges(JOB, comment), []);
  const prompt = jobWith("End your reply with one line", "End your answer with one line");
  assert.deepEqual(appChanges(JOB, prompt), []);
  assert.deepEqual(
    appChanges(JOB, jobWith(`"-c.publish.channel=latest"`, `"-c.publish.channel=beta"`)),
    ["feedConfig"],
  );
  assert.deepEqual(appChanges(JOB, jobWith(`"-c.mac.identity=-"`, `"-c.mac.identity=X"`)), [
    "buildArgs",
  ]);
  assert.deepEqual(appChanges(JOB, jobWith(`"1h",`, `"2h",`)), ["notarize"]);
  // a statement that is no declaration, here an import, changes the app
  const imported = jobWith(
    `import os from "node:os";`,
    `import os from "node:os";\nimport fs from "node:fs";`,
  );
  assert.deepEqual(appChanges(JOB, imported), ['statement: import fs from "node:fs";']);
  // an app part renamed away is a change too
  const renamed = jobWith("function feedConfig(owner) {", "function updateFeed(owner) {");
  assert.ok(appChanges(JOB, renamed).includes("feedConfig"));
  // the build host's environment is the app's
  const env = jobWith("LANG=en_US.UTF-8", "LANG=C");
  assert.deepEqual(appChanges(JOB, env), ["runHostPhase"]);
});

test("a new part is the app's until the job lists it, and listing an old part lets no change pass", () => {
  const helper = jobWith(
    "function gate({ runDir, env, specs, tag }) {",
    "function gateHelper() {\n  return 1;\n}\n\nfunction gate({ runDir, env, specs, tag }) {",
  );
  assert.deepEqual(appChanges(JOB, helper), ["gateHelper"]);
  const list = "export const TOOLS_PARTS = new Set([";
  assert.deepEqual(appChanges(JOB, jobWith(list, `${list}\n  "gateHelper",`, helper)), []);
  const feed = jobWith(`"-c.publish.channel=latest"`, `"-c.publish.channel=beta"`);
  assert.deepEqual(appChanges(JOB, jobWith(list, `${list}\n  "feedConfig",`, feed)), [
    "feedConfig",
  ]);
  // once listed in the published text, a part is the job's own
  const listed = jobWith(list, `${list}\n  "gateHelper",`, helper);
  const changedHelper = jobWith(
    "  return 1;\n}\n\nfunction gate(",
    "  return 2;\n}\n\nfunction gate(",
    listed,
  );
  assert.deepEqual(appChanges(listed, changedHelper), []);
});

test("a backtick outside a template literal makes release.mjs a change as a whole", () => {
  const at = "function shellLine(words) {";
  const tick = jobWith(at, `${at}\n  const tick = /\x60/;`);
  assert.deepEqual(appChanges(JOB, tick), ["release.mjs, read as a whole"]);
  const escaped = jobWith(at, `${at}\n  const tick = /\\x60/;`);
  assert.deepEqual(appChanges(JOB, escaped), []);
});

test("a head ships the published app when it changes only the job's own files, release.mjs's app parts aside", (t) => {
  const { repo, write, commit } = upstreamRepo(t);
  const rev = () =>
    spawnSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).stdout.trim();
  write("packages/app/src/feature.tsx", "a feature\n");
  write("fork/release.mjs", JOB);
  write("fork/sign-mac.cjs", "the signing\n");
  write("fork/README.md", "the job\n");
  commit("feat(app): a feature, and the job");
  const published = rev();
  write("fork/README.md", "the job, said better\n");
  write("fork/release.test.mjs", "a test\n");
  write("fork/release.mjs", jobWith(`"--retry=1"`, `"--retry=2"`));
  commit("fork: the job's own files");
  const tools = rev();
  assert.equal(onlyToolsChanged(published, tools, { cwd: repo }), true);
  write("paseo.json", '{ "worktree": { "setup": [] } }\n');
  commit("fork: no worktree setup");
  assert.equal(onlyToolsChanged(published, rev(), { cwd: repo }), true);
  write("fork/release.mjs", jobWith(`"-c.publish.channel=latest"`, `"-c.publish.channel=beta"`));
  commit("fork: the update feed");
  assert.equal(onlyToolsChanged(published, rev(), { cwd: repo }), false);
  write("fork/release.mjs", JOB);
  write("fork/sign-mac.cjs", "the signing, changed\n");
  commit("fork: the signing");
  assert.equal(onlyToolsChanged(published, rev(), { cwd: repo }), false);
  write("fork/sign-mac.cjs", "the signing\n");
  write("packages/app/src/feature.tsx", "a feature, changed\n");
  commit("feat(app): the feature changed");
  assert.equal(onlyToolsChanged(published, rev(), { cwd: repo }), false);
  write("packages/app/src/feature.tsx", "a feature\n");
  write("fork/helper.mjs", "a new file of the job's\n");
  commit("fork: a new file");
  assert.equal(onlyToolsChanged(published, rev(), { cwd: repo }), false);
  assert.equal(onlyToolsChanged(published, published, { cwd: repo }), false);
  assert.equal(onlyToolsChanged(null, tools, { cwd: repo }), false);
  assert.equal(onlyToolsChanged("0".repeat(40), tools, { cwd: repo }), false);
});

test("only the newest run with heavy files keeps them, and twenty run folders stay", (t) => {
  const runs = mkdtempSync(path.join(os.tmpdir(), "fork-runs-"));
  t.after(() => rmSync(runs, { recursive: true, force: true }));
  const make = (name, files) => {
    mkdirSync(path.join(runs, name));
    writeFileSync(path.join(runs, name, "job.log"), "");
    for (const file of files) {
      if (file === "release") mkdirSync(path.join(runs, name, file));
      else writeFileSync(path.join(runs, name, file), "");
    }
  };
  const has = (name, file) => existsSync(path.join(runs, name, file));
  // two folders past twenty, a dry run, a later dry run, a real run settled, and this run
  make("2026-11-01T00-00-00", ["release"]);
  make("2026-11-01T01-00-00", []);
  for (let hour = 10; hour < 26; hour++) make(`2026-11-02T${hour}-00-00`, []);
  make("2026-11-03T00-00-00", ["release", "signed-app.zip"]);
  make("2026-11-03T01-00-00", ["release", "unsigned-app.zip", "check"]);
  make("2026-11-03T02-00-00", []);
  make("2026-11-03T03-00-00", []);
  pruneRuns(runs);
  assert.equal(readdirSync(runs).length, 20);
  assert.equal(has("2026-11-01T00-00-00", "job.log"), false);
  assert.equal(has("2026-11-03T00-00-00", "release"), false);
  assert.equal(has("2026-11-03T00-00-00", "signed-app.zip"), false);
  assert.equal(has("2026-11-03T00-00-00", "job.log"), true);
  for (const file of ["release", "unsigned-app.zip", "check", "job.log"]) {
    assert.equal(has("2026-11-03T01-00-00", file), true, file);
  }
  // a run with no heavy files leaves the last dry run's alone; one with them takes its place
  pruneRuns(runs);
  assert.equal(has("2026-11-03T01-00-00", "release"), true);
  make("2026-11-03T04-00-00", ["release"]);
  pruneRuns(runs);
  assert.equal(has("2026-11-03T01-00-00", "release"), false);
  assert.equal(has("2026-11-03T01-00-00", "unsigned-app.zip"), false);
  assert.equal(has("2026-11-03T04-00-00", "release"), true);
});

test("the fork's own commits are told apart from its features", () => {
  assert.deepEqual(
    featureSubjects([
      "feat(app): quote a selection of an agent message into the composer",
      "fork: publish desktop updates to the fork's releases",
      "fork: the release job",
    ]),
    ["feat(app): quote a selection of an agent message into the composer"],
  );
});

test("a fork release changes the app, the build config, the smoke deadline, the update feed, the daemon version check and paseo.json only", () => {
  assert.deepEqual(
    pathsOutsideScope([
      "packages/app/src/panels/agent-panel.tsx",
      "packages/desktop/electron-builder.yml",
      "packages/desktop/e2e/packaged-app-smoke.js",
      "packages/desktop/src/features/app-update-feed.ts",
      "packages/desktop/src/features/auto-updater.ts",
      "packages/desktop/src/features/auto-updater.test.ts",
      "packages/desktop/src/features/app-update-service.ts",
      "packages/desktop/src/daemon/daemon-manager.ts",
      "packages/desktop/src/daemon/daemon-manager.test.ts",
      "packages/desktop/src/daemon/runtime-paths.ts",
      "fork/release.mjs",
      "paseo.json",
      "packages/server/paseo.json",
      "packages/server/src/server/session.ts",
      "packages/protocol/src/messages.ts",
      "packages/server/src/server/index.ts",
      "packages/server/src/server/session.test.ts",
      "packages/server/src/server/agent/agent-manager.test.ts",
      "packages/desktop/src/main.ts",
      "packages/desktop/e2e/browser-tabs.e2e.mjs",
      "package-lock.json",
    ]),
    [
      "packages/desktop/src/features/app-update-service.ts",
      "packages/desktop/src/daemon/runtime-paths.ts",
      "packages/server/paseo.json",
      "packages/server/src/server/session.ts",
      "packages/protocol/src/messages.ts",
      "packages/server/src/server/index.ts",
      "packages/server/src/server/session.test.ts",
      "packages/server/src/server/agent/agent-manager.test.ts",
      "packages/desktop/src/main.ts",
      "packages/desktop/e2e/browser-tabs.e2e.mjs",
      "package-lock.json",
    ],
  );
});

const BROWSER = "packages/app/e2e/browser";

/** A throwaway repo with upstream's tag v0.11.4 on three browser specs. */
function upstreamRepo(t) {
  const repo = mkdtempSync(path.join(os.tmpdir(), "fork-specs-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args) => {
    const config = {
      "user.name": "fork",
      "user.email": "fork@example.invalid",
      "commit.gpgsign": "false",
      "tag.gpgsign": "false",
      "core.hooksPath": "/dev/null",
    };
    const flags = Object.entries(config).flatMap(([key, value]) => ["-c", `${key}=${value}`]);
    const result = spawnSync("git", [...flags, ...args], { cwd: repo, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  };
  const write = (file, text) => {
    mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    writeFileSync(path.join(repo, file), text);
  };
  const commit = (message) => {
    git("add", "-A");
    git("commit", "-q", "-m", message);
  };
  git("init", "-q");
  write(`${BROWSER}/untouched.spec.ts`, "upstream's spec\n");
  write(`${BROWSER}/changed.spec.ts`, "upstream's spec, which a feature changes\n");
  write(`${BROWSER}/removed.spec.ts`, "upstream's spec, which a feature removes\n");
  commit("upstream");
  git("tag", "v0.11.4");
  return { repo, git, write, commit };
}

test("the gate runs every browser spec the branch adds or changes on upstream's tag", (t) => {
  const { repo, write, commit } = upstreamRepo(t);
  write(`${BROWSER}/changed.spec.ts`, "the feature's change\n");
  write(`${BROWSER}/added.spec.ts`, "the feature's spec\n");
  write(`${BROWSER}/added.real.spec.ts`, "a spec that needs a real provider\n");
  write("packages/app/e2e/support/helpers/added.ts", "a helper\n");
  write("packages/app/src/added.spec.ts", "a spec outside the browser folder\n");
  rmSync(path.join(repo, BROWSER, "removed.spec.ts"));
  commit("feat(app): a feature");
  assert.deepEqual(branchSpecs("v0.11.4", { cwd: repo }), [
    "e2e/browser/added.spec.ts",
    "e2e/browser/changed.spec.ts",
  ]);
});

test("a branch that changes the app with no browser spec fails, one that leaves it alone runs none", (t) => {
  const { repo, git, write, commit } = upstreamRepo(t);
  git("checkout", "-q", "-b", "app", "v0.11.4");
  write("packages/app/src/feature.tsx", "a feature with no browser spec\n");
  write(`${BROWSER}/added.real.spec.ts`, "a spec that needs a real provider\n");
  commit("feat(app): a feature");
  assert.throws(() => branchSpecs("v0.11.4", { cwd: repo }), /adds or changes no browser spec/);
  git("checkout", "-q", "-b", "server", "v0.11.4");
  write("packages/server/src/server/session.ts", "a server change\n");
  commit("fix(server): a server change");
  assert.deepEqual(branchSpecs("v0.11.4", { cwd: repo }), []);
});

/**
 * Sets git's default for `key` over any global config for the test, so a host's own setting cannot
 * make the read before the fix pass; `-c` still outranks it.
 */
function pinGitDefault(t, key, value) {
  const pinned = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: key, GIT_CONFIG_VALUE_0: value };
  const saved = Object.fromEntries(Object.keys(pinned).map((name) => [name, process.env[name]]));
  Object.assign(process.env, pinned);
  t.after(() => {
    for (const [name, before] of Object.entries(saved)) {
      if (before === undefined) delete process.env[name];
      else process.env[name] = before;
    }
  });
}

test("the scope step reads a non-ASCII path whole, in the app or outside it", (t) => {
  pinGitDefault(t, "core.quotePath", "true");
  const { repo, write, commit } = upstreamRepo(t);
  write("packages/app/src/caf\u00e9.tsx", "an app file git would quote\n");
  commit("feat(app): a feature");
  assert.doesNotThrow(() => checkScope("v0.11.4", { cwd: repo }));
  write("packages/server/src/s\u00fc\u00df.ts", "a server file git would quote\n");
  commit("fix(server): a server change");
  assert.throws(
    () => checkScope("v0.11.4", { cwd: repo }),
    (error) => error.message.endsWith(": packages/server/src/s\u00fc\u00df.ts"),
  );
});

test("the scope step names the path a file moved into the app left", (t) => {
  pinGitDefault(t, "diff.renames", "true");
  const { repo, git, write, commit } = upstreamRepo(t);
  write("packages/server/src/server/session.ts", "upstream's server code\n");
  commit("upstream's server");
  git("tag", "v0.11.5");
  mkdirSync(path.join(repo, "packages/app/src"), { recursive: true });
  git("mv", "packages/server/src/server/session.ts", "packages/app/src/session.ts");
  commit("feat(app): the server's session, moved into the app");
  assert.throws(
    () => checkScope("v0.11.5", { cwd: repo }),
    (error) => error.message.endsWith(": packages/server/src/server/session.ts"),
  );
});

test("a feed set in the desktop app's code is named, and one left to the build passes", () => {
  const feedFile = "packages/desktop/src/features/app-update-feed.ts";
  const caller = "packages/desktop/src/features/auto-updater.ts";
  const sets = '  if (repository) updater.setFeedURL({ provider: "github", ...repository });\n';
  const keeps = "    configureAppUpdateFeed(autoUpdater, input.releaseChannel, null);\n";
  const upstream = "    configureAppUpdateFeed(autoUpdater, input.releaseChannel);\n";
  assert.deepEqual(
    feedSetInCode([
      { file: feedFile, text: sets },
      {
        file: caller,
        text: `import { configureAppUpdateFeed } from "./app-update-feed.js";\n${keeps}`,
      },
    ]),
    [],
  );
  // Upstream's own call, as v0.22.0 brought it, and a feed set anywhere but the feed's file.
  assert.deepEqual(
    feedSetInCode([
      { file: feedFile, text: sets },
      { file: caller, text: `// the updater\n${upstream}` },
      { file: "packages/desktop/src/main.ts", text: "\n\nautoUpdater.setFeedURL(feed);\n" },
    ]),
    [`${caller}:2`, "packages/desktop/src/main.ts:3"],
  );
  // The feed's own file: its type's member and its guarded call pass, an unguarded call does not.
  const member = '    setFeedURL(options: { provider: "github"; owner: string }): void;\n';
  assert.deepEqual(
    feedSetInCode([{ file: feedFile, text: `${member}${sets}  updater.setFeedURL(NIGHTLY);\n` }]),
    [`${feedFile}:3`],
  );
  const declared = "export function configureAppUpdateFeed(\n";
  const inner = "  configureAppUpdateFeed(updater, channel);\n";
  assert.deepEqual(feedSetInCode([{ file: feedFile, text: `${declared}${sets}${inner}` }]), [
    `${feedFile}:3`,
  ]);
});

test("the feed step reads the desktop app's source at the head, tests left out", (t) => {
  const { repo, write, commit } = upstreamRepo(t);
  const features = "packages/desktop/src/features";
  write(`${features}/auto-updater.ts`, "configureAppUpdateFeed(autoUpdater, channel, null);\n");
  write(`${features}/app-update-feed.test.ts`, "updater.setFeedURL(options);\n");
  commit("fork: the feed stays the build's");
  assert.doesNotThrow(() => checkFeed({ cwd: repo }));
  write(`${features}/auto-updater.ts`, "configureAppUpdateFeed(autoUpdater, channel);\n");
  commit("upstream's port");
  assert.throws(
    () => checkFeed({ cwd: repo }),
    (error) => error.message.endsWith(`: ${features}/auto-updater.ts:1`),
  );
});

test("a feature whose Upstream trailer is none is fork-only", () => {
  assert.deepEqual(
    forkOnlySubjects([
      "feat(app): quote a selection of an agent message into the composer\t",
      "fix(server): naming stays on a custom provider\tnone",
      "fork: the release job\t",
      "feat(app): another feature\tgetpaseo/paseo#9000",
      "fix(server): spelled differently\t None ",
    ]),
    ["fix(server): naming stays on a custom provider", "fix(server): spelled differently"],
  );
});

test("a pull upstream closed without merging is told once, and again only after a reopen", () => {
  const open = { state: "open", merged: false };
  const merged = { state: "closed", merged: true };
  const closed = { state: "closed", merged: false };
  assert.deepEqual(
    closedPulls([
      [7176, open],
      [7313, merged],
    ]),
    { untold: [], told: [] },
  );
  assert.deepEqual(
    closedPulls([
      [7176, open],
      [7313, closed],
    ]),
    { untold: [7313], told: [] },
  );
  assert.deepEqual(closedPulls([[7313, closed]], [7313]), { untold: [], told: [7313] });
  // a read that failed keeps what was told, and tells nothing new
  assert.deepEqual(
    closedPulls(
      [
        [7176, null],
        [7313, null],
      ],
      [7313],
    ),
    { untold: [], told: [7313] },
  );
  // reopened: forgotten, so closing it again is told again
  assert.deepEqual(closedPulls([[7313, open]], [7313]), { untold: [], told: [] });
  // a pull taken out of UPSTREAM_PULLS is not read, and drops out of what was told
  assert.deepEqual(closedPulls([[7176, open]], [7313]), { untold: [], told: [] });
});

test("a candidate is skipped after three failed runs, not before", () => {
  const failure = { candidate: "v0.11.4@abc", attempts: 2 };
  assert.equal(shouldSkipCandidate(failure, "v0.11.4@abc"), false);
  assert.equal(shouldSkipCandidate({ ...failure, attempts: 3 }, "v0.11.4@abc"), true);
  assert.equal(shouldSkipCandidate({ ...failure, attempts: 3 }, "v0.11.5@abc"), false);
  assert.equal(shouldSkipCandidate(undefined, "v0.11.4@abc"), false);
});

test("a failure outside the branch counts only after a day of them, the branch's own at once", () => {
  const candidate = "v0.13.2@abc";
  const hour = (h) => new Date(Date.UTC(2026, 9, 26, 10) + h * 3_600_000).toISOString();
  const outside = { candidate, outside: true };
  // GitHub or the notary down for a day: every hourly run is tried, none counted
  let failure;
  for (let h = 0; h < 24; h += 1) {
    const run = countFailure(failure, { ...outside, at: hour(h) });
    assert.equal(run.counted, false, `hour ${h}`);
    failure = run.failure;
  }
  assert.equal(failure.attempts, 0);
  assert.equal(failure.outsideSince, hour(0));
  assert.equal(shouldSkipCandidate(failure, candidate), false);
  // a fault that lasts counts from the day on, and holds the candidate three runs later
  for (let h = 24; h < 27; h += 1) {
    const run = countFailure(failure, { ...outside, at: hour(h) });
    assert.equal(run.counted, true, `hour ${h}`);
    failure = run.failure;
  }
  assert.equal(failure.attempts, 3);
  assert.equal(shouldSkipCandidate(failure, candidate), true);

  // the branch's own failure counts at once and ends a run of outside ones
  let mixed = countFailure(undefined, { ...outside, at: hour(0) }).failure;
  mixed = countFailure(mixed, { candidate, outside: false, at: hour(1) });
  assert.equal(mixed.counted, true);
  assert.equal(mixed.failure.attempts, 1);
  assert.equal(mixed.failure.outsideSince, undefined);
  const again = countFailure(mixed.failure, { ...outside, at: hour(30) });
  assert.equal(again.counted, false);
  assert.equal(again.failure.outsideSince, hour(30));

  // a new candidate starts over; a record from before outsideSince keeps its count
  const fresh = countFailure(failure, { candidate: "v0.13.2@def", outside: true, at: hour(40) });
  assert.deepEqual(fresh.failure, {
    candidate: "v0.13.2@def",
    attempts: 0,
    outsideSince: hour(40),
    at: hour(40),
  });
  const old = countFailure({ candidate, attempts: 2, step: "lint" }, { ...outside, at: hour(0) });
  assert.equal(old.failure.attempts, 2);
  assert.equal(old.counted, false);

  assert.deepEqual([...OUTSIDE_STEPS].sort(), ["github", "notarize", "publish", "push"]);
});

test("a notarize Apple answered Invalid is the app's, one the notary never finished is the notary's", () => {
  assert.equal(notaryOutside("id: 1\n  status: Invalid\n"), false);
  assert.equal(notaryOutside("id: 1\n  status: Rejected\n"), false);
  assert.equal(notaryOutside("id: 1\n  status: In Progress\nTimeout of 1h reached"), true);
  assert.equal(notaryOutside("Error: HTTP status code: 503"), true);
  assert.equal(notaryOutside(""), true);
});

const REFUSED_401 =
  "Conducting pre-submission checks for notarize.zip and initiating connection to the Apple notary service...\nError: HTTP status code: 401. Invalid credentials. Username or password is incorrect. Use the app-specific password generated at appleid.apple.com. Ensure that all authentication arguments are correct.";

test("a notary that refuses the profile's sign-in is Tim's step, never the notary down", () => {
  assert.equal(notaryRefused(REFUSED_401), true);
  assert.equal(
    notaryRefused("Error: HTTP status code: 403. A required agreement is missing"),
    true,
  );
  assert.equal(notaryRefused("Error: HTTP status code: 503"), false);
  assert.equal(notaryRefused("Error: HTTP status code: 4011"), false);
  assert.equal(notaryRefused(""), false);
  // so a 401 at notarize counts at once instead of a day of rebuilds
  assert.equal(notaryOutside(REFUSED_401), false);
  assert.equal(notaryOutside("Error: HTTP status code: 403. Forbidden"), false);
});

test("the notary is asked before the build with the job's profile; only a refusal holds the run", () => {
  const calls = [];
  const fake =
    (status, stdout, stderr = "") =>
    (cmd, args) => {
      calls.push([cmd, ...args]);
      return { status, stdout, stderr };
    };
  assert.equal(notaryRefusal(fake(1, "", REFUSED_401)), REFUSED_401);
  assert.deepEqual(calls[0], [
    "/usr/bin/xcrun",
    "notarytool",
    "history",
    "--keychain-profile",
    "substrate-notary",
  ]);
  assert.equal(notaryRefusal(fake(0, "Successfully received submission history.")), null);
  // Apple down or no answer: the build goes ahead and its notarize step retries
  assert.equal(notaryRefusal(fake(1, "", "Error: HTTP status code: 503")), null);
  assert.equal(notaryRefusal(fake(null, "", "")), null);
  // a 401 in the history's own text with a zero exit is no refusal
  assert.equal(notaryRefusal(fake(0, "name: HTTP status code: 401")), null);
});

test("behind the release program the notary is asked by its notary-check; only Apple's refusal holds", () => {
  const program = ["sudo", "-n", "-u", "release", "/x/substrate-release"];
  const calls = [];
  const answer =
    (status, stderr = "") =>
    (cmd, args) => {
      calls.push([cmd, ...args]);
      return { status, stdout: "", stderr };
    };
  assert.equal(notaryRefusal(answer(1, REFUSED_401), program), REFUSED_401);
  assert.deepEqual(calls[0], [...program, "notary-check"]);
  assert.equal(notaryRefusal(answer(0, "notary: Apple takes the profile"), program), null);
  // another of its steps holds the keychain: no refusal, the build goes ahead
  assert.equal(notaryRefusal(answer(75, "another step holds the hold"), program), null);
  // a refusal of sudo's or the program's own is no word of Apple's on the profile
  assert.equal(notaryRefusal(answer(1, "sudo: a password is required"), program), null);
});

test("behind the release program a refused notary login is Tim's new App Store Connect key", () => {
  const ctx = { latestTag: "v0.14.0", candidate: "v0.14.0 abc" };
  const at = "2026-10-29T13:40:00.000Z";
  const program = ["sudo", "-n", "-u", "release", "/x/substrate-release"];
  const [mini1] = holdForNotary({}, { ctx, refused: REFUSED_401, at, program }).pendingNotices;
  assert.equal(
    mini1.ask,
    "Import a new App Store Connect key into mini1's release account, so Apple's notary lets substrate-notary in and the Paseo fork builds upstream v0.14.0",
  );
  assert.match(mini1.body, /substrate-release import asc-key/);
  assert.doesNotMatch(mini1.body, /Your step: make a new app-specific password/);
  // an agreement waiting is the same step wherever the job runs
  const agreement = "Error: HTTP status code: 403. A required agreement is missing";
  const [waits] = holdForNotary({}, { ctx, refused: agreement, at, program }).pendingNotices;
  assert.match(waits.ask, /^Accept the Apple Developer agreement/);
});

test("the release program's sign gets the zip on stdin, its answer kept, its busy exit no failure", (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "fork-signed-by-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const program = ["sudo", "-n", "-u", "release", "/x/substrate-release"];
  const sent = path.join(root, "sent.zip");
  const back = path.join(root, "back.zip");
  writeFileSync(sent, "the unsigned app and its plan");
  const calls = [];
  const signer =
    (status, said, out = "") =>
    (cmd, args, options) => {
      calls.push({ cmd, args, stdin: readFileSync(options.stdio[0], "utf8") });
      if (out) writeFileSync(options.stdio[1], out);
      writeFileSync(options.stdio[2], said);
      return { status };
    };
  // the notary asked again after Apple took nothing: allowed unless a test says it refuses
  let refusal = () => null;
  const attempt = (spawn) => {
    const logFile = path.join(root, `sign-${calls.length}.log`);
    try {
      signedBy({ program, sent, back, logFile, spawn, refusal });
      return null;
    } catch (error) {
      return error;
    }
  };
  assert.equal(attempt(signer(0, "signed, notarized, stapled\n", "the signed app")), null);
  assert.deepEqual(calls[0], {
    cmd: "sudo",
    args: ["-n", "-u", "release", "/x/substrate-release", "sign"],
    stdin: "the unsigned app and its plan",
  });
  assert.equal(readFileSync(back, "utf8"), "the signed app");
  // busy: tried next hour, never the candidate's failure (no step)
  const busy = attempt(signer(75, "another step holds the hold\n"));
  assert.match(busy.message, /held by another of its steps/);
  assert.equal(busy.step, undefined);
  // a plan it refuses is the sign step's, counted at once
  const refused = attempt(
    signer(
      1,
      // as the program says it: the plan's line, then sign()'s own closing line
      "sign: Paseo.app as Developer ID Application: Tim Roth (HKM8HFGKC6), from its plan\nsubstrate-release: the plan asks for osx-sign 1.4.0, and 1.3.3 is pinned here\nsubstrate-release: the signing of Paseo.app failed\n",
    ),
  );
  // the program's osx-sign is pinned in the factory's repo: the signer's step, whose ask names that pin
  assert.equal(refused.step, "signer");
  assert.equal(refused.outside, false);
  assert.match(readFileSync(refused.logFile, "utf8"), /osx-sign 1\.4\.0/);
  const pinAsk = failureNotice({
    outcome: "failed",
    error: refused,
    ctx: { latestTag: "v0.17.0", head: "d975b4af3777b9c7e645b1d37a63abdcee16504e" },
    attempts: 1,
    previous: "0.16.1-fork.1",
    runDir: "/x/runs/r",
  }).ask;
  assert.match(pinAsk, /OSX_SIGN_VERSION in the factory's scripts\/agent-host\/substrate-release/);
  assert.match(pinAsk, /never a commit on fork\/release$/);
  assert.match(refused.message, /osx-sign 1\.4\.0, and 1\.3\.3 is pinned here/);
  // the program's own words (scripts/agent-host/substrate-release in the factory's repo)
  const submitted =
    "sign: Paseo.app as Developer ID Application: Tim Roth (HKM8HFGKC6), from its plan\nnotarize: submitted, waiting for Apple's verdict (up to 1 h)\n";
  const took = `${submitted}substrate-release: Apple did not accept Paseo.app: \n`;
  // the notary down or slow once asked, its profile still let in: notarize's, outside
  const down = attempt(signer(1, took));
  assert.equal(down.step, "notarize");
  assert.equal(down.outside, true);
  // the same words with the profile refused when asked again: a hold for Tim's step, never a count
  refusal = (spawn, asked) => (asked === program ? REFUSED_401 : null);
  const refusedLogin = attempt(signer(1, took));
  assert.equal(refusedLogin.step, "notary");
  assert.equal(refusedLogin.refused, REFUSED_401);
  refusal = () => null;
  // the notary rejecting the app is the candidate's
  const rejected = attempt(
    signer(
      1,
      `${submitted}substrate-release: Apple did not accept Paseo.app: "id": "a1" "status": "Invalid"\n`,
    ),
  );
  assert.equal(rejected.step, "notarize");
  assert.equal(rejected.outside, false);
  // a ticket that did not staple is Apple's, as the keychain path's stapler at notarize
  const staple = attempt(
    signer(1, `${submitted}substrate-release: the ticket did not staple onto Paseo.app\n`),
  );
  assert.equal(staple.step, "notarize");
  assert.equal(staple.outside, true);
  // Gatekeeper or codesign refusing the signed app is the candidate's, at verify
  for (const words of [
    "Gatekeeper does not accept Paseo.app",
    "Paseo.app does not verify after its signing",
  ]) {
    const refusedApp = attempt(signer(1, `${submitted}substrate-release: ${words}\n`));
    assert.equal(refusedApp.step, "verify");
    assert.equal(refusedApp.outside, false);
  }
  // the signing itself failing, before the notary, is the candidate's
  const unsigned = attempt(signer(1, "substrate-release: the signing of Paseo.app failed\n"));
  assert.equal(unsigned.step, "sign");
  assert.equal(unsigned.outside, false);
  assert.match(unsigned.message, /: substrate-release: the signing of Paseo\.app failed$/);
});

test("the build runs on macbook1 by default under the job's own lock, then the plain Mac with no wait, never a mini", () => {
  const env = { ...process.env };
  delete env.PASEO_FORK_BUILD_HOSTS;
  const url = new URL("./release.mjs", import.meta.url).href;
  const read = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `const { BUILD_HOSTS } = await import(${JSON.stringify(url)}); console.log(JSON.stringify(BUILD_HOSTS));`,
    ],
    { env, encoding: "utf8" },
  );
  assert.equal(read.status, 0, read.stderr);
  const hosts = JSON.parse(read.stdout);
  assert.deepEqual(hosts, ["macbook1@macbook1", "almatest@sincoder"]);
  // macbook1 holds no Night lock, so a Night run holding a Max lock never turns its half away (ALM-8052).
  assert.ok(!maxSeat(hosts[0]));
  assert.ok(
    hostLine(hosts[0], [], ["true"]).includes(
      ` ${shellLine(["/usr/bin/lockf", "-t", "0", "release.lock"])} `,
    ),
  );
  assert.ok(!hostLine(hosts[0], [], ["true"]).includes("ns-with-max-lock"));
  assert.ok(maxSeat(hosts[1]));
  const noWait = shellLine(["NS_MAX_LOCK_QUIET=0", "NSR_LOCK_WAIT_S=0", "NSR_POLL_S=1"]);
  assert.ok(
    hostLine(hosts[1], [], ["true"]).includes(`${noWait} "$HOME"/.local/bin/ns-with-max-lock `),
  );
  assert.ok(hosts.every((host) => !/^(?:[^@]+@)?mini\d/.test(host)));
});

test("a build host must find Xcode's actool and its account logged in at the screen, and a Max seat its Max lock too, or it is passed over", () => {
  // A Mac with only the command line tools cannot compile the app's Icon Composer icon, so it is
  // passed over like one that does not answer, never a counted failure at build (ALM-8052).
  // At the login window the smoke's app opens no window, so that Mac is passed over too (ALM-8747).
  const builds = `'xcrun' '--find' 'actool' >/dev/null 2>&1 && launchctl print "gui/$(id -u)" >/dev/null 2>&1`;
  assert.equal(hostProbe("macbook1@macbook1"), builds);
  assert.equal(hostProbe("px1"), builds);
  for (const host of ["almatest@sincoder", "mini3"]) {
    assert.equal(hostProbe(host), `${builds} && 'test' '-x' '.local/bin/ns-with-max-lock'`);
  }
  const fake = (bin) =>
    spawnSync("sh", ["-c", hostProbe("macbook1@macbook1")], {
      env: { PATH: `${bin}:/usr/bin:/bin` },
      encoding: "utf8",
    });
  const dir = mkdtempSync(path.join(os.tmpdir(), "fork-probe-"));
  try {
    const bin = path.join(dir, "bin");
    mkdirSync(bin);
    // launchctl as macOS answers: the account's gui domain prints while it is logged in at the
    // screen, and at the login window it exits 125.
    const launchctl = (loggedIn) =>
      writeFileSync(
        path.join(bin, "launchctl"),
        `#!/bin/sh\n[ "$*" = "print gui/$(id -u)" ] || exit 64\n${loggedIn ? "exit 0" : "echo 'Could not print domain: 125: Domain does not support specified action' >&2\nexit 125"}\n`,
        { mode: 0o755 },
      );
    launchctl(true);
    // command line tools only: xcrun finds no actool
    writeFileSync(
      path.join(bin, "xcrun"),
      "#!/bin/sh\necho 'unable to find utility' >&2\nexit 72\n",
      {
        mode: 0o755,
      },
    );
    assert.notEqual(fake(bin).status, 0);
    writeFileSync(path.join(bin, "xcrun"), "#!/bin/sh\necho /x/actool\n");
    assert.equal(fake(bin).status, 0);
    launchctl(false);
    assert.equal(fake(bin).status, 125);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a Max seat takes the run under its Max lock, the plain Mac's with no wait, any other host under the job's own", () => {
  for (const host of [
    "mini2",
    "mini3",
    "mini4",
    "alma@mini3",
    "mini3.local",
    "alma@mini4.ts.net",
    "sincoder",
    "almatest@sincoder",
    "sincoder.local",
  ]) {
    assert.ok(maxSeat(host), host);
  }
  for (const host of ["mini1", "mini22", "sincoder2", "px1"]) {
    assert.ok(!maxSeat(host), host);
  }
  const env = ["PATH=/usr/bin:/bin", "NS_LANE=guest:paseo-fork-release"];
  const command = ["node", "tools/fork/release.mjs", "--build-host", "app", "run 1"];
  assert.equal(
    hostLine("mini3", env, command),
    `cd 'Coding/_forks/paseo-release' && exec env ${shellLine(env)} "$HOME"/.local/bin/ns-with-max-lock ${shellLine(command)}`,
  );
  // On the plain Mac a held lock, its static runs or a Max not Night's exit 75 at once, busy,
  // rather than wait in the Max line while its CI is held off (ALM-7170).
  const noWait = ["NS_MAX_LOCK_QUIET=0", "NSR_LOCK_WAIT_S=0", "NSR_POLL_S=1"];
  for (const host of ["sincoder", "almatest@sincoder"]) {
    assert.equal(
      hostLine(host, env, command),
      `cd 'Coding/_forks/paseo-release' && exec env ${shellLine([...env, ...noWait])} "$HOME"/.local/bin/ns-with-max-lock ${shellLine(command)}`,
    );
  }
  assert.equal(
    hostLine("px1", env, command),
    `cd 'Coding/_forks/paseo-release' && exec env ${shellLine(env)} '/usr/bin/lockf' '-t' '0' 'release.lock' ${shellLine(command)}`,
  );
});

test("a notice names the Mac the job runs on, with the account when it is not the Mac's own", () => {
  assert.equal(hereName("sincoder", "sincoder"), "sincoder");
  assert.equal(hereName("alma", "mini1"), "alma@mini1");
});

test("a refused profile holds the candidate uncounted and turns its note over to Tim once", () => {
  const candidate = "v0.14.0@51c93a2d9";
  const ctx = { latestTag: "v0.14.0", candidate };
  const state = {
    lastPublished: { version: "0.13.2-fork.3", upstreamTag: "v0.13.2" },
    failure: {
      candidate,
      attempts: 1,
      outsideSince: "2026-10-29T11:26:59.423Z",
      at: "2026-10-29T12:40:37.275Z",
      step: "notarize",
    },
    openNotes: ["v0.14.0"],
  };
  const first = holdForNotary(state, { ctx, refused: REFUSED_401, at: "2026-10-29T13:40:00.000Z" });
  assert.equal(first.lastCheckAt, "2026-10-29T13:40:00.000Z");
  assert.equal(first.latestUpstream, "v0.14.0");
  // nothing counted, and the hours of the hold end the run of outside failures
  assert.deepEqual(first.failure, {
    candidate,
    attempts: 1,
    step: "notary",
    at: "2026-10-29T13:40:00.000Z",
  });
  assert.deepEqual(first.openNotes, ["v0.14.0"]);
  assert.equal(first.pendingNotices.length, 1);
  const [note] = first.pendingNotices;
  assert.equal(note.key, "release v0dot14dot0");
  assert.equal(note.standing, true);
  assert.equal(note.needs, "tim");
  assert.equal(
    note.ask,
    `Store a new app-specific password as substrate-notary on ${HERE}, so Apple's notary lets it in and the Paseo fork builds upstream v0.14.0`,
  );
  const args = deliverArgs(note);
  assert.deepEqual(args.slice(args.indexOf("--needs"), args.indexOf("--needs") + 3), [
    "--needs",
    "tim",
    "--ask",
  ]);
  assert.match(note.body, /xcrun notarytool store-credentials substrate-notary/);
  assert.match(note.body, /stays on 0\.13\.2-fork\.3/);
  assert.match(note.body, /HTTP status code: 401/);

  // the next hours leave the note his: no notice, only the check's time
  const delivered = { ...first };
  delete delivered.pendingNotices;
  const later = holdForNotary(delivered, {
    ctx,
    refused: REFUSED_401,
    at: "2026-10-29T14:40:00.000Z",
  });
  assert.equal(later.pendingNotices, undefined);
  assert.equal(later.failure.at, "2026-10-29T14:40:00.000Z");
  assert.equal(later.failure.attempts, 1);

  // a new candidate starts its own hold, and an older release's note is settled
  const next = { latestTag: "v0.14.1", candidate: "v0.14.1@abc" };
  const fresh = holdForNotary(delivered, {
    ctx: next,
    refused: REFUSED_401,
    at: "2026-10-30T09:00:00.000Z",
  });
  assert.deepEqual(fresh.failure, {
    candidate: "v0.14.1@abc",
    attempts: 0,
    step: "notary",
    at: "2026-10-30T09:00:00.000Z",
  });
  assert.deepEqual(
    fresh.pendingNotices.map((notice) => [notice.key, notice.level]),
    [
      ["release v0dot14dot0", "info"],
      ["release v0dot14dot1", "warn"],
    ],
  );
  assert.deepEqual(fresh.openNotes, ["v0.14.1"]);
  // the state it started from is left as it was
  assert.equal(state.failure.step, "notarize");
});

test("a 403 from the notary sends Tim to the developer agreement, not a new password", () => {
  const refused =
    "Error: HTTP status code: 403. A required agreement is missing or has expired. This request requires an in-effect agreement that has not been signed or has expired.";
  const held = holdForNotary(
    {},
    {
      ctx: { latestTag: "v0.14.0", candidate: "v0.14.0@abc" },
      refused,
      at: "2026-10-29T13:40:00.000Z",
    },
  );
  const [note] = held.pendingNotices;
  assert.match(note.body, /developer\.apple\.com, Account, and accept the agreement/);
  assert.doesNotMatch(note.body, /store-credentials/);
  assert.equal(note.needs, "tim");
  assert.match(note.ask, /^Accept the Apple Developer agreement at developer\.apple\.com/);
  assert.match(note.body, /stays on no fork release yet/);
  assert.match(note.body, /A required agreement is missing/);
});

test("the Node major comes from upstream's release workflow", () => {
  assert.equal(
    nodeMajorFromWorkflow(
      '      - uses: actions/setup-node@v4\n        with:\n          node-version: "22"\n',
    ),
    22,
  );
  assert.equal(nodeMajorFromWorkflow("node-version: 24.1"), 24);
  assert.equal(nodeMajorFromWorkflow("no node here"), null);
});

test("the app's requirement takes Paseo's identifier from either team", () => {
  assert.equal(
    designatedRequirement("sh.paseo.desktop"),
    'designated => identifier "sh.paseo.desktop" and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] and certificate leaf[field.1.2.840.113635.100.6.1.13] and (certificate leaf[subject.OU] = "HKM8HFGKC6" or certificate leaf[subject.OU] = "99ZMJMKU9Y")',
  );
});

test("the verify step reads the requirement the way codesign prints it", () => {
  // codesign -d -r- on a binary signed with designatedRequirement("sh.paseo.desktop")
  const printed =
    'designated => identifier "sh.paseo.desktop" and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] /* exists */ and certificate leaf[field.1.2.840.113635.100.6.1.13] /* exists */ and (certificate leaf[subject.OU] = HKM8HFGKC6 or certificate leaf[subject.OU] = "99ZMJMKU9Y")';
  assert.ok(sameRequirement(printed, designatedRequirement("sh.paseo.desktop")));
  // the default requirement a fork build had before: the fork's team only
  const forkOnly =
    'designated => identifier "sh.paseo.desktop" and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] /* exists */ and certificate leaf[field.1.2.840.113635.100.6.1.13] /* exists */ and certificate leaf[subject.OU] = HKM8HFGKC6';
  assert.equal(sameRequirement(forkOnly, designatedRequirement("sh.paseo.desktop")), false);
  assert.equal(sameRequirement(printed, designatedRequirement("sh.paseo.desktop.helper")), false);
});

test("a commit names the upstream pulls that replace it in its Superseded-by trailer", () => {
  assert.deepEqual(
    supersededBy([
      "aaa\tfix(server): the naming patch\tgetpaseo/paseo#7611",
      "bbb\tfeat(app): quote\t",
      "ccc\tfix(server): two replace it\tgetpaseo/paseo#1, getpaseo/paseo#2",
      "ddd\tfix(server): another repo's pull\tsomeone/else#5",
    ]),
    [
      { sha: "aaa", subject: "fix(server): the naming patch", pulls: [7611] },
      { sha: "ccc", subject: "fix(server): two replace it", pulls: [1, 2] },
    ],
  );
});

test("a commit's body loses its closing trailers and keeps the rest", () => {
  const body =
    "Upstream names on the first provider.\n\nWhen upstream carries #7611, set Host > Metadata > Manual.\n\nUpstream: none\nSuperseded-by: getpaseo/paseo#7611\n";
  assert.equal(
    withoutTrailers(body),
    "Upstream names on the first provider.\n\nWhen upstream carries #7611, set Host > Metadata > Manual.",
  );
  assert.equal(
    withoutTrailers("One paragraph: with a colon in it, and words."),
    "One paragraph: with a colon in it, and words.",
  );
});

test("the rebase todo drops the superseded commits by their abbreviated sha", () => {
  const todo =
    "pick 1a2b3c4 feat(app): quote\npick 9f8e7d6c fix(server): naming\np 5555555 fork: job\n\n# Commands:\n# p, pick <commit>";
  assert.equal(
    dropFromTodo(todo, [
      "9f8e7d6c00000000000000000000000000000000",
      "5555555aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    ]),
    "pick 1a2b3c4 feat(app): quote\ndrop 9f8e7d6c fix(server): naming\ndrop 5555555 fork: job\n\n# Commands:\n# p, pick <commit>",
  );
});

test("a rebase onto a newer tag leaves out a superseded commit through the job's todo editor", (t) => {
  const { repo, git, write, commit } = upstreamRepo(t);
  git("checkout", "-q", "-b", "fork", "v0.11.4");
  write("packages/app/src/quote.tsx", "quote\n");
  commit("feat(app): quote");
  write("packages/server/src/server/session.ts", "the naming patch\n");
  commit("fix(server): the naming patch");
  const patch = spawnSync("git", ["rev-parse", "HEAD"], {
    cwd: repo,
    encoding: "utf8",
  }).stdout.trim();
  write("fork/release.mjs", "the job\n");
  commit("fork: the job");
  git("checkout", "-q", "-b", "upstream", "v0.11.4");
  write("packages/server/src/server/other.ts", "upstream's next release\n");
  commit("upstream");
  git("tag", "v0.11.5");
  git("checkout", "-q", "fork");
  const job = fileURLToPath(new URL("./release.mjs", import.meta.url));
  const rebase = spawnSync(
    "git",
    ["-c", "core.hooksPath=/dev/null", "rebase", "-i", "--onto", "v0.11.5", "v0.11.4"],
    {
      cwd: repo,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_SEQUENCE_EDITOR: `${shellLine([process.execPath, job])} --edit-todo`,
        PASEO_FORK_DROP: patch,
        GIT_COMMITTER_NAME: "fork",
        GIT_COMMITTER_EMAIL: "fork@example.invalid",
      },
    },
  );
  assert.equal(rebase.status, 0, rebase.stderr);
  const subjects = spawnSync("git", ["log", "--format=%s", "v0.11.5..HEAD"], {
    cwd: repo,
    encoding: "utf8",
  })
    .stdout.trim()
    .split("\n");
  assert.deepEqual(subjects, ["fork: the job", "feat(app): quote"]);
});

test("a conflict the agent resolved stages what it left and reaches rebase --continue", (t) => {
  const { repo, git, write, commit } = upstreamRepo(t);
  const lib = "packages/app/src/lib";
  const [gone, unstaged, restaged, removed] = ["gone.test.tsx", "b.ts", "c.ts", "d.ts"].map(
    (name) => `${lib}/${name}`,
  );
  for (const file of [gone, unstaged, restaged, removed]) write(file, "upstream's\n");
  commit("upstream's files");
  git("tag", "v0.11.4a");
  git("checkout", "-q", "-b", "fork");
  for (const file of [gone, unstaged, restaged, removed]) write(file, "the fork's\n");
  commit("feat(app): the fork's change");
  git("checkout", "-q", "-b", "upstream", "v0.11.4a");
  git("rm", "-q", gone, removed);
  write(unstaged, "upstream's next\n");
  write(restaged, "upstream's next\n");
  commit("upstream's next release");
  git("tag", "v0.11.5");
  git("checkout", "-q", "fork");
  const env = {
    ...process.env,
    GIT_EDITOR: "true",
    GIT_COMMITTER_NAME: "fork",
    GIT_COMMITTER_EMAIL: "fork@example.invalid",
  };
  const rebase = spawnSync(
    "git",
    ["-c", "core.hooksPath=/dev/null", "rebase", "--onto", "v0.11.5", "v0.11.4a"],
    { cwd: repo, encoding: "utf8", env },
  );
  assert.notEqual(rebase.status, 0, "the rebase stops on the conflicts");
  // As the agent leaves them: a modify/delete it deleted and staged, a file resolved but not
  // staged, one staged and edited again, and a modify/delete deleted on disk only.
  git("rm", "-q", gone);
  write(unstaged, "resolved\n");
  write(restaged, "resolved once\n");
  git("add", restaged);
  write(restaged, "resolved again\n");
  rmSync(path.join(repo, removed));
  assert.deepEqual(stageResolved([gone, unstaged, restaged, removed], { cwd: repo }), [
    unstaged,
    restaged,
    removed,
  ]);
  const proceed = spawnSync("git", ["-c", "core.hooksPath=/dev/null", "rebase", "--continue"], {
    cwd: repo,
    encoding: "utf8",
    env,
  });
  assert.equal(proceed.status, 0, proceed.stderr);
  const show = (file) =>
    spawnSync("git", ["show", `HEAD:${file}`], { cwd: repo, encoding: "utf8" });
  assert.notEqual(show(gone).status, 0);
  assert.notEqual(show(removed).status, 0);
  assert.equal(show(unstaged).stdout, "resolved\n");
  assert.equal(show(restaged).stdout, "resolved again\n");
});

// One run's rebase in a child process, whose job folder (PASEO_FORK_ROOT) is the test's own. Its
// agent resolves a stop in `ports` by writing the port with the agent's run number, so a port
// made again reads differently, and answers CANNOT for a file not in `ports`.
const REBASE_RUN = `
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
const { rebaseOnto } = await import(process.env.JOB_URL);
const { cwd, head, drop, ports, calls } = JSON.parse(process.env.RUN);
const askAgent = ({ files }) => {
  appendFileSync(calls, files.join(",") + "\\n");
  const runs = readFileSync(calls, "utf8").trim().split("\\n").length;
  if (!files.every((file) => file in ports)) return { status: 0, stdout: "CANNOT: no port" };
  for (const file of files) writeFileSync(path.join(cwd, file), ports[file] + " " + runs + "\\n");
  return { status: 0, stdout: "RESOLVED" };
};
const rebased = rebaseOnto({ newBase: "v0.11.5", oldBase: "v0.11.4", head, drop, cwd, askAgent });
// Last, on a line of its own: the job's log lines come before it.
process.stdout.write("\\n" + JSON.stringify(rebased) + "\\n");
`;

const [FIRST, SECOND] = ["packages/app/src/a.ts", "packages/app/src/b.ts"];

/**
 * A clone where upstream v0.11.5 changes a.ts and b.ts after v0.11.4, the fork branch `fork` as
 * `forkCommits` builds it on v0.11.4, and `rebase`, one run's rebaseOnto in REBASE_RUN.
 */
function keptRebaseRepo(t, forkCommits) {
  const { repo, git, write, commit } = upstreamRepo(t);
  const root = mkdtempSync(path.join(os.tmpdir(), "fork-root-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const calls = path.join(root, "agent-calls");
  writeFileSync(calls, "");
  const rev = (ref) =>
    spawnSync("git", ["rev-parse", ref], { cwd: repo, encoding: "utf8" }).stdout.trim();
  const show = (ref, file) =>
    spawnSync("git", ["show", `${ref}:${file}`], { cwd: repo, encoding: "utf8" }).stdout;
  const agentRuns = () => readFileSync(calls, "utf8").split("\n").filter(Boolean);
  for (const [key, value] of [
    ["user.name", "fork"],
    ["user.email", "fork@example.invalid"],
    ["commit.gpgsign", "false"],
    ["core.hooksPath", "/dev/null"],
  ]) {
    git("config", key, value);
  }
  write(FIRST, "upstream's a\n");
  write(SECOND, "upstream's b\n");
  commit("upstream's files");
  git("tag", "-f", "v0.11.4");
  git("checkout", "-q", "-b", "fork");
  forkCommits({ git, write, commit });
  git("checkout", "-q", "-b", "upstream", "v0.11.4");
  write(FIRST, "upstream's next a\n");
  write(SECOND, "upstream's next b\n");
  commit("upstream's next release");
  git("tag", "v0.11.5");
  git("checkout", "-q", "fork");
  const spawnRebase = ({ head = rev("fork"), ports, drop = [] }) =>
    spawnSync(process.execPath, ["--input-type=module", "-e", REBASE_RUN], {
      encoding: "utf8",
      env: {
        ...process.env,
        PASEO_FORK_ROOT: root,
        JOB_URL: new URL("./release.mjs", import.meta.url).href,
        RUN: JSON.stringify({ cwd: repo, head, drop, ports, calls }),
      },
    });
  const rebase = (args) => {
    const result = spawnRebase(args);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout.trim().split("\n").at(-1));
  };
  return { repo, git, write, commit, rev, show, agentRuns, rebase, spawnRebase };
}

test("a rebase the agent resolved is kept, so the next run ports only the commits after it", (t) => {
  const [first, second] = [FIRST, SECOND];
  const { repo, git, write, commit, rev, show, agentRuns, rebase } = keptRebaseRepo(t, (fork) => {
    fork.write(FIRST, "the fork's a\n");
    fork.commit("feat(app): the fork's a");
    fork.write(SECOND, "the fork's b\n");
    fork.commit("feat(app): the fork's b");
  });

  // Try 1: the agent ports a, then cannot port b. The port of a is kept.
  const portA = { [first]: "the port of a" };
  assert.equal(rebase({ ports: portA }).conflict.keptUpTo, rev("fork~1"));
  assert.deepEqual(agentRuns(), [first, second]);
  const kept = readKeptRebase(repo);
  assert.equal(kept.source, rev("fork~1"));
  assert.equal(show(kept.result, first), "the port of a 1\n");
  // As fixPort's first form marked a port whose lint the agent fixed: the mark is read still, and
  // stays with what is replayed on the port.
  const record = path.join(repo, ".git", "fork-kept-rebase.json");
  writeFileSync(record, `${JSON.stringify({ ...kept, lintFixed: true })}\n`);

  // A fix lands on the branch; try 2 ports b and the fix's commit replays, a is not ported again.
  git("checkout", "-q", "fork");
  write("fork/release.mjs", "the job's fix\n");
  commit("fork: the job's fix");
  const ports = { ...portA, [second]: "the port of b" };
  assert.deepEqual(rebase({ ports }), { resolvedBy: "agent" });
  assert.deepEqual(agentRuns(), [first, second, second]);
  assert.equal(show("HEAD", first), "the port of a 1\n");
  assert.equal(show("HEAD", second), "the port of b 3\n");
  assert.equal(show("HEAD", "fork/release.mjs"), "the job's fix\n");
  assert.equal(kept.result, rev("HEAD~2"));
  const whole = rev("HEAD");
  assert.equal(readKeptRebase(repo).source, rev("fork"));
  assert.deepEqual(readKeptRebase(repo).agentFixed, ["lint"]);

  // Try 3 on the same branch: the kept rebase is the candidate as it was, with no agent.
  git("checkout", "-q", "fork");
  assert.deepEqual(rebase({ ports }), { resolvedBy: "agent" });
  assert.equal(agentRuns().length, 3);
  assert.equal(rev("HEAD"), whole);

  // A branch rewritten below the kept rebase (a amended for a fresh port) rebases from scratch.
  git("checkout", "-q", "--detach", "fork~2");
  git("commit", "-q", "--amend", "-m", "feat(app): the fork's a, amended");
  git("cherry-pick", "fork~1", "fork");
  git("branch", "-f", "fork", "HEAD");
  rebase({ ports });
  assert.equal(agentRuns().length, 5);
  assert.equal(show("HEAD", first), "the port of a 4\n");
  assert.equal(readKeptRebase(repo).agentFixed, undefined);
});

test("a rebase that stops on six commits is ported whole in one run", (t) => {
  const { rev, show, agentRuns, rebase } = keptRebaseRepo(t, ({ write, commit }) => {
    for (let n = 1; n <= 6; n += 1) {
      write(FIRST, `the fork's a ${n}\n`);
      commit(`feat(app): the fork's a, step ${n}`);
    }
  });
  assert.deepEqual(rebase({ ports: { [FIRST]: "the port of a" } }), { resolvedBy: "agent" });
  assert.deepEqual(agentRuns(), Array(6).fill(FIRST));
  assert.equal(show("HEAD", FIRST), "the port of a 6\n");
  assert.equal(rev("HEAD~6"), rev("v0.11.5"));
});

test("a try that stops where the kept rebase ends names that kept part for the next run", (t) => {
  const { repo, rev, agentRuns, rebase } = keptRebaseRepo(t, ({ write, commit }) => {
    write(FIRST, "the fork's a\n");
    commit("feat(app): the fork's a");
    write(SECOND, "the fork's b\n");
    commit("feat(app): the fork's b");
  });
  const portA = { [FIRST]: "the port of a" };
  assert.equal(rebase({ ports: portA }).conflict.keptUpTo, rev("fork~1"));
  const kept = readKeptRebase(repo);
  // Try 2 starts from the kept part and stops on b again, so it keeps nothing new of its own.
  assert.equal(rebase({ ports: portA }).conflict.keptUpTo, rev("fork~1"));
  assert.deepEqual(agentRuns(), [FIRST, SECOND, SECOND]);
  assert.deepEqual(readKeptRebase(repo), kept);
});

test("a rebase that fails before it stops is a failed step, with nothing kept as done", (t) => {
  const { repo, git, agentRuns, spawnRebase } = keptRebaseRepo(t, ({ write, commit }) => {
    write(FIRST, "the fork's a\n");
    commit("feat(app): the fork's a");
  });
  // A pre-rebase hook that refuses makes git rebase fail with no rebase in progress.
  const hooks = path.join(repo, ".git", "refusing-hooks");
  mkdirSync(hooks);
  writeFileSync(path.join(hooks, "pre-rebase"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  git("config", "core.hooksPath", hooks);
  const result = spawnRebase({ ports: {} });
  assert.notEqual(result.status, 0);
  assert.match(
    result.stderr,
    /the rebase from v0\.11\.4 toward v0\.11\.5 failed without stopping on a commit/,
  );
  assert.deepEqual(agentRuns(), []);
  assert.equal(readKeptRebase(repo), null);
});

test("a kept rebase leaves out the same superseded commits, and a changed set ports afresh", (t) => {
  const [superseded, later] = ["packages/app/src/superseded.ts", "packages/app/src/later.ts"];
  const { repo, rev, show, agentRuns, rebase } = keptRebaseRepo(t, ({ write, commit }) => {
    write(FIRST, "the fork's a\n");
    commit("feat(app): the fork's a");
    write(superseded, "a feature upstream replaced\n");
    commit("feat(app): a feature upstream replaced");
    write(SECOND, "the fork's b\n");
    commit("feat(app): the fork's b");
    write(later, "a later feature upstream replaced\n");
    commit("feat(app): a later feature upstream replaced");
  });
  const drop = [rev("fork~2"), rev("fork")];
  const portA = { [FIRST]: "the port of a" };
  const ports = { ...portA, [SECOND]: "the port of b" };

  // Try 1 drops the first superseded commit and stops on b: the kept part runs through it.
  assert.ok(rebase({ ports: portA, drop }).conflict);
  assert.deepEqual(readKeptRebase(repo).drop, [rev("fork~2")]);
  assert.equal(readKeptRebase(repo).source, rev("fork~2"));

  // Try 2, the same commits superseded: only b is ported, and the replay's todo drops the later.
  assert.deepEqual(rebase({ ports, drop }), { resolvedBy: "agent" });
  assert.deepEqual(agentRuns(), [FIRST, SECOND, SECOND]);
  assert.equal(show("HEAD", FIRST), "the port of a 1\n");
  assert.equal(show("HEAD", SECOND), "the port of b 3\n");
  assert.equal(show("HEAD", superseded), "");
  assert.equal(show("HEAD", later), "");

  // Try 3, the commit no longer superseded: the kept rebase does not hold, and both are ported.
  rebase({ ports });
  assert.equal(agentRuns().length, 5);
  assert.equal(show("HEAD", superseded), "a feature upstream replaced\n");
  assert.equal(show("HEAD", later), "a later feature upstream replaced\n");
  assert.deepEqual(readKeptRebase(repo).drop, []);
});

test("a branch with a merge keeps no part of a stopped rebase, and keeps a whole one", (t) => {
  const { repo, rev, agentRuns, rebase } = keptRebaseRepo(t, ({ git, write, commit }) => {
    git("checkout", "-q", "-b", "side");
    write("fork/side.mjs", "a side branch\n");
    commit("fork: a side branch");
    git("checkout", "-q", "fork");
    write("fork/main.mjs", "the branch\n");
    commit("fork: the branch");
    git("merge", "-q", "--no-ff", "-m", "fork: merge the side branch", "side");
    write(SECOND, "the fork's b\n");
    commit("feat(app): the fork's b");
  });
  // The stop on b comes after the replayed commits, whose order a merge leaves to git.
  assert.equal(rebase({ ports: {} }).conflict.keptUpTo, null);
  assert.equal(agentRuns().length, 1);
  assert.equal(readKeptRebase(repo), null);
  assert.deepEqual(rebase({ ports: { [SECOND]: "the port of b" } }), { resolvedBy: "agent" });
  assert.equal(readKeptRebase(repo).source, rev("fork"));
});

// One build host's formatPort in a child process, whose job folder (PASEO_FORK_ROOT) is the
// test's own: its formatter writes `rewrites`, each file's text as the formatter would leave it.
const FORMAT_RUN = `
import { writeFileSync } from "node:fs";
import path from "node:path";
const { formatPort } = await import(process.env.JOB_URL);
const { cwd, rewrites } = JSON.parse(process.env.RUN);
const format = () => {
  for (const [file, text] of Object.entries(rewrites)) writeFileSync(path.join(cwd, file), text);
};
process.stdout.write("\\n" + formatPort("v0.11.4", { cwd, format }) + "\\n");
`;

function formatRepo(t) {
  const { repo, git, write, commit } = upstreamRepo(t);
  write(FIRST, "upstream's a\n");
  write(SECOND, "upstream's b\n");
  write("packages/app/src/upstreams.ts", "upstream's own file\n");
  commit("upstream's files");
  git("tag", "-f", "v0.11.4");
  const out = (...args) => spawnSync("git", args, { cwd: repo, encoding: "utf8" }).stdout.trimEnd();
  const root = mkdtempSync(path.join(os.tmpdir(), "fork-root-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const tryFormat = (rewrites) =>
    spawnSync(process.execPath, ["--input-type=module", "-e", FORMAT_RUN], {
      encoding: "utf8",
      env: {
        ...process.env,
        PASEO_FORK_ROOT: root,
        JOB_URL: new URL("./release.mjs", import.meta.url).href,
        RUN: JSON.stringify({ cwd: repo, rewrites }),
      },
    });
  const formatPort = (rewrites) => {
    const result = tryFormat(rewrites);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim().split("\n").at(-1);
  };
  return { repo, git, write, commit, out, formatPort, tryFormat };
}

test("a port the formatter rewrites is folded into the last commit that changes each file", (t) => {
  const { write, commit, out, formatPort } = formatRepo(t);
  write(FIRST, "the fork's a,  as the agent left it\n");
  write(SECOND, "the fork's b,  as the agent left it\n");
  commit("feat(app): the fork's a and b");
  write(FIRST, "the fork's next a,  as the agent left it\n");
  commit("fix(app): the fork's next a");
  const subjects = out("log", "--format=%s %an", "v0.11.4..HEAD");
  const head = formatPort({
    [FIRST]: "the fork's next a, formatted\n",
    [SECOND]: "the fork's b, formatted\n",
    "packages/app/src/upstreams.ts": "upstream's own file, which the check judges as it is\n",
  });
  assert.equal(out("rev-parse", "HEAD"), head);
  assert.equal(out("log", "--format=%s %an", "v0.11.4..HEAD"), subjects);
  assert.equal(out("status", "--porcelain"), "");
  assert.equal(out("show", "HEAD~1:" + SECOND), "the fork's b, formatted");
  assert.equal(out("show", "HEAD~1:" + FIRST), "the fork's a,  as the agent left it");
  assert.equal(out("show", "HEAD:" + FIRST), "the fork's next a, formatted");
  assert.equal(out("show", "HEAD:packages/app/src/upstreams.ts"), "upstream's own file");
});

test("a commit whose whole change the formatter undoes leaves the port, a bracketed path folds", (t) => {
  const { write, commit, out, formatPort } = formatRepo(t);
  const bracketed = "packages/app/src/[id]/c.ts";
  // As a glob, the bracketed path names this one too, which a later commit changes.
  const sibling = "packages/app/src/i/c.ts";
  write(FIRST, "upstream's a \n");
  commit("fix(app): a's spacing, as the agent left it");
  write(SECOND, "the fork's b\n");
  write(bracketed, "the fork's c,  as the agent left it\n");
  commit("feat(app): the fork's b and c");
  write(sibling, "the fork's i\n");
  commit("feat(app): the fork's i");
  const head = formatPort({
    [FIRST]: "upstream's a\n",
    [bracketed]: "the fork's c, formatted\n",
  });
  assert.equal(out("rev-parse", "HEAD"), head);
  assert.equal(
    out("log", "--format=%s", "v0.11.4..HEAD"),
    "feat(app): the fork's i\nfeat(app): the fork's b and c",
  );
  assert.equal(out("status", "--porcelain"), "");
  assert.equal(out("show", "HEAD:" + FIRST), "upstream's a");
  assert.equal(out("show", "HEAD~1:" + bracketed), "the fork's c, formatted");
  assert.equal(out("diff", "--name-only", "HEAD~1", "HEAD"), sibling);
});

test("a file a commit of the port renames folds into that commit", (t) => {
  const { git, write, commit, out, formatPort } = formatRepo(t);
  const renamed = "packages/app/src/renamed.ts";
  git("mv", FIRST, renamed);
  commit("refactor(app): a renamed");
  write(SECOND, "the fork's b\n");
  commit("feat(app): the fork's b");
  const head = formatPort({ [renamed]: "upstream's a, formatted\n" });
  assert.equal(out("rev-parse", "HEAD"), head);
  assert.equal(
    out("log", "--format=%s", "v0.11.4..HEAD"),
    "feat(app): the fork's b\nrefactor(app): a renamed",
  );
  assert.equal(out("status", "--porcelain"), "");
  assert.equal(out("show", "HEAD~1:" + renamed), "upstream's a, formatted");
  assert.equal(out("ls-tree", "--name-only", "HEAD~1", "--", FIRST), "");
  assert.equal(out("diff", "--name-only", "HEAD~1", "HEAD"), SECOND);
});

test("a path with a space or a leading colon folds into its own commit", (t) => {
  const { write, commit, out, formatPort } = formatRepo(t);
  const spaced = "packages/app/src/a b.ts";
  // As a pathspec, ":x.ts" is the plain x.ts, which a later commit changes.
  write(spaced, "the fork's a b,  as the agent left it\n");
  write(":x.ts", "the fork's :x,  as the agent left it\n");
  commit("feat(app): the fork's a b and :x");
  write("x.ts", "the fork's x\n");
  commit("feat(app): the fork's x");
  const head = formatPort({
    [spaced]: "the fork's a b, formatted\n",
    ":x.ts": "the fork's :x, formatted\n",
  });
  assert.equal(out("rev-parse", "HEAD"), head);
  assert.equal(
    out("log", "--format=%s", "v0.11.4..HEAD"),
    "feat(app): the fork's x\nfeat(app): the fork's a b and :x",
  );
  assert.equal(out("status", "--porcelain"), "");
  assert.equal(out("show", "HEAD~1:" + spaced), "the fork's a b, formatted");
  assert.equal(out("show", "HEAD~1::x.ts"), "the fork's :x, formatted");
  assert.equal(out("diff", "--name-only", "HEAD~1", "HEAD"), "x.ts");
});

// A port with a merge, which the fold's rebase lays out flat: `side` and the branch both change
// SECOND, and `merge` makes the merge commit, `extra` a change of the merge's own.
function mergedPort({ repo, git, write, commit }, { extra = null } = {}) {
  write(FIRST, "the fork's a,  as the agent left it\n");
  commit("feat(app): the fork's a");
  git("checkout", "-q", "-b", "side", "v0.11.4");
  write(SECOND, "the side's b\n");
  commit("feat(app): the side's b");
  git("checkout", "-q", "-");
  if (extra) {
    git("merge", "-q", "--no-ff", "--no-commit", "side");
    write(extra, "the merge's own change\n");
    commit("Merge the side");
  } else {
    write(SECOND, "the branch's b\n");
    commit("feat(app): the branch's b");
    const merged = spawnSync("git", ["merge", "-q", "--no-ff", "--no-commit", "side"], {
      cwd: repo,
    });
    assert.notEqual(merged.status, 0, "the side's b conflicts with the branch's");
    write(SECOND, "the branch's and the side's b\n");
    commit("Merge the side");
  }
}

test("a fold whose rebase stops is aborted, the clone left clean", (t) => {
  const fixture = formatRepo(t);
  const { repo, out, tryFormat } = fixture;
  mergedPort(fixture);
  const before = out("rev-parse", "HEAD");
  const result = tryFormat({ [FIRST]: "the fork's a, formatted\n" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /folding the formatter's rewrite of packages\/app\/src\/a\.ts/);
  for (const dir of ["rebase-merge", "rebase-apply"]) {
    assert.equal(existsSync(path.join(repo, ".git", dir)), false, `${dir} is left`);
  }
  assert.equal(out("status", "--porcelain"), "");
  assert.equal(out("rev-parse", "HEAD~1"), before);
  assert.equal(out("show", "HEAD:" + FIRST), "the fork's a, formatted");
});

test("a fold that loses a change of the port fails the step", (t) => {
  const fixture = formatRepo(t);
  const { out, tryFormat } = fixture;
  mergedPort(fixture, { extra: "packages/app/src/merged.ts" });
  const result = tryFormat({ [FIRST]: "the fork's a, formatted\n" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /the folded port is not the formatted tree/);
  assert.equal(out("ls-tree", "--name-only", "HEAD", "--", "packages/app/src/merged.ts"), "");
});

// The signing Mac's checkOnSeat in a child process, its job folder (PASEO_FORK_ROOT) the test's
// own and its lane-test-seat the fixture's (PASEO_FORK_SEAT): what it returns, or what it threw.
const SEAT_RUN = `
const { checkOnSeat } = await import(process.env.JOB_URL);
const before = ["the features before the fold"];
let out;
try {
  const features = checkOnSeat({ ...JSON.parse(process.env.RUN), features: before });
  out = { features, same: features === before };
} catch (error) {
  out = { error: error.constructor.name, step: error.step, message: error.message, log: error.logFile };
}
process.stdout.write("\\n" + JSON.stringify(out) + "\\n");
`;

// A stand-in for lane-test-seat --tree: CMD runs in a copy of the caller's checkout at its HEAD,
// after the install (npm ci) a copy gets, its stdin the caller's, its pick line on stderr as
// lane-test-seat's. FIXTURE_SEAT_MODE makes it a seat with no box (busy), a box lost before the copy
// reached it (lost), a ship that failed on the tree (unshipped), one whose install failed before
// CMD (broken), one cut after its start (cut) or
// whose link dropped then (dropped), or one whose copy holds another tree (other).
const FAKE_SEAT = `#!/bin/sh
case "$FIXTURE_SEAT_MODE" in
  busy) echo "linux: none — px1 has no core free for a run" >&2; exit 1 ;;
esac
echo "linux: px9, load 0.1 a core — CMD runs there" >&2
case "$FIXTURE_SEAT_MODE" in
  lost) echo "tree: no copy of this worktree held on px9 (no answer, exit 255)" >&2; exit 1 ;;
  unshipped) echo "tree: a first ship to px9, with no other copy of the repo there" >&2
    echo "tree: rsync to px9:~/Coding/_tree/paseo/build-1a2b3c exited 23" >&2; exit 1 ;;
esac
echo "tree: $PWD -> px9:~/Coding/_tree/paseo/build-1a2b3c, 12 files" >&2
case "$FIXTURE_SEAT_MODE" in
  broken) echo "npm error code EUSAGE" >&2; exit 1 ;;
  cut) echo fork-seat-start; exit 1 ;;
  dropped) echo fork-seat-start; exit 255 ;;
  dropped-early) exit 255 ;;
esac
while [ "$1" != "--" ]; do shift; done
shift
c=$(mktemp -d)/copy
head=$(git rev-parse HEAD)
git clone -q --no-checkout "$PWD" "$c" && cd "$c" && git checkout -q "$head" || exit 1
if [ "$FIXTURE_SEAT_MODE" = dirty ]; then echo "// left by a run" >> scripts/gate.mjs; fi
if [ "$FIXTURE_SEAT_MODE" = other ]; then echo stray > stray.txt && git add stray.txt && git -c user.name=f -c user.email=f@x commit -q -m stray; fi
node scripts/npm-retry.mjs && exec "$@"
`;

// The fixture's own checkout as a signing Mac's build clone, a lane-test-seat stand-in beside it.
function seatFixture(t, repo) {
  const scratch = mkdtempSync(path.join(os.tmpdir(), "fork-seat-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const signRoot = path.join(scratch, "sign");
  const runDir = path.join(signRoot, "runs", "2026-12-09T18-00-00");
  mkdirSync(runDir, { recursive: true });
  const cloned = spawnSync("git", ["clone", "-q", repo, path.join(signRoot, "build")]);
  assert.equal(cloned.status, 0, String(cloned.stderr));
  const seat = path.join(scratch, "lane-test-seat");
  writeFileSync(seat, FAKE_SEAT, { mode: 0o755 });
  const gateSaw = path.join(scratch, "gate-saw");
  const signing = (...args) =>
    spawnSync("git", args, { cwd: path.join(signRoot, "build"), encoding: "utf8" }).stdout.trim();
  const check = (
    run,
    mode = "",
    jobUrl = new URL("./release.mjs", import.meta.url).href,
    script = SEAT_RUN,
  ) => {
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${path.dirname(process.execPath)}:${process.env.PATH}`,
        PASEO_FORK_ROOT: signRoot,
        PASEO_FORK_SEAT: mode === "missing" ? `${seat}.gone` : seat,
        JOB_URL: jobUrl,
        RUN: JSON.stringify({
          runDir,
          major: Number(process.versions.node.split(".")[0]),
          ...run,
        }),
        FIXTURE_GATE_SAW: gateSaw,
        FIXTURE_SEAT_MODE: mode,
      },
    });
    assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
    return JSON.parse(result.stdout.trim().split("\n").at(-1));
  };
  return { runDir, gateSaw, signing, check, build: path.join(signRoot, "build") };
}

// What the build host's app half runs, as a fixture's own package scripts: npm ci leaves electron's
// installer and playwright, the formatter writes the port's formatted text, the gate's format
// check copies the text of a it checked to FIXTURE_GATE_SAW, the build copies the text of a it
// built into its signing plan, and every other check passes.
const HOST_SCRIPTS = {
  "package.json": `${JSON.stringify({
    name: "fixture",
    private: true,
    workspaces: ["packages/app", "packages/expo-two-way-audio"],
    scripts: {
      format: "node scripts/format.mjs",
      "format:check": "node scripts/gate.mjs",
      lint: "true",
      "build:server": "true",
      typecheck: "true",
      "build:app-deps": "true",
      "build:desktop": "node scripts/build.mjs",
    },
  })}\n`,
  ".gitignore": "node_modules/\npackages/desktop/release/\n",
  "packages/app/package.json": `${JSON.stringify({ name: "@getpaseo/app", scripts: { test: "true" } })}\n`,
  "packages/expo-two-way-audio/package.json": `${JSON.stringify({
    name: "@getpaseo/expo-two-way-audio",
    scripts: { build: "true" },
  })}\n`,
  "packages/desktop/package.json": `${JSON.stringify({ name: "desktop", version: "0.11.4" })}\n`,
  "fork/release.test.mjs": `import { test } from "node:test";
test("the fixture's release tests", () => {});
`,
  "scripts/npm-retry.mjs": `import { mkdirSync, writeFileSync } from "node:fs";
mkdirSync("node_modules/electron", { recursive: true });
writeFileSync("node_modules/electron/install.js", "");
mkdirSync("node_modules/.bin", { recursive: true });
writeFileSync("node_modules/.bin/playwright", "#!/bin/sh\\nexit 0\\n", { mode: 0o755 });
`,
  "scripts/format.mjs": `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(FIRST)}, "the fork's a, formatted\\n");
writeFileSync(${JSON.stringify(SECOND)}, "upstream's b\\n");
`,
  "scripts/gate.mjs": `import { readFileSync, writeFileSync } from "node:fs";
writeFileSync(process.env.FIXTURE_GATE_SAW, readFileSync(${JSON.stringify(FIRST)}, "utf8"));
`,
  "scripts/build.mjs": `import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
const a = readFileSync(${JSON.stringify(FIRST)}, "utf8");
writeFileSync(process.env.PASEO_FORK_SIGN_PLAN, JSON.stringify({ a }) + "\\n");
mkdirSync("packages/desktop/release/mac-arm64/Paseo.app", { recursive: true });
`,
};

// The fixture's scripts, the signing hook its job imports, and a formatter that rewrites an
// upstream file too, which the checks read as the fold leaves it: upstream's.
function seatScripts(write, packageScripts = {}) {
  for (const [file, text] of Object.entries(HOST_SCRIPTS)) write(file, text);
  const manifest = JSON.parse(HOST_SCRIPTS["package.json"]);
  Object.assign(manifest.scripts, packageScripts);
  write("package.json", `${JSON.stringify(manifest)}\n`);
  write("fork/sign-mac.cjs", readFileSync(new URL("./sign-mac.cjs", import.meta.url), "utf8"));
  write(
    "scripts/format.mjs",
    `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(FIRST)}, "the fork's a, formatted\\n");
writeFileSync(${JSON.stringify(SECOND)}, "upstream's b\\n");
writeFileSync("packages/app/src/upstreams.ts", "upstream's own file, formatted\\n");
`,
  );
  write(
    "scripts/gate.mjs",
    `import { readFileSync, writeFileSync } from "node:fs";
const read = (file) => readFileSync(file, "utf8");
writeFileSync(process.env.FIXTURE_GATE_SAW, read(${JSON.stringify(FIRST)}) + read("packages/app/src/upstreams.ts"));
`,
  );
}

test("the px box formats the port and checks it as formatted, and the signing Mac folds that head", (t) => {
  const { repo, git, write, commit, out } = formatRepo(t);
  seatScripts(write);
  commit("upstream's scripts");
  git("tag", "-f", "v0.11.4");
  write(FIRST, "the fork's a,  as the agent left it\n");
  commit("feat(app): the fork's a");
  write(SECOND, "upstream's b \n");
  commit("fix(app): b's spacing, as the agent left it");
  write("fork/job.mjs", "the job\n");
  commit("fork: the job's own file");
  const candidate = out("rev-parse", "HEAD");
  const { runDir, gateSaw, signing, check } = seatFixture(t, repo);
  const result = check({ checks: { specs: [], tag: "v0.11.4" }, formatOnto: "v0.11.4" });
  // The fix that only the formatter undoes leaves the port, and its features with it.
  assert.deepEqual(result, { features: ["feat(app): the fork's a"], same: false });
  assert.notEqual(signing("rev-parse", "HEAD"), candidate);
  assert.equal(
    signing("log", "--format=%s", "v0.11.4..HEAD"),
    "fork: the job's own file\nfeat(app): the fork's a",
  );
  assert.equal(signing("show", `HEAD:${FIRST}`), "the fork's a, formatted");
  assert.equal(signing("show", `HEAD:${SECOND}`), "upstream's b");
  assert.equal(signing("show", "HEAD:packages/app/src/upstreams.ts"), "upstream's own file");
  assert.equal(signing("status", "--porcelain"), "");
  // The checks read the tree the fold makes: the port formatted, upstream's files as upstream's.
  assert.equal(readFileSync(gateSaw, "utf8"), "the fork's a, formatted\nupstream's own file\n");
  // The step logs come back; the result line, which carried them, leaves the seat's log.
  const seatLog = readFileSync(path.join(runDir, "seat.log"), "utf8");
  assert.match(seatLog, /^fork-seat-start$/m);
  assert.doesNotMatch(seatLog, /fork-seat-result/);
  for (const step of ["format-port", "format", "lint", "app-unit"]) {
    assert.ok(existsSync(path.join(runDir, `${step}.log`)), step);
  }
});

test("a candidate with no port to format keeps its head and features once the px box passes it", (t) => {
  const { repo, git, write, commit, out } = formatRepo(t);
  seatScripts(write);
  commit("upstream's scripts");
  git("tag", "-f", "v0.11.4");
  write(FIRST, "the fork's a\n");
  commit("feat(app): the fork's a");
  const { gateSaw, signing, check, build } = seatFixture(t, repo);
  // A file a run left untracked in the build clone never reaches the box's copy.
  writeFileSync(path.join(build, "left-behind.txt"), "a conflict agent's scratch\n");
  const result = check({ checks: { specs: [], tag: "v0.11.4" }, formatOnto: null });
  assert.deepEqual(result, { features: ["the features before the fold"], same: true });
  assert.equal(existsSync(path.join(build, "left-behind.txt")), false);
  assert.equal(signing("rev-parse", "HEAD"), out("rev-parse", "HEAD"));
  // No formatter ran: the checks read the candidate as it is.
  assert.equal(readFileSync(gateSaw, "utf8"), "the fork's a\nupstream's own file\n");
});

test("a red check on the px box fails the run at its step with its log, before any build host", (t) => {
  const { repo, git, write, commit } = formatRepo(t);
  seatScripts(write, { lint: "exit 3" });
  commit("upstream's scripts");
  git("tag", "-f", "v0.11.4");
  write(FIRST, "the fork's a\n");
  commit("feat(app): the fork's a");
  const { runDir, check } = seatFixture(t, repo);
  const result = check({ checks: { specs: [], tag: "v0.11.4" }, formatOnto: null });
  assert.equal(result.error, "StepFailure");
  assert.equal(result.step, "lint");
  assert.match(result.message, new RegExp(`\\(on ${os.hostname()}\\)$`));
  assert.equal(result.log, path.join(runDir, "lint.log"));
  assert.match(readFileSync(result.log, "utf8"), /exit=3/);
  // The checks before it ran, and none after it.
  assert.ok(existsSync(path.join(runDir, "format.log")));
  assert.equal(existsSync(path.join(runDir, "typecheck.log")), false);
});

test("the checks wait two hours in line for a px box, and the job's own limit cuts neither that wait nor the run after it (ALM-9065)", () => {
  const args = seatArgs("2027-01-01T16-23-07", {});
  const own = args.slice(0, args.indexOf("--"));
  const minutes = (option) => Number(own[own.indexOf(option) + 1]);
  assert.equal(minutes("--wait"), 120);
  assert.ok(seatLimitMs() >= (minutes("--wait") + minutes("--cap") + 30) * 60_000);
});

test("no px box or a dropped link is busy; a box that broke before, during or on another tree fails at seat", (t) => {
  const { repo, git, write, commit } = formatRepo(t);
  seatScripts(write);
  commit("upstream's scripts");
  git("tag", "-f", "v0.11.4");
  const { check } = seatFixture(t, repo);
  const run = { checks: { specs: [], tag: "v0.11.4" }, formatOnto: null };
  const busy = check(run, "busy");
  assert.equal(busy.error, "HostAway");
  assert.match(busy.message, /no px box ran the checks \(lane-test-seat exit 1: linux: none — px1/);
  const lost = check(run, "lost");
  assert.equal(lost.error, "HostAway");
  assert.match(
    lost.message,
    /px9 was picked for the checks but never got the copy \(lane-test-seat exit 1\)/,
  );
  // A ship that failed on the tree's own files is no busy box: counted, its notes the log.
  const unshipped = check(run, "unshipped");
  assert.deepEqual([unshipped.error, unshipped.step], ["StepFailure", "seat"]);
  assert.match(readFileSync(unshipped.log, "utf8"), /rsync to px9:.* exited 23/);
  const dropped = check(run, "dropped");
  assert.equal(dropped.error, "HostAway");
  assert.match(dropped.message, /the link to px9 dropped \(exit 255\)/);
  // A link that drops after the ship, before the checks start, counts nothing either.
  const early = check(run, "dropped-early");
  assert.equal(early.error, "HostAway");
  assert.match(early.message, /the link to px9 dropped \(exit 255\)/);
  // No lane-test-seat at its path is the job's own fault, never a busy box.
  const missing = check(run, "missing");
  assert.deepEqual([missing.error, missing.step], ["StepFailure", "seat"]);
  assert.match(missing.message, /lane-test-seat at .*\.gone could not run: .*ENOENT/);
  // A copy whose tracked files are not its HEAD's checks another tree.
  const dirty = check(run, "dirty");
  assert.deepEqual([dirty.error, dirty.step], ["StepFailure", "seat"]);
  assert.match(dirty.message, /the seat's copy differs from its HEAD in scripts\/gate\.mjs/);
  // The box was had: its install's failure is the candidate's or the copy's, counted and told.
  const broken = check(run, "broken");
  assert.deepEqual([broken.error, broken.step], ["StepFailure", "seat"]);
  assert.match(
    broken.message,
    /px9 took the checks but never started them \(lane-test-seat exit 1\)/,
  );
  assert.match(readFileSync(broken.log, "utf8"), /npm error code EUSAGE/);
  const cut = check(run, "cut");
  assert.deepEqual([cut.error, cut.step], ["StepFailure", "seat"]);
  assert.match(cut.message, /the checks on px9 ended with exit 1 and no result/);
  const other = check(run, "other");
  assert.deepEqual([other.error, other.step], ["StepFailure", "seat"]);
  assert.match(
    other.message,
    /the seat's copy holds tree [0-9a-f]+, not the candidate's [0-9a-f]+/,
  );
});

test("a candidate whose checks passed is not checked again; its port folds from the kept patch", (t) => {
  const { repo, git, write, commit, out } = formatRepo(t);
  seatScripts(write);
  commit("upstream's scripts");
  git("tag", "-f", "v0.11.4");
  write(FIRST, "the fork's a,  as the agent left it\n");
  commit("feat(app): the fork's a");
  const candidate = out("rev-parse", "HEAD");
  const { runDir, signing, check, build } = seatFixture(t, repo);
  const run = { checks: { specs: [], tag: "v0.11.4" }, formatOnto: "v0.11.4" };
  const first = check(run);
  assert.deepEqual(first.features, ["feat(app): the fork's a"]);
  const folded = signing("rev-parse", "HEAD^{tree}");
  // The next hour's run starts from the same candidate, and every px box is full.
  signing("checkout", "-q", "-f", "--detach", candidate);
  const again = check(run, "busy");
  assert.deepEqual(again.features, ["feat(app): the fork's a"]);
  assert.equal(signing("rev-parse", "HEAD^{tree}"), folded);
  assert.equal(signing("show", `HEAD:${FIRST}`), "the fork's a, formatted");
  assert.match(
    readFileSync(path.join(runDir, "..", "..", "job.log"), "utf8"),
    /logs in runs\/2026-12-09T18-00-00 for this candidate; not run again/,
  );
  // A job script edited past the tree (a hand run from a worktree) checks anew.
  const edited = mkdtempSync(path.join(os.tmpdir(), "fork-job-"));
  t.after(() => rmSync(edited, { recursive: true, force: true }));
  const job = readFileSync(new URL("./release.mjs", import.meta.url), "utf8");
  writeFileSync(path.join(edited, "release.mjs"), `${job}\n// an edit not on the tree\n`);
  writeFileSync(
    path.join(edited, "sign-mac.cjs"),
    readFileSync(new URL("./sign-mac.cjs", import.meta.url), "utf8"),
  );
  signing("checkout", "-q", "-f", "--detach", candidate);
  const editedJob = check(run, "busy", pathToFileURL(path.join(edited, "release.mjs")).href);
  assert.equal(editedJob.error, "HostAway");
  // Another tree, or other checks on the same tree, are checked anew: the full seat says so.
  signing("checkout", "-q", "-f", "--detach", candidate);
  const otherSpecs = check(
    { ...run, checks: { specs: ["e2e/browser/x.spec.ts"], tag: "v0.11.4" } },
    "busy",
  );
  assert.equal(otherSpecs.error, "HostAway");
  writeFileSync(path.join(build, FIRST), "the fork's a, changed\n");
  spawnSync("git", ["-C", build, "commit", "-qam", "feat(app): a again", "--no-verify"], {
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "f",
      GIT_AUTHOR_EMAIL: "f@x",
      GIT_COMMITTER_NAME: "f",
      GIT_COMMITTER_EMAIL: "f@x",
    },
  });
  const otherTree = check(run, "busy");
  assert.equal(otherTree.error, "HostAway");
});

// oxlint's report of one error in each of `files`, as the lint step's log holds it.
const lintReport = (...files) =>
  [
    "$ npm run lint",
    ...files.map(
      (file) =>
        `  x oxc(no-map-spread): Spreading to modify array elements in \`map\` calls is inefficient\n      ,-[${file}:1:8]\n 1 | return [...keys];\n   :        ^^^^^^^\n   \`----\n  help: use \`push\` instead of spreading\n`,
    ),
    `Found 0 warnings and ${files.length} errors.`,
    "exit=1",
    "",
  ].join("\n");

test("a lint report names the files its errors lie in, a warning's file left out", () => {
  assert.deepEqual(lintFiles(lintReport(FIRST, SECOND, FIRST)), [FIRST, SECOND]);
  const warned = `  ! eslint(no-console): Unexpected console statement\n   ,-[${SECOND}:3:1]\n   \`----\n`;
  assert.deepEqual(lintFiles(`${warned}${lintReport(FIRST)}`), [FIRST]);
  assert.deepEqual(lintFiles(`${lintReport(FIRST)}${warned}`), [FIRST]);
  // as a terminal that draws boxes prints it
  const boxed = `\n  \x1b[31m×\x1b[0m oxc(no-map-spread): Spreading\n   ╭─[${SECOND}:9:2]\n 9 │ x\n   ╰────\n`;
  assert.deepEqual(lintFiles(boxed), [SECOND]);
  assert.deepEqual(lintFiles("$ npm run lint\nnpm error code ENOENT\nexit=254\n"), []);
});

const QUIET = "packages/app/src/quiet.ts";

// One signing Mac's fixPort in a child process, whose job folder (PASEO_FORK_ROOT) is the test's
// own: its agent writes `edits`, each file's text as the agent would leave it, and answers `reply`.
const LINT_RUN = `
import { writeFileSync } from "node:fs";
import path from "node:path";
const { fixPort } = await import(process.env.JOB_URL);
const { cwd, report, edits, reply, step, tag, keep } = JSON.parse(process.env.RUN);
const logFile = path.join(process.env.PASEO_FORK_ROOT, "lint.log");
writeFileSync(logFile, report);
const asked = [];
const askAgent = (ask) => {
  asked.push({ step: ask.step, tag: ask.tag, files: ask.files, report: ask.report });
  for (const [file, text] of Object.entries(edits)) writeFileSync(path.join(cwd, file), text);
  return { status: 0, stdout: reply };
};
const fixed = fixPort({ step, logFile }, { tag, cwd, keep, askAgent });
process.stdout.write("\\n" + JSON.stringify({ fixed, asked }) + "\\n");
`;

// A port of two commits on v0.11.4, the first changing a and b and the second a again, with the
// rebase kept as rebaseOnto keeps it, and `lint`, one run's fixPort on it in LINT_RUN.
function lintRepo(t) {
  const fixture = formatRepo(t);
  const { repo, git, write, commit, out } = fixture;
  // A file of upstream's that holds a silencing comment of its own.
  write(QUIET, "upstream's quiet file // eslint-disable-line no-console\n");
  commit("upstream's quiet file");
  git("tag", "-f", "v0.11.4");
  write(FIRST, "return [...keys];\n");
  // b holds a comment that silences a rule, as upstream's own code may: a fix that keeps it is one.
  write(SECOND, "the fork's b // eslint-disable-line no-console\n");
  // The packages by whose names a typecheck's report places its files.
  write("packages/app/package.json", `${JSON.stringify({ name: "@getpaseo/app" })}\n`);
  write("packages/server/package.json", `${JSON.stringify({ name: "@getpaseo/server" })}\n`);
  commit("feat(app): the fork's a and b");
  write(FIRST, "return [...keys]; // again\n");
  commit("fix(app): the fork's next a");
  const port = out("rev-parse", "HEAD");
  const record = path.join(repo, ".git", "fork-kept-rebase.json");
  const kept = { onto: "o", base: "b", source: "s", result: port, drop: [], resolvedBy: "agent" };
  writeFileSync(record, `${JSON.stringify(kept)}\n`);
  const root = mkdtempSync(path.join(os.tmpdir(), "fork-root-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const lint = (run) => {
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", LINT_RUN], {
      encoding: "utf8",
      env: {
        ...process.env,
        PASEO_FORK_ROOT: root,
        JOB_URL: new URL("./release.mjs", import.meta.url).href,
        RUN: JSON.stringify({
          cwd: repo,
          report: lintReport(FIRST),
          edits: {},
          reply: "FIXED",
          step: "lint",
          tag: "v0.11.4",
          keep: true,
          ...run,
        }),
      },
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout.trim().split("\n").at(-1));
  };
  return { ...fixture, port, lint, jobLog: () => readFileSync(path.join(root, "job.log"), "utf8") };
}

test("a port's red lint goes to the agent once, its fix folded into the last commit of each file and kept", (t) => {
  const { repo, out, port, lint, jobLog } = lintRepo(t);
  const subjects = out("log", "--format=%s %an", "v0.11.4..HEAD");
  const result = lint({
    report: lintReport(FIRST, SECOND),
    reply: "Both files read as the rule asks.\n**FIXED**",
    edits: {
      [FIRST]: "return keys; // again\n",
      [SECOND]: "the fork's b, as lint asks // eslint-disable-line no-console\n",
      "packages/app/src/upstreams.ts": "upstream's own file, which the agent may not edit\n",
    },
  });
  assert.deepEqual(result.fixed, [FIRST, SECOND]);
  assert.equal(result.asked.length, 1);
  assert.deepEqual(result.asked[0].files, [FIRST, SECOND]);
  assert.deepEqual([result.asked[0].step, result.asked[0].tag], ["lint", "v0.11.4"]);
  assert.match(result.asked[0].report, /Found 0 warnings and 2 errors\./);
  assert.notEqual(out("rev-parse", "HEAD"), port);
  assert.equal(out("log", "--format=%s %an", "v0.11.4..HEAD"), subjects);
  assert.equal(out("status", "--porcelain"), "");
  assert.equal(out("show", "HEAD:" + FIRST), "return keys; // again");
  assert.equal(out("show", "HEAD~1:" + FIRST), "return [...keys];");
  assert.equal(
    out("show", "HEAD~1:" + SECOND),
    "the fork's b, as lint asks // eslint-disable-line no-console",
  );
  assert.equal(out("show", "HEAD:packages/app/src/upstreams.ts"), "upstream's own file");
  // The next run starts from the fixed port: the kept rebase and its ref hold that head.
  const kept = readKeptRebase(repo);
  assert.equal(kept.result, out("rev-parse", "HEAD"));
  assert.deepEqual([kept.source, kept.resolvedBy, kept.agentFixed], ["s", "agent", ["lint"]]);
  assert.equal(out("rev-parse", "refs/fork/kept-rebase"), kept.result);
  assert.match(
    jobLog(),
    /lint is red in the port's .*a\.ts, .*b\.ts: the conflict agent fixes it once/,
  );
  assert.match(jobLog(), /fixed the port's lint: /);
});

test("a red lint the agent may not or does not fix leaves the port as it was", (t) => {
  const { repo, out, port, lint, jobLog } = lintRepo(t);
  const untouched = (result, asked) => {
    assert.equal(result.fixed, null);
    assert.equal(result.asked.length, asked);
    assert.equal(out("rev-parse", "HEAD"), port);
    assert.equal(out("status", "--porcelain"), "");
    assert.equal(readKeptRebase(repo).result, port);
    assert.equal(readKeptRebase(repo).agentFixed, undefined);
  };
  const edits = { [FIRST]: "return keys; // again\n" };
  // An error in a file that is upstream's is no port's to fix, whatever lies beside it.
  untouched(lint({ report: lintReport(FIRST, "packages/app/src/upstreams.ts"), edits }), 0);
  // Another step's red, a candidate no rebase wrote, and a report that names no file.
  untouched(lint({ step: "app-unit", edits }), 0);
  untouched(lint({ tag: null, edits }), 0);
  untouched(lint({ report: "$ npm run lint\nnpm error code ENOENT\nexit=254\n", edits }), 0);
  // An agent that cannot, its half-made edit thrown away, and one that changed nothing.
  untouched(lint({ reply: "CANNOT: the rule asks for a rewrite of upstream's code", edits }), 1);
  assert.match(jobLog(), /the conflict agent fixed no lint \(exit 0\): CANNOT: the rule asks/);
  untouched(lint({ edits: {} }), 1);
  // A last line that only ends in the word, and a rule silenced under a FIXED, are no fix.
  untouched(lint({ reply: "The spread stays, so it is NOT FIXED", edits }), 1);
  const silenced = {
    [FIRST]: "// oxlint-disable-next-line oxc/no-map-spread\nreturn [...keys];\n",
  };
  untouched(lint({ reply: "Done.\n**FIXED**", edits: silenced }), 1);
  assert.match(jobLog(), /fixed no lint \(exit 0\): its edit silences a check with a comment/);
  // Nor is a rule added to the comment b already holds, or that comment traded for a new one.
  const widened = {
    [SECOND]: "the fork's b // eslint-disable-line no-console, oxc/no-map-spread\n",
  };
  untouched(lint({ edits: widened }), 1);
  const traded = {
    [SECOND]: "the fork's b\n",
    [FIRST]: "// oxlint-disable-next-line oxc/no-map-spread\nreturn [...keys]; // again\n",
  };
  untouched(lint({ edits: traded }), 1);
  // Nor does a comment taken out of upstream's file, an edit the fold puts back, excuse its words
  // put into the port.
  const borrowed = {
    [QUIET]: "upstream's quiet file\n",
    [FIRST]: "return [...keys]; // again // eslint-disable-line no-console\n",
  };
  untouched(lint({ edits: borrowed }), 1);
  // A dry run fixes the port and leaves the kept rebase as it reads it.
  const dry = lint({ keep: false, edits });
  assert.deepEqual(dry.fixed, [FIRST]);
  assert.notEqual(out("rev-parse", "HEAD"), port);
  assert.equal(readKeptRebase(repo).result, port);
});

test("an edit's new silencing comments are read file by file, by their words, one for one", () => {
  const mark = /\b(?:oxlint|eslint)-disable/;
  const file = (name, ...lines) =>
    [
      `diff --git a/${name} b/${name}`,
      "index 1a2b3c4..5d6e7f8 100644",
      `--- a/${name}`,
      `+++ b/${name}`,
      "@@ -3 +3 @@",
      ...lines,
    ].join("\n");
  const kept = file(
    "a.ts",
    "-x(); // eslint-disable-line no-console",
    "+y(); // eslint-disable-line no-console",
  );
  assert.deepEqual(newMarks(kept, mark), []);
  const widened = file(
    "a.ts",
    "-x(); // eslint-disable-line a",
    "+x(); // eslint-disable-line a, b",
  );
  assert.deepEqual(newMarks(widened, mark), ["eslint-disable-line a, b"]);
  // One comment taken away answers for one put in, never two.
  const twice = file(
    "a.ts",
    "-// oxlint-disable-next-line a",
    "+// oxlint-disable-next-line a",
    "+// oxlint-disable-next-line a",
  );
  assert.deepEqual(newMarks(twice, mark), ["oxlint-disable-next-line a"]);
  // Another file's removal answers for nothing here.
  const across = `${file("upstreams.ts", "-// eslint-disable-next-line a")}\n${file("a.ts", "+// eslint-disable-next-line a")}`;
  assert.deepEqual(newMarks(across, mark), ["eslint-disable-next-line a"]);
  // A header that names such a file, a line with no newline and a plain edit bring none.
  const named = file("eslint-disable.ts", "-x();", "+y();", "\\ No newline at end of file");
  assert.deepEqual(newMarks(named, mark), []);
  assert.deepEqual(newMarks("", mark), []);
});

// A typecheck's report as the step's log holds it: npm's header for each package, then tsgo's
// errors in `files`, each named from the folder of `under`.
const typeReport = (under, ...files) =>
  [
    "$ npm run typecheck",
    "",
    "> paseo@0.22.0 typecheck",
    "> npm run typecheck --workspaces --if-present",
    "",
    "> @getpaseo/server@0.22.0 typecheck",
    "> tsgo -p tsconfig.server.typecheck.json --noEmit",
    "",
    `> ${under}@0.22.0 typecheck`,
    "> tsgo --noEmit",
    "",
    ...files.flatMap((file) => [
      `${file}(483,57): error TS2345: Argument of type 'A[]' is not assignable to parameter of type 'readonly B[]'.`,
      "  Type 'null' is not assignable to type 'string'.",
    ]),
    "npm error Lifecycle script `typecheck` failed with error:",
    "exit=2",
    "",
  ].join("\n");

test("a port's red typecheck goes to the agent as its lint does, its files placed by their package", (t) => {
  const dirs = new Map([
    ["paseo", "."],
    ["@getpaseo/app", "packages/app"],
    ["@getpaseo/server", "packages/server"],
  ]);
  const report = typeReport("@getpaseo/app", "src/a.ts", "src/b.ts", "src/a.ts");
  assert.deepEqual(typeFiles(report, dirs), [FIRST, SECOND]);
  assert.deepEqual(typeFiles(typeReport("paseo", "fork/release.mjs"), dirs), ["fork/release.mjs"]);
  assert.deepEqual(typeFiles("$ npm run typecheck\nexit=0\n", dirs), []);
  // An error under a package nobody placed, or under none, is nobody's file to guess.
  assert.equal(typeFiles(typeReport("@getpaseo/website", "src/a.ts"), dirs), null);
  assert.equal(typeFiles("src/a.ts(1,1): error TS2304: Cannot find name 'x'.\n", dirs), null);

  const { repo, out, port, lint, jobLog } = lintRepo(t);
  const typed = { step: "typecheck", report };
  // The same file's name under the server's package is upstream's file, no port's to fix.
  const servers = lint({ ...typed, report: typeReport("@getpaseo/server", "src/a.ts") });
  assert.deepEqual([servers.fixed, servers.asked.length], [null, 0]);
  // An error silenced is no fix.
  const ignored = { [FIRST]: "// @ts-expect-error the port's types\nreturn [...keys]; // again\n" };
  const silenced = lint({ ...typed, edits: ignored });
  assert.deepEqual([silenced.fixed, silenced.asked.length], [null, 1]);
  assert.match(jobLog(), /fixed no typecheck \(exit 0\): its edit silences a check with a comment/);
  // Nor is one that silences the other check on its way.
  const disabled = { [FIRST]: "// oxlint-disable-next-line\nreturn keys ?? []; // again\n" };
  const crossed = lint({ ...typed, edits: disabled });
  assert.deepEqual([crossed.fixed, crossed.asked.length], [null, 1]);
  assert.equal(out("rev-parse", "HEAD"), port);
  const edits = { [FIRST]: "return keys ?? []; // again\n", [SECOND]: "the fork's b, typed\n" };
  const result = lint({ ...typed, edits });
  assert.deepEqual(result.fixed, [FIRST, SECOND]);
  assert.deepEqual([result.asked[0].step, result.asked[0].files], ["typecheck", [FIRST, SECOND]]);
  assert.equal(out("show", "HEAD:" + FIRST), "return keys ?? []; // again");
  assert.equal(out("show", "HEAD~1:" + SECOND), "the fork's b, typed");
  assert.equal(out("status", "--porcelain"), "");
  // The kept rebase names each check the agent fixed in the port, a later one beside an earlier.
  assert.deepEqual(readKeptRebase(repo).agentFixed, ["typecheck"]);
  const linted = lint({ edits: { [FIRST]: "return keys; // again\n" } });
  assert.deepEqual(linted.fixed, [FIRST]);
  assert.deepEqual(readKeptRebase(repo).agentFixed, ["typecheck", "lint"]);
  assert.match(jobLog(), /typecheck is red in the port's .*a\.ts, .*b\.ts: the conflict agent/);
  assert.match(jobLog(), /fixed the port's typecheck: /);
});

// checkOnSeat as SEAT_RUN runs it, its fix of a red check (fixPort) with an agent that writes
// `fixes`' text for that check to each file of the report and names its run in `calls`.
const FIX_SEAT_RUN = `
import { appendFileSync, writeFileSync } from "node:fs";
import path from "node:path";
const { checkOnSeat, fixPort } = await import(process.env.JOB_URL);
const { fixes, calls, ...run } = JSON.parse(process.env.RUN);
const askAgent = ({ step, files, cwd }) => {
  appendFileSync(calls, step + ":" + files.join(",") + "\\n");
  for (const file of files) writeFileSync(path.join(cwd, file), fixes[step]);
  return { status: 0, stdout: "FIXED" };
};
const fix = (error, at) => fixPort(error, { ...at, askAgent });
let out;
try {
  out = { features: checkOnSeat({ ...run, features: ["the features before the fold"], fix }) };
} catch (error) {
  out = { error: error.constructor.name, step: error.step, message: error.message, log: error.logFile };
}
process.stdout.write("\\n" + JSON.stringify(out) + "\\n");
`;

test("a port whose lint or typecheck is red on the px box is fixed by the agent, each once, and checked again", (t) => {
  const { repo, git, write, commit } = formatRepo(t);
  seatScripts(write, {
    format: "true",
    lint: "node scripts/lint.mjs",
    typecheck: "node scripts/typecheck.mjs",
  });
  write(
    "scripts/lint.mjs",
    `import { readFileSync } from "node:fs";
const file = ${JSON.stringify(FIRST)};
if (readFileSync(file, "utf8").includes("[...keys]")) {
  console.log("  x oxc(no-map-spread): Spreading\\n   ,-[" + file + ":1:8]\\n 1 | return [...keys];\\n");
  process.exit(1);
}
`,
  );
  write(
    "scripts/typecheck.mjs",
    `import { readFileSync } from "node:fs";
if (readFileSync(${JSON.stringify(FIRST)}, "utf8").includes("null")) {
  console.log("\\n> @getpaseo/app@0.11.4 typecheck\\n> tsgo --noEmit\\n");
  console.log("src/a.ts(1,8): error TS2322: Type 'null' is not assignable to type 'string'.");
  process.exit(2);
}
`,
  );
  commit("upstream's scripts");
  git("tag", "-f", "v0.11.4");
  write(FIRST, "return [...keys] as null;\n");
  commit("feat(app): the fork's a");
  const { runDir, gateSaw, signing, check } = seatFixture(t, repo);
  const calls = path.join(runDir, "..", "agent-calls");
  const asked = () => readFileSync(calls, "utf8");
  const run = { checks: { specs: [], tag: "v0.11.4" }, formatOnto: "v0.11.4", calls };
  const candidate = signing("rev-parse", "HEAD");
  // A fix that leaves the lint red is a second red: the run fails at lint, the agent asked once.
  const still = check(
    { ...run, fixes: { lint: "return [...keys] as null; // still\n" } },
    "",
    undefined,
    FIX_SEAT_RUN,
  );
  assert.deepEqual([still.error, still.step], ["StepFailure", "lint"]);
  assert.equal(asked(), `lint:${FIRST}\n`);
  assert.equal(existsSync(path.join(runDir, "typecheck.log")), false);
  rmSync(calls);
  signing("checkout", "-q", "-f", "--detach", candidate);
  // The lint's fix leaves the types red, which is the agent's to fix as well, in the same run.
  const fixes = { lint: "return keys as null;\n", typecheck: "return keys;\n" };
  const result = check({ ...run, fixes }, "", undefined, FIX_SEAT_RUN);
  assert.deepEqual(result, { features: ["feat(app): the fork's a"] });
  assert.equal(asked(), `lint:${FIRST}\ntypecheck:${FIRST}\n`);
  assert.equal(signing("log", "--format=%s", "v0.11.4..HEAD"), "feat(app): the fork's a");
  assert.equal(signing("show", `HEAD:${FIRST}`), "return keys;");
  assert.equal(signing("status", "--porcelain"), "");
  // The last run checked the fixed port to its end; each red run's seat logs stay beside it.
  assert.equal(readFileSync(gateSaw, "utf8"), "return keys;\nupstream's own file\n");
  assert.ok(existsSync(path.join(runDir, "app-unit.log")));
  for (const step of ["lint", "typecheck"]) {
    const seatLog = readFileSync(path.join(runDir, `${step}-red-seat.log`), "utf8");
    assert.match(seatLog, /^fork-seat-start$/m);
    assert.ok(existsSync(path.join(runDir, `${step}-red-seat-notes.log`)));
    assert.match(readFileSync(path.join(runDir, `${step}.log`), "utf8"), /exit=[12]\n[^]*exit=0\n/);
  }
});

test("the agent on a port's red check may edit and read, never stage, write a new file or silence the check", () => {
  const tools = FIX_AGENT_TOOLS.split(",");
  assert.ok(tools.includes("Edit"));
  assert.ok(!tools.includes("Write"));
  assert.ok(!tools.some((tool) => /git (add|rm|commit|rebase|reset|checkout)/.test(tool)));
  const ask = { step: "lint", tag: "v0.22.0", files: [FIRST], report: lintReport(FIRST) };
  const prompt = fixPrompt(ask);
  const args = fixAgentArgs(ask);
  assert.equal(args[args.indexOf("--allowedTools") + 1], FIX_AGENT_TOOLS);
  assert.equal(args[args.indexOf("-p") + 1], prompt);
  assert.match(prompt, /replayed onto upstream's new stable tag v0\.22\.0/);
  assert.match(prompt, /upstream's linter \(npm run lint\) then failed/);
  assert.match(prompt, /- packages\/app\/src\/a\.ts/);
  assert.match(prompt, /oxc\(no-map-spread\)/);
  assert.match(prompt, /\.oxlintrc\.json holds them/);
  assert.match(prompt, /no disable comment, no change to the lint config/);
  assert.match(prompt, /The last line of your reply is FIXED, or CANNOT: /);
  const typed = fixPrompt({
    ...ask,
    step: "typecheck",
    report: typeReport("@getpaseo/app", "src/a.ts"),
  });
  assert.match(typed, /You are fixing type errors/);
  assert.match(typed, /upstream's typecheck \(npm run typecheck\) then failed/);
  assert.match(typed, /src\/a\.ts\(483,57\): error TS2345/);
  assert.match(typed, /no @ts-ignore, @ts-expect-error or @ts-nocheck, no change to a tsconfig/);
});

test("the checks run on the seat's own Node when it is upstream's major, else on one fetched once", (t) => {
  const home = mkdtempSync(path.join(os.tmpdir(), "fork-seat-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const fetched = [];
  const fetch = (major, dir) => {
    fetched.push([major, dir]);
    mkdirSync(path.join(dir, "bin"), { recursive: true });
    writeFileSync(path.join(dir, "bin", "node"), "");
  };
  const cwd = path.join(home, "tree");
  const lock = (version) => {
    mkdirSync(cwd, { recursive: true });
    const packages = { "node_modules/playwright-core": { version } };
    writeFileSync(path.join(cwd, "package-lock.json"), JSON.stringify({ packages }));
  };
  lock("1.60.0");
  assert.equal(seatNode(22, { home, running: "22.23.5", fetch, cwd }), null);
  assert.equal(seatNode("22", { home, running: "22.1.0", fetch, cwd }), null);
  const dir = path.join(home, ".cache/paseo-fork/node-24");
  const first = seatNode(24, { home, running: "22.23.5", fetch, cwd });
  assert.equal(first.PATH.split(":")[0], `${dir}/bin`);
  assert.equal(
    seatNode(24, { home, running: "26.0.0", fetch, cwd }).PATH.split(":")[0],
    `${dir}/bin`,
  );
  assert.deepEqual(fetched, [[24, dir]]);
  // A Playwright before 1.60 hangs its browser install on Node 24.16+: no other major for it.
  lock("1.58.2");
  assert.equal(seatNode(22, { home, running: "22.23.5", fetch, cwd }), null);
  assert.throws(
    () => seatNode(24, { home, running: "22.23.5", fetch, cwd }),
    (error) => {
      assert.equal(error.step, "node");
      assert.match(error.message, /Playwright 1\.58\.2 hangs installing browsers on Node 24\.16\+/);
      return true;
    },
  );
});

test("a port the formatter leaves alone keeps its head", (t) => {
  const { write, commit, out, formatPort } = formatRepo(t);
  write(FIRST, "the fork's a\n");
  commit("feat(app): the fork's a");
  const before = out("rev-parse", "HEAD");
  assert.equal(formatPort({ [FIRST]: "the fork's a\n" }), before);
  assert.equal(out("rev-parse", "HEAD"), before);
});

test("the conflict agent may git rm a file upstream deleted, and its prompt says to", () => {
  const tools = CONFLICT_AGENT_TOOLS.split(",");
  assert.ok(tools.includes("Bash(git rm:*)"));
  assert.ok(tools.includes("Bash(git add:*)"));
  assert.ok(!tools.some((tool) => /git (commit|rebase|reset|checkout)/.test(tool)));
  const stop = {
    commit: "6827d2572",
    oldBase: "v0.15.0",
    newBase: "v0.16.0",
    files: ["packages/app/src/lib/overlay-root.test.tsx"],
  };
  const prompt = conflictPrompt(stop);
  const args = conflictAgentArgs(stop);
  assert.equal(args[args.indexOf("--allowedTools") + 1], CONFLICT_AGENT_TOOLS);
  assert.equal(args[args.indexOf("-p") + 1], prompt);
  assert.match(prompt, /- packages\/app\/src\/lib\/overlay-root\.test\.tsx/);
  assert.match(prompt, /upstream deleted is resolved with git rm <file> \(never --cached/);
});

test("the build host checks out the candidate without the last build's ignored files", (t) => {
  const { repo, git, write, commit } = upstreamRepo(t);
  const routes = "packages/app/.expo/types/router.d.ts";
  write(".gitignore", ".expo/\nnode_modules/\ndist/\n");
  write("packages/app/src/routes.ts", "the candidate's routes\n");
  commit("the candidate");
  git("branch", "fork-candidate");
  // As the last build left the checkout: its generated routes, deps and output, a stray file
  // and a tracked file edited in place.
  write(routes, "the previous version's routes\n");
  write("node_modules/dep/index.js", "dep\n");
  write("packages/app/dist/index.html", "built\n");
  write("stray.txt", "left over\n");
  write("packages/app/src/routes.ts", "edited by a step\n");
  checkoutCandidate({ cwd: repo });
  const status = spawnSync("git", ["status", "--porcelain", "--ignored"], {
    cwd: repo,
    encoding: "utf8",
  });
  assert.equal(status.stdout, "");
  const head = (ref) =>
    spawnSync("git", ["rev-parse", ref], { cwd: repo, encoding: "utf8" }).stdout.trim();
  assert.equal(head("HEAD"), head("fork-candidate"));
  assert.equal(
    readFileSync(path.join(repo, "packages/app/src/routes.ts"), "utf8"),
    "the candidate's routes\n",
  );
});

test("a release folder names every file the updater needs and the version in its manifest", () => {
  const names = releaseFileNames("0.12.0-fork.2");
  assert.deepEqual(names, [
    "Paseo-0.12.0-fork.2-arm64.dmg",
    "Paseo-0.12.0-fork.2-arm64.dmg.blockmap",
    "Paseo-0.12.0-fork.2-arm64.zip",
    "Paseo-0.12.0-fork.2-arm64.zip.blockmap",
    "latest-mac.yml",
  ]);
  assert.equal(
    releaseFilesProblem(
      "0.12.0-fork.2",
      [...names, "builder-debug.yml"],
      "version: 0.12.0-fork.2\nfiles:\n",
    ),
    null,
  );
  assert.match(
    releaseFilesProblem("0.12.0-fork.2", names.slice(1), "version: 0.12.0-fork.2\n"),
    /missing release files: Paseo-0.12.0-fork.2-arm64.dmg$/,
  );
  assert.match(
    releaseFilesProblem("0.12.0-fork.2", names, "version: 0.12.0-fork.1\n"),
    /does not name version 0.12.0-fork.2/,
  );
});

test("the build hands electron-builder the signing hook and the ad-hoc identity", () => {
  // electron-builder 26.18.0 calls mac.sign only once it has an identity; the build host has none.
  const args = buildArgs("someone");
  const config = args.filter((arg) => arg.startsWith("-c.mac."));
  assert.deepEqual(config, [
    `-c.mac.sign=${path.join(path.dirname(fileURLToPath(import.meta.url)), "sign-mac.cjs")}`,
    "-c.mac.identity=-",
    "-c.mac.notarize=false",
  ]);
  assert.deepEqual(args.slice(0, 3), ["run", "build:desktop", "--"]);
  assert.ok(args.includes("-c.publish.owner=someone"));
  assert.deepEqual(args.slice(args.indexOf("--mac"), args.indexOf("--mac") + 3), [
    "--mac",
    "zip",
    "--arm64",
  ]);
});

test("the app's unit tests try a failed test once more, and the e2e step runs only the branch's specs", () => {
  const byStep = (specs, tag = "v0.20.1", flakes = undefined) =>
    Object.fromEntries(gateSteps(specs, tag, flakes).map(([step, ...rest]) => [step, rest]));
  const appUnits = (steps) =>
    steps.filter(([step]) => step === "app-unit").map(([, ...rest]) => rest);
  const tests = (project, rest) => [
    "npm",
    ["run", "test", "--workspace=@getpaseo/app", "--", ...project, "--retry=1", ...rest],
  ];
  const skip = `--testNamePattern=${skipPattern(flakesOn("v0.20.1").skip)}`;
  assert.deepEqual(appUnits(gateSteps(["e2e/browser/a.spec.ts"], "v0.20.1")), [
    tests(["--project", "unit"], ["--reporter=verbose", skip]),
    tests(["--project", "browser"], ["--reporter=verbose", skip]),
  ]);
  const withSpecs = byStep(["e2e/browser/a.spec.ts"]);
  assert.deepEqual(withSpecs.e2e, [
    "npm",
    ["run", "test:e2e", "--workspace=@getpaseo/app", "--", "e2e/browser/a.spec.ts"],
  ]);
  assert.equal(gateSteps([], "v0.20.0").at(-1)[0], "two-way-audio");
  // With no flake listed for the run's tag, or no tag named, app-unit leaves no test out: an
  // empty pattern would match none.
  const all = [
    tests(["--project", "unit"], ["--reporter=verbose"]),
    tests(["--project", "browser"], ["--reporter=verbose"]),
  ];
  assert.deepEqual(appUnits(gateSteps([], "v0.20.0", [])), all);
  assert.deepEqual(appUnits(gateSteps([], "v0.20.1", [{ name: "a flake", tag: "v0.20.0" }])), all);
  assert.deepEqual(appUnits(gateSteps([], undefined, [{ name: "a flake", tag: "v0.20.0" }])), all);
  assert.equal(byStep([]).e2e, undefined);
});

test("the app's browser tests run in browserShards' shards, each its own Chromium page, the unit tests first", () => {
  const steps = gateSteps([], "v0.20.0", [], {}, 3);
  const names = steps.map(([step]) => step);
  const first = names.indexOf("app-unit");
  // One app-unit step per run, together, so each appends to app-unit.log and gate names the
  // retried tests once, after the last.
  assert.deepEqual(names.slice(first - 1, first + 5), [
    "app-deps",
    "app-unit",
    "app-unit",
    "app-unit",
    "app-unit",
    "two-way-audio",
  ]);
  assert.deepEqual(
    steps
      .filter(([step]) => step === "app-unit")
      .map(([, , args]) => args.slice(4, args.indexOf("--retry=1"))),
    [
      ["--project", "unit"],
      ["--project", "browser", "--shard=1/3"],
      ["--project", "browser", "--shard=2/3"],
      ["--project", "browser", "--shard=3/3"],
    ],
  );
});

test("the browser shard count is twice upstream's runner's, one when it splits none", () => {
  const runner = [
    'const vitestEntry = join(dirname(require.resolve("vitest/package.json")), "vitest.mjs");',
    "const BROWSER_SHARDS = 3;",
    "const CI_BROWSER_CONCURRENCY = 2;",
  ].join("\n");
  // Half of upstream's share of the files per Chromium page (ALM-8107).
  assert.equal(browserShards(runner), 6);
  assert.equal(browserShards(runner.replace("= 3;", "= 4;")), 8);
  assert.equal(browserShards(runner.replace("= 3;", "= 0;")), 2);
  assert.equal(browserShards("const CI_BROWSER_CONCURRENCY = 2;"), 1);
  // A tag with no runner (its test script is vitest run alone).
  assert.equal(browserShards(null), 1);
});

// What vitest prints when its Chromium page goes mid-run, as app-unit.log held it on px2 (ALM-8107).
const BROWSER_DROP = [
  " \u001b[32m✓\u001b[39m  browser (chromium)  src/a.browser.test.tsx > a > renders 18ms",
  "⎯⎯⎯⎯⎯⎯ Unhandled Errors ⎯⎯⎯⎯⎯⎯",
  "⎯⎯⎯⎯⎯⎯ Unhandled Error ⎯⎯⎯⎯⎯⎯⎯",
  "Error: Failed to run the test /tree/packages/app/src/b.browser.test.tsx.",
  "Caused by: Error: [vitest] Browser connection was closed while running tests. Was the page closed unexpectedly?",
  'Caused by: Error: [birpc] rpc is closed, cannot call "createTesters"',
  " Test Files  \u001b[32m35 passed\u001b[39m (44)",
  "      Tests  \u001b[32m241 passed\u001b[39m (241)",
  "     Errors  \u001b[31m1 error\u001b[39m",
].join("\n");

test("an app-unit run that lost its browser page and nothing else is a drop", () => {
  assert.equal(browserDropped(BROWSER_DROP), true);
  // A failed test beside the drop is the test's failure.
  const failed = BROWSER_DROP.replace("Test Files  ", "Test Files  1 failed | ").replace(
    "Tests  ",
    "Tests  2 failed | ",
  );
  assert.equal(browserDropped(failed), false);
  // Another unhandled error beside the drop is no drop either.
  const other = `${BROWSER_DROP}\n⎯⎯⎯⎯⎯⎯ Unhandled Error ⎯⎯⎯⎯⎯⎯⎯\nTypeError: x is undefined`;
  assert.equal(browserDropped(other), false);
  assert.equal(browserDropped(" Test Files  44 passed (44)\nexit=0\n"), false);
  assert.equal(browserDropped(""), false);
});

// One gate step in a child process whose job folder (PASEO_FORK_ROOT) is the test's own; the
// step is TRY, a node script that prints vitest's drop on every try `drops` names (1-based) and
// passes on any other, with a failed test beside its drop when `failed` is set.
const GATE_STEP = `
const { gateStep } = await import(process.env.JOB_URL);
const { runDir, step } = JSON.parse(process.env.RUN);
try {
  gateStep(step, { runDir, env: {} });
  process.stdout.write("\\nPASSED\\n");
} catch (error) {
  process.stdout.write("\\nFAILED " + error.constructor.name + " " + error.step + ": " + error.message + "\\n");
}
`;
const TRY = `
const { appendFileSync, readFileSync } = require("node:fs");
const { tries, drops, failed, drop } = JSON.parse(process.env.TRY);
appendFileSync(tries, "x");
const n = readFileSync(tries, "utf8").length;
if (!drops.includes(n)) { console.log(" Test Files  44 passed (44)"); process.exit(0); }
console.log(failed ? drop.replace("Tests  ", "Tests  1 failed | ") : drop);
process.exit(1);
`;

function runGateStep(t, { drops, failed = false, name = "app-unit" }) {
  const root = mkdtempSync(path.join(os.tmpdir(), "fork-root-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const runDir = path.join(root, "runs", "r");
  mkdirSync(path.join(root, "build"), { recursive: true });
  mkdirSync(runDir, { recursive: true });
  const tries = path.join(root, "tries");
  const args = ["-e", TRY, "--", "--project", "browser", "--shard=3/6", "--retry=1"];
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", GATE_STEP], {
    encoding: "utf8",
    env: {
      ...process.env,
      PASEO_FORK_ROOT: root,
      JOB_URL: new URL("./release.mjs", import.meta.url).href,
      RUN: JSON.stringify({ runDir, step: [name, process.execPath, args] }),
      TRY: JSON.stringify({ tries, drops, failed, drop: BROWSER_DROP }),
    },
  });
  assert.equal(result.status, 0, result.stderr);
  const tried = existsSync(tries) ? readFileSync(tries, "utf8").length : 0;
  return { out: result.stdout, tried };
}

test("an app-unit run that lost its browser page and nothing else runs once more", (t) => {
  const once = runGateStep(t, { drops: [1] });
  assert.equal(once.tried, 2);
  assert.match(once.out, /\nPASSED\n$/);
  assert.match(once.out, /app-unit passed on its retry: --project browser --shard=3\/6, after/);

  // A second drop fails the step, saying it was the second run.
  const twice = runGateStep(t, { drops: [1, 2] });
  assert.equal(twice.tried, 2);
  assert.match(
    twice.out,
    /FAILED StepFailure app-unit: [\s\S]*its second run: the first lost its browser page/,
  );

  // A failed test beside the drop fails at once, as does another step's drop.
  const failed = runGateStep(t, { drops: [1], failed: true });
  assert.equal(failed.tried, 1);
  assert.match(failed.out, /FAILED StepFailure app-unit: /);
  assert.doesNotMatch(failed.out, /second run/);
  const other = runGateStep(t, { drops: [1], name: "e2e" });
  assert.equal(other.tried, 1);
  assert.match(other.out, /FAILED StepFailure e2e: /);
});

test("the app-unit step leaves out only the upstream flakes it names", () => {
  const names = UPSTREAM_FLAKES.map((flake) => flake.name);
  const pattern = new RegExp(skipPattern(names));
  const listed = new Set(names);
  const tooltip = "keeps a focused tooltip anchored while its trigger is visible";
  assert.ok(listed.has(tooltip));
  assert.equal(pattern.test(tooltip), false);
  assert.equal(pattern.test(`tooltip ${tooltip}`), false);
  // A test that passes and leaves an error behind, which no retry covers; its file's others run.
  const combobox = "keeps no popover or sheet in the tree while closed on a wide layout";
  assert.deepEqual(flakesOn("v0.23.2").skip, [combobox]);
  assert.equal(pattern.test(`Combobox lazy sheet mounting ${combobox}`), false);
  assert.equal(pattern.test("keeps no sheet in the tree while it has never been opened"), true);
  // A test off the list runs.
  const terminalFind = "preserves inspection through multiple real parser turns of queued output";
  assert.equal(listed.has(terminalFind), false);
  assert.equal(pattern.test(terminalFind), true);
  assert.equal(
    pattern.test("dismisses a hovered tooltip only when its own container scrolls"),
    true,
  );
  assert.equal(
    pattern.test("closing Find cancels pending refreshes without clearing old or new selections"),
    true,
  );
  assert.equal(pattern.test("routes Find and shell input through xterm with isMac=true"), true);
  // A name's own regex characters are matched as written.
  const literal = new RegExp(skipPattern(["a (b) [c]."]));
  assert.equal(literal.test("x a (b) [c]. y"), false);
  assert.equal(literal.test("a b c"), true);
  // A list with no name, or with an empty one, would match no test at all.
  assert.throws(() => skipPattern([]));
  assert.throws(() => skipPattern(["named", " "]));
});

test("an upstream flake with no files is left out only on the upstream tag it was measured on", () => {
  // Every entry names its test, the upstream tag it was measured on and, when it has them, the
  // files it was measured on with their full blob ids.
  for (const entry of UPSTREAM_FLAKES) {
    const keys = Object.keys(entry).sort();
    assert.ok(["files,name,tag", "name,tag"].includes(keys.join(",")), keys.join(","));
    assert.ok(entry.name.trim());
    assert.match(entry.tag, /^v\d+\.\d+\.\d+$/);
    for (const [file, blob] of Object.entries(entry.files ?? {})) {
      assert.match(file, /^packages\/app\//);
      assert.match(blob, /^[0-9a-f]{40}$/);
    }
  }
  const flakes = [
    { name: "old flake", tag: "v0.19.3" },
    { name: "new flake", tag: "v0.20.0" },
  ];
  assert.deepEqual(flakesOn("v0.20.0", flakes), {
    skip: ["new flake"],
    stale: [{ name: "old flake", tag: "v0.19.3" }],
  });
  // At the next upstream release every entry runs again.
  assert.deepEqual(flakesOn("v0.20.1", flakes), { skip: [], stale: flakes });
  assert.deepEqual(flakesOn(undefined, flakes), { skip: [], stale: flakes });
  // The skip pattern on the newer tag runs the older tag's flake.
  const appUnit = gateSteps([], "v0.20.0", flakes).find(([step]) => step === "app-unit");
  const pattern = new RegExp(appUnit[2].at(-1).replace(/^--testNamePattern=/, ""));
  assert.equal(pattern.test("new flake"), false);
  assert.equal(pattern.test("old flake"), true);
});

test("an upstream flake is left out on a later tag while its files are as it was measured on", () => {
  const files = { "a.tsx": "1".repeat(40), "a.test.tsx": "2".repeat(40) };
  const flakes = [
    { name: "kept flake", tag: "v0.20.1", files },
    { name: "bare flake", tag: "v0.20.1" },
  ];
  // Both files as measured: left out on v0.20.2 too, and with no tag named.
  assert.deepEqual(flakesOn("v0.20.2", flakes, { ...files }), {
    skip: ["kept flake"],
    stale: [flakes[1]],
  });
  assert.deepEqual(flakesOn(undefined, flakes, { ...files }).skip, ["kept flake"]);
  // Upstream changed one of them, or the checkout lacks one: it runs again.
  const changed = { ...files, "a.tsx": "3".repeat(40) };
  assert.deepEqual(flakesOn("v0.20.2", flakes, changed).stale, flakes);
  const lacking = { "a.test.tsx": files["a.test.tsx"] };
  assert.deepEqual(flakesOn("v0.20.2", flakes, lacking).stale, flakes);
  // No blobs read: only the tag counts, as before.
  assert.deepEqual(flakesOn("v0.20.2", flakes).stale, flakes);
  assert.deepEqual(flakesOn("v0.20.1", flakes, changed).skip, ["kept flake", "bare flake"]);
  // An entry that names no files is never left out by blobs.
  assert.deepEqual(flakesOn("v0.20.2", [{ name: "empty", tag: "v0.20.1", files: {} }], files), {
    skip: [],
    stale: [{ name: "empty", tag: "v0.20.1", files: {} }],
  });
  // gateSteps and staleFlakesNote read the same blobs.
  const appUnit = gateSteps([], "v0.20.2", flakes, files).find(([step]) => step === "app-unit");
  const pattern = new RegExp(appUnit[2].at(-1).replace(/^--testNamePattern=/, ""));
  assert.equal(pattern.test("kept flake"), false);
  assert.equal(pattern.test("bare flake"), true);
  const note = staleFlakesNote("v0.20.2", flakes, files);
  assert.doesNotMatch(note.log, /kept flake/);
  assert.match(note.log, /"bare flake" \(measured on v0\.20\.1\)/);
  assert.match(note.failure, /blob ids/);
  assert.deepEqual(staleFlakesNote("v0.20.2", [flakes[0]], files), { log: "", failure: "" });
});

test("a flake's files are read as the checkout holds them, a missing one left unread", (t) => {
  const { repo, write } = upstreamRepo(t);
  write("packages/app/a.tsx", "the code\n");
  write("packages/app/a.test.tsx", "its test\n");
  const blob = (text) =>
    spawnSync("git", ["hash-object", "--stdin"], { input: text, encoding: "utf8" }).stdout.trim();
  const flakes = [
    { name: "one", tag: "v0.20.1", files: { "packages/app/a.tsx": "x" } },
    {
      name: "two",
      tag: "v0.20.1",
      files: {
        "packages/app/a.tsx": "x",
        "packages/app/a.test.tsx": "y",
        "packages/app/gone.tsx": "z",
      },
    },
    { name: "three", tag: "v0.20.1" },
  ];
  assert.deepEqual(flakeBlobs(flakes, { cwd: repo }), {
    "packages/app/a.tsx": blob("the code\n"),
    "packages/app/a.test.tsx": blob("its test\n"),
  });
  assert.deepEqual(flakeBlobs([{ name: "three", tag: "v0.20.1" }], { cwd: repo }), {});
});

test("the gate names each upstream flake it runs again, and in app-unit's failure what to do", () => {
  const flakes = [
    { name: "old flake", tag: "v0.19.3" },
    { name: "new flake", tag: "v0.20.0" },
  ];
  const note = staleFlakesNote("v0.20.0", flakes);
  assert.equal(
    note.log,
    'UPSTREAM_FLAKES entries app-unit ran again on v0.20.0: "old flake" (measured on v0.19.3)',
  );
  assert.ok(note.failure.startsWith(note.log));
  assert.match(note.failure, /measured anew on v0\.20\.0/);
  assert.match(note.failure, /leaves the list/);
  // An entry whose test passes and leaves an error behind is not dropped for that pass (ALM-9027).
  assert.match(note.failure, /an unhandled error from its file is that entry failing/);
  assert.match(note.failure, /a green run does not drop it/);
  assert.doesNotMatch(note.failure, /new flake/);
  // On the tag every entry was measured on, nothing is said.
  assert.deepEqual(staleFlakesNote("v0.20.0", [{ name: "new flake", tag: "v0.20.0" }]), {
    log: "",
    failure: "",
  });
  assert.match(staleFlakesNote(undefined, flakes).log, /did not name: "old flake".*"new flake"/);
});

test("the app-unit step's log names the tests that passed only on their retry", () => {
  const stepLog = [
    "$ npm run test --workspace=@getpaseo/app -- --retry=1 --reporter=verbose",
    " \u001b[32m✓\u001b[39m \u001b[30m unit \u001b[39m src/a.test.ts:3:1 > a > passes 2ms",
    " \u001b[32m✓\u001b[39m  browser (chromium)  src/b.browser.test.tsx:9:3 > b > drops 150ms\u001b[33m (retry x1)\u001b[39m",
    " \u001b[31m×\u001b[39m  unit  src/c.test.ts:5:1 > c > fails twice 3ms\u001b[33m (retry x1)\u001b[39m",
    "exit=0",
  ].join("\n");
  assert.deepEqual(retriedPasses(stepLog), [
    "browser (chromium)  src/b.browser.test.tsx:9:3 > b > drops 150ms (retry x1)",
  ]);
  assert.deepEqual(retriedPasses("exit=0\n"), []);
});

test("a command line for the build host keeps each word whole", () => {
  assert.equal(
    shellLine(["node", "tools/fork/release.mjs", "--build-host", "app"]),
    "'node' 'tools/fork/release.mjs' '--build-host' 'app'",
  );
  assert.equal(shellLine(["sleep 600", "it's"]), "'sleep 600' 'it'\\''s'");
});

/** A bundle laid out like the packaged app: the app, a helper app inside, a framework link. */
function fakeApp(root) {
  const app = path.join(root, "Paseo.app");
  const files = [
    "Contents/Info.plist",
    "Contents/MacOS/Paseo",
    "Contents/Frameworks/Paseo Helper.app/Contents/MacOS/Paseo Helper",
    "Contents/Frameworks/Paseo Helper (Plugin).app/Contents/MacOS/Paseo Helper (Plugin)",
    "Contents/Frameworks/Electron Framework.framework/Versions/A/Electron Framework",
    "Contents/Resources/app.asar",
    "Contents/PlugIns/Skipped.plugin/Contents/MacOS/Skipped",
  ];
  for (const file of files) {
    mkdirSync(path.dirname(path.join(app, file)), { recursive: true });
    writeFileSync(path.join(app, file), file);
  }
  symlinkSync(
    "A",
    path.join(app, "Contents/Frameworks/Electron Framework.framework/Versions/Current"),
  );
  return app;
}

test("the build Mac's signing plan gives the signing Mac every path's options from electron-builder", (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "fork-plan-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const built = fakeApp(path.join(root, "build"));
  const entitlements = path.join(root, "entitlements.mac.plist");
  const inherit = path.join(root, "entitlements.mac.inherit.plist");
  writeFileSync(entitlements, "<plist>the app's</plist>");
  writeFileSync(inherit, "<plist>inherited</plist>");
  // electron-builder's own shape: the app's entitlements on the bundle, inherited ones elsewhere
  const options = {
    app: built,
    type: "distribution",
    platform: "darwin",
    version: "44.2.0",
    ignore: (file) => file.startsWith("/Contents/PlugIns", built.length),
    optionsForFile: (file) => ({
      entitlements: file === built ? entitlements : inherit,
      hardenedRuntime: true,
      additionalArguments: [],
    }),
  };
  const plan = JSON.parse(
    JSON.stringify(signPlan(options, { identifier: "sh.paseo.desktop", osxSignVersion: "1.3.3" })),
  );
  assert.equal(plan.osxSignVersion, "1.3.3");
  assert.deepEqual(plan.ignored.sort(), [
    "Contents/PlugIns",
    "Contents/PlugIns/Skipped.plugin",
    "Contents/PlugIns/Skipped.plugin/Contents",
    "Contents/PlugIns/Skipped.plugin/Contents/MacOS",
    "Contents/PlugIns/Skipped.plugin/Contents/MacOS/Skipped",
  ]);
  // only the bundle differs from the default, so only it is listed by path
  assert.deepEqual(Object.keys(plan.byPath), [""]);
  // the bundle's own entry carries the two-team requirement, for a signer that adds none
  const bundle = plan.options[plan.byPath[""]];
  assert.equal(bundle.requirements, `=${designatedRequirement("sh.paseo.desktop")}`);
  assert.equal(plan.options[plan.defaultIndex].requirements, undefined);

  // the signing Mac unpacks the same app elsewhere
  const app = fakeApp(path.join(root, "sign"));
  const files = path.join(root, "files");
  mkdirSync(files);
  const signing = optionsFromPlan(plan, app, files);
  assert.equal(signing.identity, FORK_IDENTITY);
  assert.equal(signing.version, "44.2.0");
  const own = signing.optionsForFile(app);
  assert.equal(readFileSync(own.entitlements, "utf8"), "<plist>the app's</plist>");
  assert.equal(own.requirements, `=${designatedRequirement("sh.paseo.desktop")}`);
  assert.equal(own.hardenedRuntime, true);
  const helper = signing.optionsForFile(path.join(app, "Contents/Frameworks/Paseo Helper.app"));
  assert.equal(readFileSync(helper.entitlements, "utf8"), "<plist>inherited</plist>");
  assert.equal(helper.requirements, undefined);
  assert.equal(signing.ignore(path.join(app, "Contents/PlugIns/Skipped.plugin")), true);
  assert.equal(signing.ignore(path.join(app, "Contents/MacOS/Paseo")), false);
});

const TREE_DESKTOP = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "packages",
  "desktop",
);

/**
 * A desktop project as the build hands the hook one: upstream's own mac.sign hook of this tree,
 * when `withHook`, and a stand-in osx-sign whose version the plan records.
 */
function desktopProject(root, { withHook }) {
  const project = path.join(root, "desktop");
  const signer = path.join(project, "node_modules", "@electron", "osx-sign");
  mkdirSync(signer, { recursive: true });
  writeFileSync(
    path.join(signer, "package.json"),
    JSON.stringify({ name: "@electron/osx-sign", version: "1.3.3", main: "index.js" }),
  );
  writeFileSync(path.join(signer, "index.js"), "exports.signAsync = async () => {};\n");
  if (withHook) {
    const upstream = path.join(TREE_DESKTOP, "scripts", "mac-sign.js");
    mkdirSync(path.join(project, "scripts"));
    writeFileSync(
      path.join(project, "scripts", "mac-sign.js"),
      `module.exports = require(${JSON.stringify(upstream)});\n`,
    );
  }
  return project;
}

test("the build Mac's plan gives upstream's Plugin helper the entitlements upstream's own signing hook gives it", async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "fork-plugin-"));
  const saved = process.env.PASEO_FORK_SIGN_PLAN;
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    if (saved === undefined) delete process.env.PASEO_FORK_SIGN_PLAN;
    else process.env.PASEO_FORK_SIGN_PLAN = saved;
  });
  const app = fakeApp(path.join(root, "build"));
  const entitlements = path.join(root, "entitlements.mac.plist");
  const inherit = path.join(root, "entitlements.mac.inherit.plist");
  writeFileSync(entitlements, "<plist>the app's</plist>");
  writeFileSync(inherit, "<plist>inherited</plist>");
  const options = {
    app,
    type: "distribution",
    platform: "darwin",
    version: "44.2.0",
    optionsForFile: (file) => ({
      entitlements: file === app ? entitlements : inherit,
      hardenedRuntime: true,
    }),
  };
  const planFor = async (withHook) => {
    const project = desktopProject(path.join(root, withHook ? "hook" : "none"), { withHook });
    process.env.PASEO_FORK_SIGN_PLAN = path.join(project, "plan.json");
    await signHook(options, { appInfo: { id: "sh.paseo.desktop" }, projectDir: project });
    const plan = JSON.parse(readFileSync(process.env.PASEO_FORK_SIGN_PLAN, "utf8"));
    return (relative) => plan.options[plan.byPath[relative] ?? plan.defaultIndex];
  };
  const pluginHelper = "Contents/Frameworks/Paseo Helper (Plugin).app";
  const plugin = readFileSync(
    path.join(TREE_DESKTOP, "build", "entitlements.mac.plugin.plist"),
    "utf8",
  );

  const hooked = await planFor(true);
  for (const relative of [pluginHelper, `${pluginHelper}/Contents/MacOS/Paseo Helper (Plugin)`]) {
    assert.deepEqual(hooked(relative).entitlements, {
      file: "entitlements.mac.plugin.plist",
      text: plugin,
    });
  }
  const helper = hooked("Contents/Frameworks/Paseo Helper.app");
  assert.equal(helper.entitlements.text, "<plist>inherited</plist>");
  assert.equal(hooked("").entitlements.text, "<plist>the app's</plist>");
  assert.equal(hooked("").requirements, `=${designatedRequirement("sh.paseo.desktop")}`);

  // a tree with no hook of upstream's signs with electron-builder's options alone
  const plain = await planFor(false);
  assert.equal(plain(pluginHelper).entitlements.text, "<plist>inherited</plist>");
});

test("a run waits while Ableton Live is open, by pgrep's exact process name", () => {
  const calls = [];
  const fake = (status) => (cmd, args) => {
    calls.push([cmd, ...args]);
    return { status };
  };
  assert.equal(liveIsOpen(fake(0)), true);
  assert.equal(liveIsOpen(fake(1)), false);
  assert.deepEqual(calls[0], ["/usr/bin/pgrep", "-x", "Live"]);
});

test("a run whose build host was busy or away exits 0 and counts nothing", () => {
  const settled = [];
  const settleRun = (tried) => {
    settled.push(tried.outcome);
    return tried.outcome === "published" ? 0 : 1;
  };
  // tryWork's null: the host away or busy, no outcome to settle, so no failure is counted.
  assert.equal(triedExit(null, { dryRun: false, settleRun }), 0);
  assert.deepEqual(settled, []);
  // A run that worked or failed still settles, and a failure still exits 1.
  const failed = { outcome: "failed", failure: new Error("lint") };
  assert.equal(triedExit(failed, { dryRun: false, settleRun }), 1);
  assert.equal(triedExit({ outcome: "published", failure: null }, { dryRun: false, settleRun }), 0);
  assert.deepEqual(settled, ["failed", "published"]);
  // A dry run exits on its outcome and settles nothing; with the host away it proved nothing.
  assert.equal(triedExit(null, { dryRun: true, settleRun }), 1);
  assert.equal(triedExit(failed, { dryRun: true, settleRun }), 1);
  assert.equal(triedExit({ outcome: "gated", failure: null }, { dryRun: true, settleRun }), 0);
  assert.deepEqual(settled, ["failed", "published"]);
});

test("a failed run's notice is an agent's ask naming job.log and the runs folder, one line per candidate", () => {
  const ctx = {
    latestTag: "v0.13.1",
    head: "d975b4af3777b9c7e645b1d37a63abdcee16504e",
    conflict: { files: ["packages/app/a.tsx"], diff: "<<<<<<<" },
  };
  const paths = { jobLog: "/x/paseo-release/job.log", runs: "/x/paseo-release/runs" };
  const notice = (outcome, error, attempts, run) =>
    failureNotice({
      outcome,
      error,
      ctx,
      attempts,
      previous: "0.12.0-fork.2",
      runDir: `/x/paseo-release/runs/${run}`,
      ...paths,
    });
  const lint = { step: "lint", message: "lint failed" };
  const first = notice("failed", lint, 1, "2026-10-26T09-32-38.733Z");
  const last = notice("failed", lint, 3, "2026-10-26T11-35-02.104Z");
  assert.equal(first.step, "lint");
  assert.equal(
    first.ask,
    "Find why the fork release failed at lint for upstream v0.13.1 with branch d975b4af3 from /x/paseo-release/job.log and the run folder under /x/paseo-release/runs/ this notice names, and fix it on fork/release",
  );
  // The night run groups asks by their line: a candidate's first and last notice are one subject.
  assert.equal(last.ask, first.ask);
  // A refusal at notarize itself is Tim's step, never a fix on the branch.
  const refused = notice(
    "failed",
    {
      step: "notarize",
      message:
        "Apple did not accept the app (exit 1):\nError: HTTP status code: 401. Invalid credentials.",
    },
    1,
    "2026-10-26T12-00-00.000Z",
  );
  assert.match(refused.ask, /^Find why Apple's notary refused substrate-notary at notarize/);
  assert.match(
    refused.ask,
    /is Tim's step .* needs no fix on fork\/release, so name it as his step$/,
  );
  assert.ok(
    first.body.includes(`Run log: /x/paseo-release/runs/2026-10-26T09-32-38.733Z on ${HERE}.`),
    first.body,
  );
  assert.match(last.body, /attempt 3 of 3/);
  assert.ok(!first.ask.includes("\n"));

  const conflict = notice("conflict", undefined, 1, "r");
  assert.equal(conflict.step, "rebase");
  assert.match(
    conflict.ask,
    /^Find why upstream v0\.13\.1 conflicts with the fork's commits on branch d975b4af3 from \/x\/paseo-release\/job\.log /,
  );
  assert.match(conflict.body, /conflicted in packages\/app\/a\.tsx/);
  // A conflict is a counted try like any failure, and the next run starts from the kept rebase.
  assert.match(
    conflict.body,
    /This was attempt 1 of 3 for upstream v0\.13\.1 with branch d975b4af3: the job's next run on v0\.13\.1 rebases again from the start; after attempt 3 the job waits/,
  );
  ctx.conflict.keptUpTo = "6827d2572f0e5c1a9b3d4e7f8a0b1c2d3e4f5a6b";
  const keptTry = notice("conflict", undefined, 2, "r");
  assert.match(
    keptTry.body,
    /attempt 2 of 3 .*: the job's next run on v0\.13\.1 carries on from the rebase kept up to 6827d2572, so it may finish on its own;/,
  );
  assert.equal(keptTry.ask, conflict.ask);
  const lastTry = notice("conflict", undefined, 3, "r");
  assert.match(
    lastTry.body,
    /attempt 3 of 3 for upstream v0\.13\.1 with branch d975b4af3, so the job now waits for a new upstream release or a new commit on fork\/release; a commit added to the branch carries on from the rebase kept up to 6827d2572\./,
  );
  assert.doesNotMatch(lastTry.body, /next run on/);
  // A stop whose rebase was gone by the time the job read it is no empty commit.
  ctx.conflict = { files: [], diff: "", keptUpTo: null, aborted: true };
  const gone = notice("conflict", undefined, 1, "r").body;
  assert.match(gone, /the rebase was no longer in progress when the job looked/);
  assert.doesNotMatch(gone, /no file left unmerged/);
  ctx.conflict = { files: [], diff: "", keptUpTo: null };
  assert.match(notice("conflict", undefined, 1, "r").body, /stopped with no file left unmerged/);
  assert.match(
    notice("conflict", undefined, 3, "r").body,
    /so the job now waits for a new upstream release or a new commit on fork\/release\.\n/,
  );

  const retire = notice("failed", { step: "retire", message: "held" }, 1, "r");
  assert.match(
    retire.ask,
    /^Find which merged features' commits leave fork\/release .* is Tim's word$/,
  );
  assert.equal(notice("failed", { message: "boom" }, 1, "r").step, "job");

  // a step outside the branch, not yet counted: the body says the job retries it, the ask that
  // a service's fault needs no fix
  const github = { step: "github", message: "gh api: exit 1", outside: true };
  const uncounted = failureNotice({
    outcome: "failed",
    error: github,
    ctx,
    attempts: 0,
    counted: false,
    outsideSince: "2026-10-26T09:00:00.000Z",
    previous: "0.12.0-fork.2",
    runDir: "/x/paseo-release/runs/r",
    ...paths,
  });
  assert.match(uncounted.body, /not counted against upstream v0\.13\.1 with branch d975b4af3/);
  assert.match(uncounted.body, /since 2026-10-26T09:00:00\.000Z/);
  assert.doesNotMatch(uncounted.body, /attempt \d of/);
  assert.match(
    uncounted.ask,
    /^Find why the fork release failed at github .*; GitHub or Apple's notary down needs no fix/,
  );
  assert.ok(!uncounted.ask.includes("\n"));
  // counted once it has lasted a day, with the same ask, so it stays one subject
  const lasted = notice("failed", github, 1, "r2");
  assert.match(lasted.body, /attempt 1 of 3/);
  assert.equal(lasted.ask, uncounted.ask);
});

test("a notice with an ask goes to the door as an agent's ask, one without as a note", () => {
  const ask = "Find why the fork release failed at lint";
  const asked = deliverArgs({ level: "warn", title: "failed", key: "lint abc first", ask });
  assert.deepEqual(asked.slice(-4), ["--needs", "agent", "--ask", ask]);
  const note = deliverArgs({ level: "info", title: "resolved", key: "conflict resolved abc" });
  assert.deepEqual(note, [
    "deliver",
    "--source",
    "paseo-fork",
    "--level",
    "info",
    "--title",
    "resolved",
    "--key",
    "conflict resolved abc",
  ]);
  // Who a notice needs goes to the door as given, with an ask or without one (ALM-4030).
  const his = deliverArgs({ level: "warn", title: "held", key: "k", needs: "tim", ask });
  assert.deepEqual(his.slice(-4), ["--needs", "tim", "--ask", ask]);
  const bare = deliverArgs({ level: "warn", title: "held", key: "k", needs: "tim" });
  assert.deepEqual(bare.slice(-2), ["--needs", "tim"]);
  assert.equal(bare.includes("--ask"), false);
});

test("a standing notice asks the door for the one note its key names, whatever the day", () => {
  const args = deliverArgs({
    level: "warn",
    title: "t",
    key: "release v0dot13dot2",
    standing: true,
    ask: "a",
  });
  assert.deepEqual(args.slice(-5), ["--standing", "--needs", "agent", "--ask", "a"]);
  // The door drops a bare number from a key: two releases' keys differ in a word, not a number.
  assert.equal(releaseKey("v0.13.2"), "release v0dot13dot2");
  assert.notEqual(releaseKey("v0.13.1"), releaseKey("v0.13.2"));
  assert.notEqual(releaseKey("v0.1.32"), releaseKey("v0.13.2"));
});

test("an upstream release's failures rewrite its one note, and its publish settles it as a report", () => {
  const failed = {
    step: "lint",
    title: "Paseo fork release failed at lint (upstream v0.13.2)",
    body: "b",
    ask: "fix it",
  };
  const first = releaseNotices({ ctx: { latestTag: "v0.13.2" }, failed, runDir: "r1" });
  assert.deepEqual(first, {
    notices: [
      {
        level: "warn",
        standing: true,
        key: "release v0dot13dot2",
        title: failed.title,
        body: "b",
        ask: "fix it",
      },
    ],
    open: ["v0.13.2"],
  });
  // Another run on the same release, another step: the same note again, nothing more.
  const again = releaseNotices({
    ctx: { latestTag: "v0.13.2" },
    open: first.open,
    failed: { ...failed, step: "typecheck" },
    runDir: "r2",
  });
  assert.deepEqual(
    again.notices.map((notice) => notice.key),
    ["release v0dot13dot2"],
  );
  assert.deepEqual(again.open, ["v0.13.2"]);

  const out = releaseNotices({
    ctx: { latestTag: "v0.13.2", version: "0.13.2-fork.1" },
    open: again.open,
    runDir: "/x/runs/r3",
  });
  assert.deepEqual(out.open, []);
  assert.equal(out.notices.length, 1);
  const [report] = out.notices;
  assert.equal(report.key, "release v0dot13dot2");
  assert.equal(report.standing, true);
  assert.equal(report.level, "info");
  assert.equal(report.ask, undefined);
  assert.equal(report.title, "Paseo fork 0.13.2-fork.1 is out on upstream v0.13.2");
  assert.ok(report.body.includes(`Run log: /x/runs/r3 on ${HERE}.`), report.body);
  assert.doesNotMatch(report.body, /conflict/);
});

test("a newer upstream release settles an older one's note, and a quiet publish leaves none", () => {
  const failed = { step: "github", title: "t", body: "b", ask: "a" };
  const moved = releaseNotices({
    ctx: { latestTag: "v0.13.2" },
    open: ["v0.13.1"],
    failed,
    runDir: "r",
  });
  assert.deepEqual(
    moved.notices.map((notice) => [notice.key, notice.level, Boolean(notice.ask)]),
    [
      ["release v0dot13dot1", "info", false],
      ["release v0dot13dot2", "warn", true],
    ],
  );
  assert.match(moved.notices[0].body, /its own note stands for this one/);
  assert.deepEqual(moved.open, ["v0.13.2"]);

  const publish = { latestTag: "v0.13.2", version: "0.13.2-fork.1" };
  const skipped = releaseNotices({ ctx: publish, open: ["v0.13.1"], runDir: "r" });
  assert.deepEqual(
    skipped.notices.map((notice) => notice.key),
    ["release v0dot13dot1"],
  );
  assert.match(skipped.notices[0].body, /0\.13\.2-fork\.1 is out/);

  // A release that never failed publishes with no note, unless the conflict agent resolved one.
  assert.deepEqual(releaseNotices({ ctx: publish, runDir: "r" }), { notices: [], open: [] });
  const resolved = releaseNotices({ ctx: { ...publish, resolvedBy: "agent" }, runDir: "r" });
  assert.equal(resolved.notices.length, 1);
  assert.match(resolved.notices[0].body, /the conflict agent resolved it/);
  assert.doesNotMatch(resolved.notices[0].body, /lint/);
  // The agent's fix of a red check alone is told too, as code no commit on the branch wrote.
  const fixed = { ...publish, agentFixed: ["lint", "typecheck"] };
  const linted = releaseNotices({ ctx: fixed, runDir: "r" });
  assert.equal(linted.notices.length, 1);
  assert.match(
    linted.notices[0].body,
    /v0\.13\.2's lint and typecheck refused code in the fork's commits/,
  );
  assert.doesNotMatch(linted.notices[0].body, /conflicted with/);
});

test("a standing notice still waiting gives way to a newer one under its key", () => {
  const state = { pendingNotices: [{ key: "closed pr1", title: "closed" }] };
  queueNotice(state, { key: "release v0dot13dot2", standing: true, title: "failed" });
  queueNotice(state, { key: "release v0dot13dot1", standing: true, title: "older" });
  queueNotice(state, { key: "release v0dot13dot2", standing: true, title: "out" });
  assert.deepEqual(
    state.pendingNotices.map((notice) => notice.title),
    ["closed", "older", "out"],
  );
});

// keepSigned, readKept and dropKept in a child process, whose job folder (PASEO_FORK_ROOT) is the
// test's own, as their log and paths are the job's.
const KEEP_RUN = `
const { spawnSync } = await import("node:child_process");
const { existsSync, readFileSync, rmSync } = await import("node:fs");
const path = await import("node:path");
const { keepSigned, readKept, dropKept } = await import(process.env.JOB_URL);
const { root, runDir, ctx, job } = JSON.parse(process.env.RUN);
const ref = () =>
  spawnSync("git", ["rev-parse", "-q", "--verify", "refs/fork/kept-signed"], {
    cwd: path.join(root, "build"),
    encoding: "utf8",
  }).stdout.trim();
keepSigned({ ctx, runDir, job, handover: false, features: ["feat(app): the fork's a"] });
const kept = readKept();
const keptRef = ref();
// tryWork drops the run's own heavy files; the kept app is outside them.
rmSync(runDir, { recursive: true, force: true });
const zip = path.join(root, "kept-signed-app.zip");
const survived = existsSync(zip) ? readFileSync(zip, "utf8") : null;
dropKept();
process.stdout.write("\\n" + JSON.stringify({ kept, keptRef, survived, afterDrop: readKept(), refAfter: ref(), zipAfter: existsSync(zip) }) + "\\n");
`;

test("a signed app whose package half met a busy host is kept outside its run, for its candidate", (t) => {
  const { repo, git } = upstreamRepo(t);
  const out = (...args) => spawnSync("git", args, { cwd: repo, encoding: "utf8" }).stdout.trim();
  git("checkout", "-q", "--detach");
  const root = mkdtempSync(path.join(os.tmpdir(), "fork-kept-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  symlinkSync(repo, path.join(root, "build"));
  const runDir = path.join(root, "runs", "2026-12-07T23-05-00");
  mkdirSync(runDir, { recursive: true });
  writeFileSync(path.join(runDir, "signed-app.zip"), "the signed app\n");
  const ctx = {
    candidate: "v0.20.1@445f82e81",
    version: "0.20.1-fork.1",
    host: "almatest@sincoder",
    superseded: [],
    resolvedBy: "agent",
    agentFixed: ["lint"],
  };
  const job = {
    version: ctx.version,
    owner: "fork",
    nodeMajor: 22,
    checks: null,
    formatOnto: null,
  };
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", KEEP_RUN], {
    encoding: "utf8",
    env: {
      ...process.env,
      PASEO_FORK_ROOT: root,
      JOB_URL: new URL("./release.mjs", import.meta.url).href,
      RUN: JSON.stringify({ root, runDir, ctx, job }),
    },
  });
  assert.equal(child.status, 0, `${child.stdout}${child.stderr}`);
  const seen = JSON.parse(child.stdout.trim().split("\n").at(-1));
  const head = out("rev-parse", "HEAD");
  // The record names the candidate and version it is for and the head the host's clone must
  // stand at for its package half, which the job for the next run carries.
  assert.equal(seen.kept.candidate, ctx.candidate);
  assert.equal(seen.kept.version, ctx.version);
  assert.equal(seen.kept.host, ctx.host);
  assert.equal(seen.kept.head, head);
  assert.deepEqual(seen.kept.job, { ...job, head });
  assert.equal(seen.kept.resolvedBy, "agent");
  assert.deepEqual(seen.kept.agentFixed, ["lint"]);
  assert.deepEqual(seen.kept.features, ["feat(app): the fork's a"]);
  assert.equal(seen.keptRef, head);
  assert.equal(seen.survived, "the signed app\n");
  // Dropped, it leaves no zip, record or ref.
  assert.equal(seen.afterDrop, null);
  assert.equal(seen.refAfter, "");
  assert.equal(seen.zipAfter, false);
});

test("a kept app's package half packs only in the clone that built it", (t) => {
  const { repo, git, write, commit } = upstreamRepo(t);
  const out = (...args) => spawnSync("git", args, { cwd: repo, encoding: "utf8" }).stdout.trim();
  const built = out("rev-parse", "HEAD");
  write(".gitignore", "packages/desktop/release/\n");
  commit("a later candidate");
  const later = out("rev-parse", "HEAD");
  git("checkout", "-q", "--detach");
  const scratch = mkdtempSync(path.join(os.tmpdir(), "fork-pack-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const hostRoot = path.join(scratch, "host");
  const runName = "2026-12-08T00-00-00";
  const runDir = path.join(hostRoot, "runs", runName);
  mkdirSync(runDir, { recursive: true });
  symlinkSync(repo, path.join(hostRoot, "build"));
  const bin = path.join(scratch, "bin");
  mkdirSync(bin);
  writeFileSync(path.join(bin, "brew"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  writeFileSync(path.join(bin, "ditto"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const left = path.join(repo, "packages/desktop/release/left-by-the-build");
  const pack = (head) => {
    mkdirSync(path.dirname(left), { recursive: true });
    writeFileSync(left, "the unsigned build's file\n");
    const job = { version: "0.20.1-fork.1", owner: "fork", nodeMajor: 22 };
    writeFileSync(
      path.join(runDir, "host-job.json"),
      JSON.stringify(head === undefined ? job : { ...job, head }),
    );
    const host = spawnSync(
      process.execPath,
      [
        fileURLToPath(new URL("./release.mjs", import.meta.url)),
        "--build-host",
        "package",
        runName,
      ],
      {
        encoding: "utf8",
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, PASEO_FORK_ROOT: hostRoot },
      },
    );
    const result = JSON.parse(readFileSync(path.join(runDir, "host-result-package.json"), "utf8"));
    return { status: host.status, result, packing: !existsSync(left) };
  };
  // The clone has moved on from the kept app's head: nothing is packed, and the signing Mac reads
  // it as stale, never as the candidate's failure.
  const moved = pack(built);
  assert.equal(moved.status, 1);
  assert.equal(moved.result.ok, false);
  assert.equal(moved.result.stale, true);
  assert.match(moved.result.message, new RegExp(`not the ${built}`));
  assert.equal(moved.packing, false);
  // At the kept app's head, or a fresh run's package half with no head, packing starts (the
  // fixture's clone has no app to pack, so it fails later, and not as stale).
  for (const head of [later, undefined]) {
    const packed = pack(head);
    assert.equal(packed.result.stale, undefined, JSON.stringify(packed.result));
    assert.equal(packed.packing, true);
  }
});

// One script of the job's kept-app calls in a child process (ALM-7536), whose job folder
// (PASEO_FORK_ROOT) is the test's own with the fixture's clone as its build clone, and whose PATH
// puts stand-ins first: gh lists no releases, ssh never answers (each call noted) and every
// rsync fails, so a host reads as away.
const KEPT_PRELUDE = `
const { spawnSync } = await import("node:child_process");
const { existsSync, rmSync, writeFileSync } = await import("node:fs");
const path = await import("node:path");
const job = await import(process.env.JOB_URL);
const { root, runDir } = JSON.parse(process.env.RUN);
const ctx = {
  candidate: "v0.20.1@445f82e81",
  latestTag: "v0.20.1",
  version: "0.20.1-fork.1",
  host: "almatest@sincoder",
  superseded: [],
  resolvedBy: null,
};
const keptJob = { version: ctx.version, owner: "fork", nodeMajor: 22, checks: null, formatOnto: null };
const keep = () => job.keepSigned({ ctx, runDir, job: keptJob, handover: false, features: [] });
const ended = (body) => {
  try {
    return { value: body() };
  } catch (error) {
    return { threw: error.constructor.name, message: error.message };
  }
};
const kept = () => ({
  record: job.readKept(),
  zip: existsSync(path.join(root, "kept-signed-app.zip")),
  ref: spawnSync("git", ["rev-parse", "-q", "--verify", "refs/fork/kept-signed"], {
    cwd: path.join(root, "build"),
    encoding: "utf8",
  }).stdout.trim(),
});
const done = (result) => process.stdout.write("\\n" + JSON.stringify(result) + "\\n");
`;

function keptRun(
  t,
  script,
  { hosts = "almatest@sincoder", answers = null, ssh = "", rsync = 1 } = {},
) {
  const { repo, git } = upstreamRepo(t);
  git("checkout", "-q", "--detach");
  const root = mkdtempSync(path.join(os.tmpdir(), "fork-kept-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  symlinkSync(repo, path.join(root, "build"));
  const runDir = path.join(root, "runs", "2026-12-08T05-00-00");
  mkdirSync(runDir, { recursive: true });
  writeFileSync(path.join(runDir, "signed-app.zip"), "the signed app\n");
  const bin = path.join(root, "bin");
  mkdirSync(bin);
  const sshCalls = path.join(root, "ssh-calls");
  writeFileSync(path.join(bin, "gh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  // A host named in `answers` answers; every other is away, but for what the `ssh` lines answer.
  const answered = answers ? `case "$*" in *' ${answers} '*) exit 0;; esac\n` : "";
  const sshStub = `#!/bin/sh\necho "$*" >> '${sshCalls}'\n${ssh}${answered}exit 255\n`;
  writeFileSync(path.join(bin, "ssh"), sshStub, { mode: 0o755 });
  writeFileSync(path.join(bin, "rsync"), `#!/bin/sh\nexit ${rsync}\n`, { mode: 0o755 });
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", KEPT_PRELUDE + script], {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      PASEO_FORK_ROOT: root,
      PASEO_FORK_BUILD_HOSTS: hosts,
      JOB_URL: new URL("./release.mjs", import.meta.url).href,
      RUN: JSON.stringify({ root, runDir }),
    },
  });
  assert.equal(child.status, 0, `${child.stdout}${child.stderr}`);
  const read = (file) => (existsSync(file) ? readFileSync(file, "utf8") : "");
  return {
    ...JSON.parse(child.stdout.trim().split("\n").at(-1)),
    log: read(path.join(root, "job.log")),
    sshCalls: read(sshCalls),
  };
}

const GONE = { record: null, zip: false, ref: "" };

test("a kept app whose host left the build hosts goes unasked, so its candidate builds afresh", (t) => {
  const script = `
keep();
const resumed = ended(() =>
  job.resumeKept({ ctx: { ...ctx }, options: {}, runDir, kept: job.readKept() }),
);
done({ resumed, after: kept() });
`;
  // The host that kept it is no longer listed: the kept app goes, and that host is never asked.
  const retired = keptRun(t, script, { hosts: "almatest@mini9" });
  assert.deepEqual(retired.resumed, { value: null });
  assert.deepEqual(retired.after, GONE);
  assert.equal(retired.sshCalls, "");
  assert.match(retired.log, /almatest@sincoder is no longer a build host; building afresh/);
  // Still listed but away, it stays for the next hour.
  const away = keptRun(t, script);
  assert.equal(away.resumed.threw, "HostAway", JSON.stringify(away.resumed));
  assert.equal(away.after.record.host, "almatest@sincoder");
  assert.equal(away.after.zip, true);
  assert.notEqual(away.sshCalls, "");
});

test("a kept app 6 hours old goes for another build host that answers, and waits on its own while none does", (t) => {
  const aged = (at) => `
keep();
const record = job.readKept();
${at === undefined ? "delete record.at;" : `record.at = new Date(Date.now() - ${at}).toISOString();`}
writeFileSync(path.join(root, "kept-signed.json"), JSON.stringify(record));
const resumed = ended(() =>
  job.resumeKept({ ctx: { ...ctx }, options: {}, runDir, kept: job.readKept() }),
);
done({ resumed, after: kept() });
`;
  const hour = 60 * 60_000;
  const hosts = "macbook1@macbook1 almatest@sincoder";
  const other = { hosts, answers: "macbook1@macbook1" };
  // Kept 6 hours ago, or with no time to read, and macbook1 answers: the kept app goes without
  // its own host asked, so the run builds afresh on the first build host that answers.
  for (const [at, since] of [
    [6 * hour, "20\\d\\d-"],
    [undefined, "an unknown time"],
  ]) {
    const gone = keptRun(t, aged(at), other);
    assert.deepEqual(gone.resumed, { value: null });
    assert.deepEqual(gone.after, GONE);
    assert.match(gone.sshCalls, / macbook1@macbook1 /);
    assert.doesNotMatch(gone.sshCalls, /almatest@sincoder/);
    const why = `it waited on almatest@sincoder since ${since}.* and macbook1@macbook1 answers`;
    assert.match(gone.log, new RegExp(`kept signed 0\\.20\\.1-fork\\.1 goes, as ${why}; building`));
  }
  // Aged with no other build host answering: it stays for its own, as signing it again gains
  // nothing.
  const waits = keptRun(t, aged(6 * hour), { hosts });
  assert.equal(waits.resumed.threw, "HostAway", JSON.stringify(waits.resumed));
  assert.equal(waits.after.zip, true);
  assert.match(waits.log, /waits on almatest@sincoder since .*: no other build host answers/);
  // Younger, its host away: it stays for the next hour, another build host answering or not.
  for (const options of [{}, other]) {
    const young = keptRun(t, aged(6 * hour - 10 * 60_000), options);
    assert.equal(young.resumed.threw, "HostAway", JSON.stringify(young.resumed));
    assert.equal(young.after.record.host, "almatest@sincoder");
    assert.equal(young.after.zip, true);
    assert.doesNotMatch(young.sshCalls, /macbook1/);
    assert.doesNotMatch(young.log, /no other build host answers/);
  }
});

test("a keep that fails at a busy package half is logged, and the busy host still ends the run", (t) => {
  const pack = (lose) => `
${lose ? 'rmSync(path.join(runDir, "signed-app.zip"));' : ""}
const packed = ended(() =>
  job.packAndPublish({
    ctx: { ...ctx },
    options: {},
    runDir,
    owner: "fork",
    handover: false,
    features: [],
    keep,
  }),
);
done({ packed, after: kept() });
`;
  // The keep cannot copy the signed app: the host's HostAway still ends it, which counts nothing.
  const failed = keptRun(t, pack(true));
  assert.equal(failed.packed.threw, "HostAway", JSON.stringify(failed.packed));
  assert.match(failed.packed.message, /almatest@sincoder went away during build-host/);
  assert.deepEqual(failed.after, GONE);
  assert.match(failed.log, /could not keep the signed 0\.20\.1-fork\.1: ENOENT/);
  // A keep that works ends the same way, its app kept.
  const kept = keptRun(t, pack(false));
  assert.equal(kept.packed.threw, "HostAway", JSON.stringify(kept.packed));
  assert.equal(kept.after.record.version, "0.20.1-fork.1");
  assert.doesNotMatch(kept.log, /could not keep/);
});

test("a smoke that failed on a host whose screen login has ended counts nothing and keeps the signed app; on one still logged in it fails", (t) => {
  const pack = (step) => `
const result = { ok: false, step: "${step}", message: "exit 1", log: "${step}.log" };
writeFileSync(path.join(runDir, "host-result-package.json"), JSON.stringify(result));
const packed = ended(() =>
  job.packAndPublish({
    ctx: { ...ctx },
    options: {},
    runDir,
    owner: "fork",
    handover: false,
    features: [],
    keep,
  }),
);
done({ packed, after: kept() });
`;
  // The package half ends 1, its failed step in its result; the probe after it exits `probe`.
  const host = (probe) => ({
    ssh: `case "$*" in *--build-host*) exit 1;; *actool*) exit ${probe};; esac\n`,
    rsync: 0,
  });
  const loggedOut = keptRun(t, pack("smoke"), host(125));
  assert.equal(loggedOut.packed.threw, "HostAway", JSON.stringify(loggedOut.packed));
  assert.match(loggedOut.packed.message, /almatest@sincoder went away during smoke: exit 1/);
  assert.equal(loggedOut.after.record.version, "0.20.1-fork.1");
  assert.equal(loggedOut.after.zip, true);
  // Still logged in, or a step that needs no screen: the candidate's own failure.
  for (const [step, probe] of [
    ["smoke", 0],
    ["package", 125],
  ]) {
    const failed = keptRun(t, pack(step), host(probe));
    assert.equal(failed.packed.threw, "StepFailure", JSON.stringify(failed.packed));
    assert.deepEqual(failed.after, GONE);
  }
});

test("a kept zip, half copy or ref left with no record goes at a run's start; a whole record stays for its candidate", (t) => {
  const script = `
keep();
// A run that died after the ref and before the record.
rmSync(path.join(root, "kept-signed.json"));
const stray = kept();
const settled = job.settleKept();
const afterStray = kept();
// A copy that died or failed mid-way, and a ref a drop left behind, each alone.
const next = path.join(root, "kept-signed-app.zip.next");
writeFileSync(next, "half the signed app");
job.settleKept();
const nextAfter = existsSync(next);
spawnSync("git", ["update-ref", "refs/fork/kept-signed", "HEAD"], { cwd: path.join(root, "build") });
const refAlone = kept().ref;
job.settleKept();
const refAfter = kept().ref;
keep();
const whole = [job.settleKept(), job.settleKept(ctx.candidate)].map((one) => one && one.candidate);
const stays = kept();
const other = job.settleKept("v0.20.2@0123abcde");
done({ stray, settled, afterStray, nextAfter, refAlone, refAfter, whole, stays, other, afterOther: kept() });
`;
  const seen = keptRun(t, script);
  assert.equal(seen.stray.record, null);
  assert.equal(seen.stray.zip, true);
  assert.notEqual(seen.stray.ref, "");
  assert.equal(seen.settled, null);
  assert.deepEqual(seen.afterStray, GONE);
  assert.equal(seen.nextAfter, false);
  assert.notEqual(seen.refAlone, "");
  assert.equal(seen.refAfter, "");
  assert.equal(seen.log.match(/dropping a kept signed app left with no whole record/g)?.length, 3);
  // Before the poll (no candidate yet) and for its own candidate, a whole kept app stays.
  assert.deepEqual(seen.whole, ["v0.20.1@445f82e81", "v0.20.1@445f82e81"]);
  assert.equal(seen.stays.zip, true);
  assert.notEqual(seen.stays.ref, "");
  // Another candidate's run drops it.
  assert.equal(seen.other, null);
  assert.deepEqual(seen.afterOther, GONE);
  assert.match(seen.log, /dropping the kept signed 0\.20\.1-fork\.1: v0\.20\.1@445f82e81 is no/);
});
