# CodeGuard PR Reviewer

CodeGuard is a local web application for reviewing GitHub pull requests and selected local source files. It reports advisory security, test-quality, maintainability, formatting, and shared-helper findings, with a suggested replacement and explanation where available.

It does not execute the reviewed code, run the target repository's test suite, or modify GitHub pull requests. Suitable local-file suggestions can be applied only after you explicitly select the file and grant the browser permission.

## Requirements

- Node.js 22 or newer
- npm
- GitHub CLI (`gh`) only if you want to use its saved login as an authentication fallback
- Chromium installed through Playwright only to run the browser tests

## Start the application

```bash
npm ci
npm start
```

Open [http://127.0.0.1:4173](http://127.0.0.1:4173). The server binds to loopback (`127.0.0.1`), so it is intended for use on the same machine.

If port 4173 is already in use, choose another port:

```bash
PORT=4174 npm start
```

Then open [http://127.0.0.1:4174](http://127.0.0.1:4174). See the [User Guide](docs/USER_GUIDE.md) for private-repository authentication, local reviews, optional Vertex AI, and configuration.

## What it can review

- A GitHub.com pull request or an explicitly approved GitHub Enterprise pull request.
- Selected local source files or a selected project folder. Folder selection lets the analyzer compare files for shared helpers and duplicate test logic.
- Common source and text configuration files, including JavaScript/TypeScript, Java, Python, Go, C/C++, C#, PHP, Ruby, Kotlin, Swift, shell, SQL, JSON, YAML, TOML, XML, HTML, and CSS.

The review combines configurable pattern checks with TypeScript AST analysis for JavaScript/TypeScript. Findings are heuristics to help a human reviewer; they are not a complete security audit or a CI quality gate.

## Testing

```bash
npm test
npx playwright install chromium
npm run test:e2e
```

The end-to-end tests start the app on port 4173 by default. To avoid a port conflict, use an unused port for the test server:

```bash
PORT=4174 npm run test:e2e
```

## Documentation

- [User Guide](docs/USER_GUIDE.md): setup, review workflows, authentication, settings, privacy, and limitations.
- [Architecture](docs/ARCHITECTURE.md): components, data flow, internal endpoints, and analysis behavior.
