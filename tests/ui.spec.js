const { test, expect } = require("@playwright/test");
test("loads a mocked actual PR and displays diff", async ({ page }) => {
  await page.route("**/api/pr", (route) =>
    route.fulfill({
      json: {
        pr: { number: 42, title: "Fix tests" },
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
    page.getByText("The credential is hardcoded in source."),
  ).toBeVisible();
  await expect(
    page.getByText("Load it through the approved secret store."),
  ).toBeVisible();
  await expect(
    page.getByText("const password = process.env.APP_SECRET;"),
  ).toBeVisible();
  await page.locator("summary").first().click();
  await expect(page.getByText("@@ -1 +1 @@")).toBeVisible();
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
  await page.getByRole("button", { name: "Review local file" }).click();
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

test("times out a local review after 10 seconds", async ({ page }) => {
  test.setTimeout(15000);
  await page.route("**/api/file", () => {});
  await page.goto("/");
  await page.locator("#file").setInputFiles({
    name: "login.spec.ts",
    mimeType: "text/typescript",
    buffer: Buffer.from("test('login', async () => {});"),
  });
  await page.getByRole("button", { name: "Review local file" }).click();

  await expect(page.locator("#status")).toContainText(
    "Local review timed out after 10 seconds",
    { timeout: 12000 },
  );
  await expect(
    page.getByRole("button", { name: "Review local file" }),
  ).toBeEnabled();
});
