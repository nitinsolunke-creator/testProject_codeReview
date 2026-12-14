function parse(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    throw Error("Invalid PR URL");
  }
  if (u.protocol !== "https:" || u.port || u.username || u.password)
    throw Error("Only HTTPS PR links are supported");

  const allowedEnterpriseHosts = (
    process.env.GITHUB_ENTERPRISE_HOSTS || "code.devsnc.com"
  )
    .split(",")
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean);
  if (
    u.hostname !== "github.com" &&
    !allowedEnterpriseHosts.includes(u.hostname)
  )
    throw Error("Unsupported GitHub host. Add it to GITHUB_ENTERPRISE_HOSTS.");
  const m = u.pathname.match(/^\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)\/?$/);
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
async function load(url, fetcher = fetch) {
  const { owner, repo, number, host } = parse(url);
  const root =
    host === "github.com"
      ? `https://api.github.com/repos/${owner}/${repo}/pulls/${number}`
      : `https://${host}/api/v3/repos/${owner}/${repo}/pulls/${number}`;
  async function get(u) {
    const h = {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "CodeGuard-PR-Reviewer",
    };
    if (process.env.GITHUB_TOKEN)
      h.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 15000);
    try {
      const r = await fetcher(u, { headers: h, signal: ctrl.signal });
      if (!r.ok)
        throw Error(
          `GitHub HTTP ${r.status}: ${
            r.status === 401
              ? "authentication required; set GITHUB_TOKEN"
              : r.status === 404
                ? "PR not found or private; set GITHUB_TOKEN"
                : r.status === 403
                  ? "permission or rate limit issue"
                  : "check access and URL"
          }`,
        );
      return await r.json();
    } finally {
      clearTimeout(timer);
    }
  }
  const pr = await get(root);
  let changed = [];
  for (let page = 1; page <= 2; page++) {
    const batch = await get(`${root}/files?per_page=100&page=${page}`);
    if (!Array.isArray(batch)) throw Error("Invalid GitHub response");
    changed.push(...batch);
    if (batch.length < 100) break;
  }
  if (changed.length > 100) throw Error("PR exceeds 100-file demo limit");
  const allowed = /\.(js|ts|java|py|json)$/i;
  const files = [],
    skipped = [];
  for (const f of changed) {
    if (
      f.status === "removed" ||
      !allowed.test(f.filename) ||
      typeof f.patch !== "string"
    ) {
      skipped.push({
        name: f.filename,
        reason: "deleted, unsupported, or patch unavailable",
      });
      continue;
    }
    const lines = additions(f.patch);
    if (!lines.length) {
      skipped.push({ name: f.filename, reason: "no added lines" });
      continue;
    }
    if (Buffer.byteLength(lines.map((l) => l.text).join("\n")) > 200000) {
      skipped.push({ name: f.filename, reason: "added content too large" });
      continue;
    }
    files.push({ name: f.filename, patch: f.patch, status: f.status, lines });
  }
  return {
    pr: { number, title: pr.title, base: pr.base?.sha, head: pr.head?.sha },
    total: changed.length,
    files,
    skipped,
  };
}
module.exports = { parse, additions, load };
