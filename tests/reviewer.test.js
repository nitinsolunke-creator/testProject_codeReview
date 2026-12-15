const { test } = require("node:test");
const assert = require("node:assert/strict");
const { review } = require("../src/reviewer");

test("findings explain the issue and provide actionable recommendations", () => {
  const findings = review([
    {
      name: "login.spec.ts",
      lines: [
        { line: 4, text: 'const password = "Secret123";' },
        { line: 5, text: "await page.waitForTimeout(3000);" },
      ],
    },
  ]);

  assert.equal(findings.length, 2);
  assert.equal(findings[0].line, 4);
  assert.equal(findings[0].rule, "secrets");
  assert.match(findings[0].explanation, /credential/i);
  assert.equal(
    findings[0].suggestedLine,
    "const password = process.env.APP_SECRET;",
  );
  assert.match(findings[0].suggested, /secret manager|environment variable/i);
  assert.equal(findings[0].status, "pending");
  assert.match(findings[1].explanation, /fixed delay/i);
  assert.equal(
    findings[1].suggestedLine,
    "await expect(/* expected condition */).toBeVisible();",
  );
  assert.match(findings[1].suggested, /expected application state/i);
});

test("credential suggestions use the file language and flag JSON placeholders", () => {
  const findings = review([
    {
      name: "Settings.java",
      lines: [{ line: 12, text: 'String token = "secret-value";' }],
    },
    {
      name: "settings.py",
      lines: [{ line: 3, text: 'password = "secret-value"' }],
    },
    {
      name: "settings.json",
      lines: [{ line: 2, text: '"password": "secret-value"' }],
    },
  ]);

  assert.equal(
    findings[0].suggestedLine,
    'String token = System.getenv("APP_SECRET");',
  );
  assert.equal(
    findings[1].suggestedLine,
    'password = os.environ["APP_SECRET"]',
  );
  assert.equal(findings[2].suggestedLine, '"password": "${APP_SECRET}"');
  assert.match(findings[2].note, /JSON cannot read environment variables/i);
});

test("local tests without assertions get a line-specific recommendation", () => {
  const findings = review([
    {
      name: "checkout.spec.ts",
      status: "local",
      patch:
        'test("checkout flow", async ({ page }) => {\n  await page.goto("/checkout");\n});',
      lines: [
        { line: 1, text: 'test("checkout flow", async ({ page }) => {' },
        { line: 2, text: '  await page.goto("/checkout");' },
        { line: 3, text: "});" },
      ],
    },
  ]);
  const finding = findings.find((item) => item.rule === "missing_assertion");

  assert.ok(finding);
  assert.equal(finding.line, 1);
  assert.equal(
    finding.suggestedLine,
    "// Add an assertion for the expected result using the test framework's assertion API.",
  );
  assert.match(finding.suggested, /expected result/i);
});

test("does not infer missing assertions from an incomplete PR diff", () => {
  const findings = review([
    {
      name: "checkout.spec.ts",
      status: "modified",
      lines: [{ line: 10, text: 'test("checkout flow", async () => {' }],
    },
  ]);

  assert.equal(
    findings.some((item) => item.rule === "missing_assertion"),
    false,
  );
});

test("checks assertions when a complete PR test file is available", () => {
  const findings = review([
    {
      name: "checkout.spec.ts",
      status: "modified",
      fullContent: true,
      patch: "@@ -1 +1 @@\n+test('checkout', async () => {",
      lines: [
        { line: 1, text: "import { test } from '@playwright/test';" },
        { line: 2, text: "test('checkout', async ({ page }) => {" },
        { line: 3, text: "  await page.goto('/checkout');" },
        { line: 4, text: "});" },
      ],
    },
  ]);

  assert.ok(findings.some((item) => item.rule === "missing_assertion"));
});

test("detects common Playwright suite and actionability mistakes", () => {
  const findings = review([
    {
      name: "checkout.spec.ts",
      status: "modified",
      fullContent: true,
      lines: [
        { line: 8, text: "test.only('checkout flow', async ({ page }) => {" },
        { line: 12, text: "await page.getByRole('button', { name: 'Pay' }).click({ force: true });" },
        { line: 16, text: "await page.waitForLoadState('networkidle');" },
      ],
    },
  ]);

  assert.ok(findings.some((item) => item.rule === "focused_test"));
  assert.ok(findings.some((item) => item.rule === "force_click"));
  assert.ok(findings.some((item) => item.rule === "networkidle_wait"));
});

test("does not apply Playwright-specific checks to other TypeScript code", () => {
  const findings = review([
    {
      name: "src/actions.ts",
      status: "local",
      lines: [
        { line: 1, text: "async function update(element) {" },
        { line: 2, text: "  await element.click({ force: true });" },
        { line: 3, text: "  locator('//div');" },
        { line: 4, text: "}" },
      ],
    },
  ]);
  const playwrightRules = [
    "force_click",
    "legacy_selector_api",
    "manual_visibility_assertion",
    "missing_await",
    "unstable_locator",
  ];

  assert.equal(
    findings.some((finding) => playwrightRules.includes(finding.rule)),
    false,
  );
});

test("finds Playwright issues throughout complete PR files", () => {
  const findings = review([
    {
      name: "checkout.spec.ts",
      status: "modified",
      fullContent: true,
      lines: [
        { line: 1, text: "import { test, expect } from '@playwright/test';" },
        { line: 2, text: "test('checkout', async ({ page }) => {" },
        { line: 3, text: "  await page.$('#pay');" },
        { line: 4, text: "  expect(await page.isVisible()).toBe(true);" },
        { line: 5, text: "});" },
      ],
    },
  ]);

  assert.ok(findings.some((item) => item.rule === "legacy_selector_api"));
  assert.ok(findings.some((item) => item.rule === "manual_visibility_assertion"));
});

test("local file reviews flag hardcoded environment settings and missing awaits", () => {
  const findings = review([
    {
      name: "login.spec.ts",
      status: "local",
      lines: [
        { line: 1, text: "import { test } from '@playwright/test';" },
        { line: 2, text: "test('login', async ({ page }) => {" },
        { line: 3, text: "  page.goto('https://qa.example.test/login');" },
        { line: 4, text: "  page.locator('//button[@id=\"login\"]').click();" },
        { line: 5, text: "  const retries = 3;" },
        { line: 6, text: "});" },
      ],
    },
  ]);
  const rules = findings.map((item) => item.rule);

  assert.ok(rules.includes("hardcoded_endpoint"));
  assert.ok(rules.includes("hardcoded_test_config"));
  assert.ok(rules.includes("missing_await"));
  assert.ok(rules.includes("unstable_locator"));
  assert.ok(rules.includes("missing_assertion"));
  assert.match(
    findings.find((item) => item.rule === "hardcoded_endpoint").suggestedLine,
    /new URL\("\/login", process\.env\.BASE_URL\)/,
  );
  const configFinding = findings.find(
    (item) => item.rule === "hardcoded_test_config",
  );
  assert.equal(configFinding.suggestedLine, "  const retries = testConfig.retries;");
  assert.match(configFinding.note, /Store retries: 3 once in the shared testConfig object/);
});

test("suggests concrete shared settings for inline timeouts and attempt counts", () => {
  const findings = review([
    {
      name: "tests/login.spec.ts",
      status: "local",
      lines: [
        { line: 1, text: "import { test } from '@playwright/test';" },
        { line: 2, text: "test('login', async () => {" },
        {
          line: 3,
          text: "  await tab.waitFor({ state: 'visible', timeout: 15_000 });",
        },
        { line: 4, text: "  const maxAttempts = 15;" },
        { line: 5, text: "});" },
      ],
    },
  ]);
  const timeoutFinding = findings.find(
    (item) => item.rule === "hardcoded_test_config" && item.line === 3,
  );
  const attemptsFinding = findings.find(
    (item) => item.rule === "hardcoded_test_config" && item.line === 4,
  );

  assert.equal(
    timeoutFinding.suggestedLine,
    "  await tab.waitFor({ state: 'visible', timeout: testConfig.waitForTimeoutMs });",
  );
  assert.match(timeoutFinding.note, /waitForTimeoutMs: 15_000/);
  assert.equal(
    attemptsFinding.suggestedLine,
    "  const maxAttempts = testConfig.maxAttempts;",
  );
  assert.match(attemptsFinding.note, /export const testConfig = \{ maxAttempts: 15 \}/);
  assert.match(attemptsFinding.note, /every test use testConfig\.maxAttempts/);
});

test("multi-file review checks shared utility imports and duplicate tests", () => {
  const source = [
    "import { test, expect } from '@playwright/test';",
    "test('same flow', async ({ page }) => {",
    "  await page.goto('/same');",
    "  await page.getByRole('button', { name: 'Continue' }).click();",
    "  await page.getByText('Ready').waitFor();",
    "  await expect(page.getByText('Ready')).toHaveText('Ready');",
    "  await page.screenshot();",
    "});",
  ];
  const findings = review([
    {
      name: "tests/first.spec.ts",
      status: "local",
      lines: [
        { line: 1, text: "import { login } from '../utils/auth';" },
        ...source.map((text, index) => ({ line: index + 2, text })),
      ],
    },
    {
      name: "tests/second.spec.ts",
      status: "local",
      lines: source.map((text, index) => ({ line: index + 1, text })),
    },
    {
      name: "utils/auth.ts",
      status: "local",
      lines: [
        { line: 1, text: "export function login() {}" },
        { line: 2, text: "export function navigateToPage() {}" },
        { line: 3, text: "export function clickButton() {}" },
        { line: 4, text: "function unusedPrivateHelper() {}" },
        { line: 5, text: "export function unusedExportedHelper() {}" },
      ],
    },
  ]);
  const rules = findings.map((item) => item.rule);

  assert.ok(rules.includes("unused_utility_import"));
  assert.ok(rules.includes("unused_private_helper"));
  assert.ok(rules.includes("unused_exported_utility"));
  assert.ok(rules.includes("duplicate_test_logic"));
  assert.ok(rules.includes("existing_commons_reuse"));
});

test("reports long, complex, inconsistently named, and poorly formatted code", () => {
  const source = [
    "import { test } from '@playwright/test';",
    "function overgrown_method() {",
    ...Array.from({ length: 12 }, () => "  if (true) {}"),
    ...Array.from({ length: 45 }, (_, index) => `  const value_${index} = ${index};`),
    "}",
    "const trailing = 1; ",
    "class lowerCaseName {}",
  ];
  const findings = review([
    {
      name: "tests/not-a-spec.ts",
      status: "local",
      lines: source.map((text, index) => ({ line: index + 1, text })),
    },
  ]);
  const rules = findings.map((item) => item.rule);

  assert.ok(rules.includes("long_method"));
  assert.ok(rules.includes("complex_method"));
  assert.ok(rules.includes("naming_convention"));
  assert.ok(rules.includes("trailing_whitespace"));
  assert.ok(rules.includes("file_naming_convention"));
});

test("reports the impact of a changed shared method on supplied callers", () => {
  const findings = review([
    {
      name: "src/utils/shared.ts",
      status: "modified",
      fullContent: true,
      patch: "@@ -1,2 +1,3 @@\n export function sharedAction() {\n+  return true;\n }",
      lines: [
        { line: 1, text: "export function sharedAction() {" },
        { line: 2, text: "  return true;" },
        { line: 3, text: "}" },
      ],
    },
    {
      name: "tests/action.spec.ts",
      status: "context",
      fullContent: true,
      lines: [
        { line: 1, text: "import { test, expect } from '@playwright/test';" },
        { line: 2, text: "import { sharedAction } from '../src/utils/shared';" },
        { line: 3, text: "test('action', async () => {" },
        { line: 4, text: "  await sharedAction();" },
        { line: 5, text: "  await expect(true).toBe(true);" },
        { line: 6, text: "});" },
      ],
    },
  ]);

  assert.ok(findings.some((item) => item.rule === "shared_method_impact"));
});
