const { test } = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("child_process");
const fs = require("fs/promises");
const os = require("os");
const path = require("path");
const { pathToFileURL } = require("url");
const { loadWithGit } = require("../src/github-git");

function git(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

test("loads PR changes and repository context through local Git refs", async (t) => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "codeguard-git-test-"));
  const previousGlobalConfig = process.env.GIT_CONFIG_GLOBAL;
  const previousNoSystemConfig = process.env.GIT_CONFIG_NOSYSTEM;
  const previousConfigCount = process.env.GIT_CONFIG_COUNT;
  const previousConfigKey = process.env.GIT_CONFIG_KEY_0;
  const previousConfigValue = process.env.GIT_CONFIG_VALUE_0;
  t.after(async () => {
    if (previousGlobalConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = previousGlobalConfig;
    if (previousNoSystemConfig === undefined)
      delete process.env.GIT_CONFIG_NOSYSTEM;
    else process.env.GIT_CONFIG_NOSYSTEM = previousNoSystemConfig;
    for (const [key, value] of [
      ["GIT_CONFIG_COUNT", previousConfigCount],
      ["GIT_CONFIG_KEY_0", previousConfigKey],
      ["GIT_CONFIG_VALUE_0", previousConfigValue],
    ]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  const remoteRoot = path.join(tempDir, "remote");
  const bareRepo = path.join(remoteRoot, "acme", "repo.git");
  const workRepo = path.join(tempDir, "work");
  await fs.mkdir(path.dirname(bareRepo), { recursive: true });
  await fs.mkdir(workRepo);
  git(tempDir, ["init", "--bare", bareRepo]);
  git(tempDir, [
    "config",
    "--file",
    path.join(bareRepo, "config"),
    "uploadpack.allowFilter",
    "true",
  ]);
  git(workRepo, ["init", "-b", "main"]);
  git(workRepo, ["config", "user.name", "CodeGuard Test"]);
  git(workRepo, ["config", "user.email", "test@example.invalid"]);
  await fs.mkdir(path.join(workRepo, "src"), { recursive: true });
  await fs.writeFile(
    path.join(workRepo, "src", "utils.ts"),
    "export function sharedHelper() { return true; }\n",
  );
  git(workRepo, ["add", "."]);
  git(workRepo, ["commit", "-m", "base"]);
  const base = git(workRepo, ["rev-parse", "HEAD"]);

  await fs.mkdir(path.join(workRepo, "tests"), { recursive: true });
  await fs.writeFile(
    path.join(workRepo, "tests", "login.spec.ts"),
    "test('login', async () => { expect(true).toBe(true); });\n",
  );
  git(workRepo, ["add", "."]);
  git(workRepo, ["commit", "-m", "add login test"]);
  const head = git(workRepo, ["rev-parse", "HEAD"]);
  const tree = git(workRepo, ["rev-parse", "HEAD^{tree}"]);
  const merge = git(workRepo, [
    "commit-tree",
    tree,
    "-p",
    base,
    "-p",
    head,
    "-m",
    "test merge ref",
  ]);
  git(workRepo, [
    "push",
    bareRepo,
    `${merge}:refs/pull/42/merge`,
  ]);

  const configPath = path.join(tempDir, "gitconfig");
  await fs.writeFile(
    configPath,
    `[safe]\n\tbareRepository = all\n[url "${pathToFileURL(`${remoteRoot}${path.sep}`).href}"]\n\tinsteadOf = https://github.com/\n`,
  );
  process.env.GIT_CONFIG_GLOBAL = configPath;
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  process.env.GIT_CONFIG_COUNT = "1";
  process.env.GIT_CONFIG_KEY_0 = "safe.bareRepository";
  process.env.GIT_CONFIG_VALUE_0 = "all";

  const result = await loadWithGit("https://github.com/acme/repo/pull/42");
  assert.equal(result.pr.number, 42);
  assert.equal(result.pr.base, base);
  assert.equal(result.pr.head, head);
  assert.equal(result.files.length, 1);
  assert.equal(result.files[0].name, "tests/login.spec.ts");
  assert.match(result.files[0].patch, /test\('login'/);
  assert.equal(result.files[0].lines[0].line, 1);
  assert.equal(result.contextFiles.length, 1);
  assert.equal(result.contextFiles[0].name, "src/utils.ts");
});
