const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs/promises");
const os = require("os");
const path = require("path");
const { githubCliToken } = require("../src/github-cli-auth");

test("reads a host-specific token from GitHub CLI and reports missing login", async (t) => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "codeguard-gh-test-"));
  const previousPath = process.env.PATH;
  t.after(async () => {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  const ghPath = path.join(tempDir, "gh");
  await fs.writeFile(
    ghPath,
    '#!/bin/sh\n[ "$1" = "auth" ] && [ "$2" = "token" ] && [ "$3" = "--hostname=enterprise.example" ] || exit 2\nprintf "gho_test_only_token\\\\n"\n',
  );
  await fs.chmod(ghPath, 0o700);
  process.env.PATH = `${tempDir}${path.delimiter}${previousPath || ""}`;

  const result = await githubCliToken("enterprise.example");
  assert.equal(result.token, "gho_test_only_token");

  await fs.writeFile(ghPath, "#!/bin/sh\nexit 1\n");
  await fs.chmod(ghPath, 0o700);
  const notAuthenticated = await githubCliToken("enterprise.example");
  assert.equal(notAuthenticated.token, undefined);
  assert.match(notAuthenticated.reason, /gh auth login --hostname enterprise\.example/);
});
