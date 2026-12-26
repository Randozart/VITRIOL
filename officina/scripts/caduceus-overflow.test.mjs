import { afterEach, describe, expect, it } from "vitest";
import { createServer } from "node:http";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOverflowProxy } from "./caduceus-overflow.mjs";

const cleanups = [];
afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop();
    try {
      await fn();
    } catch {
      /* best effort */
    }
  }
});

async function startFake(handler) {
  const requests = [];
  let current = handler;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bodyText = Buffer.concat(chunks).toString("utf8");
    let bodyJson = null;
    try {
      bodyJson = bodyText ? JSON.parse(bodyText) : null;
    } catch {
      bodyJson = null;
    }
    const entry = {
      method: req.method,
      path: req.url,
      headers: req.headers,
      bodyText,
      bodyJson,
    };
    requests.push(entry);
    try {
      await current({ req, res, entry, requests });
    } catch {
      try {
        res.destroy();
      } catch {
        /* ignore */
      }
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  cleanups.push(
    () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(resolve);
      }),
  );
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    chats: () =>
      requests.filter(
        (r) =>
          r.method === "POST" && String(r.path).endsWith("/chat/completions"),
      ),
    setHandler(fn) {
      current = fn;
    },
  };
}

function json(res, status, obj, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": body.length,
    ...extraHeaders,
  });
  res.end(body);
}

const OPENROUTER_MODELS = {
  data: [
    {
      id: "free/model:free",
      pricing: { prompt: "0", completion: "0" },
      context_length: 100000,
      supported_parameters: ["tools", "tool_choice"],
      architecture: { output_modalities: ["text"] },
    },
    {
      id: "free/other:free",
      pricing: { prompt: "0", completion: "0" },
      context_length: 100000,
      supported_parameters: ["tools"],
      architecture: { output_modalities: ["text"] },
    },
    {
      id: "paid/model",
      pricing: { prompt: "0.1", completion: "0.2" },
      context_length: 200000,
      supported_parameters: ["tools"],
      architecture: { output_modalities: ["text"] },
    },
  ],
};

const GROQ_MODELS = {
  data: [
    { id: "openai/gpt-oss-120b", context_length: 131072 },
    { id: "paid/groq", context_length: 131072 },
  ],
};

async function makeEnv(overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), "caduceus-overflow-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const local = await startFake(async ({ req, res, entry }) => {
    if (entry.path === "/route/preview") {
      json(res, 200, local.decision);
      return;
    }
    if (String(entry.path).endsWith("/chat/completions")) {
      json(res, 200, {
        id: "local-completion",
        model: entry.bodyJson?.model,
        choices: [{ message: { role: "assistant", content: "ok from local" } }],
      });
      return;
    }
    json(res, 404, { error: "not found" });
  });
  local.decision = {
    route: "local",
    reason: "free_slot",
    affinity: false,
    free_slots: 1,
    total_slots: 4,
    local_down: false,
    session_ref: "sess-local",
  };
  const openrouter = await startFake(async ({ res, entry }) => {
    if (entry.method === "GET" && entry.path === "/v1/models") {
      json(res, 200, OPENROUTER_MODELS);
      return;
    }
    json(res, 200, {
      id: "or-completion",
      model: entry.bodyJson?.model,
      choices: [
        { message: { role: "assistant", content: "ok from openrouter" } },
      ],
    });
  });
  const groq = await startFake(async ({ res, entry }) => {
    if (entry.method === "GET" && entry.path === "/v1/models") {
      json(res, 200, GROQ_MODELS);
      return;
    }
    json(res, 200, {
      id: "groq-completion",
      model: entry.bodyJson?.model,
      choices: [{ message: { role: "assistant", content: "ok from groq" } }],
    });
  });
  const env = {
    TEST_OR_KEY: "or-secret-key-12345",
    TEST_GROQ_KEY: "groq-secret-key-67890",
  };
  const config = {
    server: { host: "127.0.0.1", port: 0 },
    local_router_url: local.url,
    local_alias: "Lapis Occultus",
    cache_file: join(dir, "models.json"),
    state_file: join(dir, "state.json"),
    log_file: join(dir, "overflow.log"),
    catalog_refresh_ms: 0,
    discovery_timeout_ms: 1000,
    preview_timeout_ms: 500,
    first_byte_timeout_ms: 1000,
    max_attempts: 6,
    providers: {
      openrouter: {
        enabled: true,
        base_url: `${openrouter.url}/v1`,
        accounts: [
          {
            id: "or-a",
            credential_env: "TEST_OR_KEY",
            quota_scope: "global",
          },
        ],
        free_models: [],
      },
      groq: {
        enabled: true,
        base_url: `${groq.url}/v1`,
        accounts: [
          {
            id: "groq-a",
            credential_env: "TEST_GROQ_KEY",
            quota_scope: "org-1",
          },
        ],
        free_models: ["openai/gpt-oss-120b"],
      },
      gemini: { enabled: false, accounts: [] },
    },
  };
  const proxy = createOverflowProxy({
    config: { ...config, ...overrides },
    env,
    appendLog: null,
  });
  await proxy.refreshAll();
  await new Promise((resolve) => proxy.server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => proxy.close());
  const port = proxy.server.address().port;
  return {
    dir,
    env,
    config,
    proxy,
    local,
    openrouter,
    groq,
    base: `http://127.0.0.1:${port}`,
  };
}

async function chat(ctx, body, headers = {}) {
  const res = await fetch(`${ctx.base}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({
      model: "local-first",
      messages: [{ role: "user", content: "hello" }],
      stream: false,
      ...body,
    }),
  });
  const text = await res.text();
  let doc = null;
  try {
    doc = JSON.parse(text);
  } catch {
    doc = text;
  }
  return { status: res.status, headers: res.headers, body: doc, text };
}

describe("Caduceus overflow proxy", () => {
  it("test_local_first_routes_local_when_any_slot_free", async () => {
    const ctx = await makeEnv();
    const out = await chat(ctx, {});
    expect(out.status).toBe(200);
    expect(out.text).toContain("ok from local");
    expect(ctx.local.chats()).toHaveLength(1);
    expect(ctx.local.chats()[0].bodyJson.model).toBe("Lapis Occultus");
    expect(ctx.openrouter.chats()).toHaveLength(0);
    expect(ctx.groq.chats()).toHaveLength(0);
  });

  it("test_local_first_overflows_when_all_slots_busy_new_session", async () => {
    const ctx = await makeEnv();
    ctx.local.decision = {
      route: "overflow",
      reason: "all_slots_busy",
      affinity: false,
      free_slots: 0,
      total_slots: 4,
      local_down: false,
      session_ref: "sess-new",
    };
    const out = await chat(ctx, {});
    expect(out.status).toBe(200);
    expect(out.text).toContain("ok from openrouter");
    expect(ctx.openrouter.chats()).toHaveLength(1);
    expect(ctx.openrouter.chats()[0].bodyJson.model).toBe("free/model:free");
    expect(ctx.openrouter.chats()[0].headers.authorization).toBe(
      "Bearer or-secret-key-12345",
    );
    expect(ctx.local.chats()).toHaveLength(0);
  });

  it("test_local_wait_disabled_by_default_behavior_unchanged", async () => {
    const ctx = await makeEnv();
    let previews = 0;
    ctx.local.setHandler(async ({ res, entry }) => {
      if (entry.path === "/route/preview") {
        previews += 1;
        json(res, 200, {
          route: "overflow",
          reason: "all_slots_busy",
          affinity: false,
          free_slots: 0,
          busy_slots: 4,
          total_slots: 4,
          local_down: false,
          session_ref: "sess-busy",
        });
        return;
      }
      json(res, 200, {
        choices: [{ message: { content: "ok from local" } }],
      });
    });
    const out = await chat(ctx, {});
    expect(out.status).toBe(200);
    expect(out.text).toContain("ok from openrouter");
    expect(previews).toBe(1);
    expect(ctx.openrouter.chats()).toHaveLength(1);
    expect(ctx.local.chats()).toHaveLength(0);
  });

  it("test_local_first_waits_for_free_local_slot_when_configured", async () => {
    const ctx = await makeEnv({ local_wait_ms: 400 });
    const busy = {
      route: "overflow",
      reason: "all_slots_busy",
      affinity: false,
      free_slots: 0,
      busy_slots: 4,
      total_slots: 4,
      local_down: false,
      session_ref: "sess-wait",
    };
    const local = {
      route: "local",
      reason: "free_slot",
      affinity: false,
      free_slots: 1,
      busy_slots: 3,
      total_slots: 4,
      local_down: false,
      session_ref: "sess-wait",
    };
    let previews = 0;
    ctx.local.setHandler(async ({ res, entry }) => {
      if (entry.path === "/route/preview") {
        previews += 1;
        json(res, 200, previews === 1 ? busy : local);
        return;
      }
      json(res, 200, {
        choices: [{ message: { content: "ok from local after wait" } }],
      });
    });
    const out = await chat(ctx, {});
    expect(out.status).toBe(200);
    expect(out.text).toContain("ok from local after wait");
    expect(previews).toBeGreaterThanOrEqual(2);
    expect(ctx.local.chats()).toHaveLength(1);
    expect(ctx.openrouter.chats()).toHaveLength(0);
  });

  it("test_local_wait_timeout_spills_to_cloud", async () => {
    const ctx = await makeEnv({ local_wait_ms: 120 });
    let previews = 0;
    ctx.local.setHandler(async ({ res, entry }) => {
      if (entry.path === "/route/preview") {
        previews += 1;
        json(res, 200, {
          route: "overflow",
          reason: "all_slots_busy",
          affinity: false,
          free_slots: 0,
          busy_slots: 4,
          total_slots: 4,
          local_down: false,
          session_ref: "sess-timeout",
        });
        return;
      }
      json(res, 200, {
        choices: [{ message: { content: "ok from local fallback" } }],
      });
    });
    const out = await chat(ctx, {});
    expect(out.status).toBe(200);
    expect(out.text).toContain("ok from openrouter");
    expect(previews).toBeGreaterThanOrEqual(2);
    expect(ctx.openrouter.chats()).toHaveLength(1);
    expect(ctx.local.chats()).toHaveLength(0);
  });

  it("test_local_only_with_local_wait_never_spills", async () => {
    const ctx = await makeEnv({ local_wait_ms: 400 });
    let previews = 0;
    ctx.local.setHandler(async ({ res, entry }) => {
      if (entry.path === "/route/preview") {
        previews += 1;
        json(res, 200, {
          route: "overflow",
          reason: "all_slots_busy",
          affinity: false,
          free_slots: 0,
          busy_slots: 4,
          total_slots: 4,
          local_down: false,
          session_ref: "sess-private-wait",
        });
        return;
      }
      json(res, 200, {
        choices: [{ message: { content: "ok local-only wait" } }],
      });
    });
    const started = Date.now();
    const out = await chat(ctx, {}, { "X-Caduceus-Privacy": "local-only" });
    expect(out.status).toBe(200);
    expect(out.text).toContain("ok local-only wait");
    expect(previews).toBe(1);
    expect(Date.now() - started).toBeLessThan(300);
    expect(ctx.openrouter.chats()).toHaveLength(0);
    expect(ctx.groq.chats()).toHaveLength(0);
  });

  it("local_wait_ms config bounds rejected", async () => {
    const ctx = await makeEnv();
    expect(() =>
      createOverflowProxy({ config: { ...ctx.config, local_wait_ms: 5001 } }),
    ).toThrow(RangeError);
  });

  it("test_local_first_routes_local_when_affinity_present", async () => {
    const ctx = await makeEnv();
    ctx.local.decision = {
      route: "local",
      reason: "affinity",
      affinity: true,
      free_slots: 0,
      total_slots: 4,
      local_down: false,
      session_ref: "sess-affine",
    };
    const out = await chat(ctx, {});
    expect(out.status).toBe(200);
    expect(out.text).toContain("ok from local");
    expect(ctx.local.chats()).toHaveLength(1);
    expect(ctx.openrouter.chats()).toHaveLength(0);
  });

  it("test_preview_unreachable_defaults_local", async () => {
    const ctx = await makeEnv();
    ctx.local.setHandler(async ({ req, res, entry }) => {
      if (entry.path === "/route/preview") {
        json(res, 500, { error: "down" });
        return;
      }
      json(res, 200, {
        choices: [{ message: { content: "ok local fallback" } }],
      });
    });
    const out = await chat(ctx, {});
    expect(out.status).toBe(200);
    expect(out.text).toContain("ok local fallback");
    expect(ctx.openrouter.chats()).toHaveLength(0);
  });

  it("test_local_only_header_never_calls_cloud", async () => {
    const ctx = await makeEnv();
    ctx.local.decision = {
      route: "overflow",
      reason: "all_slots_busy",
      affinity: false,
      free_slots: 0,
      total_slots: 4,
      local_down: false,
      session_ref: "sess-private",
    };
    const out = await chat(ctx, {}, { "X-Caduceus-Privacy": "local-only" });
    expect(out.status).toBe(200);
    expect(out.text).toContain("ok from local");
    expect(ctx.local.chats()).toHaveLength(1);
    expect(ctx.openrouter.chats()).toHaveLength(0);
    expect(ctx.groq.chats()).toHaveLength(0);
    const previewReq = ctx.local.requests.find(
      (r) => r.path === "/route/preview",
    );
    expect(previewReq.headers["x-caduceus-privacy"]).toBeUndefined();
    expect(ctx.local.chats()[0].headers["x-caduceus-privacy"]).toBeUndefined();
  });

  it("test_local_only_explicit_cloud_rejected", async () => {
    const ctx = await makeEnv();
    const out = await chat(
      ctx,
      { model: "cloud-free-openrouter/free/model:free" },
      { "X-Caduceus-Privacy": "local-only" },
    );
    expect(out.status).toBe(422);
    expect(out.body.error.type).toBe("local_only_policy");
    expect(ctx.openrouter.chats()).toHaveLength(0);
    expect(ctx.local.chats()).toHaveLength(0);
  });

  it("test_local_only_local_down_returns_unavailable", async () => {
    const ctx = await makeEnv();
    ctx.local.decision = {
      route: "overflow",
      reason: "local_down",
      affinity: false,
      free_slots: 0,
      total_slots: 4,
      local_down: true,
      session_ref: "sess-down",
    };
    ctx.local.setHandler(async ({ res }) => {
      res.destroy();
    });
    const out = await chat(ctx, {}, { "X-Caduceus-Privacy": "local-only" });
    expect(out.status).toBe(503);
    expect(out.body.error.type).toMatch(/local/);
    expect(ctx.openrouter.chats()).toHaveLength(0);
  });

  it("test_unknown_privacy_header_value_rejected", async () => {
    const ctx = await makeEnv();
    const out = await chat(
      ctx,
      {},
      { "X-Caduceus-Privacy": "sometimes-cloud" },
    );
    expect(out.status).toBe(400);
    expect(out.body.error.type).toBe("invalid_privacy_policy");
    expect(ctx.local.chats()).toHaveLength(0);
    expect(ctx.openrouter.chats()).toHaveLength(0);
  });

  it("test_local_only_header_stripped_before_forward", async () => {
    const ctx = await makeEnv();
    ctx.local.decision = {
      route: "overflow",
      reason: "all_slots_busy",
      affinity: false,
      free_slots: 0,
      total_slots: 4,
      local_down: false,
      session_ref: "sess-strip",
    };
    const out = await chat(ctx, {}, { "X-Caduceus-Privacy": "" });
    expect(out.status).toBe(200);
    expect(
      ctx.openrouter.chats()[0].headers["x-caduceus-privacy"],
    ).toBeUndefined();
  });

  it("test_429_short_cooldown_then_next_lane", async () => {
    const ctx = await makeEnv();
    ctx.local.decision = {
      route: "overflow",
      reason: "all_slots_busy",
      affinity: false,
      free_slots: 0,
      total_slots: 4,
      local_down: false,
      session_ref: "sess-429",
    };
    const openrouterChat = async ({ res }) =>
      json(
        res,
        429,
        { error: { message: "slow down" } },
        { "retry-after": "1" },
      );
    ctx.openrouter.setHandler(async ({ res, entry }) => {
      if (entry.method === "GET") {
        json(res, 200, OPENROUTER_MODELS);
        return;
      }
      await openrouterChat({ res });
    });
    const first = await chat(ctx, {});
    expect(first.status).toBe(200);
    expect(first.text).toContain("ok from groq");
    expect(ctx.openrouter.chats()).toHaveLength(1);
    expect(ctx.groq.chats()).toHaveLength(1);
    // Cooldown persists: second overflow skips OpenRouter entirely.
    const second = await chat(ctx, {});
    expect(second.status).toBe(200);
    expect(second.text).toContain("ok from groq");
    expect(ctx.openrouter.chats()).toHaveLength(1);
    expect(ctx.groq.chats()).toHaveLength(2);
    const state = JSON.parse(readFileSync(ctx.proxy.config.state_file, "utf8"));
    expect(state.scopes["openrouter:global"]).toBeTruthy();
    expect(state.scopes["openrouter:global"].retryClass).toBe("rate_limit");
  });

  it("test_402_credit_error_falls_to_next_lane", async () => {
    const ctx = await makeEnv();
    ctx.local.decision = {
      route: "overflow",
      reason: "all_slots_busy",
      free_slots: 0,
      local_down: false,
      session_ref: "sess-402",
    };
    ctx.openrouter.setHandler(async ({ res, entry }) => {
      if (entry.method === "GET") {
        json(res, 200, OPENROUTER_MODELS);
        return;
      }
      json(res, 402, {
        error: {
          message: "Insufficient credits",
          metadata: { limit_source: "openrouter_credits" },
        },
      });
    });
    const out = await chat(ctx, {});
    expect(out.status).toBe(200);
    expect(out.text).toContain("ok from groq");
    const state = JSON.parse(readFileSync(ctx.proxy.config.state_file, "utf8"));
    expect(state.scopes["openrouter:global"].retryClass).toBe("credit");
  });

  it("test_no_retry_after_first_stream_byte", async () => {
    const ctx = await makeEnv();
    ctx.local.decision = {
      route: "overflow",
      reason: "all_slots_busy",
      free_slots: 0,
      local_down: false,
      session_ref: "sess-stream",
    };
    ctx.openrouter.setHandler(async ({ res, entry }) => {
      if (entry.method === "GET") {
        json(res, 200, OPENROUTER_MODELS);
        return;
      }
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "transfer-encoding": "chunked",
      });
      res.write("data: partial\n\n");
      setTimeout(() => res.destroy(), 10);
    });
    await expect(chat(ctx, { stream: true })).rejects.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(ctx.openrouter.chats()).toHaveLength(1);
    expect(ctx.groq.chats()).toHaveLength(0);
  });

  it("test_all_cloud_cooling_falls_back_to_local_queue", async () => {
    const ctx = await makeEnv();
    ctx.local.decision = {
      route: "overflow",
      reason: "all_slots_busy",
      free_slots: 0,
      local_down: false,
      session_ref: "sess-allcool",
    };
    for (const prov of [ctx.openrouter, ctx.groq]) {
      prov.setHandler(async ({ res, entry }) => {
        if (entry.method === "GET") {
          json(
            res,
            200,
            entry.path.startsWith("/v1/models") ? GROQ_MODELS : GROQ_MODELS,
          );
          return;
        }
        json(
          res,
          429,
          { error: { message: "limited" } },
          { "retry-after": "5" },
        );
      });
    }
    // Restore proper discovery docs after refreshAll (already done before handlers changed).
    const first = await chat(ctx, {});
    expect(first.status).toBe(200);
    expect(first.text).toContain("ok from local");
    expect(ctx.local.chats()).toHaveLength(1);
    expect(ctx.openrouter.chats()).toHaveLength(1);
    expect(ctx.groq.chats()).toHaveLength(1);
    const second = await chat(ctx, {});
    expect(second.status).toBe(200);
    expect(second.text).toContain("ok from local");
    expect(ctx.local.chats()).toHaveLength(2);
    expect(ctx.openrouter.chats()).toHaveLength(1);
    expect(ctx.groq.chats()).toHaveLength(1);
    expect(ctx.proxy.state.stats.local_fallbacks).toBe(2);
  });

  it("test_explicit_cloud_all_cooling_returns_503", async () => {
    const ctx = await makeEnv();
    ctx.openrouter.setHandler(async ({ res, entry }) => {
      if (entry.method === "GET") {
        json(res, 200, OPENROUTER_MODELS);
        return;
      }
      json(res, 429, { error: { message: "limited" } }, { "retry-after": "5" });
    });
    const first = await chat(ctx, {
      model: "cloud-free-openrouter/free/model:free",
    });
    expect(first.status).toBe(503);
    expect(first.body.error.type).toBe("overflow_unavailable");
    expect(ctx.openrouter.chats()).toHaveLength(1);
    expect(ctx.local.chats()).toHaveLength(0);
    const second = await chat(ctx, {
      model: "cloud-free-openrouter/free/model:free",
    });
    expect(second.status).toBe(503);
    expect(ctx.openrouter.chats()).toHaveLength(1);
  });

  it("test_model_404_marks_invalid_and_tries_next", async () => {
    const ctx = await makeEnv();
    ctx.local.decision = {
      route: "overflow",
      reason: "all_slots_busy",
      free_slots: 0,
      local_down: false,
      session_ref: "sess-404",
    };
    ctx.openrouter.setHandler(async ({ res, entry }) => {
      if (entry.method === "GET") {
        json(res, 200, OPENROUTER_MODELS);
        return;
      }
      if (entry.bodyJson?.model === "free/model:free") {
        json(res, 404, { error: { message: "model not found" } });
        return;
      }
      json(res, 200, {
        choices: [{ message: { content: "ok from second free model" } }],
      });
    });
    const out = await chat(ctx, {});
    expect(out.status).toBe(200);
    expect(out.text).toContain("ok from second free model");
    expect(ctx.openrouter.chats()).toHaveLength(2);
    expect(ctx.groq.chats()).toHaveLength(0);
    expect(
      ctx.proxy.state.cooldown.invalidModels["openrouter/free/model:free"],
    ).toBeTruthy();
  });

  it("test_discovery_stale_cache_retained_and_logs_contain_metadata_only", async () => {
    const ctx = await makeEnv();
    const cacheBefore = readFileSync(ctx.proxy.config.cache_file, "utf8");
    expect(cacheBefore).toContain("cloud-free-openrouter/free/model:free");
    expect(cacheBefore).not.toContain("or-secret-key-12345");
    expect(cacheBefore).not.toContain("groq-secret-key-67890");
    ctx.openrouter.setHandler(async ({ res }) => {
      json(res, 500, { error: "catalog down" });
    });
    ctx.groq.setHandler(async ({ res }) => {
      json(res, 500, { error: "catalog down" });
    });
    await ctx.proxy.refreshAll();
    const models = await fetch(`${ctx.base}/v1/models`).then((r) => r.json());
    expect(
      models.data.some((m) => m.id === "cloud-free-openrouter/free/model:free"),
    ).toBe(true);
    const status = await fetch(`${ctx.base}/overflow/status`).then((r) =>
      r.json(),
    );
    expect(status.providers.openrouter.stale).toBe(true);
    expect(status.providers.openrouter.error).toBe("HTTP 500");
    const statusText = JSON.stringify(status);
    expect(statusText).not.toContain("or-secret-key-12345");
    expect(statusText).not.toContain("groq-secret-key-67890");
    // exercise a request and verify logs/status never carry prompt or key
    ctx.local.decision = {
      route: "local",
      reason: "free_slot",
      free_slots: 1,
      total_slots: 4,
      local_down: false,
      session_ref: "sess-log",
    };
    await chat(ctx, {
      messages: [{ role: "user", content: "SUPER_SECRET_PROMPT_TEXT" }],
    });
    const logText = readFileSync(ctx.proxy.config.log_file, "utf8");
    expect(logText).not.toContain("SUPER_SECRET_PROMPT_TEXT");
    expect(logText).not.toContain("or-secret-key-12345");
    expect(logText).not.toContain("groq-secret-key-67890");
    // 0600 cache/state/log permissions
    expect(statSync(ctx.proxy.config.cache_file).mode & 0o077).toBe(0);
    if (existsSync(ctx.proxy.config.state_file)) {
      expect(statSync(ctx.proxy.config.state_file).mode & 0o077).toBe(0);
    }
  });

  it("responses API is explicitly deferred with 501", async () => {
    const ctx = await makeEnv();
    const res = await fetch(`${ctx.base}/v1/responses`, {
      method: "POST",
      body: "{}",
    });
    expect(res.status).toBe(501);
  });
});
