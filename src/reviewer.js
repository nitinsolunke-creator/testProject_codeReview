const YAML = require("yaml");
const fs = require("fs");
const path = require("path");
const rules = YAML.parse(
  fs.readFileSync(path.join(__dirname, "../codeguard-rules.yaml"), "utf8"),
);
const checks = [
  {
    id: "secrets",
    severity: "high",
    name: "Potential hardcoded credential",
    re: /(?:password|passwd|api[_-]?key|secret|token)\s*["']?\s*[:=]\s*['"`][^'"`\s]{4,}['"`]/i,
    explanation:
      "A credential appears to be stored directly in source. Committed credentials can be exposed through repository history and should be treated as compromised.",
    suggested:
      "Replace the literal with the project's approved secret manager or configuration lookup. For example, use an environment variable or platform secret store.",
  },
  {
    id: "fixed_wait",
    severity: "medium",
    name: "Fixed wait may cause flaky tests",
    re: /(?:waitForTimeout\s*\(\s*\d+|Thread\.sleep\s*\(\s*\d+|time\.sleep\s*\(\s*\d+)/,
    explanation:
      "A fixed delay makes test timing depend on machine and environment speed. It can slow successful runs and still fail when the application is slower than expected.",
    suggested:
      "Wait for the expected application state instead, such as a locator becoming visible, a response arriving, or an assertion passing.",
  },
  {
    id: "logging",
    severity: "low",
    name: "Console logging requires review",
    re: /console\.log\s*\(/,
    explanation:
      "Console output may be retained by CI systems or shared in test reports. Unreviewed values can expose credentials or other sensitive data.",
    suggested:
      "Remove this log or redact sensitive fields. If logging is needed, use the project's standard logger and log only safe diagnostic details.",
  },
];

function suggestedChange(file, line, checkId) {
  const extension = path.extname(file).toLowerCase();
  if (checkId === "secrets") {
    const secretAssignment =
      /((?:["']?(?:password|passwd|api[_-]?key|secret|token)["']?)\s*[:=]\s*)(['"`])[^'"`\s]{4,}\2/i;
    const match = line.match(secretAssignment);
    if (!match) {
      return {
        line: "// Replace the hardcoded credential with an approved secret lookup.",
        note: "Choose the secret lookup supported by this project's runtime.",
      };
    }

    const lookup =
      {
        ".js": "process.env.APP_SECRET",
        ".ts": "process.env.APP_SECRET",
        ".java": 'System.getenv("APP_SECRET")',
        ".py": 'os.environ["APP_SECRET"]',
        ".json": '"${APP_SECRET}"',
      }[extension] || '"${APP_SECRET}"';
    const jsonPlaceholder =
      extension === ".json" ||
      ![".js", ".ts", ".java", ".py"].includes(extension);
    return {
      line: line.replace(match[0], `${match[1]}${lookup}`),
      note:
        extension === ".py"
          ? "Add `import os` if it is not already present, and configure APP_SECRET in the runtime environment."
          : jsonPlaceholder
            ? "JSON cannot read environment variables by itself. This placeholder only works if the application expands ${APP_SECRET} when loading configuration."
            : "Configure APP_SECRET in the runtime environment or approved secret store.",
    };
  }

  if (checkId === "fixed_wait") {
    const replacement = {
      ".js": "await expect(/* expected condition */).toBeVisible();",
      ".ts": "await expect(/* expected condition */).toBeVisible();",
      ".java":
        "wait.until(ExpectedConditions.visibilityOfElementLocated(/* locator */));",
      ".py":
        "WebDriverWait(driver, 10).until(EC.visibility_of_element_located(/* locator */))",
    }[extension];
    return {
      line: `${line.match(/^\s*/)[0]}${replacement || "// Wait for the expected application state instead."}`,
      note: "Replace the locator/condition placeholder with the state this test expects.",
    };
  }

  return {
    line: `${line.match(/^\s*/)[0]}// Remove this log or log only redacted, non-sensitive details.`,
    note: "This suggested line removes the original logging statement.",
  };
}

function review(files) {
  const findings = [];
  for (const f of files) {
    for (const l of f.lines) {
      for (const c of checks) {
        if (rules.checks[c.id] && c.re.test(l.text)) {
          const suggestion = suggestedChange(f.name, l.text, c.id);
          findings.push({
            id: `${f.name}:${l.line}:${c.id}`,
            file: f.name,
            line: l.line,
            rule: c.id,
            severity: c.severity,
            title: c.name,
            explanation: c.explanation,
            original: l.text,
            suggestedLine: suggestion.line,
            suggested: c.suggested,
            note: suggestion.note,
            status: "pending",
          });
        }
      }
    }

    if (f.status === "local" && rules.checks.missing_assertion) {
      const source = f.patch || f.lines.map((line) => line.text).join("\n");
      const isTestFile = /(?:\btest\s*\(|\bit\s*\(|@Test\b)/.test(source);
      const hasAssertion = /(?:\bexpect\s*\(|\bassert\w*\s*\()/.test(source);
      if (isTestFile && !hasAssertion) {
        findings.push({
          id: `${f.name}:1:missing_assertion`,
          file: f.name,
          line: 1,
          rule: "missing_assertion",
          severity: "medium",
          title: "Test may lack an assertion",
          explanation:
            "This test appears to run without checking an expected result, so it could pass even when the behavior under test is wrong.",
          original: f.lines[0]?.text || "",
          suggestedLine: "// TODO: add an assertion for expected behavior",
          suggested:
            "Add an assertion that checks the observable outcome this test is intended to verify.",
          note: "Place the assertion after the action being tested and use the project's existing test framework.",
          status: "pending",
        });
      }
    }
  }
  return findings;
}
module.exports = { review, rules };
