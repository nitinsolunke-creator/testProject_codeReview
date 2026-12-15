const crypto = require("crypto");

const sessions = new Map();
const MAX_SESSIONS = 100;
const MAX_TOKEN_AGE_MS = 8 * 60 * 60 * 1000;

function clientIdFor(host) {
  let clientIds;
  try {
    clientIds = JSON.parse(process.env.GITHUB_APP_CLIENT_IDS || "{}");
  } catch {
    throw Error("GITHUB_APP_CLIENT_IDS must be a JSON object keyed by GitHub host.");
  }
  if (!clientIds || typeof clientIds !== "object" || Array.isArray(clientIds))
    throw Error("GITHUB_APP_CLIENT_IDS must be a JSON object keyed by GitHub host.");
  const clientId = clientIds[host];
  if (typeof clientId !== "string" || !clientId.trim())
    throw Error(
      `GitHub App Device Flow is not configured for "${host}". Set its client ID in GITHUB_APP_CLIENT_IDS.`,
    );
  return clientId.trim();
}

async function postOAuth(host, path, parameters, fetcher) {
  const url = `https://${host}${path}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetcher(url, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams(parameters),
      signal: controller.signal,
    });
    if (!response.ok)
      throw Error(`GitHub OAuth request failed with HTTP ${response.status}`);
    const result = await response.json();
    if (!result || typeof result !== "object" || Array.isArray(result))
      throw Error("GitHub OAuth returned an invalid response.");
    return result;
  } finally {
    clearTimeout(timer);
  }
}

function verificationUri(value, host) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw Error("GitHub returned an invalid device verification URL.");
  }
  if (
    url.protocol !== "https:" ||
    ![host, "github.com"].includes(url.hostname) ||
    url.pathname !== "/login/device"
  )
    throw Error("GitHub returned an unexpected device verification URL.");
  return url.href;
}

async function startDeviceFlow(host, fetcher = fetch) {
  for (const [id, session] of sessions)
    if (session.expiresAt <= Date.now()) sessions.delete(id);
  if (sessions.size >= MAX_SESSIONS)
    throw Error("Too many pending GitHub sign-ins. Cancel one or wait for it to expire.");

  const clientId = clientIdFor(host);
  const result = await postOAuth(
    host,
    "/login/device/code",
    { client_id: clientId },
    fetcher,
  );
  if (result.error)
    throw Error(
      `GitHub device authorization failed: ${result.error_description || result.error}`,
    );
  if (
    typeof result.device_code !== "string" ||
    !result.device_code ||
    typeof result.user_code !== "string" ||
    !result.user_code ||
    typeof result.verification_uri !== "string" ||
    !Number.isFinite(result.expires_in) ||
    result.expires_in <= 0 ||
    !Number.isFinite(result.interval) ||
    result.interval <= 0
  )
    throw Error("GitHub returned an invalid device authorization response.");

  const id = crypto.randomBytes(32).toString("base64url");
  const expiresAt = Date.now() + result.expires_in * 1000;
  sessions.set(id, {
    host,
    clientId,
    deviceCode: result.device_code,
    userCode: result.user_code,
    verificationUri: verificationUri(result.verification_uri, host),
    interval: Math.max(1, result.interval),
    nextPollAt: 0,
    expiresAt,
  });
  return {
    sessionId: id,
    userCode: result.user_code,
    verificationUri: verificationUri(result.verification_uri, host),
    interval: Math.max(1, result.interval),
    expiresIn: result.expires_in,
  };
}

async function pollDeviceFlow(id, fetcher = fetch) {
  const session = sessions.get(id);
  if (!session) throw Error("GitHub sign-in is unavailable or has expired. Start again.");
  if (session.accessToken) return { status: "authorized" };
  if (Date.now() >= session.expiresAt) {
    sessions.delete(id);
    return { status: "expired" };
  }
  const now = Date.now();
  if (now < session.nextPollAt)
    return {
      status: "pending",
      interval: Math.ceil((session.nextPollAt - now) / 1000),
    };

  session.nextPollAt = now + session.interval * 1000;
  const result = await postOAuth(
    session.host,
    "/login/oauth/access_token",
    {
      client_id: session.clientId,
      device_code: session.deviceCode,
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    },
    fetcher,
  );

  if (result.error === "authorization_pending")
    return { status: "pending", interval: session.interval };
  if (result.error === "slow_down") {
    session.interval += 5;
    session.nextPollAt = Date.now() + session.interval * 1000;
    return { status: "pending", interval: session.interval };
  }
  if (result.error === "access_denied") {
    sessions.delete(id);
    return { status: "denied" };
  }
  if (result.error === "expired_token") {
    sessions.delete(id);
    return { status: "expired" };
  }
  if (result.error)
    throw Error(`GitHub device sign-in failed: ${result.error_description || result.error}`);
  if (typeof result.access_token !== "string" || !result.access_token)
    throw Error("GitHub returned an invalid access token response.");

  session.accessToken = result.access_token;
  session.deviceCode = undefined;
  session.expiresAt =
    Date.now() +
    Math.min(
      Number.isFinite(result.expires_in)
        ? result.expires_in * 1000
        : MAX_TOKEN_AGE_MS,
      MAX_TOKEN_AGE_MS,
    );
  return { status: "authorized" };
}

function accessTokenFor(id, host) {
  const session = sessions.get(id);
  if (!session || !session.accessToken || session.expiresAt <= Date.now()) {
    sessions.delete(id);
    throw Error("GitHub sign-in expired. Sign in again to review this PR.");
  }
  if (session.host !== host)
    throw Error("GitHub sign-in was granted for a different host.");
  return session.accessToken;
}

function cancelDeviceFlow(id) {
  sessions.delete(id);
}

module.exports = {
  accessTokenFor,
  cancelDeviceFlow,
  pollDeviceFlow,
  startDeviceFlow,
};
