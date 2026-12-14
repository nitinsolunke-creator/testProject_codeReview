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
    "// TODO: add an assertion for expected behavior",
  );
  assert.match(finding.suggested, /observable outcome/i);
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
