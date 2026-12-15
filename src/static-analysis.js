const ts = require("typescript");
const path = require("path");

const sourceExtensions = /\.(?:[cm]?js|jsx|tsx?)$/i;
const testFile = /(?:\.spec|\.test)\.[cm]?[jt]sx?$/i;
const utilityPath = /(?:^|[\\/])(?:utils?|helpers?|commons?)(?:\.[^\\/]+|[\\/]|$)/i;
const asyncPlaywrightMethods = new Set([
  "goto",
  "click",
  "dblclick",
  "fill",
  "check",
  "uncheck",
  "selectOption",
  "press",
  "type",
  "hover",
  "focus",
  "blur",
  "waitFor",
  "waitForTimeout",
  "waitForLoadState",
  "waitForURL",
  "waitForResponse",
  "waitForRequest",
  "waitForSelector",
  "reload",
  "goBack",
  "goForward",
]);
const assertionMethods = new Set([
  "toBeVisible",
  "toBeHidden",
  "toBeEnabled",
  "toBeDisabled",
  "toHaveText",
  "toContainText",
  "toHaveCount",
  "toHaveURL",
  "toHaveValue",
  "toBeChecked",
  "toHaveAttribute",
]);

function getSource(file) {
  return file.lines.map((line) => line.text).join("\n");
}

function parseFile(file, source) {
  const extension = path.extname(file.name).toLowerCase();
  const scriptKind = extension === ".tsx"
    ? ts.ScriptKind.TSX
    : extension === ".jsx"
      ? ts.ScriptKind.JSX
      : extension === ".js" || extension === ".mjs" || extension === ".cjs"
        ? ts.ScriptKind.JS
        : ts.ScriptKind.TS;
  return ts.createSourceFile(file.name, source, ts.ScriptTarget.Latest, true, scriptKind);
}

function lineAt(sourceFile, node) {
  return sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
}

function makeFinding(file, sourceFile, node, rule, severity, title, explanation, suggested, note) {
  const line = lineAt(sourceFile, node);
  return {
    id: `${file.name}:${line}:${rule}`,
    file: file.name,
    line,
    rule,
    severity,
    title,
    explanation,
    original: node.getText(sourceFile).split("\n")[0],
    suggestedLine: suggested,
    suggested,
    note,
    scope: file.status === "context" ? "repository context" : undefined,
    status: "pending",
  };
}

function identifierText(node) {
  return ts.isIdentifier(node) ? node.text : undefined;
}

function collectIdentifiers(sourceFile) {
  const counts = new Map();
  const visit = (node) => {
    if (ts.isIdentifier(node))
      counts.set(node.text, (counts.get(node.text) || 0) + 1);
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return counts;
}

function importedBindings(sourceFile) {
  const imports = [];
  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement) || !statement.importClause) continue;
    const moduleName = statement.moduleSpecifier.text;
    const clause = statement.importClause;
    if (clause.name)
      imports.push({ name: clause.name.text, declaration: statement, moduleName });
    if (clause.namedBindings && ts.isNamespaceImport(clause.namedBindings))
      imports.push({
        name: clause.namedBindings.name.text,
        declaration: statement,
        moduleName,
      });
    if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
      for (const specifier of clause.namedBindings.elements)
        imports.push({
          name: specifier.name.text,
          declaration: statement,
          moduleName,
        });
    }
  }
  return imports;
}

function isFunctionLike(node) {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isArrowFunction(node) ||
    ts.isFunctionExpression(node)
  );
}

function functionName(node) {
  if (node.name && ts.isIdentifier(node.name)) return node.name.text;
  const parent = node.parent;
  if (
    (ts.isVariableDeclaration(parent) || ts.isPropertyDeclaration(parent)) &&
    ts.isIdentifier(parent.name)
  )
    return parent.name.text;
  return "callback";
}

function toCamelCase(name) {
  return name
    .replace(/^([A-Z])/, (_, letter) => letter.toLowerCase())
    .replace(/_([a-z])/g, (_, letter) => letter.toUpperCase());
}

function cyclomaticComplexity(fn) {
  let complexity = 1;
  const visit = (node) => {
    if (node !== fn && isFunctionLike(node)) return;
    if (
      ts.isIfStatement(node) ||
      ts.isConditionalExpression(node) ||
      ts.isCaseClause(node) ||
      ts.isCatchClause(node) ||
      ts.isForStatement(node) ||
      ts.isForInStatement(node) ||
      ts.isForOfStatement(node) ||
      ts.isWhileStatement(node) ||
      ts.isDoStatement(node)
    )
      complexity++;
    if (
      ts.isBinaryExpression(node) &&
      [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(
        node.operatorToken.kind,
      )
    )
      complexity++;
    ts.forEachChild(node, visit);
  };
  visit(fn);
  return complexity;
}

function hasAwaitOrReturn(call) {
  let node = call.parent;
  while (node && !isFunctionLike(node)) {
    if (ts.isAwaitExpression(node) || ts.isReturnStatement(node)) return true;
    node = node.parent;
  }
  return false;
}

function propertyName(expression) {
  return ts.isPropertyAccessExpression(expression)
    ? expression.name.text
    : undefined;
}

function rootIdentifier(expression) {
  let node = expression;
  while (ts.isPropertyAccessExpression(node) || ts.isCallExpression(node))
    node = node.expression;
  return identifierText(node);
}

function callName(call) {
  return propertyName(call.expression) || identifierText(call.expression);
}

function testCall(call) {
  if (!ts.isCallExpression(call)) return false;
  const name = callName(call);
  if (name === "it") return true;
  return (
    rootIdentifier(call.expression) === "test" &&
    ["test", "only", "skip", "fixme"].includes(name)
  );
}

function hasAssertion(node) {
  let found = false;
  const visit = (child) => {
    if (ts.isCallExpression(child)) {
      const name = callName(child);
      if (
        name === "expect" ||
        name === "assert" ||
        name?.startsWith("assert") ||
        assertionMethods.has(name)
      )
        found = true;
    }
    if (!found) ts.forEachChild(child, visit);
  };
  visit(node);
  return found;
}

function normalizeBody(body, sourceFile) {
  const scanner = ts.createScanner(
    ts.ScriptTarget.Latest,
    true,
    sourceFile.languageVariant,
    body.getText(sourceFile),
  );
  const tokens = [];
  let token;
  while ((token = scanner.scan()) !== ts.SyntaxKind.EndOfFileToken) {
    tokens.push(
      token === ts.SyntaxKind.StringLiteral ||
        token === ts.SyntaxKind.NumericLiteral
        ? "<literal>"
        : scanner.getTokenText(),
    );
  }
  return tokens.join(" ");
}

function changedAddedLines(patch) {
  const changed = new Set();
  if (typeof patch !== "string") return changed;
  let line = 0;
  for (const entry of patch.split("\n")) {
    const hunk = entry.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) {
      line = Number(hunk[1]);
    } else if (entry.startsWith("+") && !entry.startsWith("+++")) {
      changed.add(line++);
    } else if (entry.startsWith(" ")) {
      line++;
    }
  }
  return changed;
}

function isPlaywrightSource(source) {
  return /(?:@playwright\/test|from\s*["']playwright["']|require\(\s*["']playwright["']\s*\)|\bpage\.(?:goto|locator|getByRole|getByLabel|waitForTimeout)\s*\()/i.test(
    source,
  );
}

function isTestSource(file, source) {
  return (
    testFile.test(file.name) ||
    isPlaywrightSource(source) ||
    /(?:\btest|\bit)\s*\(/.test(source)
  );
}

function analyze(files) {
  const findings = [];
  const parsed = files
    .filter(
      (file) =>
        sourceExtensions.test(file.name) &&
        (file.status === "local" || file.fullContent === true),
    )
    .map((file) => {
      const source = getSource(file);
      return { file, source, sourceFile: parseFile(file, source) };
    });

  const exportedUtilities = [];
  const utilityMethods = [];
  const testBodies = new Map();

  for (const entry of parsed) {
    const { file, source, sourceFile } = entry;
    const playwrightSource = isPlaywrightSource(source);
    const isTest = isTestSource(file, source);
    const identifiers = collectIdentifiers(sourceFile);
    const imports = importedBindings(sourceFile);

    if (
      playwrightSource &&
      /(?:^|[\\/])tests?(?:[\\/]|$)/i.test(file.name) &&
      !/(?:\.spec|\.test)\.[cm]?[jt]sx?$/i.test(file.name) &&
      !/(?:^|[\\/])(?:setup|fixtures?|helpers?|utils?|support|pages?)(?:\.[^\\/]+)?$/i.test(file.name)
    )
      findings.push({
        id: `${file.name}:1:file_naming_convention`,
        file: file.name,
        line: 1,
        rule: "file_naming_convention",
        severity: "low",
        title: "Test file should use a spec/test suffix",
        explanation:
          "Test files should use a consistent .spec or .test filename suffix so the runner and reviewers can identify them.",
        original: file.name,
        suggestedLine: file.name.replace(/\.(tsx?|jsx?)$/i, ".spec.$1"),
        suggested: "Use the project's configured test filename convention.",
        note: "The Playwright configuration may define a different testMatch pattern; verify it before renaming.",
        status: "pending",
      });

    for (const imported of imports) {
      if (
        (identifiers.get(imported.name) || 0) <= 1 &&
        !utilityPath.test(imported.moduleName)
      ) {
        findings.push(
          makeFinding(
            file,
            sourceFile,
            imported.declaration,
            "unused_import",
            "low",
            "Unused import",
            `"${imported.name}" is imported but not referenced in this file.`,
            `// Remove the unused import "${imported.name}".`,
            "Remove stale imports or use the imported symbol.",
          ),
        );
      }
      if (
        utilityPath.test(imported.moduleName) &&
        (identifiers.get(imported.name) || 0) <= 1
      ) {
        findings.push(
          makeFinding(
            file,
            sourceFile,
            imported.declaration,
            "unused_utility_import",
            "low",
            "Imported utility is not used",
            `The utility import "${imported.name}" is not referenced in this file.`,
            `// Remove "${imported.name}" if it is no longer needed, or use the shared helper.`,
            "An unused helper import may indicate stale code or that a shared utility was intended to be used.",
          ),
        );
      }
    }

    const visit = (node) => {
      if (isFunctionLike(node) && node.body) {
        const start = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line;
        const end = sourceFile.getLineAndCharacterOfPosition(node.end).line;
        const length = end - start + 1;
        const name = functionName(node);
        const complexity = cyclomaticComplexity(node);
        if (length > 50)
          findings.push(
            makeFinding(
              file,
              sourceFile,
              node,
              "long_method",
              "medium",
              "Method is longer than 50 lines",
              `"${name}" spans ${length} lines, making it harder to understand and maintain.`,
              "// Split this method into smaller, purpose-specific methods.",
              "Extract cohesive steps while keeping related operations clear.",
            ),
          );
        if (complexity > 10)
          findings.push(
            makeFinding(
              file,
              sourceFile,
              node,
              "complex_method",
              "medium",
              "Method has high branching complexity",
              `"${name}" has an estimated cyclomatic complexity of ${complexity}.`,
              "// Simplify branching or extract independent conditions into named helpers.",
              "The estimate counts branches and boolean operators; review the method before refactoring.",
            ),
          );
        if (
          (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) &&
          node.name &&
          ts.isIdentifier(node.name) &&
          (/_/.test(node.name.text) || /^[A-Z]/.test(node.name.text))
        )
          findings.push(
            makeFinding(
              file,
              sourceFile,
              node.name,
              "naming_convention",
              "low",
              "Method name does not use camelCase",
              `"${node.name.text}" does not follow camelCase naming.`,
              `// Consider renaming to "${toCamelCase(node.name.text)}".`,
              "Check neighboring methods before renaming because this is a style heuristic.",
            ),
          );

        if (
          utilityPath.test(file.name) &&
          ts.isFunctionDeclaration(node) &&
          node.name &&
          !node.modifiers?.some(
            (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword,
          ) &&
          (identifiers.get(node.name.text) || 0) === 1
        )
          findings.push(
            makeFinding(
              file,
              sourceFile,
              node.name,
              "unused_private_helper",
              "low",
              "Private utility function is not used",
              `"${node.name.text}" is declared in a utility file but has no references in that file.`,
              `// Remove "${node.name.text}" if it is obsolete.`,
              "This checks private functions in the supplied utility file; exported functions are checked across supplied files.",
            ),
          );

        if (
          utilityPath.test(file.name) &&
          ts.isMethodDeclaration(node) &&
          node.name &&
          ts.isIdentifier(node.name) &&
          node.modifiers?.some(
            (modifier) => modifier.kind === ts.SyntaxKind.PrivateKeyword,
          ) &&
          (identifiers.get(node.name.text) || 0) === 1
        )
          findings.push(
            makeFinding(
              file,
              sourceFile,
              node.name,
              "unused_private_helper",
              "low",
              "Private utility method is not used",
              `"${node.name.text}" is a private utility method with no references in its class.`,
              `// Remove "${node.name.text}" if it is obsolete.`,
              "This check only considers the supplied utility file.",
            ),
          );

        if (isTest && ts.isBlock(node.body)) {
          const parent = node.parent;
          if (ts.isCallExpression(parent) && testCall(parent)) {
            if (!hasAssertion(node))
              findings.push(
                makeFinding(
                  file,
                  sourceFile,
                  node,
                  "missing_assertion",
                  "medium",
                  "Test may lack an assertion",
                  "This test callback contains no recognizable assertion, so it may pass without checking the expected behavior.",
                      "// Add an assertion for the expected result using the test framework's assertion API.",
                  "Assertions inside called helpers may not be visible to this check; verify those cases manually.",
                ),
              );
            const bodyText = normalizeBody(node.body, sourceFile);
            if (end - start >= 5) {
              const matches = testBodies.get(bodyText) || [];
              matches.push({ file, node, sourceFile });
              testBodies.set(bodyText, matches);
            }
          }
        }
      }

      if (ts.isClassDeclaration(node) && node.name && /^[a-z]/.test(node.name.text))
        findings.push(
          makeFinding(
            file,
            sourceFile,
            node.name,
            "naming_convention",
            "low",
            "Class name should use PascalCase",
            `"${node.name.text}" starts with a lowercase letter.`,
            `// Consider renaming the class to "${node.name.text[0].toUpperCase()}${node.name.text.slice(1)}".`,
            "Check neighboring classes before renaming.",
          ),
        );

      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
        const name = node.name.text;
        const declarationList = node.parent;
        const statement =
          ts.isVariableDeclarationList(declarationList)
            ? declarationList.parent
            : undefined;
        const isExported =
          statement &&
          ts.isVariableStatement(statement) &&
          statement.modifiers?.some(
            (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword,
          );
        if (
          utilityPath.test(file.name) &&
          node.initializer &&
          (ts.isArrowFunction(node.initializer) ||
            ts.isFunctionExpression(node.initializer)) &&
          !isExported &&
          (identifiers.get(name) || 0) === 1
        )
          findings.push(
            makeFinding(
              file,
              sourceFile,
              node.name,
              "unused_private_helper",
              "low",
              "Private utility function is not used",
              `"${name}" is declared as a utility function but has no references in that file.`,
              `// Remove "${name}" if it is obsolete.`,
              "This checks private functions in the supplied utility file.",
            ),
          );
        if (
          (/_/.test(name) || /^[A-Z]/.test(name)) &&
          !/^[A-Z][A-Z0-9_]*$/.test(name)
        )
          findings.push(
            makeFinding(
              file,
              sourceFile,
              node.name,
              "naming_convention",
              "low",
              "Variable name does not use camelCase",
              `"${name}" does not follow camelCase naming.`,
              `// Consider renaming to "${toCamelCase(name)}".`,
              "Check the project's local naming style before renaming.",
            ),
          );
      }

      if (ts.isCallExpression(node)) {
        const name = callName(node);
        if (
          playwrightSource &&
          (asyncPlaywrightMethods.has(name) ||
            assertionMethods.has(name)) &&
          !hasAwaitOrReturn(node)
        )
          findings.push(
            makeFinding(
              file,
              sourceFile,
              node,
              "missing_await",
              "medium",
              "Playwright asynchronous call is not awaited",
              `The "${name}" call returns a promise; continuing before it settles can cause race conditions.`,
              `await ${node.getText(sourceFile)};`,
              "Check that the call is not intentionally returned or composed with another promise.",
            ),
          );

        if (
          playwrightSource &&
          name === "locator" &&
          node.arguments.length > 0 &&
          ts.isStringLiteralLike(node.arguments[0]) &&
          /^(?:xpath=|\/|\/\/)/i.test(node.arguments[0].text)
        )
          findings.push(
            makeFinding(
              file,
              sourceFile,
              node,
              "unstable_locator",
              "medium",
              "XPath locator may be brittle",
              "XPath selectors depend on document structure and can break when markup changes.",
              "// Prefer getByRole(), getByLabel(), or a stable test id.",
              "Use a user-facing locator when it identifies the same element reliably.",
            ),
          );

      }

      ts.forEachChild(node, visit);
    };
    visit(sourceFile);

    const lines = source.split("\n");
    let indentationStyle;
    lines.forEach((text, index) => {
      if (/[ \t]+$/.test(text))
        findings.push({
          id: `${file.name}:${index + 1}:trailing_whitespace`,
          file: file.name,
          line: index + 1,
          rule: "trailing_whitespace",
          severity: "low",
          title: "Trailing whitespace",
          explanation: "This line contains spaces or tabs at its end.",
          original: text,
          suggestedLine: text.trimEnd(),
          suggested: "Remove the trailing whitespace.",
          note: "Apply the project's formatter to keep formatting consistent.",
          status: "pending",
        });
      const indentation = text.match(/^[ \t]+/)?.[0];
      if (!indentation) return;
      const style =
        indentation.includes("\t") && indentation.includes(" ")
          ? "mixed"
          : indentation.includes("\t")
            ? "tabs"
            : "spaces";
      if (style === "mixed" || (indentationStyle && indentationStyle !== style))
        findings.push({
          id: `${file.name}:${index + 1}:inconsistent_indentation`,
          file: file.name,
          line: index + 1,
          rule: "inconsistent_indentation",
          severity: "low",
          title: "Inconsistent indentation",
          explanation: `This line uses ${style} indentation while the file uses ${indentationStyle || "a single indentation style"}.`,
          original: text,
          suggestedLine: text.replace(/^\s+/, "  "),
          suggested: "Use the same indentation style throughout the file.",
          note: "The recommendation uses two spaces; follow the repository formatter if it specifies a different style.",
          status: "pending",
        });
      if (!indentationStyle && style !== "mixed") indentationStyle = style;
    });

    const exportedFunctions = [];
    const collectExports = (node) => {
      if (
        ts.isFunctionDeclaration(node) &&
        node.name &&
        node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)
      )
        exportedFunctions.push({ name: node.name.text, node });
      if (
        ts.isClassDeclaration(node) &&
        node.modifiers?.some(
        (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword,
        )
      )
        for (const member of node.members)
        if (
          ts.isMethodDeclaration(member) &&
          ts.isIdentifier(member.name) &&
          !member.modifiers?.some(
            (modifier) => modifier.kind === ts.SyntaxKind.PrivateKeyword,
          )
        )
          exportedFunctions.push({ name: member.name.text, node: member });
      if (
        ts.isVariableStatement(node) &&
        node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)
      ) {
        for (const declaration of node.declarationList.declarations)
          if (
            ts.isIdentifier(declaration.name) &&
            declaration.initializer &&
            (ts.isArrowFunction(declaration.initializer) ||
              ts.isFunctionExpression(declaration.initializer))
          )
            exportedFunctions.push({ name: declaration.name.text, node: declaration });
      }
      ts.forEachChild(node, collectExports);
    };
    collectExports(sourceFile);
    if (utilityPath.test(file.name)) {
      for (const exported of exportedFunctions)
        exportedUtilities.push({ ...exported, ...entry });
      const collectUtilityMethods = (node) => {
        if (
          ts.isClassDeclaration(node) &&
          node.name &&
          node.modifiers?.some(
            (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword,
          )
        ) {
          for (const member of node.members)
            if (
              ts.isMethodDeclaration(member) &&
              ts.isIdentifier(member.name) &&
              !member.modifiers?.some(
                (modifier) => modifier.kind === ts.SyntaxKind.PrivateKeyword,
              )
            )
              utilityMethods.push({ name: member.name.text, file });
        }
        ts.forEachChild(node, collectUtilityMethods);
      };
      collectUtilityMethods(sourceFile);
    }

    if (file.status === "modified" && utilityPath.test(file.name)) {
      const changedLines = changedAddedLines(file.patch);
      for (const exported of exportedFunctions) {
        const start = sourceFile.getLineAndCharacterOfPosition(exported.node.getStart(sourceFile)).line + 1;
        const end = sourceFile.getLineAndCharacterOfPosition(exported.node.end).line + 1;
        if (![...changedLines].some((line) => line >= start && line <= end)) continue;
        const callSites = parsed
          .filter((candidate) => candidate.file.name !== file.name)
          .filter((candidate) => new RegExp(`\\b${exported.name}\\b`).test(candidate.source));
        if (callSites.length)
          findings.push(
            makeFinding(
              file,
              sourceFile,
              exported.node,
              "shared_method_impact",
              "medium",
              "Changed shared utility has call sites",
              `"${exported.name}" changed and is referenced by ${callSites.length} other reviewed file(s).`,
              "// Verify these consumers still behave correctly and keep/add focused tests.",
              "Only files included in this review are counted as call sites.",
            ),
          );
      }
    }
  }

  const helperMethodNames = [
    ...exportedUtilities.map(({ name, file }) => ({ name, file })),
    ...utilityMethods,
  ];
  const emittedReuse = new Set();
  for (const entry of parsed) {
    if (!isTestSource(entry.file, entry.source)) continue;
    const visit = (node) => {
      if (ts.isCallExpression(node)) {
        const method = callName(node);
        const helperPattern =
          method === "goto"
            ? /^(?:navigateTo|openPage|goTo)\w*$/i
            : method === "click"
              ? /^click(?:Element|Button|Link|By|On)\w*$/i
              : method === "fill"
                ? /^(?:fill|enter|type)(?:Input|Text|Field)\w*$/i
                : method === "selectOption"
                  ? /^(?:select|choose)(?:Option|Dropdown|Item)\w*$/i
                  : undefined;
        const helper = helperMethodNames.find(
          (candidate) =>
            helperPattern?.test(candidate.name) &&
            candidate.file.name !== entry.file.name,
        );
        if (helper) {
          const line = lineAt(entry.sourceFile, node);
          const key = `${entry.file.name}:${line}:${helper.name}`;
          if (!emittedReuse.has(key)) {
            emittedReuse.add(key);
            findings.push(
              makeFinding(
                entry.file,
                entry.sourceFile,
                node,
                "existing_commons_reuse",
                "low",
                "Existing shared helper may cover this action",
                `This test calls "${method}" directly, and the supplied project files contain helper "${helper.name}".`,
                `// Consider ${helper.name}(...) if it matches this action's behavior.`,
                "This is a name-based suggestion; verify the helper's behavior and required setup.",
              ),
            );
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(entry.sourceFile);
  }

  for (const [body, duplicates] of testBodies) {
    if (duplicates.length < 2) continue;
    const uniqueFiles = new Set(duplicates.map((item) => item.file.name));
    if (uniqueFiles.size < 2) continue;
    for (const duplicate of duplicates.slice(0, 2))
      findings.push(
        makeFinding(
          duplicate.file,
          duplicate.sourceFile,
          duplicate.node,
          "duplicate_test_logic",
          "medium",
          "Duplicate test logic",
          `This test body is duplicated across ${uniqueFiles.size} test files.`,
          "// Extract the shared setup or behavior into an existing common helper.",
          "Exact token matches are reported; verify the tests have the same intent before consolidating.",
        ),
      );
  }

  if (parsed.length > 1) {
    for (const exported of exportedUtilities) {
      const escapedName = exported.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const references = parsed
        .filter((entry) => entry.file.name !== exported.file.name)
        .some(({ source }) => new RegExp(`\\b${escapedName}\\b`).test(source));
      if (!references)
        findings.push(
          makeFinding(
            exported.file,
            exported.sourceFile,
            exported.node,
            "unused_exported_utility",
            "low",
            "Utility export is not referenced in supplied files",
            `"${exported.name}" has no references in the supplied review files.`,
            `// Remove "${exported.name}" if it is no longer needed.`,
            "Only supplied files are considered; a consumer outside this selection may still use the export.",
          ),
        );
    }
  }

  return findings;
}

module.exports = { analyze };
