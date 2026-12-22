#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { CaduceusDispatch, MAX_BRIEF_BYTES, MAX_OUTPUT } from "../.pi/extensions/_shared/caduceus-dispatch.ts";
import { ENV_FILE_PATH, parseEnvFile } from "../.pi/extensions/_shared/resolve-config.ts";

process.stdout.on("error", (error) => {
  if (error?.code === "EPIPE") process.exit(0);
  throw error;
});

const env = { ...process.env };
let file = {};
try {
  file = parseEnvFile(readFileSync(ENV_FILE_PATH, "utf8"));
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}
for (const key of [
  "OFFICINA_DISPATCH_API_KEY",
  "OFFICINA_DISPATCH_GATEWAY",
  "OFFICINA_DISPATCH_FREE_MODELS",
  "OFFICINA_DISPATCH_SUBSCRIPTION_MODELS",
]) {
  const value = file[key];
  if (value !== undefined) env[key] ??= value.trim().replace(/^(['"])(.*)\1$/, "$2");
}

const tools = [
  {
    name: "dispatch_routes",
    description: "List approved Caduceus model IDs, billing classes observed route health and reported request/token limits. Missing counters are unknown.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: "dispatch",
    description: "Send an authorized self-contained brief to a Caduceus worker. It receives the supplied text and has no workspace or tools. Omit model for automatic selection.",
    inputSchema: {
      type: "object",
      properties: {
        brief: { type: "string", minLength: 1, maxLength: MAX_BRIEF_BYTES },
        model: { type: "string", minLength: 1 },
        maxOutputTokens: { type: "integer", minimum: 1, maximum: MAX_OUTPUT, description: "Output budget including reasoning. Defaults to 1024." },
      },
      required: ["brief"],
      additionalProperties: false,
    },
  },
];

const server = new Server({ name: "caduceus-dispatch", version: "1.0.0" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, () => ({ tools }));
server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
  const args = params.arguments ?? {};
  try {
    const broker = new CaduceusDispatch(env);
    let result;
    if (params.name === "dispatch_routes" && Object.keys(args).length === 0) {
      result = await broker.status(signal);
    } else if (params.name === "dispatch" && typeof args.brief === "string"
      && (args.model === undefined || (typeof args.model === "string" && args.model.length > 0))
      && Object.keys(args).every((key) => key === "brief" || key === "model" || key === "maxOutputTokens")) {
      result = await broker.dispatch({ brief: args.brief, model: args.model, maxOutputTokens: args.maxOutputTokens, signal });
    } else {
      throw new Error("Provide an empty object for dispatch_routes or brief with optional model and maxOutputTokens for dispatch.");
    }
    return {
      content: [{ type: "text", text: JSON.stringify(result) }],
      structuredContent: result,
      isError: result.state !== "ready" && result.state !== "completed",
    };
  } catch (error) {
    signal.throwIfAborted();
    return { content: [{ type: "text", text: error instanceof Error ? error.message : "Dispatch failed." }], isError: true };
  }
});

await server.connect(new StdioServerTransport());
