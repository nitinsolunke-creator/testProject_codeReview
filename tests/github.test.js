const { test } = require("node:test");
const assert = require("node:assert/strict");
const { parse, additions, load } = require("../src/github");
test("validates PR URLs and requires confirmation for unlisted Enterprise hosts", (t) => {
  const previousHosts = process.env.GITHUB_ENTERPRISE_HOSTS;
  t.after(() => {
    if (previousHosts === undefined) delete process.env.GITHUB_ENTERPRISE_HOSTS;
    else process.env.GITHUB_ENTERPRISE_HOSTS = previousHosts;
  });
  process.env.GITHUB_ENTERPRISE_HOSTS = "";

  assert.equal(parse("https://github.com/example/repo/pull/42").number, 42);
  assert.equal(
    parse("https://github.com/acme/payments-service/pull/2718/files").number,
    2718,
  );
  assert.throws(() => parse("http://localhost/pull/42"));
  assert.throws(() => parse("https://example.com/owner/repo/pull/42"));
  const enterpriseUrl = "https://enterprise.example/owner/repo/pull/42";
  assert.throws(() => parse(enterpriseUrl), (error) => {
    assert.equal(error.code, "ENTERPRISE_HOST_APPROVAL_REQUIRED");
    assert.equal(error.host, "enterprise.example");
    return true;
  });
  assert.equal(parse(enterpriseUrl, "enterprise.example").host, "enterprise.example");
  assert.throws(() => parse(enterpriseUrl, "other.example"));
});
test("maps added lines to actual diff lines", () => {
  assert.deepEqual(
    additions(
      '@@ -10,2 +10,3 @@\n unchanged\n+const password = "example";\n next',
    ),
    [{ line: 11, text: 'const password = "example";' }],
  );
});
test("loads PR with mocked GitHub responses", async () => {
  const fetcher = async (url) => ({
    ok: true,
    json: async () => {
      if (url.includes("/git/trees/")) return { tree: [] };
      if (url.includes("/files?"))
        return [
          {
            filename: "login.spec.ts",
            status: "modified",
            patch: '@@ -1,1 +1,2 @@\n old\n+const password = "Secret123";',
            size: 60,
          },
        ];
      return { title: "Example PR", base: { sha: "base" }, head: { sha: "head" } };
    },
    text: async () =>
      "import { test, expect } from '@playwright/test';\ntest('login', async ({ page }) => {\n  await page.goto('/login');\n  await page.$('#submit');\n});\n",
  });
  const data = await load(
    "https://github.com/acme/payments-service/pull/2718",
    fetcher,
  );
  assert.equal(data.files.length, 1);
  assert.equal(data.pr.number, 2718);
  assert.equal(data.files[0].lines[0].line, 1);
  assert.equal(data.files[0].lines[3].text, "  await page.$('#submit');");
  assert.equal(
    data.files[0].patch,
    '@@ -1,1 +1,2 @@\n old\n+const password = "Secret123";',
  );
});

test("adds a supplied token to GitHub API requests", async () => {
  const observedHeaders = [];
  const fetcher = async (_url, { headers }) => {
    observedHeaders.push(headers);
    return {
      ok: true,
      json: async () => {
        if (_url.includes("/git/trees/")) return { tree: [] };
        if (_url.includes("/files?")) return [];
        return { title: "Private PR", head: { sha: "head" } };
      },
    };
  };

  await load(
    "https://github.com/acme/private-repo/pull/9876",
    fetcher,
    "test-token-not-a-real-credential",
  );

  assert.ok(observedHeaders.length > 0);
  assert.ok(
    observedHeaders.every(
      (headers) =>
        headers.Authorization === "Bearer test-token-not-a-real-credential",
    ),
  );
});

test("loads PR from an explicitly configured GitHub Enterprise host", async (t) => {
  const previousHosts = process.env.GITHUB_ENTERPRISE_HOSTS;
  t.after(() => {
    if (previousHosts === undefined) delete process.env.GITHUB_ENTERPRISE_HOSTS;
    else process.env.GITHUB_ENTERPRISE_HOSTS = previousHosts;
  });
  process.env.GITHUB_ENTERPRISE_HOSTS = "enterprise.example";
  const requestedUrls = [];
  const fetcher = async (url) => {
    requestedUrls.push(url);
    return {
      ok: true,
      json: async () => {
        if (url.includes("/git/trees/")) return { tree: [] };
        if (url.includes("/files?"))
          return [
            {
              filename: "test.spec.ts",
              status: "modified",
              patch: "@@ -1 +1 @@\n-old\n+new",
              size: 3,
            },
          ];
        return {
          title: "Enterprise PR",
          base: { sha: "base" },
          head: { sha: "head" },
        };
      },
      text: async () => "new",
    };
  };

  const data = await load(
    "https://enterprise.example/example/repo/pull/1031",
    fetcher,
  );

  assert.ok(requestedUrls.includes(
    "https://enterprise.example/api/v3/repos/example/repo/pulls/1031/files?per_page=100&page=1",
  ));
  assert.ok(requestedUrls.includes(
    "https://enterprise.example/api/v3/repos/example/repo/contents/test.spec.ts?ref=head",
  ));
  assert.equal(data.files.length, 1);
});

test("loads a source file from an arbitrary GitHub repository", async () => {
  const fetcher = async (url) => ({
    ok: true,
    json: async () => {
      if (url.includes("/git/trees/")) return { tree: [] };
      if (url.includes("/files?"))
        return [{ filename: "src/main.go", status: "modified", size: 12 }];
      return { title: "Generic PR", base: { sha: "base" }, head: { sha: "head" } };
    },
    text: async () => "package main\n",
  });
  const data = await load(
    "https://github.com/arbitrary-owner/arbitrary-repo/pull/7",
    fetcher,
  );

  assert.equal(data.files[0].name, "src/main.go");
});

test("loads test and utility context at the PR head", async () => {
  const fetcher = async (url) => ({
    ok: true,
    json: async () => {
      if (url.includes("/git/trees/"))
        return {
          tree: [
            { type: "blob", path: "tests/new.spec.ts", size: 20 },
            { type: "blob", path: "tests/existing.spec.ts", size: 40 },
            { type: "blob", path: "src/utils.ts", size: 30 },
            { type: "blob", path: "src/app.ts", size: 50 },
          ],
        };
      if (url.includes("/files?"))
        return [
          {
            filename: "tests/new.spec.ts",
            status: "modified",
            size: 20,
            patch: "@@ -1 +1 @@\n-old\n+new",
          },
        ];
      return { title: "Context PR", base: { sha: "base" }, head: { sha: "head" } };
    },
    text: async () =>
      url.includes("/utils.ts")
        ? "export function sharedAction() {}"
        : "test('existing', async () => {});",
  });

  const data = await load("https://github.com/example/repo/pull/42", fetcher);

  assert.equal(data.files.length, 1);
  assert.deepEqual(
    data.contextFiles.map((file) => file.name).sort(),
    ["src/app.ts", "src/utils.ts", "tests/existing.spec.ts"],
  );
  assert.ok(data.contextFiles.every((file) => file.fullContent));
});
