function parse(url, trustedEnterpriseHost) {
  let u;
  try {
    u = new URL(url);
  } catch {
    throw Error("Invalid PR URL");
  }
  if (u.protocol !== "https:" || u.port || u.username || u.password)
    throw Error("Only HTTPS PR links are supported");

  const allowedEnterpriseHosts = (process.env.GITHUB_ENTERPRISE_HOSTS || "")
    .split(",")
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean);
  if (
    u.hostname !== "github.com" &&
    !allowedEnterpriseHosts.includes(u.hostname) &&
    !(
      typeof trustedEnterpriseHost === "string" &&
      trustedEnterpriseHost.toLowerCase() === u.hostname
    )
  ) {
    const error = Error(
      `GitHub Enterprise host "${u.hostname}" needs per-review confirmation before it can be accessed.`,
    );
    error.code = "ENTERPRISE_HOST_APPROVAL_REQUIRED";
    error.host = u.hostname;
    throw error;
  }
  const m = u.pathname.match(
    /^\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)(?:\/(?:files|commits|checks|conversation))?\/?$/i,
  );
  if (!m) throw Error("Use a PR URL ending in /owner/repo/pull/123");
  return {
    owner: m[1],
    repo: m[2],
    number: +m[3],
    host: u.hostname,
  };
}
function additions(patch) {
  let n = 0;
  const out = [];
  for (const l of patch.split("\n")) {
    const h = l.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (h) {
      n = +h[1];
      continue;
    }
    if (l.startsWith("+++") || l.startsWith("---") || l.startsWith("\\"))
      continue;
    if (l.startsWith("+")) {
      out.push({ line: n, text: l.slice(1) });
      n++;
    } else if (l.startsWith(" ")) n++;
  }
  return out;
}
async function load(url, fetcher = fetch, authToken, trustedEnterpriseHost) {
  const { owner, repo, number, host } = parse(url, trustedEnterpriseHost);
  const token =
    typeof authToken === "string" && authToken.trim()
      ? authToken.trim()
      : process.env.GITHUB_TOKEN;
  const apiBase =
    host === "github.com" ? "https://api.github.com" : `https://${host}/api/v3`;
  const repoBase = `${apiBase}/repos/${owner}/${repo}`;
  const root =
    `${repoBase}/pulls/${number}`;
  async function request(u, accept = "application/vnd.github+json") {
    const h = {
      Accept: accept,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "CodeGuard-PR-Reviewer",
    };
    if (token) h.Authorization = `Bearer ${token}`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 15000);
    try {
      const r = await fetcher(u, { headers: h, signal: ctrl.signal });
      if (!r.ok)
        throw Error(
          `GitHub HTTP ${r.status}: ${
            r.status === 401
              ? "authentication required; provide a GitHub token with repository read access"
              : r.status === 404
                ? u.includes("/contents/")
                  ? "file not found at the PR head or the token lacks Contents: read permission"
                  : "PR not found or private; provide a token with repository read access"
                : r.status === 403
                  ? "permission or rate limit issue"
                  : "check access and URL"
          }`,
        );
      return r;
    } finally {
      clearTimeout(timer);
    }
  }
  async function get(u) {
    return (await request(u)).json();
  }
  async function getText(u) {
    return (await request(u, "application/vnd.github.raw+json")).text();
  }
  const pr = await get(root);
  if (typeof pr.head?.sha !== "string")
    throw Error("Invalid GitHub response: PR head commit is missing");
  let changed = [];
  for (let page = 1; ; page++) {
    const batch = await get(`${root}/files?per_page=100&page=${page}`);
    if (!Array.isArray(batch)) throw Error("Invalid GitHub response");
    changed.push(...batch);
    if (batch.length < 100) break;
  }
  const allowed =
    /\.(?:[cm]?[jt]sx?|java|py|go|rs|c|h|cc|cpp|hpp|cs|php|rb|kt|kts|swift|sh|bash|zsh|sql|json|ya?ml|toml|ini|properties|xml|html|css|scss|vue|svelte)$/i;
  const files = [],
    skipped = [];
  for (const f of changed) {
    if (
      f.status === "removed" ||
      typeof f.filename !== "string" ||
      !allowed.test(f.filename)
    ) {
      skipped.push({
        name: f.filename || "Unknown file",
        reason: "deleted or unsupported file type",
      });
      continue;
    }
    if (Number.isFinite(f.size) && f.size > 200000) {
      skipped.push({ name: f.filename, reason: "full file exceeds 200 KB" });
      continue;
    }
    const filePath = f.filename
      .split("/")
      .map(encodeURIComponent)
      .join("/");
    const contentsUrl = `${repoBase}/contents/${filePath}?ref=${encodeURIComponent(pr.head.sha)}`;
    const content = await getText(contentsUrl);
    if (Buffer.byteLength(content) > 200000) {
      skipped.push({ name: f.filename, reason: "full file exceeds 200 KB" });
      continue;
    }
    if (!content.length) {
      skipped.push({ name: f.filename, reason: "file is empty" });
      continue;
    }
    const lines = content.split(/\r?\n/).map((text, index) => ({
      line: index + 1,
      text,
    }));
    files.push({
      name: f.filename,
      patch:
        typeof f.patch === "string"
          ? f.patch
          : "(Diff unavailable; full file content was reviewed.)",
      status: f.status,
      fullContent: true,
      lines,
    });
  }
  const contextFiles = [];
  const contextSkipped = [];
  const tree = await get(`${repoBase}/git/trees/${encodeURIComponent(pr.head.sha)}?recursive=1`);
  if (!Array.isArray(tree.tree))
    throw Error("Invalid GitHub response: repository file tree is missing");
  if (tree.truncated)
    contextSkipped.push({
      name: "Repository source tree",
      reason: "GitHub truncated the repository tree response",
    });

  const changedNames = new Set(changed.map((file) => file.filename));
  const contextPattern = /\.(?:[cm]?js|jsx|tsx?)$/i;
  const contextCandidates = tree.tree
    .filter(
      (entry) =>
        entry.type === "blob" &&
        typeof entry.path === "string" &&
        contextPattern.test(entry.path) &&
        !/(?:^|\/)(?:node_modules|dist|build|coverage|test-results|playwright-report)(?:\/|$)/i.test(entry.path) &&
        !changedNames.has(entry.path),
    )
    .sort((a, b) => {
      const priority = (file) =>
        /(?:^|\/)(?:util|utils|helper|helpers|common|commons|test|tests|spec|specs|page|pages|support)(?:\.[^/]+|\/|$)/i.test(file.path)
          ? 0
          : 1;
      return priority(a) - priority(b);
    });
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
    const estimatedSize = Number.isFinite(entry.size) ? entry.size : 200000;
    if (estimatedSize > 200000) {
      contextSkipped.push({ name: entry.path, reason: "full file exceeds 200 KB" });
      continue;
    }
    if (estimatedContextBytes + estimatedSize > 4000000) {
      contextSkipped.push({
        name: entry.path,
        reason: "4 MB repository context limit reached",
      });
      continue;
    }
    estimatedContextBytes += estimatedSize;
    selectedContext.push(entry);
  }

  let contextBytes = 0;
  for (let offset = 0; offset < selectedContext.length; offset += 5) {
    const batch = selectedContext.slice(offset, offset + 5);
    const sources = await Promise.all(
      batch.map(async (entry) => {
        const filePath = entry.path
          .split("/")
          .map(encodeURIComponent)
          .join("/");
        const content = await getText(
          `${repoBase}/contents/${filePath}?ref=${encodeURIComponent(pr.head.sha)}`,
        );
        return { entry, content };
      }),
    );
    for (const { entry, content } of sources) {
      const bytes = Buffer.byteLength(content);
      if (bytes > 200000 || contextBytes + bytes > 4000000) {
        contextSkipped.push({
          name: entry.path,
          reason: "file exceeds the repository context size limit",
        });
        continue;
      }
      contextBytes += bytes;
      contextFiles.push({
        name: entry.path,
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
    pr: { number, title: pr.title, base: pr.base?.sha, head: pr.head?.sha },
    total: changed.length,
    files,
    skipped,
    contextFiles,
    contextSkipped,
  };
}
module.exports = { parse, additions, load };
