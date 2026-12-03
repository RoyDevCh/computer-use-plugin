import { createServer } from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const testHome = fs.mkdtempSync(path.join(os.tmpdir(), "computer-use-vlm-test-"));
process.env.USERPROFILE = testHome;
process.env.HOME = testHome;

const { ensureVlmServer, resolveVlmConfig } = await import("../mcp/core.mjs");
let modelRequests = 0;
const server = createServer(async (request, response) => {
  if (request.url !== "/v1/models") {
    response.writeHead(404).end();
    return;
  }

  modelRequests++;
  await new Promise((resolve) => setTimeout(resolve, 120));
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify({ data: [{ id: "test-model" }] }));
});

try {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address();
  const unsafeProfile = "../../../escape";
  const configDir = path.join(testHome, ".computer-use");
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(
    path.join(configDir, "config.json"),
    JSON.stringify({
      vlm: {
        default_profile: unsafeProfile,
        idle_shutdown_ms: 0,
        profiles: {
          [unsafeProfile]: {
            backend: "ollama",
            base_url: `http://127.0.0.1:${port}/v1`,
            model: "test-model",
            idle_shutdown_ms: 0,
            start_timeout_ms: 5000,
          },
        },
      },
    }),
  );

  let unknownProfileError;
  try {
    resolveVlmConfig("missing-profile");
  } catch (error) {
    unknownProfileError = error;
  }
  if (!unknownProfileError?.message.includes("Unknown VLM profile 'missing-profile'")) {
    throw new Error(`expected an unknown-profile error, got ${unknownProfileError?.message ?? "no error"}`);
  }

  await ensureVlmServer(resolveVlmConfig(unsafeProfile));
  if (fs.existsSync(path.join(testHome, "escape-activity"))) {
    throw new Error("unsafe profile wrote its activity file outside the VLM state directory");
  }
  modelRequests = 0;

  const config = {
    backend: "ollama",
    base_url: `http://127.0.0.1:${port}/v1`,
    profile: "concurrent-test",
    model: "test-model",
    idle_shutdown_ms: 0,
    start_timeout_ms: 5000,
  };

  await Promise.all(Array.from({ length: 6 }, () => ensureVlmServer(config)));
  if (modelRequests !== 1) {
    throw new Error(`expected one health check for concurrent starts, got ${modelRequests}`);
  }

  const modelPath = path.join(testHome, "model.gguf");
  const mmprojPath = path.join(testHome, "mmproj.gguf");
  fs.writeFileSync(modelPath, "test");
  fs.writeFileSync(mmprojPath, "test");
  let startupError;
  try {
    await ensureVlmServer({
      backend: "llamacpp",
      base_url: `http://127.0.0.1:${port}`,
      profile: "missing-binary-test",
      model: modelPath,
      mmproj: mmprojPath,
      server_path: path.join(testHome, "missing-llama-server.exe"),
      idle_shutdown_ms: 0,
      start_timeout_ms: 5000,
    });
  } catch (error) {
    startupError = error;
  }
  if (!startupError?.message.includes("failed to start")) {
    throw new Error(`expected a useful spawn failure, got ${startupError?.message ?? "no error"}`);
  }

  console.log("4 VLM lifecycle checks passed");
} finally {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(testHome, { recursive: true, force: true });
}
