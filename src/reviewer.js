const YAML = require("yaml");
const fs = require("fs");
const path = require("path");
const { analyze } = require("./static-analysis");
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
  {
    id: "focused_test",
    severity: "high",
    name: "Focused test may skip the suite",
    re: /\b(?:test|describe)\.(?:only|skip)\s*\(|\b(?:fdescribe|fit)\s*\(/,
    explanation:
      "A focused test or suite can cause CI to omit other coverage. An accidental skip can make the test command appear successful without exercising the intended checks.",
    suggested:
      "Remove unintended focused or skipped test markers before merging.",
  },
  {
    id: "force_click",
    severity: "medium",
    name: "Forced Playwright click bypasses actionability checks",
    re: /\.(?:click|check|uncheck)\s*\(\s*\{[^}]*\bforce\s*:\s*true\b[^}]*\}/,
    explanation:
      "Force mode bypasses Playwright's visibility, stability, and hit-target checks, so the test may interact with the wrong state or hide an application defect.",
    suggested:
      "Remove force: true and wait for a visible, stable, actionable locator. Investigate and fix the underlying UI or timing issue.",
  },
  {
    id: "networkidle_wait",
    severity: "medium",
    name: "Network idle wait is unreliable for modern apps",
    re: /(?:waitForLoadState\s*\(\s*['"`]networkidle['"`]|waitForNavigation\s*\([^)]*networkidle|waitUntil\s*:\s*['"`]networkidle['"`])/,
    explanation:
      "Network idle can be affected by polling, analytics, and long-lived requests. It is an indirect signal and can be flaky for both fast and slow environments.",
    suggested:
      "Assert on the application state or element that proves the navigation completed instead of waiting for network idle.",
  },
  {
    id: "legacy_selector_api",
    severity: "medium",
    name: "Legacy Playwright selector API",
    re: /\bpage\.\$\$?\s*\(/,
    explanation:
      "The page.$ and page.$$ APIs return element handles and are discouraged for normal test interactions. They do not provide the retrying, auto-waiting behavior of locator APIs.",
    suggested:
      "Use page.locator() or a user-facing locator such as getByRole() or getByLabel(), then assert with a web-first expect matcher.",
  },
  {
    id: "manual_visibility_assertion",
    severity: "medium",
    name: "Manual visibility check can race",
    re: /expect\s*\(\s*await\s+[\w.$]+\.(?:isVisible|isEnabled|isHidden)\s*\(\s*\)\s*\)\s*\.toBe\s*\(\s*(?:true|false)\s*\)/,
    explanation:
      "Checking a locator state and then asserting a boolean does not retry the check. It can fail during normal UI transitions.",
    suggested:
      "Use a web-first assertion such as await expect(locator).toBeVisible() or toBeEnabled(), which retries until the condition is met or times out.",
  },
  {
    id: "hardcoded_endpoint",
    severity: "medium",
    name: "Environment-specific URL is hardcoded",
    re: /(?:(?:\.goto|fetch|request\.(?:get|post|put|delete|patch))\s*\(\s*(['"`])https?:\/\/[^'"`]+\1|\b(?:baseURL|baseUrl|apiUrl|endpoint|host)\s*[:=]\s*(['"`])https?:\/\/[^'"`]+\2)/i,
    explanation:
      "A literal host or URL ties this test to one environment and can send requests to the wrong target when it runs in another environment.",
    suggested:
      "Use the project's base URL or configuration value for the host, and keep only the route in the test.",
  },
  {
    id: "hardcoded_test_config",
    severity: "low",
    name: "Test configuration uses an inline numeric value",
    re: /\b\w*(?:timeout|retries?|workers?|attempts?|delay|limit|port)\w*\s*[:=]\s*\d+/i,
    explanation:
      "Inline numeric test settings are difficult to keep consistent across the suite and can obscure why a particular timeout or retry count was chosen.",
    suggested:
      "Keep the value once in shared test configuration and reference that setting wherever the suite needs it.",
  },
  {
    id: "insecure_http",
    severity: "medium",
    name: "Insecure HTTP URL",
    re: /http:\/\/(?!localhost(?::\d+)?(?:\/|['"`\s])|127\.0\.0\.1(?::\d+)?(?:\/|['"`\s]))[^'"`\s]+/i,
    explanation:
      "An HTTP URL can expose traffic to interception or modification. Use HTTPS unless this is an intentional local test endpoint.",
    suggested:
      "Use the HTTPS endpoint or explicitly document why this local/intranet endpoint requires HTTP.",
  },
];
const playwrightOnlyChecks = new Set([
  "force_click",
  "networkidle_wait",
  "legacy_selector_api",
  "manual_visibility_assertion",
]);

function isPlaywrightFile(file) {
  const source = file.lines.map((line) => line.text).join("\n");
  return /(?:@playwright\/test|from\s*["']playwright["']|require\(\s*["']playwright["']\s*\)|\bpage\.(?:goto|locator|getByRole|getByLabel|waitForTimeout)\s*\()/i.test(
    source,
  );
}

function suggestedChange(file, line, checkId, playwrightFile) {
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

    const secretLookups = {
        ".js": "process.env.APP_SECRET",
        ".jsx": "process.env.APP_SECRET",
        ".mjs": "process.env.APP_SECRET",
        ".cjs": "process.env.APP_SECRET",
        ".ts": "process.env.APP_SECRET",
        ".tsx": "process.env.APP_SECRET",
        ".java": 'System.getenv("APP_SECRET")',
        ".py": 'os.environ["APP_SECRET"]',
        ".json": '"${APP_SECRET}"',
      };
    const lookup = secretLookups[extension];
    if (!lookup)
      return {
        line,
        note: "Choose a secret lookup supported by this language and runtime; no replacement syntax is assumed.",
      };
    const jsonPlaceholder =
      extension === ".json" ||
      ![".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".java", ".py"].includes(
        extension,
      );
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
      ".java":
        "wait.until(ExpectedConditions.visibilityOfElementLocated(/* locator */));",
      ".py":
        "WebDriverWait(driver, 10).until(EC.visibility_of_element_located(/* locator */))",
    }[extension];
    const playwrightReplacement =
      "await expect(/* expected condition */).toBeVisible();";
    return {
      line: replacement
        ? `${line.match(/^\s*/)[0]}${replacement}`
        : playwrightFile
          ? `${line.match(/^\s*/)[0]}${playwrightReplacement}`
          : line,
      note: replacement || playwrightFile
        ? "Replace the locator/condition placeholder with the state this test expects."
        : "Wait for an observable condition using the project's test framework.",
    };
  }
  if (checkId === "focused_test") {
    return {
      line: `${line.match(/^\s*/)[0]}// Remove focused or skipped test markers before merging.`,
      note: "Run the complete Playwright suite to verify that all intended tests execute.",
    };
  }
  if (checkId === "force_click") {
    return {
      line: line.replace(/\bforce\s*:\s*true/, "force: false"),
      note: "Prefer removing force mode and fixing the underlying actionability issue.",
    };
  }
  if (checkId === "networkidle_wait") {
    return {
      line: `${line.match(/^\s*/)[0]}await expect(/* application state or result */).toBeVisible();`,
      note: "Use a stable observable state or Playwright assertion instead of network idle.",
    };
  }
  if (checkId === "legacy_selector_api") {
    return {
      line: `${line.match(/^\s*/)[0]}// Prefer page.locator() or a user-facing locator.`,
      note: "Locator APIs auto-wait and retry, unlike the legacy element-handle APIs.",
    };
  }
  if (checkId === "manual_visibility_assertion") {
    return {
      line: `${line.match(/^\s*/)[0]}await expect(locator).toBeVisible();`,
      note: "Use the same locator with a Playwright web-first assertion.",
    };
  }
  if (checkId === "hardcoded_endpoint") {
    if (![".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx"].includes(extension))
      return {
        line,
        note: "Load the environment-specific endpoint using the configuration mechanism supported by this language and project.",
      };
    const urlMatch = line.match(/(['"`])https?:\/\/[^/'"`?#]+([^'"`]*)\1/i);
    if (urlMatch) {
      const route = urlMatch[2];
      const replacement = route
        ? `new URL(${JSON.stringify(route)}, process.env.BASE_URL).toString()`
        : "process.env.BASE_URL";
      return {
        line: line.replace(urlMatch[0], replacement),
        note: "Configure BASE_URL for the target environment.",
      };
    }
    return {
      line: line.replace(/(['"`])https?:\/\/[^'"`]+\1/i, "process.env.BASE_URL"),
      note: "Set BASE_URL for the target environment and append the route if required.",
    };
  }
  if (checkId === "hardcoded_test_config") {
    const option = line.match(
      /(\b(timeout|retries?|workers?|attempts?|delay|limit|port)\s*:\s*)(\d[\d_]*)(?![\w])/i,
    );
    if (option) {
      const property = option[2];
      const settingName =
        property.toLowerCase() === "timeout"
          ? /\bwaitFor\s*\(/i.test(line)
            ? "waitForTimeoutMs"
            : "timeoutMs"
          : property;
      const settingPrefix = option[1];
      const value = option[3];
      return {
        line: line.replace(option[0], `${settingPrefix}testConfig.${settingName}`),
        note: `Add ${settingName}: ${value} to the shared testConfig export (for example: export const testConfig = { ${settingName}: ${value} };), import it here, and use testConfig.${settingName} wherever the suite needs this setting. This cross-file change must be applied manually.`,
      };
    }

    const setting = line.match(
      /^(\s*)((?:export\s+)?(?:const|let|var)\s+)?([A-Za-z_$][\w$]*)(\s*(?:=|:)\s*)(\d+)(\s*[;,]?\s*)$/,
    );
    if (setting) {
      const [, indentation, declaration = "", name, assignment, value, ending] =
        setting;
      return {
        line: `${indentation}${declaration}${name}${assignment}testConfig.${name}${ending}`,
        note: `Store ${name}: ${value} once in the shared testConfig object (for example, export const testConfig = { ${name}: ${value} };), import it here, and have every test use testConfig.${name}. This refactor is manual because the config file and import path are project-specific.`,
      };
    }
    return {
      line: `${line.match(/^\s*/)[0]}// Replace this inline number with the shared test setting.`,
      note: "Move the current number into one shared test-configuration entry and reference that entry here. The config location and import are project-specific, so make this refactor manually.",
    };
  }
  if (checkId === "insecure_http") {
    return {
      line: line.replace(/http:\/\//i, "https://"),
      note: "Confirm the target service supports HTTPS before applying this change.",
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
    const playwrightFile = isPlaywrightFile(f);
    for (const l of f.lines) {
      for (const c of checks) {
        if (
          rules.checks[c.id] &&
          (!playwrightOnlyChecks.has(c.id) || playwrightFile) &&
          c.re.test(l.text)
        ) {
          const suggestion = suggestedChange(
            f.name,
            l.text,
            c.id,
            playwrightFile,
          );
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
            scope: f.status === "context" ? "repository context" : undefined,
            status: "pending",
          });
        }
      }
    }
  }
  findings.push(
    ...analyze(files).filter((finding) => rules.checks[finding.rule] === true),
  );
  return findings;
}
module.exports = { review, rules };
