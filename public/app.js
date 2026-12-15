const $ = (id) => document.getElementById(id);
const LOCAL_REVIEW_TIMEOUT_MS = 10_000;
let currentFindings = [];
let currentReview;
let activeDeviceFlow;
const localSourceContents = new Map();
const localFileHandles = new Map();
const automaticallyApplicableRules = new Set([
  "secrets",
  "force_click",
  "hardcoded_endpoint",
  "insecure_http",
  "trailing_whitespace",
  "inconsistent_indentation",
  "missing_await",
]);

function element(tag, text) {
  const e = document.createElement(tag);
  e.textContent = text;
  return e;
}

function canonicalPRUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.port)
      return undefined;
    const match = url.pathname.match(
      /^\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)(?:\/(?:files|commits|checks|conversation))?\/?$/i,
    );
    if (!match) return undefined;
    return `${url.origin}/${match[1]}/${match[2]}/pull/${match[3]}`;
  } catch {
    return undefined;
  }
}

function prSourceLineUrl(prUrl, head, fileName, line) {
  const canonicalUrl = canonicalPRUrl(prUrl);
  if (
    !canonicalUrl ||
    typeof head !== "string" ||
    !/^[a-f0-9]{40,64}$/i.test(head) ||
    typeof fileName !== "string" ||
    !Number.isInteger(line) ||
    line < 1
  )
    return undefined;

  const url = new URL(canonicalUrl);
  const match = url.pathname.match(
    /^\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)$/i,
  );
  const segments = fileName.split("/");
  if (
    !match ||
    segments.some((segment) => !segment || segment === "." || segment === "..")
  )
    return undefined;

  const encodedPath = segments.map(encodeURIComponent).join("/");
  return `${url.origin}/${match[1]}/${match[2]}/blob/${head}/${encodedPath}#L${line}`;
}

function showAuthenticationHelp(prUrl, trustedHost) {
  $("github-device-signin")?.remove();
  const host = new URL(prUrl).hostname;
  $("status").append(document.createTextNode(" "));
  const link = element("a", "Open the original PR on GitHub");
  link.href = prUrl;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  $("status").append(
    link,
    element(
      "span",
      ` The server tries an authenticated GitHub CLI session and local Git. To sign in with GitHub CLI, run "gh auth login --hostname ${host}" in a terminal, then retry. Its token stays on this server. Website sign-in alone does not authenticate this app; the separate device sign-in below requires an administrator-configured app.`,
    ),
  );
  const signIn = element("button", "Sign in with GitHub (no token)");
  signIn.id = "github-device-signin";
  signIn.type = "button";
  signIn.addEventListener("click", async () => {
    if (signIn.dataset.deviceFlowActive === "true") {
      await cancelDeviceFlowFromUI(activeDeviceFlow);
      return;
    }
    await startDeviceFlowFromUI(signIn, prUrl, trustedHost);
  });
  $("status").append(document.createTextNode(" "), signIn);
}

async function deviceAuthRequest(body, signal) {
  const response = await fetch("/api/auth/device", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  const data = await response.json();
  if (!response.ok) throw Error(data.error || "GitHub device sign-in failed");
  return data;
}

function waitForDevicePoll(flow, interval) {
  return new Promise((resolve) => {
    flow.wake = resolve;
    flow.timer = setTimeout(() => {
      flow.wake = undefined;
      resolve();
    }, interval * 1000);
  });
}

function resetDeviceSignInButton(flow) {
  if (flow.button.isConnected) {
    flow.button.textContent = "Sign in with GitHub (no token)";
    flow.button.disabled = false;
    delete flow.button.dataset.deviceFlowActive;
  }
}

async function cancelDeviceFlowFromUI(flow) {
  if (!flow || flow !== activeDeviceFlow) return;
  flow.cancelled = true;
  clearTimeout(flow.timer);
  flow.wake?.();
  flow.controller?.abort();
  activeDeviceFlow = undefined;
  resetDeviceSignInButton(flow);
  $("status").append(document.createTextNode(" Sign-in cancelled."));
  try {
    await deviceAuthRequest({ action: "cancel", sessionId: flow.sessionId });
  } catch (error) {
    $("status").append(
      element("span", ` Unable to cancel the server sign-in session: ${error.message}`),
    );
  }
}

async function startDeviceFlowFromUI(button, prUrl, trustedHost) {
  const loadButtonWasDisabled = $("load").disabled;
  const urlWasDisabled = $("url").disabled;
  $("load").disabled = true;
  $("url").disabled = true;
  button.disabled = true;
  let flow;
  let startedSessionId;
  try {
    const started = await deviceAuthRequest({
      action: "start",
      url: prUrl,
      ...(trustedHost ? { trustedHost } : {}),
    });
    startedSessionId = started.sessionId;
    const verification = new URL(started.verificationUri);
    if (
      verification.protocol !== "https:" ||
      ![new URL(prUrl).hostname, "github.com"].includes(verification.hostname) ||
      typeof started.sessionId !== "string" ||
      typeof started.userCode !== "string" ||
      !Number.isFinite(started.interval) ||
      !Number.isFinite(started.expiresIn)
    )
      throw Error("GitHub returned invalid device sign-in details.");

    flow = {
      button,
      sessionId: started.sessionId,
      interval: Math.max(1, started.interval),
      expiresAt: Date.now() + started.expiresIn * 1000,
      cancelled: false,
    };
    activeDeviceFlow = flow;
    button.textContent = "Cancel sign-in";
    button.disabled = false;
    button.dataset.deviceFlowActive = "true";

    const instruction = element(
      "span",
      ` Open GitHub and enter code ${started.userCode}: `,
    );
    const verificationLink = element("a", started.verificationUri);
    verificationLink.href = verification.href;
    verificationLink.target = "_blank";
    verificationLink.rel = "noopener noreferrer";
    $("status").append(instruction, verificationLink);

    while (!flow.cancelled && Date.now() < flow.expiresAt) {
      await waitForDevicePoll(flow, flow.interval);
      if (flow.cancelled) return;
      const controller = new AbortController();
      flow.controller = controller;
      let result;
      try {
        result = await deviceAuthRequest(
          { action: "poll", sessionId: flow.sessionId },
          controller.signal,
        );
      } finally {
        flow.controller = undefined;
      }
      if (result.status === "pending") {
        flow.interval = Math.max(1, result.interval || flow.interval);
        continue;
      }
      if (result.status === "denied")
        throw Error("GitHub sign-in was denied.");
      if (result.status === "expired")
        throw Error("GitHub sign-in code expired. Start again.");
      if (result.status !== "authorized")
        throw Error("GitHub returned an unexpected sign-in status.");

      activeDeviceFlow = undefined;
      button.remove();
      $("status").textContent = "GitHub sign-in complete. Loading PR...";
      await loadPR({ authSession: flow.sessionId, trustedHost });
      return;
    }
    if (!flow.cancelled) throw Error("GitHub sign-in code expired. Start again.");
  } catch (error) {
    if (!flow?.cancelled) {
      $("status").append(element("span", ` ${error.message}`));
      if (startedSessionId) {
        try {
          await deviceAuthRequest({
            action: "cancel",
            sessionId: startedSessionId,
          });
        } catch (cancelError) {
          $("status").append(
            element(
              "span",
              ` Unable to cancel the server sign-in session: ${cancelError.message}`,
            ),
          );
        }
      }
    }
  } finally {
    if (flow && activeDeviceFlow === flow) {
      activeDeviceFlow = undefined;
      resetDeviceSignInButton(flow);
    } else if (!flow) {
      button.disabled = false;
    }
    $("load").disabled = loadButtonWasDisabled;
    $("url").disabled = urlWasDisabled;
  }
}

function sourceBaseName(fileName) {
  return fileName.split(/[\\/]/).pop();
}

function localApplyBlockReason(finding) {
  if (typeof window.showOpenFilePicker !== "function")
    return "In-place edits require a browser with the File System Access API, such as Chrome or Edge.";

  const reviewedContent = localSourceContents.get(finding.file);
  if (reviewedContent === undefined)
    return "The reviewed source is unavailable. Run the local review again.";

  const lines = reviewedContent.split(/\r?\n/);
  const lineIndex = finding.line - 1;
  const sourceLine = lines[lineIndex];
  const originalStatement = String(finding.original || "")
    .trim()
    .replace(/;$/, "");
  if (
    sourceLine === undefined ||
    sourceLine.trim().replace(/;$/, "") !== originalStatement
  )
    return "This recommendation is not a direct replacement for one complete source line; apply it manually.";

  const suggestion = String(finding.suggestedLine || "").trim();
  if (
    !automaticallyApplicableRules.has(finding.rule) ||
    !suggestion ||
    suggestion === sourceLine.trim() ||
    /^(?:\/\/|#|--|\/\*|<!--)/.test(suggestion) ||
    /\/\*|<\s*(?:locator|expected|application state)|\$\{[^}]+\}/i.test(
      suggestion,
    )
  )
    return "This recommendation is advisory or contains placeholders; refactor it manually.";

  return undefined;
}

async function applyLocalSuggestion(finding) {
  const blockReason = localApplyBlockReason(finding);
  if (blockReason) throw Error(blockReason);

  const reviewedContent = localSourceContents.get(finding.file);
  const lines = reviewedContent.split(/\r?\n/);
  const lineIndex = finding.line - 1;
  const sourceLine = lines[lineIndex];

  let handle = localFileHandles.get(finding.file);
  if (!handle) {
    [handle] = await window.showOpenFilePicker({ multiple: false });
    if (!handle) throw new DOMException("File selection cancelled", "AbortError");
    if (handle.name !== sourceBaseName(finding.file))
      throw Error(`Choose the reviewed file "${sourceBaseName(finding.file)}".`);
  }

  const currentContent = await (await handle.getFile()).text();
  if (currentContent !== reviewedContent)
    throw Error(
      "The selected file differs from the reviewed copy. Review it again before applying changes.",
    );

  const indentation = sourceLine.match(/^\s*/)?.[0] || "";
  const replacement = String(finding.suggestedLine);
  lines[lineIndex] = /^\s/.test(replacement)
    ? replacement
    : `${indentation}${replacement}`;
  const newline = reviewedContent.includes("\r\n") ? "\r\n" : "\n";
  const updatedContent = lines.join(newline);
  const writable = await handle.createWritable();
  try {
    await writable.write(updatedContent);
    await writable.close();
  } catch (error) {
    await writable.abort();
    throw error;
  }

  localFileHandles.set(finding.file, handle);
  localSourceContents.set(finding.file, updatedContent);
  const reviewedFile = currentReview.files.find(
    (file) => file.name === finding.file,
  );
  if (reviewedFile) {
    reviewedFile.patch = updatedContent;
    reviewedFile.lines = updatedContent.split(/\r?\n/).map((text, index) => ({
      line: index + 1,
      text,
    }));
  }
  const preview = [...$("diffs").querySelectorAll("details")].find(
    (details) => details.dataset.fileName === finding.file,
  );
  const previewContent = preview?.querySelector("pre");
  if (previewContent) previewContent.textContent = updatedContent;
}

function render(data) {
  currentReview = {
    ...data,
    sourcePrUrl:
      data.pr.number === "Local"
        ? undefined
        : canonicalPRUrl($("url").value.trim()),
  };
  localSourceContents.clear();
  localFileHandles.clear();
  if (data.pr.number === "Local")
    for (const file of data.files)
      if (typeof file.patch === "string")
        localSourceContents.set(file.name, file.patch);

  $("status").textContent =
    data.pr.number === "Local"
      ? `Local review: ${data.pr.title} | ${data.files.length} file(s) reviewed`
      : `PR #${data.pr.number}: ${data.pr.title} | ${data.total} changed files | ${data.files.length} full files reviewed | ${data.contextCount || 0} context files scanned | ${data.skipped.length} changed files skipped`;
  currentFindings = data.findings || [];
  $("summary").textContent =
    `${data.files.length} file(s) reviewed · ${currentFindings.length} finding(s) · ${currentFindings.filter((f) => f.severity === "high").length} high-risk`;
  $("findings").replaceChildren();
  $("findings").className = currentFindings.length ? "" : "empty-state";
  if (!currentFindings.length) {
    $("findings").append(
      element(
        "p",
        "No configured rule violations found. This is not a security clearance.",
      ),
    );
  }
  for (const f of currentFindings) {
    const card = element("article", "");
    card.className = "finding";
    const heading = element("div", "");
    heading.className = "finding-heading";
    const severity = element("span", f.severity);
    severity.className = `severity ${f.severity}`;
    heading.append(severity, element("h3", f.title));

    const meta = element(
      "p",
      `${f.file}:${f.line} · Rule: ${f.rule || "configured check"}${f.scope ? ` · ${f.scope}` : ""}`,
    );
    meta.className = "finding-meta";
    const sourceLineUrl = prSourceLineUrl(
      currentReview.sourcePrUrl,
      data.pr.head,
      f.file,
      f.line,
    );
    if (sourceLineUrl) {
      const sourceLink = element("a", "Open line in PR");
      sourceLink.href = sourceLineUrl;
      sourceLink.target = "_blank";
      sourceLink.rel = "noopener noreferrer";
      sourceLink.setAttribute(
        "aria-label",
        `Open ${f.file} at line ${f.line} in the PR revision`,
      );
      meta.append(document.createTextNode(" · "), sourceLink);
    }
    const explanation = element(
      "p",
      f.explanation || f.fix || "Review this code and confirm it is expected.",
    );
    explanation.className = "finding-explanation";

    const comparison = element("div", "");
    comparison.className = "finding-comparison";
    const original = element("section", "");
    original.className = "code-panel";
    const originalLine = element("div", "");
    originalLine.className = "code-line";
    originalLine.append(
      element("span", String(f.line)),
      element("code", f.original || "(No source line available)"),
    );
    original.append(element("h4", "Original"), originalLine);
    const recommendation = element("section", "");
    recommendation.className = "recommendation-panel";
    const suggestedLine = element("div", "");
    suggestedLine.className = "code-line suggested-line";
    suggestedLine.append(
      element("span", String(f.line)),
      element(
        "code",
        f.suggestedLine ||
          f.suggested ||
          f.fix ||
          "// Review this line and apply the recommended change.",
      ),
    );
    recommendation.append(
      element("h4", "Suggested replacement line"),
      suggestedLine,
      element(
        "p",
        f.note ||
          f.suggested ||
          f.fix ||
          "Review this line and apply the project's secure coding practice.",
      ),
    );
    comparison.append(original, recommendation);

    const controls = element("div", "");
    controls.className = "finding-actions";
    const blockReason =
      data.pr.number === "Local" ? localApplyBlockReason(f) : undefined;
    const acceptAction =
      data.pr.number === "Local"
        ? blockReason
          ? "Manual change required"
          : "Apply to local file"
        : "Accept suggestion";
    for (const action of [acceptAction, "Reject", "Skip"]) {
      const b = element("button", action);
      if (action === "Manual change required") {
        b.disabled = true;
        b.title = blockReason;
      }
      b.addEventListener("click", async () => {
        if (action === "Apply to local file") {
          b.disabled = true;
          state.textContent = "Choose the reviewed source file to apply this suggestion.";
          try {
            await applyLocalSuggestion(f);
            state.textContent = "Suggestion applied to the selected local file.";
          } catch (error) {
            state.textContent =
              error.name === "AbortError"
                ? "No changes made; file selection was cancelled."
                : `Not applied: ${error.message}`;
          } finally {
            b.disabled = false;
          }
          return;
        }
        state.textContent =
          action === "Accept suggestion"
            ? "Marked accepted for follow-up; the GitHub PR was not modified."
            : `Decision: ${action.toLowerCase()}. Source unchanged.`;
      });
      controls.append(b);
    }
    const state = element(
      "p",
      blockReason ? `Manual change required: ${blockReason}` : "Pending decision",
    );
    state.className = "finding-decision";
    card.append(heading, meta, explanation, comparison, controls, state);
    $("findings").append(card);
  }

  $("ai").textContent = data.aiReview || "Vertex AI not selected.";
  $("diffs").replaceChildren();
  $("diffs").className = data.files.length ? "" : "empty-state compact";
  if (!data.files.length) {
    $("diffs").append(element("p", "No reviewable file differences."));
  }
  for (const f of data.files) {
    const details = element("details", ""),
      summary = element("summary", `${f.name} (${f.status})`),
      pre = element("pre", f.patch);
    details.dataset.fileName = f.name;
    details.append(summary, pre);
    $("diffs").append(details);
  }
  const skippedFiles = [
    ...data.skipped,
    ...(data.contextSkipped || []),
  ];
  if (skippedFiles.length) {
    const details = element("details", "");
    details.append(
      element("summary", `${skippedFiles.length} skipped files/context entries`),
      element(
        "pre",
        skippedFiles.map((x) => `${x.name}: ${x.reason}`).join("\n"),
      ),
    );
    $("diffs").append(details);
  }
  $("answer").textContent = currentFindings.length
    ? "Choose a finding or ask about a rule to see its explanation."
    : "There are no findings to discuss yet.";
}

async function loadPR({ authSession, trustedHost: previouslyTrustedHost } = {}) {
  const loadButtonWasDisabled = $("load").disabled;
  $("load").disabled = true;
  try {
    const url = $("url").value.trim();
    const prUrl = canonicalPRUrl(url);
    let trustedHost = previouslyTrustedHost;
    const requestPR = (approvedHost) =>
      fetch("/api/pr", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          url,
          vertex: $("vertex").checked,
          ...(authSession ? { authSession } : {}),
          ...(approvedHost ? { trustedHost: approvedHost } : {}),
        }),
      });
    let response = await requestPR();
    let data = await response.json();
    const host = prUrl ? new URL(prUrl).hostname : undefined;
    if (
      !response.ok &&
      data.hostApprovalRequired &&
      data.enterpriseHost === host
    ) {
      const trustHost = window.confirm(
        `Trust GitHub Enterprise host "${host}" for this review? GITHUB_TOKEN from the server environment may be sent to this host.`,
      );
      if (!trustHost) {
        $("status").textContent = `Review cancelled; host "${host}" was not contacted with GitHub credentials.`;
        return false;
      }
      trustedHost = host;
      response = await requestPR(host);
      data = await response.json();
    }
    if (!response.ok) {
      $("status").textContent = `Unable to load PR: ${data.error || "Unable to load PR"}`;
      if (data.authenticationRequired && prUrl)
        showAuthenticationHelp(prUrl, trustedHost);
      return false;
    }
    render(data);
    return true;
  } catch (e) {
    $("status").textContent = `Unable to load PR: ${e.message}`;
    return false;
  } finally {
    $("load").disabled = loadButtonWasDisabled;
  }
}

$("load").addEventListener("click", async () => {
  $("status").textContent = "Loading PR from GitHub...";
  await loadPR();
});

$("ask").addEventListener("click", () => {
  const question = $("question").value.trim().toLowerCase();
  if (!currentFindings.length) {
    $("answer").textContent = "Run a review first to discuss its findings.";
    return;
  }
  const topics = {
    secrets: ["secret", "credential", "password", "token", "api key"],
    fixed_wait: ["wait", "delay", "flaky", "timing"],
    logging: ["log", "console", "sensitive output"],
  };
  const finding =
    currentFindings.find((item) =>
      [item.rule, item.title, item.file]
        .filter(Boolean)
        .some((value) =>
          question.includes(value.toLowerCase().replaceAll("_", " ")),
        ),
    ) ||
    currentFindings.find((item) =>
      (topics[item.rule] || []).some((topic) => question.includes(topic)),
    ) ||
    currentFindings[0];
  $("answer").textContent =
    `${finding.title}: ${finding.explanation || finding.fix} Recommended change: ${finding.suggested || finding.fix} You decide whether to implement it.`;
});

$("file").addEventListener("change", () => {
  $("folder").value = "";
  const count = $("file").files.length;
  $("file-name").textContent = count
    ? `${count} source file(s) selected`
    : "Choose source files";
  $("folder-name").textContent = "Choose project folder";
});

$("folder").addEventListener("change", () => {
  $("file").value = "";
  const count = $("folder").files.length;
  $("folder-name").textContent = count
    ? `${count} project file(s) selected`
    : "Choose project folder";
  $("file-name").textContent = "Choose source files";
});

$("review-file").addEventListener("click", async () => {
  const folderMode = $("folder").files.length > 0;
  const selectedFiles = folderMode
    ? [...$("folder").files]
    : [...$("file").files];
  if (!selectedFiles.length) {
    $("status").textContent = "Choose source files or a project folder first.";
    return;
  }
  const isSupported = (file) =>
    /\.(?:[cm]?[jt]sx?|java|py|go|rs|c|h|cc|cpp|hpp|cs|php|rb|kt|kts|swift|sh|bash|zsh|sql|json|ya?ml|toml|ini|properties|xml|html|css|scss|vue|svelte)$/i.test(
      file.webkitRelativePath || file.name,
    );
  const isGenerated = (file) =>
    /(?:^|\/)(?:node_modules|\.git|dist|build|coverage|test-results|playwright-report)(?:\/|$)/i.test(
      file.webkitRelativePath || file.name,
    );
  const eligibleFiles = selectedFiles.filter(
    (file) => isSupported(file) && !isGenerated(file),
  );
  const sourceFiles = [];
  let totalSize = 0;
  for (const file of eligibleFiles) {
    if (
      sourceFiles.length >= 100 ||
      file.size > 200000 ||
      totalSize + file.size > 2000000
    )
      continue;
    totalSize += file.size;
    sourceFiles.push(file);
  }
  const skippedCount = selectedFiles.length - sourceFiles.length;
  if (!folderMode && skippedCount) {
    const skippedFile = selectedFiles.find(
      (file) =>
        !isSupported(file) ||
        isGenerated(file) ||
        file.size > 200000 ||
        sourceFiles.length >= 100,
    );
    $("status").textContent =
      `Could not review ${skippedFile?.name || "the selected files"}. Choose supported source files under 200 KB each, or select a project folder.`;
    return;
  }
  if (!sourceFiles.length) {
    $("status").textContent = "No supported source files were found.";
    return;
  }

  $("status").textContent = `Reading and reviewing ${sourceFiles.length} local file(s)...`;
  $("review-file").disabled = true;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), LOCAL_REVIEW_TIMEOUT_MS);
  try {
    const files = await Promise.all(
      sourceFiles.map(async (file) => ({
        name: file.webkitRelativePath || file.name,
        content: await file.text(),
      })),
    );
    const r = await fetch("/api/file", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: controller.signal,
      body: JSON.stringify({
        files,
        vertex: $("vertex").checked,
      }),
    });
    const data = await r.json();
    if (!r.ok) throw Error(data.error || "Unable to review file");
    render(data);
    if (skippedCount)
      $("status").textContent += ` | ${skippedCount} unsupported/generated/over-limit files skipped`;
  } catch (e) {
    $("status").textContent =
      e.name === "AbortError"
        ? "Local review timed out after 10 seconds. Please retry."
        : `Unable to review file: ${e.message}`;
  } finally {
    clearTimeout(timeout);
    $("review-file").disabled = false;
  }
});
