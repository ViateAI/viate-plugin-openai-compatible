import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { describe, it } from "node:test";
import { silentPluginLogger, type ProviderConnection, type ProviderHandler } from "@viateai/sdk";
import {
  chatCompletions,
  embeddings,
  listModels,
  normalizeCredentials,
  parseCredentials,
  plugin,
  resolveUpstream,
  responses,
} from "./index.js";

describe("openai-compatible plugin", () => {
  it("registers one provider with credential metadata", async () => {
    let handler: ProviderHandler | undefined;
    await plugin.register({
      registerProvider(registered) {
        handler = registered;
      },
      log: silentPluginLogger(),
    });
    assert.equal(handler?.id, "openai-compatible");
    assert.deepEqual(handler?.credentialsForm, [
      { key: "baseUrl", label: "Base URL", kind: "url", required: true },
      { key: "apiKey", label: "API Key", kind: "secret" },
    ]);
    assert.equal(typeof handler?.responses, "function");
    const extended = handler as ProviderHandler & {
      connectionSettings?: Array<{ key: string; kind: string; defaultValue: string }>;
      resolveUpstream?: typeof resolveUpstream;
    };
    assert.equal(extended.connectionSettings?.[0]?.key, "upstreamProvider");
    assert.equal(extended.connectionSettings?.[0]?.kind, "string");
    assert.equal(extended.connectionSettings?.[0]?.defaultValue, "");
    assert.equal(typeof extended.resolveUpstream, "function");
  });

  it("resolves upstream identity from normalized Base URL host/port and supports settings override", () => {
    const resolve = (baseUrl: string | null, settings: Record<string, unknown> = {}) =>
      resolveUpstream({
        connectionId: "c1",
        providerId: "openai-compatible",
        credentials: baseUrl === null ? null : { baseUrl, apiKey: "secret-should-not-leak" },
        settings,
      });

    // Normalized full hostname (keeps subdomains, strips default ports, userinfo, path, query, hash)
    assert.deepEqual(
      resolve("https://user:pass@API.DeepSeek.COM:443/v1/chat?foo=bar#frag"),
      { id: "api.deepseek.com", label: "api.deepseek.com" },
    );
    assert.deepEqual(resolve("http://sub.gateway.example.com:80/openai"), {
      id: "sub.gateway.example.com",
      label: "sub.gateway.example.com",
    });
    // Non-default port preserved and distinct from default port
    assert.deepEqual(resolve("https://api.deepseek.com:8443/v1"), {
      id: "api.deepseek.com:8443",
      label: "api.deepseek.com:8443",
    });
    assert.deepEqual(resolve("http://[::1]:11434/v1"), {
      id: "[::1]:11434",
      label: "[::1]:11434",
    });
    // Trailing DNS dot normalized
    assert.deepEqual(resolve("https://api.deepseek.com./v1"), {
      id: "api.deepseek.com",
      label: "api.deepseek.com",
    });

    // Manual override splits same-host connections or merges different-host connections
    assert.deepEqual(resolve("https://gateway.example.com/team-a/v1", { upstreamProvider: "Team-A" }), {
      id: "team-a",
      label: "Team-A",
    });
    assert.deepEqual(resolve("https://mirror.example.com/v1", { upstreamProvider: "api.deepseek.com" }), {
      id: "api.deepseek.com",
      label: "api.deepseek.com",
    });
    // Blank/whitespace override restores Base URL derivation
    assert.deepEqual(resolve("https://api.deepseek.com/v1", { upstreamProvider: "   " }), {
      id: "api.deepseek.com",
      label: "api.deepseek.com",
    });

    // Unresolved / malformed inputs fail closed (null)
    assert.equal(resolve(null), null);
    assert.equal(resolve("ftp://api.example.com/v1"), null);
    assert.equal(resolve("not-a-valid-url"), null);
    assert.equal(resolve("https://api.example.com/v1", { upstreamProvider: "bad\nline" }), null);
  });

  it("parses and normalizes plugin-owned credentials", () => {
    assert.deepEqual(parseCredentials("https://api.example/v1"), {
      baseUrl: "https://api.example/v1",
    });
    assert.deepEqual(normalizeCredentials({
      baseUrl: " https://api.example/v1/ ",
      apiKey: " secret ",
    }), {
      credentials: { baseUrl: "https://api.example/v1", apiKey: "secret" },
      displayLabel: "api.example",
    });
    assert.throws(() => normalizeCredentials({ baseUrl: "file:///tmp/socket" }), /http or https/);
  });

  it("passes through a non-stream JSON completion", async () => {
    const body = { id: "chatcmpl-1", object: "chat.completion", choices: [] };
    const server = await listen(async (req, res) => {
      assert.equal(req.method, "POST");
      assert.equal(req.url, "/v1/chat/completions");
      assert.equal(req.headers.authorization, "Bearer test-key");
      assert.equal(req.headers["openai-beta"], "assistants=v2");
      const payload = JSON.parse(await readBody(req)) as { model: string };
      assert.equal(payload.model, "demo");
      res.writeHead(200, { "content-type": "application/json", "x-private": "no" });
      res.end(JSON.stringify(body));
    });
    try {
      const result = await chatCompletions(
        { body: { model: "demo", messages: [] }, headers: { "openai-beta": "assistants=v2" } },
        connection(server.url, "test-key"),
      );
      assert.equal(result.status, 200);
      assert.match(result.headers["content-type"] ?? "", /application\/json/);
      assert.equal(result.headers["x-private"], undefined);
      assert.deepEqual(JSON.parse(await readStream(result.body)), body);
    } finally {
      await server.close();
    }
  });

  it("passes through an SSE stream", async () => {
    const frames = ["data: {\"choices\":[{\"delta\":{\"content\":\"hi\"}}]}\n\n", "data: [DONE]\n\n"];
    const server = await listen((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const frame of frames) {
        res.write(frame);
      }
      res.end();
    });
    try {
      const result = await chatCompletions(
        { body: { model: "demo", stream: true, messages: [] }, headers: {} },
        connection(server.url),
      );
      assert.equal(result.status, 200);
      assert.match(result.headers["content-type"] ?? "", /text\/event-stream/);
      assert.equal(await readStream(result.body), frames.join(""));
    } finally {
      await server.close();
    }
  });

  it("propagates upstream HTTP errors", async () => {
    const server = await listen((_req, res) => {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "invalid api key", type: "invalid_request_error" } }));
    });
    try {
      const result = await chatCompletions(
        { body: { model: "demo", messages: [] }, headers: {} },
        connection(server.url, "bad"),
      );
      assert.equal(result.status, 401);
      const payload = JSON.parse(await readStream(result.body)) as { error: { message: string } };
      assert.equal(payload.error.message, "invalid api key");
    } finally {
      await server.close();
    }
  });

  it("aborts the upstream request when the signal fires", async () => {
    const { promise: aborted, resolve: resolveAborted } = Promise.withResolvers<void>();
    const { promise: received, resolve: resolveReceived } = Promise.withResolvers<void>();
    const server = await listen((req, res) => {
      resolveReceived();
      const markAborted = () => resolveAborted();
      req.on("aborted", markAborted);
      req.on("close", markAborted);
      res.writeHead(200, { "content-type": "text/event-stream" });
    });
    const abort = new AbortController();
    try {
      const pending = chatCompletions(
        { body: { model: "demo", stream: true, messages: [] }, headers: {}, signal: abort.signal },
        connection(server.url),
      );
      await received;
      abort.abort();
      await assert.rejects(pending, (error: unknown) => {
        assert.equal(error instanceof Error && error.name === "AbortError", true);
        return true;
      });
      await aborted;
    } finally {
      await server.close();
    }
  });

  it("passes through models, embeddings, and responses", async () => {
    const paths: string[] = [];
    const server = await listen(async (req, res) => {
      paths.push(`${req.method} ${req.url}`);
      const requestBody = await readBody(req);
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url === "/v1/models") {
        res.end(JSON.stringify({ object: "list", data: [{ id: "demo" }] }));
        return;
      }
      res.end(requestBody || "{}");
    });
    try {
      const models = await listModels({ headers: {} }, connection(server.url));
      assert.deepEqual(models, {
        object: "list",
        data: [{ id: "demo", object: "model" }],
      });
      const embedded = await embeddings(
        { body: { input: "hello" }, headers: {} },
        connection(server.url),
      );
      assert.equal(embedded.status, 200);
      await readStream(embedded.body);
      const replied = await responses(
        { body: { model: "demo", input: "hello" }, headers: {} },
        connection(server.url),
      );
      assert.equal(replied.status, 200);
      await readStream(replied.body);
      assert.deepEqual(paths, ["GET /v1/models", "POST /v1/embeddings", "POST /v1/responses"]);
    } finally {
      await server.close();
    }
  });

  it("falls back to TEI /info on 404 or 405 with Bearer auth and prefers served_model_name", async () => {
    const seen: Array<{ url: string; auth: string | undefined }> = [];
    const server = await listen((req, res) => {
      seen.push({ url: req.url ?? "", auth: req.headers.authorization });
      if (req.url === "/v1/models" || req.url === "/prefix/v1/models") {
        res.writeHead(seen.length === 1 ? 404 : 405, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
        return;
      }
      if (req.url === "/info" || req.url === "/prefix/info") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          model_id: "/data/model",
          served_model_name: "BAAI/bge-small-zh-v1.5",
          model_type: { embedding: { pooling: "cls" } },
          max_input_length: 512,
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    try {
      const rootModels = await listModels({ headers: {} }, connection(server.url, "embed-key"));
      assert.deepEqual(rootModels, {
        object: "list",
        data: [{ id: "BAAI/bge-small-zh-v1.5", object: "model", context_length: 512 }],
      });
      const v1Models = await listModels({ headers: {} }, connection(`${server.url}/v1`, "embed-key"));
      assert.deepEqual(v1Models, {
        object: "list",
        data: [{ id: "BAAI/bge-small-zh-v1.5", object: "model", context_length: 512 }],
      });
      const prefixModels = await listModels({ headers: {} }, connection(`${server.url}/prefix/v1`, "embed-key"));
      assert.deepEqual(prefixModels, {
        object: "list",
        data: [{ id: "BAAI/bge-small-zh-v1.5", object: "model", context_length: 512 }],
      });
      assert.deepEqual(seen, [
        { url: "/v1/models", auth: "Bearer embed-key" },
        { url: "/info", auth: "Bearer embed-key" },
        { url: "/v1/models", auth: "Bearer embed-key" },
        { url: "/info", auth: "Bearer embed-key" },
        { url: "/prefix/v1/models", auth: "Bearer embed-key" },
        { url: "/prefix/info", auth: "Bearer embed-key" },
      ]);
    } finally {
      await server.close();
    }
  });

  it("supports TEI /info with model_id + model_type and rejects non-TEI /info payloads", async () => {
    let mode: "model-id" | "non-tei" = "model-id";
    const server = await listen((req, res) => {
      if (req.url === "/v1/models") {
        res.writeHead(404);
        res.end("missing");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      if (mode === "model-id") {
        res.end(JSON.stringify({ model_id: "BAAI/bge-m3", model_type: { embedding: {} }, max_input_length: 8192 }));
      } else {
        res.end(JSON.stringify({ status: "ok", version: "1.2.3" }));
      }
    });
    try {
      const models = await listModels({ headers: {} }, connection(server.url));
      assert.deepEqual(models, {
        object: "list",
        data: [{ id: "BAAI/bge-m3", object: "model", context_length: 8192 }],
      });
      mode = "non-tei";
      await assert.rejects(
        () => listModels({ headers: {} }, connection(server.url)),
        (error: unknown) =>
          error instanceof Error &&
          /upstream models request failed \(404\)/.test(error.message) &&
          (error as { statusCode?: number }).statusCode === 502,
      );
    } finally {
      await server.close();
    }
  });

  it("does not fall back to /info on 401 or 500 from /v1/models", async () => {
    const seen: string[] = [];
    let status = 401;
    const server = await listen((req, res) => {
      seen.push(req.url ?? "");
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "fail" }));
    });
    try {
      await assert.rejects(
        () => listModels({ headers: {} }, connection(server.url, "bad-key")),
        /upstream models request failed \(401\)/,
      );
      status = 500;
      await assert.rejects(
        () => listModels({ headers: {} }, connection(server.url, "bad-key")),
        /upstream models request failed \(500\)/,
      );
      assert.deepEqual(seen, ["/v1/models", "/v1/models"]);
    } finally {
      await server.close();
    }
  });

  it("relays session, client identity, and Codex sticky headers on responses and chatCompletions while blocking private headers", async () => {
    const seen: Array<{ url: string; headers: Record<string, string | string[] | undefined> }> = [];
    const server = await listen(async (req, res) => {
      seen.push({ url: req.url ?? "", headers: req.headers });
      await readBody(req);
      res.writeHead(200, {
        "content-type": "application/json",
        "cache-control": "no-store",
        "retry-after": "5",
        "x-codex-turn-state": "upstream-turn-state",
        "x-private": "upstream-leak",
        "set-cookie": "sid=leak",
      });
      res.end(JSON.stringify({ id: "ok" }));
    });
    try {
      const inbound = {
        "anthropic-beta": "tools-2024",
        "anthropic-version": "2023-06-01",
        "openai-beta": "assistants=v2",
        "session-id": "sess-1",
        session_id: "sess-1-legacy",
        "x-session-id": "sess-1-x",
        "x-session-affinity": "affinity-1",
        conversation_id: "conv-1",
        "conversation-id": "conv-1-hyphen",
        "thread-id": "thread-1",
        "x-client-request-id": "req-1",
        originator: "codex_exec",
        version: "0.171.0",
        "user-agent": "codex_exec/0.171.0",
        "x-codex-turn-state": "client-turn-state",
        "x-codex-turn-metadata": "{\"turn\":1}",
        "x-codex-window-id": "thread-1:0",
        "x-openai-internal-codex-responses-lite": "true",
        authorization: "Bearer client-secret",
        cookie: "viate_admin=secret",
        "x-private": "client-leak",
      };

      const expected = {
        "anthropic-beta": "tools-2024",
        "anthropic-version": "2023-06-01",
        "openai-beta": "assistants=v2",
        "session-id": "sess-1",
        session_id: "sess-1-legacy",
        "x-session-id": "sess-1-x",
        "x-session-affinity": "affinity-1",
        conversation_id: "conv-1",
        "conversation-id": "conv-1-hyphen",
        "thread-id": "thread-1",
        "x-client-request-id": "req-1",
        originator: "codex_exec",
        version: "0.171.0",
        "user-agent": "codex_exec/0.171.0",
        "x-codex-turn-state": "client-turn-state",
        "x-codex-turn-metadata": "{\"turn\":1}",
        "x-codex-window-id": "thread-1:0",
        "x-openai-internal-codex-responses-lite": "true",
      };

      for (const [fn, path] of [
        [responses, "/v1/responses"],
        [chatCompletions, "/v1/chat/completions"],
      ] as const) {
        const result = await fn(
          { body: { model: "demo", input: "hello", messages: [] }, headers: inbound },
          connection(server.url, "upstream-key"),
        );
        assert.equal(result.status, 200);
        await readStream(result.body);
        assert.equal(result.headers["content-type"], "application/json");
        assert.equal(result.headers["cache-control"], "no-store");
        assert.equal(result.headers["retry-after"], "5");
        assert.equal(result.headers["x-codex-turn-state"], "upstream-turn-state");
        assert.equal(result.headers["x-private"], undefined);
        assert.equal(result.headers["set-cookie"], undefined);

        const request = seen.at(-1);
        assert.equal(request?.url, path);
        assert.equal(request?.headers.authorization, "Bearer upstream-key");
        assert.equal(request?.headers.cookie, undefined);
        assert.equal(request?.headers["x-private"], undefined);
        for (const [name, value] of Object.entries(expected)) {
          assert.equal(request?.headers[name], value, `expected ${name} to pass through on ${path}`);
        }
      }
    } finally {
      await server.close();
    }
  });

  it("drops Connection-nominated hop-by-hop headers in both directions while keeping unnominated headers", async () => {
    let seenHeaders: Record<string, string | string[] | undefined> = {};
    const server = await listen(async (req, res) => {
      seenHeaders = req.headers;
      await readBody(req);
      res.writeHead(200, {
        connection: "close, X-Codex-Turn-State",
        "content-type": "application/json",
        "retry-after": "6",
        "x-codex-turn-state": "drop-upstream-state",
      });
      res.end(JSON.stringify({ id: "ok" }));
    });
    try {
      const result = await responses(
        {
          body: { model: "demo", input: "hello" },
          headers: {
            Connection: "close, Session-Id",
            "session-id": "fixture-local",
            "thread-id": "keep-thread",
          },
        },
        connection(server.url, "upstream-key"),
      );
      assert.equal(result.status, 200);
      await readStream(result.body);
      assert.equal(seenHeaders["session-id"], undefined);
      assert.equal(seenHeaders["thread-id"], "keep-thread");
      assert.equal(result.headers["x-codex-turn-state"], undefined);
      assert.equal(result.headers["retry-after"], "6");
    } finally {
      await server.close();
    }
  });
});

function connection(baseUrl: string, apiKey?: string): ProviderConnection {
  return {
    connectionId: "c1",
    providerId: "openai-compatible",
    credentials: { baseUrl, ...(apiKey ? { apiKey } : {}) },
  };
}

type TestServer = {
  url: string;
  close(): Promise<void>;
};

function listen(
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
): Promise<TestServer> {
  const { promise, resolve, reject } = Promise.withResolvers<TestServer>();
  const server: Server = createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch((error: unknown) => {
      res.statusCode = 500;
      res.end(error instanceof Error ? error.message : String(error));
    });
  });
  server.listen(0, "127.0.0.1", () => {
    const address = server.address();
    if (!address || typeof address === "string") {
      reject(new Error("expected tcp address"));
      return;
    }
    resolve({
      url: `http://127.0.0.1:${address.port}`,
      close() {
        const { promise: closed, resolve: done } = Promise.withResolvers<void>();
        server.closeAllConnections();
        server.close(() => done());
        return closed;
      },
    });
  });
  server.on("error", reject);
  return promise;
}

function readBody(req: IncomingMessage): Promise<string> {
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  const chunks: Buffer[] = [];
  req.on("data", (chunk: Buffer) => {
    chunks.push(chunk);
  });
  req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  req.on("error", reject);
  return promise;
}

async function readStream(body: ReadableStream<Uint8Array> | null): Promise<string> {
  assert.ok(body);
  return Buffer.from(await new Response(body).arrayBuffer()).toString("utf8");
}
