const $ = (id) => document.getElementById(id);
const LOCAL_REVIEW_TIMEOUT_MS = 10_000;
let currentFindings = [];

function element(tag, text) {
  const e = document.createElement(tag);
  e.textContent = text;
  return e;
}

function render(data) {
  $("status").textContent =
    `PR #${data.pr.number}: ${data.pr.title} | ${data.total} changed files | ${data.files.length} reviewed | ${data.skipped.length} skipped`;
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
      `${f.file}:${f.line} · Rule: ${f.rule || "configured check"}`,
    );
    meta.className = "finding-meta";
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
    for (const action of ["Accept suggestion", "Reject", "Skip"]) {
      const b = element("button", action);
      b.addEventListener("click", () => {
        state.textContent = `Decision: ${action.replace(" suggestion", "").toLowerCase()} (no source files modified)`;
      });
      controls.append(b);
    }
    const state = element("p", "Pending decision");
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
    details.append(summary, pre);
    $("diffs").append(details);
  }
  if (data.skipped.length) {
    const details = element("details", "");
    details.append(
      element("summary", `${data.skipped.length} skipped files`),
      element(
        "pre",
        data.skipped.map((x) => `${x.name}: ${x.reason}`).join("\n"),
      ),
    );
    $("diffs").append(details);
  }
  $("answer").textContent = currentFindings.length
    ? "Choose a finding or ask about a rule to see its explanation."
    : "There are no findings to discuss yet.";
}

$("load").addEventListener("click", async () => {
  $("status").textContent = "Loading PR from GitHub...";
  $("load").disabled = true;
  try {
    const r = await fetch("/api/pr", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        url: $("url").value.trim(),
        vertex: $("vertex").checked,
      }),
    });
    const data = await r.json();
    if (!r.ok) throw Error(data.error || "Unable to load PR");
    render(data);
  } catch (e) {
    $("status").textContent = `Unable to load PR: ${e.message}`;
  } finally {
    $("load").disabled = false;
  }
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
  const file = $("file").files[0];
  $("file-name").textContent = file ? file.name : "Choose a source file";
});

$("review-file").addEventListener("click", async () => {
  const file = $("file").files[0];
  if (!file) {
    $("status").textContent = "Choose a local source file first.";
    return;
  }
  if (!/\.(js|ts|java|py|json)$/i.test(file.name)) {
    $("status").textContent =
      "Unsupported file type. Choose JS, TS, Java, Python, or JSON.";
    return;
  }

  $("status").textContent = "Reading and reviewing local file...";
  $("review-file").disabled = true;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), LOCAL_REVIEW_TIMEOUT_MS);
  try {
    const content = await file.text();
    const r = await fetch("/api/file", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: controller.signal,
      body: JSON.stringify({
        name: file.name,
        content,
        vertex: $("vertex").checked,
      }),
    });
    const data = await r.json();
    if (!r.ok) throw Error(data.error || "Unable to review file");
    render(data);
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
