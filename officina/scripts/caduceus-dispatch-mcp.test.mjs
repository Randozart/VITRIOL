import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { expect, it } from "vitest";

it("discovers and invokes both dispatch tools through MCP over stdio", async () => {
  const home = mkdtempSync(join(tmpdir(), "dispatch-mcp-"));
  const model = "dahl/dispatch-fixture";
  const config = join(home, "test.env");
  const calls = [];
  let started;
  let disconnected;
  const slowStarted = new Promise((resolve) => { started = resolve; });
  const slowDisconnected = new Promise((resolve) => { disconnected = resolve; });
  const gateway = createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.method === "GET") {
      res.end(JSON.stringify({ data: [{
        id: model, owned_by: "dahl", root: "dispatch-fixture",
        capabilities: { tool_calling: true }, pricing: { input: 0, output: 0 },
      }] }));
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    calls.push(body);
    if (body.messages[0].content === "Slow public brief") {
      res.once("close", disconnected);
      started();
      return;
    }
    res.setHeader("x-ratelimit-remaining-requests", "0");
    res.end(JSON.stringify({ model, choices: [{ finish_reason: "stop", message: { content: "fixture report" } }] }));
  });
  const client = new Client({ name: "dispatch-fixture", version: "1.0.0" });
  try {
    gateway.listen(0, "127.0.0.1");
    await once(gateway, "listening");
    writeFileSync(config, [
      "OFFICINA_DISPATCH_API_KEY='fixture'",
      `OFFICINA_DISPATCH_GATEWAY=http://127.0.0.1:${gateway.address().port}/v1`,
      `OFFICINA_DISPATCH_FREE_MODELS=${model}`,
    ].join("\n"));
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL("./caduceus-dispatch-mcp.mjs", import.meta.url))],
      env: {
        HOME: home, USERPROFILE: home, OFFICINA_ENV_FILE: config,
        OFFICINA_CADUCEUS_PREFS_FILE: join(home, "no-prefs.json"),
      },
    }));
    expect((await client.listTools()).tools.map(({ name }) => name)).toEqual(["dispatch_routes", "dispatch"]);
    expect(await client.callTool({ name: "dispatch_routes" })).toMatchObject({
      structuredContent: { state: "ready", routes: [{ id: model, observation: null }] },
    });
    expect(await client.callTool({ name: "dispatch", arguments: { brief: "Example", cwd: home } })).toMatchObject({ isError: true });
    expect(calls).toHaveLength(0);
    expect(await client.callTool({ name: "dispatch", arguments: { brief: "Public fixture" } })).toMatchObject({
      structuredContent: { state: "completed", report: "fixture report", model },
    });
    expect(calls).toEqual([{
      model, messages: [{ role: "user", content: "Public fixture" }], stream: false, max_tokens: 1024,
    }]);
    expect(await client.callTool({ name: "dispatch_routes" })).toMatchObject({
      structuredContent: { routes: [{ id: model, observation: { outcome: "served", limits: { requests: { remaining: 0, limit: null } } } }] },
    });
    for (const maxOutputTokens of [0, 8193, "4096", null]) {
      expect(await client.callTool({ name: "dispatch", arguments: { brief: "Example", maxOutputTokens } })).toMatchObject({ isError: true });
    }
    expect(calls).toHaveLength(1);
    expect(await client.callTool({ name: "dispatch", arguments: { brief: "Example", maxOutputTokens: 3072 } })).toMatchObject({
      structuredContent: { state: "completed", model },
    });
    expect(calls[1].max_tokens).toBe(3072);
    const abort = new AbortController();
    const run = client.callTool(
      { name: "dispatch", arguments: { brief: "Slow public brief" } },
      undefined,
      { signal: abort.signal },
    );
    await slowStarted;
    const rejected = expect(run).rejects.toThrow();
    abort.abort();
    await rejected;
    await slowDisconnected;
  } finally {
    await client.close();
    gateway.closeAllConnections();
    await new Promise((resolve) => gateway.close(resolve));
    rmSync(home, { recursive: true, force: true });
  }
}, 20_000);
