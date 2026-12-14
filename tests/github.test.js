const { test } = require("node:test");
const assert = require("node:assert/strict");
const { parse, additions, load } = require("../src/github");
test("validates PR URL", () => {
  assert.equal(parse("https://github.com/example/repo/pull/42").number, 42);
  assert.equal(
    parse("https://code.devsnc.com/it-devops/dt-playwright-ts-test/pull/1031")
      .number,
    1031,
  );
  assert.throws(() => parse("http://localhost/pull/42"));
  assert.throws(() => parse("https://example.com/owner/repo/pull/42"));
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
    json: async () =>
      url.includes("/files?")
        ? [
            {
              filename: "login.spec.ts",
              status: "modified",
              patch: '@@ -1,1 +1,2 @@\n old\n+const password = "Secret123";',
            },
          ]
        : { title: "Example PR", base: { sha: "base" }, head: { sha: "head" } },
  });
  const data = await load("https://github.com/example/repo/pull/42", fetcher);
  assert.equal(data.files.length, 1);
  assert.equal(data.files[0].lines[0].line, 2);
});

test("loads PR from an approved GitHub Enterprise host", async () => {
  let requestedUrl = "";
  const fetcher = async (url) => {
    requestedUrl = url;
    return {
      ok: true,
      json: async () =>
        url.includes("/files?")
          ? [
              {
                filename: "test.spec.ts",
                status: "modified",
                patch: "@@ -1 +1 @@\n-old\n+new",
              },
            ]
          : {
              title: "Enterprise PR",
              base: { sha: "base" },
              head: { sha: "head" },
            },
    };
  };

  const data = await load(
    "https://code.devsnc.com/it-devops/dt-playwright-ts-test/pull/1031",
    fetcher,
  );

  assert.equal(
    requestedUrl,
    "https://code.devsnc.com/api/v3/repos/it-devops/dt-playwright-ts-test/pulls/1031/files?per_page=100&page=1",
  );
  assert.equal(data.files.length, 1);
});
