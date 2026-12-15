# CodeGuard User Guide

## 1. Overview

CodeGuard is a local web interface for reviewing GitHub pull requests or source files selected from your computer. It performs static, advisory checks and presents findings with the source location, rationale, and a suggested change.

The app does not execute the code under review. It does not update a GitHub pull request. The **Review assistant** answers questions by matching them to findings already on the page; it is not a general-purpose AI chat. Optional Vertex AI analysis is a separate cloud feature and is off by default.

## 2. Install and start

Use Node.js 22 or newer. From the project directory:

```bash
npm ci
npm start
```

Open `http://127.0.0.1:4173`. The server binds only to the loopback interface on this machine.

To select a different port:

```bash
PORT=4174 npm start
```

The example environment file is `.env.example`. The application does **not** load `.env` files automatically; provide settings in the environment of the terminal that starts Node.

## 3. Review a pull request

1. Paste a GitHub pull request URL, such as `https://github.com/owner/repository/pull/123`.
2. Select **Load & Review PR**.
3. Review the findings and expand **Pull request file differences** to inspect the changed-file patches.
4. Open a finding's **Open line in PR** link to view the reviewed file at the PR head revision.
5. Apply any accepted change in your branch yourself.

The loader uses the PR's base and head revisions to determine the changes; source links point to the reviewed head revision. The page lists reviewable changed files, skipped files and reasons, and findings. Some findings may come from repository context rather than changed lines; these are labeled as repository context.

The app is read-only with respect to GitHub. **Accept suggestion** marks the item for follow-up in the current page; it neither edits the PR nor persists a decision.

### Supported files and limits

Supported source/text extensions include JavaScript and TypeScript, Java, Python, Go, Rust, C/C++, C#, PHP, Ruby, Kotlin, Swift, shell, SQL, JSON, YAML, TOML, INI, properties, XML, HTML, CSS/SCSS, Vue, and Svelte.

For PR review, an individual file must be no larger than 200 KB. Repository context is limited to 100 additional JavaScript/TypeScript files and 4 MB total. Deleted, binary, unsupported, oversized, or unavailable files are skipped and listed in the page.

## 4. Private GitHub and Enterprise authentication

There is no token-entry field in the web page. Never enter your GitHub password into CodeGuard.

For a private PR, the server tries authentication in this order:

1. `GITHUB_TOKEN` from the server environment, if configured.
2. The saved GitHub CLI login for the PR host (`gh auth token`).
3. A local Git fetch using the server's Git credential helper or interactive terminal, when API authentication is denied.

The CLI and Git fallbacks are attempted for API authentication/private-repository errors (401/eligible 404 responses), not for every failure. Permission errors, rate limits, invalid URLs, and network failures may need a different fix.

The CLI fallback requires an existing login, for example:

```bash
gh auth login --hostname code.devsnc.com
```

Replace the hostname with your GitHub host. Confirm that the CLI can access the repository before retrying CodeGuard. A successful website sign-in does not authenticate this local app. GitHub.com does not accept account passwords for Git-over-HTTPS authentication; Enterprise hosts may impose additional restrictions.

The Git fallback requires Git to be installed and the host to provide `refs/pull/<number>/merge`. PRs with merge conflicts or unavailable merge refs may need API access instead. If Git requests credentials, enter them only in the terminal running CodeGuard; Git passes them to the host, not through the web form.

### Environment token

If your organization provides a read-only token, configure it as `GITHUB_TOKEN` in the server environment using your approved secrets-handling process. Give it only the repository read access needed to read pull requests and file contents. The running app does not save this environment variable to its own storage. It may be sent to a GitHub host for API requests, so only review hosts you trust.

### GitHub Device Flow

The **Sign in with GitHub (no token)** option is available only after the server is configured with an approved GitHub App Device Flow client ID for that host. An administrator must configure and approve the app and its read permissions.

Set `GITHUB_APP_CLIENT_IDS` to a JSON object keyed by hostname:

```bash
GITHUB_APP_CLIENT_IDS='{"github.com":"YOUR_CLIENT_ID","code.devsnc.com":"YOUR_ENTERPRISE_CLIENT_ID"}' npm start
```

Only list hosts and client IDs approved by your organization. If Device Flow is not configured for a host, use an authorized CLI login or environment token, or ask the host administrator to provide an approved authentication method.

### Enterprise host approval

GitHub.com is enabled by default. An unlisted Enterprise hostname prompts for per-review approval before credentials are sent to it. To pre-approve known hosts, set `GITHUB_ENTERPRISE_HOSTS` to a comma-separated list:

```bash
GITHUB_ENTERPRISE_HOSTS=code.devsnc.com,github.example.org npm start
```

Only approve hosts you trust. Approval permits CodeGuard to contact that host; it does not grant the user repository permissions.

## 5. Review local files

1. Select one or more files, or select a project folder.
2. Choose **Review local files**.
3. Inspect the findings and suggested changes.
4. For a directly applicable suggestion, select **Apply to local file** and choose the matching file in the browser's file picker. Review the browser's permission prompt before allowing a write.
5. For advisory or placeholder suggestions, make the refactor manually.

The browser only attempts an automatic edit when the selected file still matches the reviewed copy and the finding has a safe, single-line replacement. This prevents a stale review from silently overwriting newer edits. The browser must support the File System Access API for applying changes; otherwise, copy the recommendation into your editor manually.

Local review accepts at most 100 files, 200 KB per file, and 2 MB total. It has a 10-second processing timeout. Folders such as `.git`, `node_modules`, `dist`, `build`, `coverage`, and Playwright output folders are excluded during folder selection.

Selecting a whole project folder is important for cross-file checks. A single-file review cannot reliably determine whether an exported helper has consumers elsewhere in the project.

## 6. Understand findings and suggestions

A finding can include:

- **Severity**: a heuristic priority such as high, medium, or low; it is not a verified vulnerability rating.
- **File and line**: the location where the pattern was detected.
- **Explanation**: why the pattern may be risky or difficult to maintain.
- **Suggested replacement line**: a possible change for that line.
- **Note**: required context or manual setup, such as a new shared configuration export/import.

Some suggestions are examples or comments, not code that should be pasted verbatim. Check the note and surrounding project conventions. Cross-file refactors usually require manual edits. The analyzer does not know every project's module layout or runtime configuration.

The configurable check IDs are:

- Security and configuration patterns: `secrets`, `insecure_http`, `hardcoded_endpoint`, `hardcoded_test_config`, `logging`.
- Test and Playwright patterns: `fixed_wait`, `focused_test`, `force_click`, `networkidle_wait`, `legacy_selector_api`, `manual_visibility_assertion`, `missing_assertion`, `missing_await`, `unstable_locator`, `duplicate_test_logic`, `file_naming_convention`.
- Source quality and project reuse: `unused_import`, `unused_utility_import`, `unused_private_helper`, `unused_exported_utility`, `long_method`, `complex_method`, `naming_convention`, `trailing_whitespace`, `inconsistent_indentation`, `shared_method_impact`, `existing_commons_reuse`.

The checks are heuristics; some rules are Playwright-specific, and cross-file checks only see files included in the review.

The **Review assistant** matches a question to a finding based on its rule, title, file, and a small set of keywords, then repeats the finding's explanation and recommendation. It does not generate new code or call a remote service.

## 7. Configure checks

`codeguard-rules.yaml` contains a `checks` map. Set a check to `true` to enable it or `false` to disable it. The reviewer reads this map when the server starts, so restart the server after changing the file.

The same YAML file currently also contains `quality_gate` and `review` entries. These entries are not consumed by the runtime today: they do not fail a build, automatically apply suggestions, or enforce a CI gate. PR read-only behavior and explicit local-file permission checks are implemented by the application itself.

## 8. Optional Vertex AI

Vertex AI is disabled by default. To enable it, configure:

- `ENABLE_VERTEX_AI=true`
- `GOOGLE_CLOUD_PROJECT=<your Google Cloud project>`
- Google Application Default Credentials, for example from `gcloud auth application-default login`
- Optionally, `GOOGLE_CLOUD_LOCATION` (defaults to `us-central1`) and `VERTEX_MODEL` (defaults to `gemini-2.5-flash`)

Then select **Add Vertex AI review** before loading a PR or reviewing local files. When selected, the app sends the full contents of the reviewable PR-changed files or selected local files to Google Cloud. Repository context files used for static analysis are not included in this Vertex AI request. Do not enable this option unless your organization permits sending that code to Google Cloud.

## 9. Run tests

```bash
npm test
npx playwright install chromium
npm run test:e2e
```

`npm test` runs the Node.js unit tests. `npm run test:e2e` runs the Playwright browser tests; those tests mock GitHub/API responses and do not require access to a real PR.

The E2E server uses port 4173 by default. If that port is in use, run the tests on another available port:

```bash
PORT=4174 npm run test:e2e
```

## 10. Privacy and limitations

- The server listens on `127.0.0.1`; it is designed for local single-user use, not as a multi-user hosted service.
- PR contents are retrieved from GitHub by the local server. A Git fallback uses a temporary bare repository and removes it after the review.
- GitHub CLI credentials remain managed by `gh`; Git credentials remain managed by Git and its credential helper. Device Flow credentials are held in server memory for the active session. CodeGuard does not provide a persistent account system.
- Without Vertex AI, the static reviewer does not send source code to an AI service.
- JavaScript/TypeScript AST checks are not equivalent to a type-aware compiler, a full linter, or execution of the project tests. Other languages receive only the checks supported by the pattern-based rules.
- Cross-file checks inspect only the supplied or selected context and may miss consumers outside those files.
- Findings can be false positives or false negatives. A clean report is not a security clearance.
- The application does not currently support GitLab/Azure DevOps, persistent review decisions, automated PR edits, or a runtime-enforced CI quality gate.
