# CodeGuard AI: Actual GitHub PR Reviewer

## Quick start

Requires Node.js 22+ (for the Google Gen AI SDK).

```bash
npm install
npm start
```

Open http://127.0.0.1:4173 to review a GitHub pull request or upload a local source file.

Private PRs: set `GITHUB_TOKEN` in the server shell, with **Pull requests: read** permission on the repository. Do not paste tokens into the browser or commit them. Public PRs generally work without a token but are rate-limited.

GitHub Enterprise hosts: set `GITHUB_ENTERPRISE_HOSTS` to a comma-separated list of approved hostnames. `code.devsnc.com` is allowed by default.

## Tests

```bash
npm test
npx playwright install chromium
npm run test:e2e
```

## How actual PR review works

The server calls GitHub's PR metadata and list-files REST endpoints, retrieves unified patches, maps added lines to actual PR line numbers, and runs YAML-enabled deterministic checks. Each finding shows its severity, rule, explanation, source line, suggested replacement, and an accept/reject/skip decision. Local test files are also checked for missing assertions. PR diffs are not flagged for missing assertions because unchanged file context is unavailable. The local review assistant can explain findings from the current run. It is **read-only**; accepting a suggestion only records a UI decision.

## Optional Vertex AI

Set `ENABLE_VERTEX_AI=true`, `GOOGLE_CLOUD_PROJECT`, and authenticate with `gcloud auth application-default login`. Check the Vertex AI option before loading the PR. **Cloud mode sends changed source lines to Google Cloud; it is not offline.** Do not enable without approval to share the code.

## Known limitations

GitHub.com and explicitly allowed GitHub Enterprise hosts are supported, up to 100 changed files per PR. PR review scans added lines only; local review accepts one JavaScript, TypeScript, Java, Python, or JSON file up to 200 KB and times out after 10 seconds. Removed, unsupported, oversized, and patch-unavailable PR files are skipped. Findings are deterministic pattern checks, not a comprehensive security clearance. Real merge-conflict detection, GitLab/Azure DevOps, persisted decisions, and authenticated multi-user access are future work.

# testProject_codeReview
