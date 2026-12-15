const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  accessTokenFor,
  cancelDeviceFlow,
  pollDeviceFlow,
  startDeviceFlow,
} = require("../src/github-auth");

test("keeps Device Flow tokens server-side and binds them to their GitHub host", async (t) => {
  const previousClientIds = process.env.GITHUB_APP_CLIENT_IDS;
  process.env.GITHUB_APP_CLIENT_IDS = JSON.stringify({
    "enterprise.example": "public-client-id",
  });
  let tokenRequests = 0;
  const requests = [];
  const fetcher = async (url, options) => {
    requests.push({ url, options });
    const result = url.endsWith("/login/device/code")
      ? {
          device_code: "device-secret",
          user_code: "ABCD-EFGH",
          verification_uri: "https://enterprise.example/login/device",
          expires_in: 60,
          interval: 1,
        }
      : ++tokenRequests === 1
        ? { error: "authorization_pending" }
        : { access_token: "private-access-token", expires_in: 3600 };
    return { ok: true, json: async () => result };
  };

  let sessionId;
  t.after(() => {
    if (sessionId) cancelDeviceFlow(sessionId);
    if (previousClientIds === undefined)
      delete process.env.GITHUB_APP_CLIENT_IDS;
    else process.env.GITHUB_APP_CLIENT_IDS = previousClientIds;
  });

  const started = await startDeviceFlow("enterprise.example", fetcher);
  sessionId = started.sessionId;
  assert.equal(started.userCode, "ABCD-EFGH");
  assert.equal(started.verificationUri, "https://enterprise.example/login/device");
  assert.equal(requests[0].options.body.get("client_id"), "public-client-id");

  assert.deepEqual(await pollDeviceFlow(sessionId, fetcher), {
    status: "pending",
    interval: 1,
  });
  assert.deepEqual(await pollDeviceFlow(sessionId, fetcher), {
    status: "pending",
    interval: 1,
  });
  await new Promise((resolve) => setTimeout(resolve, 1050));
  assert.deepEqual(await pollDeviceFlow(sessionId, fetcher), {
    status: "authorized",
  });
  assert.equal(
    accessTokenFor(sessionId, "enterprise.example"),
    "private-access-token",
  );
  assert.throws(() => accessTokenFor(sessionId, "github.com"), /different host/);
  assert.ok(requests.every((request) => !JSON.stringify(request).includes("private-access-token")));
});
