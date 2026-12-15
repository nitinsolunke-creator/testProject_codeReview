const { spawn } = require("child_process");
const fs = require("fs/promises");
const os = require("os");
const path = require("path");
const { parse } = require("./github");

const sourceFilePattern =
  /\.(?:[cm]?[jt]sx?|java|py|go|rs|c|h|cc|cpp|hpp|cs|php|rb|kt|kts|swift|sh|bash|zsh|sql|json|ya?ml|toml|ini|properties|xml|html|css|scss|vue|svelte)$/i;
const contextPattern = /\.(?:[cm]?js|jsx|tsx?)$/i;
const maxFileBytes = 200000;

function runGit(args, cwd, maxOutputBytes = 20_000_000) {
  return new Promise((resolve, reject) => {
    let child;
    const canPrompt = Boolean(process.stdin.isTTY && process.stderr.isTTY);
    try {
      const env = { ...process.env, GIT_TERMINAL_PROMPT: "1" };
      for (const name of [
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_INDEX_FILE",
        "GIT_COMMON_DIR",
        "GIT_OBJECT_DIRECTORY",
        "GIT_ALTERNATE_OBJECT_DIRECTORIES",
        "GIT_PREFIX",
      ])
        delete env[name];
      if (!canPrompt) env.GIT_TERMINAL_PROMPT = "0";
      child = spawn("git", args, {
        cwd,
        env,
        stdio: ["inherit", "pipe", "inherit"],
      });
    } catch (error) {
      reject(error);
      return;
    }

    const chunks = [];
    let outputBytes = 0;
    let outputExceeded = false;
    let timedOut = false;
    let settled = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, 240_000);

    child.stdout.on("data", (chunk) => {
      outputBytes += chunk.length;
      if (outputBytes > maxOutputBytes) {
        outputExceeded = true;
        child.kill("SIGTERM");
        return;
      }
      chunks.push(chunk);
    });
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(
        error.code === "ENOENT"
          ? Error("Git CLI is not installed or is not available on PATH.")
          : Error("Unable to start the Git CLI."),
      );
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (outputExceeded) {
        reject(Error("Git returned more data than CodeGuard can safely review."));
      } else if (timedOut) {
        reject(
          Error(
            canPrompt
              ? "Git timed out. Check the terminal for a pending credential prompt or slow fetch."
              : "Git timed out without an interactive terminal. Start CodeGuard from a terminal or configure a non-interactive Git credential helper.",
          ),
        );
      } else if (code !== 0) {
        reject(
          Error(
            canPrompt
              ? "Git fetch failed. Check terminal output and ensure Git can authenticate to this host with your credential helper."
              : "Git fetch failed. This CodeGuard process has no interactive terminal; configure a Git credential helper or start it from a terminal.",
          ),
        );
      } else {
        resolve(Buffer.concat(chunks).toString("utf8"));
      }
    });
  });
}

function parseTree(output) {
  const entries = new Map();
  for (const record of output.split("\0")) {
    if (!record) continue;
    const separator = record.indexOf("\t");
    if (separator < 0) continue;
    const [, type, oid, sizeText] = record
      .slice(0, separator)
      .trim()
      .split(/\s+/);
    if (type !== "blob" || !/^[0-9a-f]{40,64}$/i.test(oid || "")) continue;
    entries.set(record.slice(separator + 1), {
      oid,
      size: /^\d+$/.test(sizeText || "") ? Number(sizeText) : undefined,
    });
  }
  return entries;
}

function priority(pathname) {
  return /(?:^|\/)(?:util|utils|helper|helpers|common|commons|test|tests|spec|specs|page|pages|support)(?:\.[^/]+|\/|$)/i.test(
    pathname,
  )
    ? 0
    : 1;
}

async function readBlob(oid, cwd, maxBytes = maxFileBytes) {
  const content = await runGit(["cat-file", "blob", oid], cwd, maxBytes);
  if (Buffer.byteLength(content) > maxBytes)
    throw Error("Git blob exceeds the file size limit.");
  return content;
}

async function loadWithGit(url, trustedEnterpriseHost) {
  const { owner, repo, number, host } = parse(url, trustedEnterpriseHost);
  const remoteUrl = `https://${host}/${owner}/${repo}.git`;
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "codeguard-git-"));

  try {
    await runGit(["init", "--bare", "--quiet"], tempDir);
    await runGit(["remote", "add", "origin", remoteUrl], tempDir);
    await runGit(
      [
        "fetch",
        "--no-tags",
        "--filter=blob:none",
        "--depth=2",
        "origin",
        `refs/pull/${number}/merge:refs/codeguard/pr-merge`,
      ],
      tempDir,
    );

    const parents = (await runGit(
      ["rev-list", "--parents", "--max-count=1", "refs/codeguard/pr-merge"],
      tempDir,
    ))
      .trim()
      .split(/\s+/);
    if (
      parents.length !== 3 ||
      parents.some((sha) => !/^[0-9a-f]{40,64}$/i.test(sha))
    )
      throw Error(
        "Git did not provide a pull-request merge ref with both base and head commits. The PR may have merge conflicts; use an authorized GitHub API token or ask an administrator to enable API access.",
      );
    const [, base, head] = parents;

    const changedRecords = (
      await runGit(
        ["diff", "--name-status", "--no-renames", "-z", base, head],
        tempDir,
      )
    )
      .split("\0")
      .filter(Boolean);
    const changed = [];
    for (let index = 0; index + 1 < changedRecords.length; index += 2)
      changed.push({
        status: changedRecords[index],
        filename: changedRecords[index + 1],
      });

    const tree = parseTree(
      await runGit(
        ["ls-tree", "-r", "-l", "-z", "--full-tree", head],
        tempDir,
        50_000_000,
      ),
    );
    const changedNames = new Set(changed.map((file) => file.filename));
    const files = [];
    const skipped = [];

    for (const file of changed) {
      if (file.status === "D" || !sourceFilePattern.test(file.filename)) {
        skipped.push({
          name: file.filename,
          reason: file.status === "D" ? "deleted file" : "unsupported file type",
        });
        continue;
      }
      const entry = tree.get(file.filename);
      if (!entry) {
        skipped.push({ name: file.filename, reason: "file missing at PR head" });
        continue;
      }
      if (entry.size === undefined || entry.size > maxFileBytes) {
        skipped.push({ name: file.filename, reason: "full file exceeds 200 KB" });
        continue;
      }
      const content = await readBlob(entry.oid, tempDir);
      if (!content.length || content.includes("\0")) {
        skipped.push({
          name: file.filename,
          reason: content.length ? "binary file" : "file is empty",
        });
        continue;
      }
      const patch = await runGit(
        [
          "diff",
          "--no-ext-diff",
          "--no-renames",
          "--unified=3",
          base,
          head,
          "--",
          file.filename,
        ],
        tempDir,
        1_000_000,
      );
      files.push({
        name: file.filename,
        patch: patch || "(Diff unavailable; full file content was reviewed.)",
        status: file.status === "A" ? "added" : "modified",
        fullContent: true,
        lines: content.split(/\r?\n/).map((text, index) => ({
          line: index + 1,
          text,
        })),
      });
    }

    const contextSkipped = [];
    const contextCandidates = [...tree.entries()]
      .filter(
        ([pathname, entry]) =>
          contextPattern.test(pathname) &&
          !changedNames.has(pathname) &&
          !/(?:^|\/)(?:node_modules|dist|build|coverage|test-results|playwright-report)(?:\/|$)/i.test(
            pathname,
          ),
      )
      .map(([pathname, entry]) => ({ name: pathname, ...entry }))
      .sort((a, b) => priority(a.name) - priority(b.name));
    const selectedContext = [];
    let estimatedContextBytes = 0;
    for (const entry of contextCandidates) {
      if (selectedContext.length >= 100) {
        contextSkipped.push({
          name: "Additional repository context",
          reason: "100-file context limit reached",
        });
        break;
      }
      if (entry.size === undefined || entry.size > maxFileBytes) {
        contextSkipped.push({ name: entry.name, reason: "full file exceeds 200 KB" });
        continue;
      }
      if (estimatedContextBytes + entry.size > 4_000_000) {
        contextSkipped.push({
          name: entry.name,
          reason: "4 MB repository context limit reached",
        });
        continue;
      }
      estimatedContextBytes += entry.size;
      selectedContext.push(entry);
    }

    const contextFiles = [];
    let contextBytes = 0;
    for (let offset = 0; offset < selectedContext.length; offset += 5) {
      const batch = selectedContext.slice(offset, offset + 5);
      const sources = await Promise.all(
        batch.map(async (entry) => ({
          entry,
          content: await readBlob(entry.oid, tempDir),
        })),
      );
      for (const { entry, content } of sources) {
        const bytes = Buffer.byteLength(content);
        if (
          content.includes("\0") ||
          bytes > maxFileBytes ||
          contextBytes + bytes > 4_000_000
        ) {
          contextSkipped.push({
            name: entry.name,
            reason: "file exceeds the repository context size limit or is binary",
          });
          continue;
        }
        contextBytes += bytes;
        contextFiles.push({
          name: entry.name,
          patch: content,
          status: "context",
          fullContent: true,
          lines: content.split(/\r?\n/).map((text, index) => ({
            line: index + 1,
            text,
          })),
        });
      }
    }

    return {
      pr: {
        number,
        title: `PR #${number} (loaded via Git)`,
        base,
        head,
      },
      total: changed.length,
      files,
      skipped,
      contextFiles,
      contextSkipped,
    };
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
}

module.exports = { loadWithGit };
