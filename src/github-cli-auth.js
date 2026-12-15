const { spawn } = require("child_process");

const TOKEN_OUTPUT_LIMIT = 8192;
const TOKEN_COMMAND_TIMEOUT_MS = 10_000;

function githubCliToken(host) {
  if (!/^[a-z0-9.-]+$/i.test(host))
    throw Error("Invalid GitHub host for GitHub CLI authentication.");

  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn("gh", ["auth", "token", `--hostname=${host}`], {
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      resolve({
        token: undefined,
        reason: "GitHub CLI is unavailable; install gh to use its saved login.",
      });
      return;
    }

    const chunks = [];
    let outputBytes = 0;
    let outputExceeded = false;
    let timedOut = false;
    let settled = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, TOKEN_COMMAND_TIMEOUT_MS);

    child.stdout.on("data", (chunk) => {
      outputBytes += chunk.length;
      if (outputBytes > TOKEN_OUTPUT_LIMIT) {
        outputExceeded = true;
        child.kill("SIGTERM");
        return;
      }
      chunks.push(chunk);
    });
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error.code === "ENOENT") {
        resolve({
          token: undefined,
          reason: "GitHub CLI is unavailable; install gh to use its saved login.",
        });
      } else {
        reject(Error("Unable to read the saved GitHub CLI login."));
      }
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (outputExceeded) {
        reject(Error("GitHub CLI returned unexpectedly large authentication data."));
        return;
      }
      if (timedOut) {
        reject(Error("GitHub CLI authentication lookup timed out."));
        return;
      }
      const token = Buffer.concat(chunks).toString("utf8").trim();
      if (code !== 0 || !token || /\s/.test(token)) {
        resolve({
          token: undefined,
          reason: `GitHub CLI has no usable login for ${host}; run gh auth login --hostname ${host}.`,
        });
        return;
      }
      resolve({ token });
    });
  });
}

module.exports = { githubCliToken };
