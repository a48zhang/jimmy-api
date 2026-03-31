const SERVER_NAME = "jimmy-openai-proxy";
const STATS_START = "<|stats|>";
const STATS_END = "<|/stats|>";
const textEncoder = new TextEncoder();

function getProcessEnv() {
  if (typeof process === "undefined" || !process.env) {
    return {};
  }

  return process.env;
}

function getConfig(env = {}) {
  const source = { ...getProcessEnv(), ...env };
  const defaultModel = source.DEFAULT_MODEL || "llama3.1-8B";

  return {
    apiKey: source.API_KEY || "",
    defaultModel,
    defaultTopK: Number(source.DEFAULT_TOP_K || 8),
    logRequests: source.LOG_REQUESTS !== "false",
    serverName: SERVER_NAME,
    supportedModels: Array.from(
      new Set(
        (source.SUPPORTED_MODELS || defaultModel)
          .split(",")
          .map((model) => model.trim())
          .filter(Boolean),
      ),
    ),
    upstreamTimeoutMs: Number(source.UPSTREAM_TIMEOUT_MS || 25000),
    upstreamUrl: source.JIMMY_UPSTREAM_URL || "https://chatjimmy.ai/api/chat",
  };
}

function logEvent(config, level, event, fields = {}) {
  if (!config.logRequests) {
    return;
  }

  const logger = console[level] || console.log;
  logger(JSON.stringify({
    ts: new Date().toISOString(),
    event,
    ...fields,
  }));
}

function createRequestContext(request) {
  return {
    requestId: request.headers.get("cf-ray") || crypto.randomUUID(),
    method: request.method,
    path: new URL(request.url).pathname,
    startedAt: Date.now(),
    userAgent: request.headers.get("user-agent") || "",
  };
}

function summarizeMessages(messages = []) {
  return {
    messageCount: Array.isArray(messages) ? messages.length : 0,
    roles: Array.isArray(messages)
      ? messages.map((message) => message?.role || "unknown")
      : [],
  };
}

function elapsedMs(ctx) {
  return Date.now() - ctx.startedAt;
}

function jsonResponse(status, payload, headers = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...headers,
    },
  });
}

function openAIErrorResponse(
  status,
  message,
  type = "invalid_request_error",
  code = null,
) {
  return jsonResponse(status, {
    error: {
      message,
      type,
      param: null,
      code,
    },
  });
}

function getBearerToken(headers) {
  const value = headers.get("authorization");
  if (!value || !value.startsWith("Bearer ")) {
    return "";
  }

  return value.slice("Bearer ".length).trim();
}

function authorizeRequest(request, config, ctx) {
  if (!config.apiKey) {
    return null;
  }

  if (getBearerToken(request.headers) === config.apiKey) {
    return null;
  }

  logEvent(config, "warn", "request.unauthorized", {
    requestId: ctx.requestId,
    method: ctx.method,
    path: ctx.path,
    durationMs: elapsedMs(ctx),
  });

  return openAIErrorResponse(
    401,
    "Invalid API key provided",
    "invalid_request_error",
    "invalid_api_key",
  );
}

async function readJsonBody(request) {
  const raw = await request.text();

  if (!raw) {
    return {};
  }

  try {
    return JSON.parse(raw);
  } catch {
    throw new Error("Invalid JSON body");
  }
}

function normalizeMessages(messages = []) {
  const systemParts = [];
  const chatMessages = [];

  for (const message of messages) {
    if (!message || typeof message !== "object") {
      continue;
    }

    const role = typeof message.role === "string" ? message.role : "user";
    const content = extractTextContent(message.content);

    if (!content) {
      continue;
    }

    if (role === "system") {
      systemParts.push(content);
      continue;
    }

    chatMessages.push({ role, content });
  }

  return {
    systemPrompt: systemParts.join("\n\n"),
    messages: chatMessages,
  };
}

function extractTextContent(content) {
  if (typeof content === "string") {
    return content;
  }

  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (!part || typeof part !== "object") {
          return "";
        }

        if (part.type === "text" && typeof part.text === "string") {
          return part.text;
        }

        if (part.type === "input_text" && typeof part.text === "string") {
          return part.text;
        }

        return "";
      })
      .filter(Boolean)
      .join("\n");
  }

  return "";
}

function buildUpstreamPayload(body, config) {
  const { systemPrompt, messages } = normalizeMessages(body.messages);
  const selectedModel = body.model || config.defaultModel;

  return {
    messages,
    chatOptions: {
      selectedModel,
      systemPrompt,
      topK: Number.isFinite(body.top_k) ? body.top_k : config.defaultTopK,
    },
    attachment: null,
  };
}

function estimateTokens(text) {
  if (!text) {
    return 0;
  }

  return Math.max(1, Math.ceil(text.length / 4));
}

function buildUsage(stats, promptText, completionText) {
  if (stats && Number.isFinite(stats.prefill_tokens) && Number.isFinite(stats.decode_tokens)) {
    return {
      prompt_tokens: stats.prefill_tokens,
      completion_tokens: stats.decode_tokens,
      total_tokens: Number.isFinite(stats.total_tokens)
        ? stats.total_tokens
        : stats.prefill_tokens + stats.decode_tokens,
    };
  }

  const promptTokens = estimateTokens(promptText);
  const completionTokens = estimateTokens(completionText);

  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
  };
}

function buildPromptText(messages, systemPrompt) {
  const lines = [];

  if (systemPrompt) {
    lines.push(`system:${systemPrompt}`);
  }

  for (const message of messages) {
    lines.push(`${message.role}:${message.content}`);
  }

  return lines.join("\n");
}

function parseUpstreamText(rawText) {
  const startIndex = rawText.indexOf(STATS_START);

  if (startIndex === -1) {
    return {
      content: rawText.trim(),
      stats: null,
    };
  }

  const endIndex = rawText.indexOf(STATS_END, startIndex + STATS_START.length);
  const content = rawText.slice(0, startIndex).trim();

  if (endIndex === -1) {
    return { content, stats: null };
  }

  const statsRaw = rawText.slice(startIndex + STATS_START.length, endIndex);

  try {
    return {
      content,
      stats: JSON.parse(statsRaw),
    };
  } catch {
    return {
      content,
      stats: null,
    };
  }
}

function createChatCompletionResponse({ model, content, stats, promptText }) {
  const created = stats && Number.isFinite(stats.created_at)
    ? Math.floor(stats.created_at)
    : Math.floor(Date.now() / 1000);

  return {
    id: `chatcmpl_${crypto.randomUUID().replaceAll("-", "")}`,
    object: "chat.completion",
    created,
    model,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content,
        },
        logprobs: null,
        finish_reason: "stop",
      },
    ],
    usage: buildUsage(stats, promptText, content),
  };
}

function enqueueSse(controller, payload) {
  controller.enqueue(textEncoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
}

function createStreamParser({ onText, onStats, onDone }) {
  let buffer = "";
  let inStats = false;

  return {
    push(chunk) {
      buffer += chunk;

      while (buffer) {
        if (!inStats) {
          const markerIndex = buffer.indexOf(STATS_START);

          if (markerIndex !== -1) {
            const visible = buffer.slice(0, markerIndex);
            if (visible) {
              onText(visible);
            }
            buffer = buffer.slice(markerIndex + STATS_START.length);
            inStats = true;
            continue;
          }

          const safeLength = Math.max(0, buffer.length - (STATS_START.length - 1));
          if (safeLength > 0) {
            onText(buffer.slice(0, safeLength));
            buffer = buffer.slice(safeLength);
          }
          break;
        }

        const markerIndex = buffer.indexOf(STATS_END);
        if (markerIndex === -1) {
          break;
        }

        const statsRaw = buffer.slice(0, markerIndex);
        onStats(statsRaw);
        buffer = buffer.slice(markerIndex + STATS_END.length);
        inStats = false;
      }
    },
    flush() {
      if (!inStats && buffer) {
        onText(buffer);
      }
      onDone();
    },
  };
}

function parseUpstreamErrorMessage(responseText, fallbackMessage) {
  try {
    const parsed = JSON.parse(responseText);
    if (parsed && typeof parsed.error === "string") {
      return parsed.error;
    }
  } catch {
    // Ignore JSON parse failures and fall back to plain text.
  }

  const trimmed = responseText.trim();
  return trimmed || fallbackMessage || "Upstream request failed";
}

async function fetchUpstream(upstreamPayload, config, ctx) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort("upstream_timeout"), config.upstreamTimeoutMs);

  logEvent(config, "log", "upstream.request.start", {
    requestId: ctx.requestId,
    upstreamUrl: config.upstreamUrl,
    model: upstreamPayload.chatOptions.selectedModel,
    stream: ctx.stream,
    messageCount: upstreamPayload.messages.length,
    timeoutMs: config.upstreamTimeoutMs,
  });

  try {
    const response = await fetch(config.upstreamUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
      },
      body: JSON.stringify(upstreamPayload),
      signal: controller.signal,
    });

    logEvent(config, "log", "upstream.request.response", {
      requestId: ctx.requestId,
      upstreamStatus: response.status,
      contentType: response.headers.get("content-type") || "",
      durationMs: elapsedMs(ctx),
    });

    return response;
  } catch (error) {
    const isTimeout = error?.name === "AbortError" || error === "upstream_timeout";
    logEvent(config, isTimeout ? "warn" : "error", "upstream.request.error", {
      requestId: ctx.requestId,
      durationMs: elapsedMs(ctx),
      errorName: error?.name || "Error",
      errorMessage: error?.message || String(error),
      timeoutMs: config.upstreamTimeoutMs,
      isTimeout,
    });
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

async function handleNonStreamChat(body, config, ctx) {
  const upstreamPayload = buildUpstreamPayload(body, config);
  const promptText = buildPromptText(
    upstreamPayload.messages,
    upstreamPayload.chatOptions.systemPrompt,
  );

  let upstreamResponse;
  try {
    upstreamResponse = await fetchUpstream(upstreamPayload, config, ctx);
  } catch (error) {
    const isTimeout = error?.name === "AbortError" || error === "upstream_timeout";
    const message = isTimeout
      ? `Upstream request timed out after ${config.upstreamTimeoutMs}ms`
      : `Upstream request failed: ${error.message}`;
    return openAIErrorResponse(isTimeout ? 504 : 502, message, "api_error");
  }

  const responseText = await upstreamResponse.text();

  if (!upstreamResponse.ok) {
    const message = parseUpstreamErrorMessage(responseText, upstreamResponse.statusText);
    logEvent(config, "warn", "request.upstream_error", {
      requestId: ctx.requestId,
      method: ctx.method,
      path: ctx.path,
      upstreamStatus: upstreamResponse.status,
      durationMs: elapsedMs(ctx),
      message,
    });
    return openAIErrorResponse(upstreamResponse.status, message, "api_error");
  }

  const { content, stats } = parseUpstreamText(responseText);
  logEvent(config, "log", "request.complete", {
    requestId: ctx.requestId,
    method: ctx.method,
    path: ctx.path,
    model: upstreamPayload.chatOptions.selectedModel,
    stream: false,
    durationMs: elapsedMs(ctx),
    usage: buildUsage(stats, promptText, content),
  });
  return jsonResponse(
    200,
    createChatCompletionResponse({
      model: upstreamPayload.chatOptions.selectedModel,
      content,
      stats,
      promptText,
    }),
  );
}

async function handleStreamChat(body, config, ctx) {
  const upstreamPayload = buildUpstreamPayload(body, config);
  const promptText = buildPromptText(
    upstreamPayload.messages,
    upstreamPayload.chatOptions.systemPrompt,
  );
  const includeUsage = body.stream_options?.include_usage === true;

  let upstreamResponse;
  try {
    upstreamResponse = await fetchUpstream(upstreamPayload, config, ctx);
  } catch (error) {
    const isTimeout = error?.name === "AbortError" || error === "upstream_timeout";
    const message = isTimeout
      ? `Upstream request timed out after ${config.upstreamTimeoutMs}ms`
      : `Upstream request failed: ${error.message}`;
    return openAIErrorResponse(isTimeout ? 504 : 502, message, "api_error");
  }

  if (!upstreamResponse.ok || !upstreamResponse.body) {
    const responseText = await upstreamResponse.text();
    const message = parseUpstreamErrorMessage(responseText, upstreamResponse.statusText);
    logEvent(config, "warn", "request.upstream_error", {
      requestId: ctx.requestId,
      method: ctx.method,
      path: ctx.path,
      upstreamStatus: upstreamResponse.status || 0,
      durationMs: elapsedMs(ctx),
      message,
    });
    return openAIErrorResponse(upstreamResponse.status || 502, message, "api_error");
  }

  const completionId = `chatcmpl_${crypto.randomUUID().replaceAll("-", "")}`;
  const created = Math.floor(Date.now() / 1000);
  const model = upstreamPayload.chatOptions.selectedModel;
  const emittedChunks = [];
  let chunkCount = 0;

  const stream = new ReadableStream({
    async start(controller) {
      let stats = null;
      const decoder = new TextDecoder();
      const reader = upstreamResponse.body.getReader();

      enqueueSse(controller, {
        id: completionId,
        object: "chat.completion.chunk",
        created,
        model,
        choices: [
          {
            index: 0,
            delta: { role: "assistant" },
            finish_reason: null,
          },
        ],
      });

      const parser = createStreamParser({
        onText(text) {
          if (!text) {
            return;
          }

          emittedChunks.push(text);
          chunkCount += 1;
          enqueueSse(controller, {
            id: completionId,
            object: "chat.completion.chunk",
            created,
            model,
            choices: [
              {
                index: 0,
                delta: { content: text },
                finish_reason: null,
              },
            ],
          });
        },
        onStats(statsRaw) {
          try {
            stats = JSON.parse(statsRaw);
          } catch {
            stats = null;
          }
        },
        onDone() {
          const completionText = emittedChunks.join("");
          const usage = buildUsage(stats, promptText, completionText);
          enqueueSse(controller, {
            id: completionId,
            object: "chat.completion.chunk",
            created,
            model,
            choices: [
              {
                index: 0,
                delta: {},
                finish_reason: "stop",
              },
            ],
          });

          if (includeUsage) {
            enqueueSse(controller, {
              id: completionId,
              object: "chat.completion.chunk",
              created,
              model,
              choices: [],
              usage,
            });
          }

          logEvent(config, "log", "request.complete", {
            requestId: ctx.requestId,
            method: ctx.method,
            path: ctx.path,
            model,
            stream: true,
            durationMs: elapsedMs(ctx),
            chunkCount,
            usage,
          });

          controller.enqueue(textEncoder.encode("data: [DONE]\n\n"));
          controller.close();
        },
      });

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            break;
          }

          parser.push(decoder.decode(value, { stream: true }));
        }

        const trailing = decoder.decode();
        if (trailing) {
          parser.push(trailing);
        }
        parser.flush();
      } catch (error) {
        logEvent(config, "error", "stream.forward.error", {
          requestId: ctx.requestId,
          durationMs: elapsedMs(ctx),
          errorName: error?.name || "Error",
          errorMessage: error?.message || String(error),
          chunkCount,
        });
        controller.error(error);
      } finally {
        reader.releaseLock();
      }
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
    },
  });
}

function handleModels(config) {
  return jsonResponse(200, {
    object: "list",
    data: config.supportedModels.map((model) => ({
      id: model,
      object: "model",
      created: 0,
      owned_by: config.serverName,
    })),
  });
}

function handleHealth(config) {
  return jsonResponse(200, {
    ok: true,
    upstream: config.upstreamUrl,
    defaultModel: config.defaultModel,
  });
}

export async function handleRequest(request, env = {}) {
  const config = getConfig(env);
  const url = new URL(request.url);
  const ctx = createRequestContext(request);

  logEvent(config, "log", "request.start", {
    requestId: ctx.requestId,
    method: ctx.method,
    path: ctx.path,
    userAgent: ctx.userAgent,
  });

  if (request.method === "GET" && url.pathname === "/health") {
    const response = handleHealth(config);
    logEvent(config, "log", "request.complete", {
      requestId: ctx.requestId,
      method: ctx.method,
      path: ctx.path,
      status: response.status,
      durationMs: elapsedMs(ctx),
    });
    return response;
  }

  if (request.method === "GET" && url.pathname === "/v1/models") {
    const authError = authorizeRequest(request, config, ctx);
    if (authError) {
      return authError;
    }

    const response = handleModels(config);
    logEvent(config, "log", "request.complete", {
      requestId: ctx.requestId,
      method: ctx.method,
      path: ctx.path,
      status: response.status,
      durationMs: elapsedMs(ctx),
      modelCount: config.supportedModels.length,
    });
    return response;
  }

  if (request.method === "POST" && url.pathname === "/v1/chat/completions") {
    const authError = authorizeRequest(request, config, ctx);
    if (authError) {
      return authError;
    }

    let body;
    try {
      body = await readJsonBody(request);
    } catch (error) {
      logEvent(config, "warn", "request.bad_json", {
        requestId: ctx.requestId,
        method: ctx.method,
        path: ctx.path,
        durationMs: elapsedMs(ctx),
        errorMessage: error.message,
      });
      return openAIErrorResponse(400, error.message);
    }

    ctx.stream = body.stream === true;
    logEvent(config, "log", "request.chat.parsed", {
      requestId: ctx.requestId,
      method: ctx.method,
      path: ctx.path,
      model: body.model || config.defaultModel,
      stream: ctx.stream,
      ...summarizeMessages(body.messages),
    });

    if (!body.model && !config.defaultModel) {
      logEvent(config, "warn", "request.validation_failed", {
        requestId: ctx.requestId,
        method: ctx.method,
        path: ctx.path,
        durationMs: elapsedMs(ctx),
        reason: "model is required",
      });
      return openAIErrorResponse(400, "model is required");
    }

    if (!Array.isArray(body.messages) || body.messages.length === 0) {
      logEvent(config, "warn", "request.validation_failed", {
        requestId: ctx.requestId,
        method: ctx.method,
        path: ctx.path,
        durationMs: elapsedMs(ctx),
        reason: "messages must be a non-empty array",
      });
      return openAIErrorResponse(400, "messages must be a non-empty array");
    }

    if (body.stream) {
      return handleStreamChat(body, config, ctx);
    }

    return handleNonStreamChat(body, config, ctx);
  }

  logEvent(config, "warn", "request.not_found", {
    requestId: ctx.requestId,
    method: ctx.method,
    path: ctx.path,
    durationMs: elapsedMs(ctx),
  });
  return openAIErrorResponse(404, "Not found", "invalid_request_error", "not_found");
}
