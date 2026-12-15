const { test, expect } = require("@playwright/test");
test("loads a mocked actual PR and displays diff", async ({ page }) => {
  const headSha = "a".repeat(40);
  await page.route("**/api/pr", (route) =>
    route.fulfill({
      json: {
        pr: { number: 42, title: "Fix tests", head: headSha },
        total: 1,
        files: [
          {
            name: "login.spec.ts",
            status: "modified",
            patch: "@@ -1 +1 @@\n-old\n+new",
          },
        ],
        skipped: [],
        findings: [
          {
            file: "login.spec.ts",
            line: 1,
            rule: "secrets",
            severity: "high",
            title: "Potential hardcoded credential",
            explanation: "The credential is hardcoded in source.",
            original: 'const password = "Secret123";',
            suggestedLine: "const password = process.env.APP_SECRET;",
            suggested: "Load it through the approved secret store.",
          },
        ],
      },
    }),
  );
  await page.goto("/");
  await page.locator("#url").fill("https://github.com/example/repo/pull/42");
  await page.getByRole("button", { name: "Load & Review PR" }).click();
  await expect(page.locator("#status")).toContainText("Fix tests");
  await expect(page.getByText("Potential hardcoded credential")).toBeVisible();
  await expect(
    page.getByRole("link", {
      name: "Open login.spec.ts at line 1 in the PR revision",
    }),
  ).toHaveAttribute(
    "href",
    `https://github.com/example/repo/blob/${headSha}/login.spec.ts#L1`,
  );
  await expect(
    page.getByText("The credential is hardcoded in source."),
  ).toBeVisible();
  await expect(
    page.getByText("Load it through the approved secret store."),
  ).toBeVisible();
  await expect(
    page.getByText("const password = process.env.APP_SECRET;"),
  ).toBeVisible();
  await page.getByRole("button", { name: "Accept suggestion" }).click();
  await expect(page.locator(".finding-decision")).toContainText(
    "GitHub PR was not modified",
  );
  await page.locator("summary").first().click();
  await expect(page.getByText("@@ -1 +1 @@")).toBeVisible();
});

test("does not show a GitHub token field or send a browser-supplied token", async ({ page }) => {
  let submittedBody;
  await page.route("**/api/pr", async (route) => {
    submittedBody = route.request().postDataJSON();
    await route.fulfill({
      json: {
        pr: { number: 42, title: "Private PR" },
        total: 0,
        files: [],
        skipped: [],
        findings: [],
      },
    });
  });
  await page.goto("/");
  await page.locator("#url").fill("https://github.com/acme/private-repo/pull/42");
  await expect(page.locator("#github-token")).toHaveCount(0);
  await page.getByRole("button", { name: "Load & Review PR" }).click();

  await expect(page.locator("#status")).toContainText("Private PR");
  expect(submittedBody.token).toBeUndefined();
});

test("offers the original PR link after auth failure without a token field", async ({ page }) => {
  await page.route("**/api/pr", (route) =>
    route.fulfill({
      status: 400,
      json: {
        error: "GitHub HTTP 401: authentication required",
        authenticationRequired: true,
      },
    }),
  );
  await page.goto("/");
  await page.locator("#url").fill(
    "https://github.com/acme/private-repo/pull/42/files",
  );
  await page.getByRole("button", { name: "Load & Review PR" }).click();

  const link = page.getByRole("link", { name: "Open the original PR on GitHub" });
  await expect(link).toHaveAttribute(
    "href",
    "https://github.com/acme/private-repo/pull/42",
  );
  await expect(page.locator("#github-token")).toHaveCount(0);
  await expect(page.locator("#status")).toContainText(
    "Website sign-in alone does not authenticate this app",
  );
});

test("uses GitHub Device Flow and retries a private PR without exposing a token", async ({ page }) => {
  const prRequests = [];
  const authActions = [];
  await page.route("**/api/pr", async (route) => {
    const body = route.request().postDataJSON();
    prRequests.push(body);
    if (!body.authSession) {
      await route.fulfill({
        status: 400,
        json: {
          error: "GitHub HTTP 401: authentication required",
          authenticationRequired: true,
        },
      });
      return;
    }
    await route.fulfill({
      json: {
        pr: { number: 42, title: "Private PR" },
        total: 0,
        files: [],
        skipped: [],
        findings: [],
      },
    });
  });
  await page.route("**/api/auth/device", async (route) => {
    const body = route.request().postDataJSON();
    authActions.push(body.action);
    if (body.action === "start") {
      await route.fulfill({
        json: {
          sessionId: "opaque-auth-session",
          userCode: "ABCD-EFGH",
          verificationUri: "https://github.com/login/device",
          interval: 1,
          expiresIn: 60,
        },
      });
      return;
    }
    if (body.action === "poll") {
      await route.fulfill({ json: { status: "authorized" } });
      return;
    }
    await route.fulfill({ json: { status: "cancelled" } });
  });

  await page.goto("/");
  await page.locator("#url").fill("https://github.com/acme/private-repo/pull/42");
  await page.getByRole("button", { name: "Load & Review PR" }).click();
  await page.getByRole("button", { name: "Sign in with GitHub (no token)" }).click();
  await expect(page.getByText("ABCD-EFGH")).toBeVisible();
  await expect(page.getByRole("link", { name: "https://github.com/login/device" }))
    .toHaveAttribute("target", "_blank");
  await expect(page.locator("#status")).toContainText("Private PR", { timeout: 5000 });

  expect(authActions).toEqual(["start", "poll"]);
  expect(prRequests).toHaveLength(2);
  expect(prRequests[1].authSession).toBe("opaque-auth-session");
  expect(prRequests[1].token).toBeUndefined();
  await expect(page.locator("#github-token")).toHaveCount(0);
});

test("cancels a pending GitHub Device Flow", async ({ page }) => {
  const authActions = [];
  await page.route("**/api/pr", (route) =>
    route.fulfill({
      status: 400,
      json: {
        error: "GitHub HTTP 401: authentication required",
        authenticationRequired: true,
      },
    }),
  );
  await page.route("**/api/auth/device", async (route) => {
    const body = route.request().postDataJSON();
    authActions.push(body.action);
    if (body.action === "start") {
      await route.fulfill({
        json: {
          sessionId: "pending-auth-session",
          userCode: "WXYZ-1234",
          verificationUri: "https://github.com/login/device",
          interval: 10,
          expiresIn: 60,
        },
      });
      return;
    }
    await route.fulfill({ json: { status: "cancelled" } });
  });

  await page.goto("/");
  await page.locator("#url").fill("https://github.com/acme/private-repo/pull/42");
  await page.getByRole("button", { name: "Load & Review PR" }).click();
  await page.getByRole("button", { name: "Sign in with GitHub (no token)" }).click();
  await expect(page.getByText("WXYZ-1234")).toBeVisible();
  await page.getByRole("button", { name: "Cancel sign-in" }).click();

  await expect(page.locator("#status")).toContainText("Sign-in cancelled");
  await expect(page.locator("#url")).toBeEnabled();
  await expect(page.getByRole("button", { name: "Sign in with GitHub (no token)" }))
    .toBeEnabled();
  expect(authActions).toEqual(["start", "cancel"]);
});

test("prompts before reviewing an unapproved Enterprise host", async ({ page }) => {
  const requests = [];
  page.on("dialog", (dialog) => dialog.accept());
  await page.route("**/api/pr", async (route) => {
    const body = route.request().postDataJSON();
    requests.push(body);
    if (!body.trustedHost) {
      await route.fulfill({
        status: 400,
        json: {
          error: "GitHub Enterprise host needs confirmation",
          hostApprovalRequired: true,
          enterpriseHost: "code.devsnc.com",
        },
      });
      return;
    }
    await route.fulfill({
      json: {
        pr: { number: 1031, title: "Enterprise PR" },
        total: 0,
        files: [],
        skipped: [],
        findings: [],
      },
    });
  });
  await page.goto("/");
  await page.locator("#url").fill(
    "https://code.devsnc.com/it-devops/dt-playwright-ts-test/pull/1031",
  );
  await page.getByRole("button", { name: "Load & Review PR" }).click();

  await expect(page.locator("#status")).toContainText("Enterprise PR");
  expect(requests).toHaveLength(2);
  expect(requests[0].trustedHost).toBeUndefined();
  expect(requests[1].trustedHost).toBe("code.devsnc.com");
  expect(requests[1].token).toBeUndefined();
});

test("does not retry an Enterprise request when host trust is declined", async ({ page }) => {
  let requests = 0;
  page.on("dialog", (dialog) => dialog.dismiss());
  await page.route("**/api/pr", async (route) => {
    requests++;
    await route.fulfill({
      status: 400,
      json: {
        error: "GitHub Enterprise host needs confirmation",
        hostApprovalRequired: true,
        enterpriseHost: "code.devsnc.com",
      },
    });
  });
  await page.goto("/");
  await page.locator("#url").fill(
    "https://code.devsnc.com/it-devops/dt-playwright-ts-test/pull/1031",
  );
  await page.getByRole("button", { name: "Load & Review PR" }).click();

  await expect(page.locator("#status")).toContainText(
    "was not contacted with GitHub credentials",
  );
  expect(requests).toBe(1);
});

test("reviews a local source file", async ({ page }) => {
  await page.route("**/api/file", (route) =>
    route.fulfill({
      json: {
        pr: { number: "Local", title: "login.spec.ts" },
        total: 1,
        files: [
          {
            name: "login.spec.ts",
            status: "local",
            patch: 'const password = "Secret123";',
          },
        ],
        skipped: [],
        findings: [
          {
            file: "login.spec.ts",
            line: 1,
            rule: "secrets",
            severity: "high",
            title: "Potential hardcoded credential",
            explanation: "The credential is hardcoded in source.",
            original: 'const password = "Secret123";',
            suggestedLine: "const password = process.env.APP_SECRET;",
            suggested: "Load it through the approved secret store.",
          },
        ],
      },
    }),
  );
  await page.goto("/");
  await page.locator("#file").setInputFiles({
    name: "login.spec.ts",
    mimeType: "text/typescript",
    buffer: Buffer.from('const password = "Secret123";'),
  });
  await page.getByRole("button", { name: "Review local files" }).click();
  await expect(page.locator("#status")).toContainText("login.spec.ts");
  await expect(page.getByText("Potential hardcoded credential")).toBeVisible();
  await expect(
    page.getByText("The credential is hardcoded in source."),
  ).toBeVisible();
  await expect(
    page.getByText("Load it through the approved secret store."),
  ).toBeVisible();
  await expect(
    page.getByText("const password = process.env.APP_SECRET;"),
  ).toBeVisible();
  await expect(page.locator(".finding-comparison")).toBeVisible();
  await page.locator("#question").fill("How should I handle this credential?");
  await page.getByRole("button", { name: "Ask" }).click();
  await expect(page.locator("#answer")).toContainText(
    "Load it through the approved secret store.",
  );
});

test("applies an actionable suggestion to the matching local file", async ({ page }) => {
  const original = 'const password = "Secret123";';
  const replacement = "const password = process.env.APP_SECRET;";
  await page.addInitScript(() => {
    let contents = 'const password = "Secret123";';
    window.__appliedContents = null;
    window.showOpenFilePicker = async () => [
      {
        name: "login.spec.ts",
        getFile: async () => new File([contents], "login.spec.ts"),
        createWritable: async () => ({
          write: async (updated) => {
            contents = updated;
            window.__appliedContents = updated;
          },
          close: async () => {},
          abort: async () => {},
        }),
      },
    ];
  });
  await page.route("**/api/file", (route) =>
    route.fulfill({
      json: {
        pr: { number: "Local", title: "login.spec.ts" },
        total: 1,
        files: [
          { name: "login.spec.ts", status: "local", patch: original },
        ],
        skipped: [],
        findings: [
          {
            file: "login.spec.ts",
            line: 1,
            rule: "secrets",
            severity: "high",
            title: "Potential hardcoded credential",
            original,
            suggestedLine: replacement,
          },
        ],
      },
    }),
  );
  await page.goto("/");
  await page.locator("#file").setInputFiles({
    name: "login.spec.ts",
    mimeType: "text/typescript",
    buffer: Buffer.from(original),
  });
  await page.getByRole("button", { name: "Review local files" }).click();
  await page.getByRole("button", { name: "Apply to local file" }).click();

  await expect(page.locator(".finding-decision")).toContainText(
    "Suggestion applied to the selected local file",
  );
  expect(await page.evaluate(() => window.__appliedContents)).toBe(replacement);
});

test("does not apply advisory placeholder suggestions as source code", async ({ page }) => {
  const original = "const maxAttempts = 15;";
  await page.addInitScript(() => {
    window.__pickerCalled = false;
    window.showOpenFilePicker = async () => {
      window.__pickerCalled = true;
      return [];
    };
  });
  await page.route("**/api/file", (route) =>
    route.fulfill({
      json: {
        pr: { number: "Local", title: "config.spec.ts" },
        total: 1,
        files: [
          { name: "config.spec.ts", status: "local", patch: original },
        ],
        skipped: [],
        findings: [
          {
            file: "config.spec.ts",
            line: 1,
            rule: "hardcoded_test_config",
            severity: "low",
            title: "Test configuration uses an inline numeric value",
            original,
            suggestedLine: "// Move this numeric setting to shared test configuration.",
          },
        ],
      },
    }),
  );
  await page.goto("/");
  await page.locator("#file").setInputFiles({
    name: "config.spec.ts",
    mimeType: "text/typescript",
    buffer: Buffer.from(original),
  });
  await page.getByRole("button", { name: "Review local files" }).click();
  await expect(
    page.getByRole("button", { name: "Manual change required" }),
  ).toBeDisabled();

  await expect(page.locator(".finding-decision")).toContainText(
    "refactor it manually",
  );
  const pickerCalled = await page.evaluate(() => window.__pickerCalled);
  expect(pickerCalled).toBe(false);
});

test("submits multiple local files for cross-file checks", async ({ page }) => {
  let submittedFiles = [];
  await page.route("**/api/file", async (route) => {
    submittedFiles = route.request().postDataJSON().files;
    await route.fulfill({
      json: {
        pr: { number: "Local", title: `${submittedFiles.length} local files` },
        total: submittedFiles.length,
        files: submittedFiles.map((file) => ({
          name: file.name,
          status: "local",
          patch: "",
        })),
        skipped: [],
        findings: [],
      },
    });
  });
  await page.goto("/");
  await page.locator("#folder").setInputFiles(__dirname);
  await page.getByRole("button", { name: "Review local files" }).click();

  await expect(page.locator("#status")).toContainText("Local review:");
  expect(submittedFiles.length).toBeGreaterThan(1);
  expect(submittedFiles.some((file) => file.name.includes("/"))).toBe(true);
});

test("times out a local review after 10 seconds", async ({ page }) => {
  test.setTimeout(15000);
  await page.route("**/api/file", () => {});
  await page.goto("/");
  await page.locator("#file").setInputFiles({
    name: "login.spec.ts",
    mimeType: "text/typescript",
    buffer: Buffer.from("test('login', async () => {});"),
  });
  await page.getByRole("button", { name: "Review local files" }).click();

  await expect(page.locator("#status")).toContainText(
    "Local review timed out after 10 seconds",
    { timeout: 12000 },
  );
  await expect(
    page.getByRole("button", { name: "Review local files" }),
  ).toBeEnabled();
});
