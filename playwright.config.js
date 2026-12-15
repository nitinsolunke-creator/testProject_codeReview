const { defineConfig } = require("@playwright/test");
const port = process.env.PORT || "4173";
const baseURL = `http://127.0.0.1:${port}`;

module.exports = defineConfig({
  testDir: "./tests",
  testMatch: "*.spec.js",
  use: { baseURL },
  webServer: {
    command: "npm run start",
    url: baseURL,
    reuseExistingServer: !process.env.CI,
  },
});
