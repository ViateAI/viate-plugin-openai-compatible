import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { describe, it } from "node:test";
import type { ProviderConnection } from "@viateai/sdk";
import { chatCompletions, embeddings, listModels, responses } from "./index.js";

describe("openai-compatible responses session-id fallback", () => {
  it("falls back in priority order x-session-id -> session_id -> body.prompt_cache_key while keeping original headers", async () => {
    const seen: Array<{ headers: Record<string, string | string[] | undefined>; body: string }> = [];
    const server = await listen(async (req, res) => {
      seen.push({ headers: req.headers, body: await readBody(req) });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "resp_ok" }));
    });
    try {
      const cases: Array<{
        name: string;
        headers: Record<string, string>;
        body: Record<string, unknown>;
        expectedSessionId: string;
        expectedXSessionId: string | undefined;
        expectedSessionUnderscore: string | undefined;
      }> = [
        {
          name: "prefers x-session-id over session_id and prompt_cache_key",
          headers: {
            "X-Session-Id": "  omp-x-session  ",
            session_id: "legacy-session",
            "user-agent": "omp/19.6.0",
          },
          body: { model: "demo", input: "hi", prompt_cache_key: "body-cache-key" },
          expectedSessionId: "omp-x-session",
          expectedXSessionId: "omp-x-session",
          expectedSessionUnderscore: "legacy-session",
        },
        {
          name: "prefers session_id over prompt_cache_key when x-session-id is absent",
          headers: {
            session_id: "legacy-session",
            "user-agent": "omp/19.6.0",
          },
          body: { model: "demo", input: "hi", prompt_cache_key: "body-cache-key" },
          expectedSessionId: "legacy-session",
          expectedXSessionId: undefined,
          expectedSessionUnderscore: "legacy-session",
        },
        {
          name: "uses body.prompt_cache_key when session headers are absent",
          headers: {
            "user-agent": "omp/19.6.0",
          },
          body: { model: "demo", input: "hi", prompt_cache_key: "body-cache-key" },
          expectedSessionId: "body-cache-key",
          expectedXSessionId: undefined,
          expectedSessionUnderscore: undefined,
        },
      ];

      for (const testCase of cases) {
        const result = await responses(
          { body: testCase.body, headers: testCase.headers },
          connection(server.url, "upstream-key"),
        );
        assert.equal(result.status, 200, testCase.name);
        await readStream(result.body);

        const request = seen.at(-1);
        assert.equal(request?.headers["session-id"], testCase.expectedSessionId, testCase.name);
        assert.equal(request?.headers["x-session-id"], testCase.expectedXSessionId, testCase.name);
        assert.equal(request?.headers.session_id, testCase.expectedSessionUnderscore, testCase.name);
        assert.equal(request?.headers["user-agent"], "omp/19.6.0", testCase.name);
        assert.equal(request?.headers.originator, undefined, testCase.name);
        assert.deepEqual(JSON.parse(request?.body ?? "{}"), testCase.body, testCase.name);
      }
    } finally {
      await server.close();
    }
  });

  it("preserves explicit session-id without overwriting it", async () => {
    let seenHeaders: Record<string, string | string[] | undefined> = {};
    const server = await listen(async (req, res) => {
      seenHeaders = req.headers;
      await readBody(req);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "resp_ok" }));
    });
    try {
      const result = await responses(
        {
          body: { model: "demo", input: "hi", prompt_cache_key: "body-cache-key" },
          headers: {
            "session-id": "explicit-session",
            "x-session-id": "x-session",
            session_id: "legacy-session",
            "user-agent": "omp/19.6.0",
          },
        },
        connection(server.url, "upstream-key"),
      );
      assert.equal(result.status, 200);
      await readStream(result.body);
      assert.equal(seenHeaders["session-id"], "explicit-session");
      assert.equal(seenHeaders["x-session-id"], "x-session");
      assert.equal(seenHeaders.session_id, "legacy-session");
      assert.equal(seenHeaders["user-agent"], "omp/19.6.0");
      assert.equal(seenHeaders.originator, undefined);
    } finally {
      await server.close();
    }
  });

  it("falls through when explicit session-id is whitespace-only", async () => {
    const capturedHeaders: Array<Record<string, string>> = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (_input, init) => {
      capturedHeaders.push({ ...(init?.headers as Record<string, string>) });
      return new Response(JSON.stringify({ id: "resp_ok" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    try {
      const result = await responses(
        {
          body: { model: "demo", input: "hi", prompt_cache_key: "body-cache-key" },
          headers: {
            "session-id": "   ",
            "x-session-id": "omp-x-session",
          },
        },
        connection("http://127.0.0.1:9999"),
      );
      assert.equal(result.status, 200);
      await readStream(result.body);
      assert.equal(capturedHeaders[0]?.["session-id"], "omp-x-session");
      assert.equal(capturedHeaders[0]?.["x-session-id"], "omp-x-session");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("safely ignores invalid, non-ASCII, control, empty, and non-string prompt_cache_key values without throwing", async () => {
    const seenHeaders: Array<Record<string, string | string[] | undefined>> = [];
    const server = await listen(async (req, res) => {
      seenHeaders.push(req.headers);
      await readBody(req);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "resp_ok" }));
    });
    try {
      const invalidBodies: unknown[] = [
        { model: "demo", input: "hi", prompt_cache_key: "" },
        { model: "demo", input: "hi", prompt_cache_key: "   " },
        { model: "demo", input: "hi", prompt_cache_key: "bad\rvalue" },
        { model: "demo", input: "hi", prompt_cache_key: "bad\nvalue" },
        { model: "demo", input: "hi", prompt_cache_key: "bad\tvalue" },
        { model: "demo", input: "hi", prompt_cache_key: "bad\0value" },
        { model: "demo", input: "hi", prompt_cache_key: "bad\x7fvalue" },
        { model: "demo", input: "hi", prompt_cache_key: "bad\x01value" },
        { model: "demo", input: "hi", prompt_cache_key: "会话-1" },
        { model: "demo", input: "hi", prompt_cache_key: "sess-😀" },
        { model: "demo", input: "hi", prompt_cache_key: "\u00a0sess" },
        { model: "demo", input: "hi", prompt_cache_key: "sess\u2028next" },
        { model: "demo", input: "hi", prompt_cache_key: "sess\u2029next" },
        { model: "demo", input: "hi", prompt_cache_key: 12345 },
        { model: "demo", input: "hi", prompt_cache_key: { id: "nested" } },
        { model: "demo", input: "hi", prompt_cache_key: ["arr"] },
        { model: "demo", input: "hi", prompt_cache_key: true },
        { model: "demo", input: "hi", prompt_cache_key: null },
        null,
        ["not-an-object"],
        "plain-string-body",
      ];

      for (const body of invalidBodies) {
        const result = await responses(
          { body, headers: { "user-agent": "omp/19.6.0" } },
          connection(server.url, "upstream-key"),
        );
        assert.equal(result.status, 200, `expected 200 for body=${JSON.stringify(body)}`);
        await readStream(result.body);
        assert.equal(seenHeaders.at(-1)?.["session-id"], undefined, `expected no session-id for body=${JSON.stringify(body)}`);
        assert.equal(seenHeaders.at(-1)?.["user-agent"], "omp/19.6.0");
      }
    } finally {
      await server.close();
    }
  });

  it("omits whitespace-only explicit session-id when all fallbacks are invalid or empty, and trims body.prompt_cache_key", async () => {
    const capturedHeaders: Array<Record<string, string>> = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (_input, init) => {
      capturedHeaders.push({ ...(init?.headers as Record<string, string>) });
      return new Response(JSON.stringify({ id: "resp_ok" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    try {
      const result1 = await responses(
        {
          body: { model: "demo", input: "hi", prompt_cache_key: "会话\n换行" },
          headers: {
            "session-id": "   ",
            "x-session-id": "   ",
            session_id: "bad\tvalue",
          },
        },
        connection("http://127.0.0.1:9999"),
      );
      assert.equal(result1.status, 200);
      await readStream(result1.body);
      assert.equal(capturedHeaders.at(-1)?.["session-id"], undefined);
      assert.equal(capturedHeaders.at(-1)?.["x-session-id"], "   ");
      assert.equal(capturedHeaders.at(-1)?.session_id, "bad\tvalue");

      const result2 = await responses(
        {
          body: { model: "demo", input: "hi", prompt_cache_key: "  body-key-trimmed  " },
          headers: { "user-agent": "omp/19.6.0" },
        },
        connection("http://127.0.0.1:9999"),
      );
      assert.equal(result2.status, 200);
      await readStream(result2.body);
      assert.equal(capturedHeaders.at(-1)?.["session-id"], "body-key-trimmed");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("handles Headers instances and array Connection values during fallback resolution", async () => {
    const capturedHeaders: Array<Record<string, string>> = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (_input, init) => {
      capturedHeaders.push({ ...(init?.headers as Record<string, string>) });
      return new Response(JSON.stringify({ id: "resp_ok" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    try {
      // Headers instance with X-Session-Id fallback
      const r1 = await responses(
        {
          body: { model: "demo", input: "hi", prompt_cache_key: "body-key" },
          headers: new Headers({ "X-Session-Id": "hdr-x-sess", "user-agent": "omp/19.6.0" }) as unknown as Record<string, string>,
        },
        connection("http://127.0.0.1:9999"),
      );
      assert.equal(r1.status, 200);
      await readStream(r1.body);
      assert.equal(capturedHeaders.at(-1)?.["session-id"], "hdr-x-sess");
      assert.equal(capturedHeaders.at(-1)?.["x-session-id"], "hdr-x-sess");

      // Headers instance with Connection: close, Session-Id
      const r2 = await responses(
        {
          body: { model: "demo", input: "hi", prompt_cache_key: "body-key" },
          headers: new Headers({
            Connection: "close, Session-Id",
            "X-Session-Id": "hdr-x-sess",
          }) as unknown as Record<string, string>,
        },
        connection("http://127.0.0.1:9999"),
      );
      assert.equal(r2.status, 200);
      await readStream(r2.body);
      assert.equal(capturedHeaders.at(-1)?.["session-id"], undefined);
      assert.equal(capturedHeaders.at(-1)?.["x-session-id"], "hdr-x-sess");

      // Plain-object array Connection header
      const r3 = await responses(
        {
          body: { model: "demo", input: "hi", prompt_cache_key: "body-key" },
          headers: {
            Connection: ["close", "x-session-id"],
            "x-session-id": "hop-x",
            session_id: "legacy-ok",
          } as unknown as Record<string, string>,
        },
        connection("http://127.0.0.1:9999"),
      );
      assert.equal(r3.status, 200);
      await readStream(r3.body);
      assert.equal(capturedHeaders.at(-1)?.["x-session-id"], undefined);
      assert.equal(capturedHeaders.at(-1)?.["session-id"], "legacy-ok");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("skips invalid higher-priority header candidates and falls through to the next valid candidate", async () => {
    const capturedHeaders: Array<Record<string, string>> = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (_input, init) => {
      capturedHeaders.push({ ...(init?.headers as Record<string, string>) });
      return new Response(JSON.stringify({ id: "resp_ok" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    try {
      const invalidCandidates = [
        "   ",
        "bad\r\ninject",
        "bad\tvalue",
        "bad\0value",
        "bad\x7fvalue",
        "中文会话",
        "sess-\u00a0id",
        "sess\u2028id",
      ];
      for (const bad of invalidCandidates) {
        const r1 = await responses(
          {
            body: { model: "demo", input: "hi", prompt_cache_key: "body-key" },
            headers: {
              "x-session-id": bad,
              session_id: "legacy-valid",
            },
          },
          connection("http://127.0.0.1:9999"),
        );
        assert.equal(r1.status, 200);
        await readStream(r1.body);
        assert.equal(capturedHeaders.at(-1)?.["session-id"], "legacy-valid", `bad x-session-id=${JSON.stringify(bad)}`);
        assert.equal(capturedHeaders.at(-1)?.["x-session-id"], bad);

        const r2 = await responses(
          {
            body: { model: "demo", input: "hi", prompt_cache_key: "body-key" },
            headers: {
              session_id: bad,
            },
          },
          connection("http://127.0.0.1:9999"),
        );
        assert.equal(r2.status, 200);
        await readStream(r2.body);
        assert.equal(capturedHeaders.at(-1)?.["session-id"], "body-key", `bad session_id=${JSON.stringify(bad)}`);
        assert.equal(capturedHeaders.at(-1)?.session_id, bad);
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("respects Connection hop-by-hop headers during fallback resolution", async () => {
    const seenHeaders: Array<Record<string, string | string[] | undefined>> = [];
    const server = await listen(async (req, res) => {
      seenHeaders.push(req.headers);
      await readBody(req);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "resp_ok" }));
    });
    try {
      // x-session-id stripped by Connection -> falls through to session_id
      await readStream(
        (
          await responses(
            {
              body: { model: "demo", input: "hi", prompt_cache_key: "body-key" },
              headers: {
                Connection: "close, x-session-id",
                "x-session-id": "hop-only-x",
                session_id: "legacy-keep",
              },
            },
            connection(server.url),
          )
        ).body,
      );
      assert.equal(seenHeaders.at(-1)?.["x-session-id"], undefined);
      assert.equal(seenHeaders.at(-1)?.["session-id"], "legacy-keep");

      // Both header sources stripped by Connection -> falls through to body.prompt_cache_key
      await readStream(
        (
          await responses(
            {
              body: { model: "demo", input: "hi", prompt_cache_key: "body-key" },
              headers: {
                Connection: "x-session-id, session_id",
                "x-session-id": "hop-only-x",
                session_id: "hop-only-legacy",
              },
            },
            connection(server.url),
          )
        ).body,
      );
      assert.equal(seenHeaders.at(-1)?.["x-session-id"], undefined);
      assert.equal(seenHeaders.at(-1)?.session_id, undefined);
      assert.equal(seenHeaders.at(-1)?.["session-id"], "body-key");

      // x-session-id stripped with no lower-priority candidate -> no session-id added
      await readStream(
        (
          await responses(
            {
              body: { model: "demo", input: "hi" },
              headers: {
                Connection: "x-session-id",
                "x-session-id": "hop-only-x",
              },
            },
            connection(server.url),
          )
        ).body,
      );
      assert.equal(seenHeaders.at(-1)?.["x-session-id"], undefined);
      assert.equal(seenHeaders.at(-1)?.["session-id"], undefined);

      // session-id itself declared hop-by-hop -> never synthesize session-id
      await readStream(
        (
          await responses(
            {
              body: { model: "demo", input: "hi", prompt_cache_key: "body-key" },
              headers: {
                Connection: "close, Session-Id",
                "x-session-id": "keep-x",
                session_id: "keep-legacy",
              },
            },
            connection(server.url),
          )
        ).body,
      );
      assert.equal(seenHeaders.at(-1)?.["session-id"], undefined);
      assert.equal(seenHeaders.at(-1)?.["x-session-id"], "keep-x");
      assert.equal(seenHeaders.at(-1)?.session_id, "keep-legacy");
    } finally {
      await server.close();
    }
  });

  it("does not synthesize session-id for chatCompletions, embeddings, or listModels", async () => {
    const seen: Array<{ url: string; sessionId: string | string[] | undefined }> = [];
    const server = await listen(async (req, res) => {
      seen.push({ url: req.url ?? "", sessionId: req.headers["session-id"] });
      await readBody(req);
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url === "/v1/models") {
        res.end(JSON.stringify({ object: "list", data: [{ id: "demo" }] }));
        return;
      }
      res.end(JSON.stringify({ id: "ok" }));
    });
    try {
      const headers = {
        "x-session-id": "omp-x-session",
        session_id: "legacy-session",
        "user-agent": "omp/19.6.0",
      };
      await readStream(
        (
          await chatCompletions(
            { body: { model: "demo", messages: [], prompt_cache_key: "body-key" }, headers },
            connection(server.url),
          )
        ).body,
      );
      await readStream(
        (
          await embeddings(
            { body: { model: "demo", input: "hi", prompt_cache_key: "body-key" }, headers },
            connection(server.url),
          )
        ).body,
      );
      await listModels({ headers }, connection(server.url));

      assert.deepEqual(seen, [
        { url: "/v1/chat/completions", sessionId: undefined },
        { url: "/v1/embeddings", sessionId: undefined },
        { url: "/v1/models", sessionId: undefined },
      ]);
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
