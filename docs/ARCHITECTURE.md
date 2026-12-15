# CodeGuard Architecture

## Purpose and boundaries

CodeGuard is a local Node.js HTTP application with a browser-based interface. It loads GitHub pull-request data or local source text, runs advisory static checks, and renders review findings.

The application does not execute reviewed code, invoke the reviewed project's test runner, or write to a GitHub PR. Optional Vertex AI analysis is the only cloud code-analysis path and is explicitly opt-in. The server binds to `127.0.0.1` and is designed as a local, single-user tool.

## Repository map

| Path | Responsibility |
| --- | --- |
| `server.js` | Starts the HTTP server, serves the static UI, validates requests, coordinates PR/local review, authentication, and optional Vertex AI calls. |
| `public/index.html` | Defines the review form and result panels. |
| `public/app.js` | Browser behavior: submits requests, renders findings/diffs, drives device sign-in, handles local file selection/application, and provides the in-page finding assistant. |
| `public/style.css` | UI styling. |
| `src/github.js` | Validates GitHub PR URLs, retrieves PR metadata/changed files/source and repository tree/context through the GitHub API. |
| `src/github-cli-auth.js` | Reads an existing host-specific GitHub CLI token using `gh auth token`; does not return the token to the browser. |
| `src/github-git.js` | Fallback PR loader using the host's Git pull-request merge ref in a temporary bare repository. |
| `src/github-auth.js` | GitHub App Device Flow session creation, polling, cancellation, and in-memory token access. |
| `src/reviewer.js` | Pattern-based checks, Playwright-specific checks, finding construction, suggestions, and YAML rule toggles. |
| `src/static-analysis.js` | TypeScript AST analysis for JS/TS and supplied multi-file checks such as helper reuse, duplicate tests, and utility consumers. |
| `codeguard-rules.yaml` | Enable/disable flags for individual checks. |
| `tests/*.test.js` | Node.js unit tests for authentication, GitHub loading, and analysis. |
| `tests/ui.spec.js` | Playwright E2E tests for browser workflows using mocked API responses. |
| `playwright.config.js` | E2E test discovery, local base URL, and test-server startup/reuse. |
| `.env.example` | Example environment variable names; Node does not automatically load this file. |

## High-level data flow

### Pull request review

1. The browser posts the PR URL and selected options to `POST /api/pr`.
2. The server validates the URL and checks whether the hostname is GitHub.com, allow-listed, or approved for this review.
3. `src/github.js` retrieves PR metadata, changed-file content, patches, and a limited set of JavaScript/TypeScript repository context.
4. If the API request is denied for authentication/private-repository reasons, the server tries a host-specific GitHub CLI login and then a Git merge-ref fetch.
5. The server sends changed files and the available context to `src/reviewer.js`; the latter combines configured pattern checks with `src/static-analysis.js`.
6. If the user selected Vertex AI and the server is configured for it, the full contents of reviewable changed files are also sent to Google Cloud.
7. The browser displays the findings, PR source links, changed-file patches, and skipped-file reasons.

The PR review path is read-only. Marking a suggestion accepted only updates the page's temporary UI state; it does not send a write operation to GitHub and is not persisted.

### Local-file review

1. The browser reads selected files or project-folder contents and posts them to `POST /api/file`.
2. The server validates file names, extensions, sizes, and aggregate limits.
3. The same reviewer and static analyzer run against the submitted files.
4. The browser renders findings. For a directly applicable suggestion, the user explicitly selects **Apply to local file** and grants the browser file picker permission.
5. The browser checks that the selected file still matches the reviewed content before writing the eligible replacement. Advisory or multi-file suggestions require manual work.

The server does not receive a filesystem path and cannot independently open or write the user's local files.

## HTTP surface

The endpoints are internal application routes, not a versioned public API.

| Route | Method | Purpose |
| --- | --- | --- |
| `/`, `/app.js`, `/style.css` | `GET` | Serve the browser application assets. |
| `/api/pr` | `POST` | Load and review a GitHub PR. The request can include a URL, `vertex`, device `authSession`, host approval, and (for non-UI clients) an optional token. |
| `/api/auth/device` | `POST` | Start, poll, or cancel GitHub App Device Flow. |
| `/api/file` | `POST` | Review one or more local files supplied as names and contents. |

Request bodies are size-limited. Responses are JSON, generally containing PR metadata, reviewable files, skipped entries, and findings. An individual finding can include an ID, rule, severity, file, line, original source, suggested replacement, explanation, note, and scope.

## Authentication and host trust

For API requests, a supplied server-side token or `GITHUB_TOKEN` is used first. If the GitHub API returns an authentication/private-repository error, the server tries `gh auth token --hostname <host>`; if that does not work, it attempts the Git pull-request merge-ref fallback. A Device Flow login is a separate user-initiated flow; its resulting session token is held in server memory and used when the browser retries the review.

The browser currently does not expose a manual token-entry field. The server API retains optional token support for non-UI callers, and `GITHUB_TOKEN` can be set in the server environment.

GitHub.com is accepted by default. Other hosts require an explicit `GITHUB_ENTERPRISE_HOSTS` allow-list entry or per-review user approval. Approval is required before credentials are sent to an otherwise unapproved Enterprise host.

Device Flow requires an administrator-approved GitHub App with the required read access and a public client ID mapped to the host in `GITHUB_APP_CLIENT_IDS`. Git CLI fallback requires a usable local credential helper or interactive terminal and a fetchable `refs/pull/<number>/merge` ref. The Git fallback removes its temporary bare repository in a `finally` cleanup.

## Review engine

`src/reviewer.js` loads `codeguard-rules.yaml` and runs enabled pattern checks against each file's source lines. Playwright-specific rules are gated on identifying Playwright source. It produces advisory findings and candidate replacement lines; some changes need project-specific configuration/import work and are explicitly left for the user to apply manually.

`src/static-analysis.js` parses JavaScript/TypeScript with the TypeScript compiler API. It checks such properties as imports, function length/branching, naming, test assertions, Playwright async calls and selectors, whitespace/indentation, duplicate test bodies, and likely utility consumers/reuse.

Cross-file checks operate only on files included in the review. Some checks are deliberately heuristic:

- Helper reuse is inferred from helper names and action names.
- Duplicate tests compare normalized token sequences.
- Exported utility references are searched among supplied files.
- Complexity and method length use simple thresholds.
- Pattern checks do not prove that a finding is exploitable or incorrect.

The `checks` object in `codeguard-rules.yaml` controls which check IDs are active. The current runtime does not read the file's `quality_gate` or `review` sections, so those entries do not enforce CI failures or configure automatic edits.

## Context and resource limits

Current code limits include:

- PR changed files: 200 KB per full file.
- PR repository context: up to 100 additional JS/TS files and 4 MB total.
- Local review: up to 100 files, 200 KB per file, and 2 MB total.
- Local browser review: 10-second client timeout.
- GitHub/Git operations and request payloads have separate bounds in their respective modules.

Unsupported, deleted, empty, binary, unavailable, and over-limit files may be skipped. The UI lists skipped entries and available reasons rather than treating them as reviewed.

## Vertex AI data path

Vertex AI is disabled unless `ENABLE_VERTEX_AI=true` and a Google Cloud project is configured. The server uses Google Application Default Credentials. When selected in the UI, `server.js` sends the full contents of reviewable PR-changed or local files to the configured model. PR repository-context files used by static analysis are not included in this request. The response is advisory text shown separately from the rule-based findings.

## Testing and startup

- `npm start` starts the local server on `PORT` or 4173.
- `npm test` runs Node's built-in test runner against `tests/*.test.js`.
- `npm run test:e2e` runs Playwright tests. The E2E suite mocks the GitHub/application APIs, so it does not need repository credentials.
- `playwright.config.js` uses `PORT` to configure the base URL and starts `npm run start`; on non-CI runs it can reuse an existing server at that address. Choose an unused port to avoid accidentally testing against another process.

## Configuration caveats

`.env.example` is documentation only; no dotenv loader is installed. Export variables in the server shell or set them through the deployment environment. `codeguard-rules.yaml` is read by the reviewer at Node process startup, so restart the server after changing check flags.
