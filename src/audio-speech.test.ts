import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { describe, it } from "node:test";
import {
  silentPluginLogger,
  type ProviderConnection,
  type ProviderHandler,
} from "@viateai/sdk";
import { plugin } from "./index.js";

async function registerProvider(): Promise<ProviderHandler> {
  let handler: ProviderHandler | undefined;
  await plugin.register({
    registerProvider(registered) {
      handler = registered;
    },
    log: silentPluginLogger(),
  });
  assert.ok(handler, "expected plugin to register a provider handler");
  return handler;
}

function requireAudioSpeech(handler: ProviderHandler): NonNullable<ProviderHandler["audioSpeech"]> {
  assert.equal(typeof handler.audioSpeech, "function", "expected registered provider to expose audioSpeech");
  return handler.audioSpeech!;
}

describe("openai-compatible plugin audioSpeech", () => {
  it("registers audioSpeech and posts /v1/audio/speech for root, /v1, and trailing slash base URLs", async () => {
    const handler = await registerProvider();
    const speech = requireAudioSpeech(handler);
    const seen: string[] = [];
    const server = await listen((req, res) => {
      seen.push(`${req.method} ${req.url}`);
      res.writeHead(200, { "content-type": "audio/mpeg" });
      res.end(Buffer.from([0xff, 0xfb, 0x90, 0x00]));
    });
    try {
      const baseUrls = [server.url, `${server.url}/`, `${server.url}/v1`, `${server.url}/v1/`];
      for (const baseUrl of baseUrls) {
        const result = await speech(
          {
            body: { model: "tts-1", input: "hello", voice: "alloy" },
            headers: {},
            signal: AbortSignal.timeout(5000),
          },
          connection(baseUrl, "conn-key"),
        );
        assert.equal(result.status, 200);
        await readStreamBytes(result.body);
      }
      assert.deepEqual(seen, [
        "POST /v1/audio/speech",
        "POST /v1/audio/speech",
        "POST /v1/audio/speech",
        "POST /v1/audio/speech",
      ]);
    } finally {
      await server.close();
    }
  });

  it("forwards payload types unmodified and sets speech Accept without changing non-speech Accept", async () => {
    const handler = await registerProvider();
    const speech = requireAudioSpeech(handler);
    const captured: Array<{ url: string; accept: string | undefined; contentType: string | undefined; body: string }> =
      [];
    const server = await listen(async (req, res) => {
      captured.push({
        url: req.url ?? "",
        accept: headerValue(req, "accept"),
        contentType: headerValue(req, "content-type"),
        body: await readBody(req),
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [{ id: "m1" }] }));
    });
    try {
      const payload = {
        model: "edge-tts",
        input: "hello world",
        voice: "zh-CN-XiaoxiaoNeural",
        response_format: "pcm",
        speed: 1.25,
        rate: "+10%",
        pitch: "-5Hz",
        extra_bool: true,
        extra_num: 42,
        extra_zero: 0,
        extra_null: null,
        extra_list: ["a", 1, false, null],
        extra_obj: { nested: "value", count: 3 },
      };

      const speechResult = await speech(
        { body: payload, headers: { accept: "text/plain" }, signal: AbortSignal.timeout(5000) },
        connection(server.url, "conn-key"),
      );
      assert.equal(speechResult.status, 200);
      await readStreamBytes(speechResult.body);

      assert.ok(handler.chatCompletions);
      const chatResult = await handler.chatCompletions(
        { body: { model: "m1", messages: [] }, headers: {}, signal: AbortSignal.timeout(5000) },
        connection(server.url, "conn-key"),
      );
      await readStreamBytes(chatResult.body);

      assert.ok(handler.embeddings);
      const embedResult = await handler.embeddings(
        { body: { model: "m1", input: "x" }, headers: {}, signal: AbortSignal.timeout(5000) },
        connection(server.url, "conn-key"),
      );
      await readStreamBytes(embedResult.body);

      assert.ok(handler.responses);
      const respResult = await handler.responses(
        { body: { model: "m1", input: "x" }, headers: {}, signal: AbortSignal.timeout(5000) },
        connection(server.url, "conn-key"),
      );
      await readStreamBytes(respResult.body);

      assert.ok(handler.listModels);
      await handler.listModels({ headers: {}, signal: AbortSignal.timeout(5000) }, connection(server.url, "conn-key"));

      assert.equal(captured[0]?.url, "/v1/audio/speech");
      assert.equal(captured[0]?.accept, "audio/*, application/octet-stream, application/json");
      assert.equal(captured[0]?.contentType, "application/json");
      assert.deepEqual(JSON.parse(captured[0]!.body), payload);

      for (const idx of [1, 2, 3, 4]) {
        assert.equal(captured[idx]?.accept, "application/json, text/event-stream");
      }
    } finally {
      await server.close();
    }
  });

  it("reuses connection auth, inbound allowlist, and outbound allowlist without leaking customer secrets", async () => {
    const handler = await registerProvider();
    const speech = requireAudioSpeech(handler);
    const seenHeaders: Array<IncomingMessage["headers"]> = [];
    const server = await listen((req, res) => {
      seenHeaders.push({ ...req.headers });
      res.writeHead(200, {
        "content-type": "audio/mpeg",
        "cache-control": "no-store",
        "x-upstream-secret": "must-not-leak",
        "set-cookie": "session=secret",
      });
      res.end(Buffer.from([0x49, 0x44, 0x33]));
    });
    try {
      const customerHeaders = {
        authorization: "Bearer customer-secret",
        "x-api-key": "customer-api-key",
        "x-custom": "drop-me",
        "openai-beta": "audio=v1",
        "anthropic-beta": "beta-1",
        "anthropic-version": "2023-06-01",
      };

      const withKey = await speech(
        {
          body: { model: "tts-1", input: "hi", voice: "alloy" },
          headers: customerHeaders,
          signal: AbortSignal.timeout(5000),
        },
        connection(server.url, "connection-secret"),
      );
      assert.equal(withKey.status, 200);
      assert.equal(withKey.headers["content-type"], "audio/mpeg");
      assert.equal(withKey.headers["cache-control"], "no-store");
      assert.equal(withKey.headers["x-upstream-secret"], undefined);
      assert.equal(withKey.headers["set-cookie"], undefined);
      await readStreamBytes(withKey.body);

      const withoutKey = await speech(
        {
          body: { model: "tts-1", input: "hi", voice: "alloy" },
          headers: customerHeaders,
          signal: AbortSignal.timeout(5000),
        },
        connection(server.url),
      );
      assert.equal(withoutKey.status, 200);
      await readStreamBytes(withoutKey.body);

      assert.equal(seenHeaders[0]?.authorization, "Bearer connection-secret");
      assert.equal(seenHeaders[0]?.["x-api-key"], undefined);
      assert.equal(seenHeaders[0]?.["x-custom"], undefined);
      assert.equal(seenHeaders[0]?.["openai-beta"], "audio=v1");
      assert.equal(seenHeaders[0]?.["anthropic-beta"], "beta-1");
      assert.equal(seenHeaders[0]?.["anthropic-version"], "2023-06-01");

      assert.equal(seenHeaders[1]?.authorization, undefined);
      assert.equal(seenHeaders[1]?.["x-api-key"], undefined);
      assert.equal(seenHeaders[1]?.["x-custom"], undefined);
      assert.equal(seenHeaders[1]?.["openai-beta"], "audio=v1");
    } finally {
      await server.close();
    }
  });

  it("streams binary audio without buffering across content types and preserves exact parameters", async () => {
    const handler = await registerProvider();
    const speech = requireAudioSpeech(handler);
    const cases: Array<{ contentType: string; chunk1: Buffer; chunk2: Buffer }> = [
      {
        contentType: "audio/pcm; rate=24000",
        chunk1: Buffer.from([0x00, 0xff, 0x80, 0xfe, 0x01, 0x7f, 0xc3, 0x28]),
        chunk2: Buffer.from([0xde, 0xad, 0xbe, 0xef, 0xff, 0x00, 0x81, 0x90]),
      },
      {
        contentType: "audio/mpeg",
        chunk1: Buffer.from([0xff, 0xfb, 0x90, 0x64, 0x80, 0xfe]),
        chunk2: Buffer.from([0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff]),
      },
      {
        contentType: "audio/wav",
        chunk1: Buffer.concat([Buffer.from("RIFF"), Buffer.from([0xff, 0x00, 0x80, 0xfe])]),
        chunk2: Buffer.concat([Buffer.from("data"), Buffer.from([0xc0, 0xaf, 0x00, 0x7f])]),
      },
      {
        contentType: "application/octet-stream",
        chunk1: Buffer.from([0xf0, 0x9f, 0x00, 0xff, 0x81]),
        chunk2: Buffer.from([0x82, 0xc2, 0xfe, 0x00, 0xff]),
      },
    ];

    for (const testCase of cases) {
      const releaseSecond = Promise.withResolvers<void>();
      let firstChunkObserved = false;
      const server = await listen(async (_req, res) => {
        res.writeHead(200, {
          "content-type": testCase.contentType,
          "cache-control": "no-cache",
        });
        res.write(testCase.chunk1);
        res.flushHeaders();
        await releaseSecond.promise;
        res.end(testCase.chunk2);
      });
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      try {
        const result = await speech(
          {
            body: { model: "tts-1", input: "stream test", voice: "alloy" },
            headers: {},
            signal: AbortSignal.timeout(5000),
          },
          connection(server.url, "stream-key"),
        );
        assert.equal(result.status, 200);
        assert.equal(result.headers["content-type"], testCase.contentType);
        assert.equal(result.headers["cache-control"], "no-cache");
        assert.ok(result.body, "expected non-null streaming body");

        reader = result.body.getReader();
        const received: Buffer[] = [];
        let gotFirst = 0;
        while (gotFirst < testCase.chunk1.length) {
          const readResult: { done: boolean; value?: Uint8Array } = await withTimeout(
            reader.read(),
            3000,
            `timed out waiting for first chunk (${testCase.contentType})`,
          );
          if (readResult.done || !readResult.value) {
            assert.fail(`stream ended before first chunk (${testCase.contentType})`);
          }
          const buf = Buffer.from(readResult.value);
          received.push(buf);
          gotFirst += buf.length;
        }
        assert.deepEqual(
          Buffer.concat(received).subarray(0, testCase.chunk1.length),
          testCase.chunk1,
        );
        firstChunkObserved = true;
        releaseSecond.resolve();

        while (true) {
          const readResult: { done: boolean; value?: Uint8Array } = await withTimeout(
            reader.read(),
            3000,
            `timed out waiting for remaining chunks (${testCase.contentType})`,
          );
          if (readResult.done) break;
          if (readResult.value) {
            received.push(Buffer.from(readResult.value));
          }
        }

        assert.equal(firstChunkObserved, true);
        assert.deepEqual(
          Buffer.concat(received),
          Buffer.concat([testCase.chunk1, testCase.chunk2]),
        );
      } finally {
        releaseSecond.resolve();
        await reader?.cancel().catch(() => {});
        await server.close();
      }
    }
  });

  it("propagates upstream 400 JSON status and exact body with a single upstream call", async () => {
    const handler = await registerProvider();
    const speech = requireAudioSpeech(handler);
    let calls = 0;
    const rawError = '{"error":{"message":"invalid voice","type":"invalid_request_error","code":"bad_voice"}}';
    const server = await listen((_req, res) => {
      calls += 1;
      res.writeHead(400, { "content-type": "application/json; charset=utf-8" });
      res.end(rawError);
    });
    try {
      const result = await speech(
        {
          body: { model: "tts-1", input: "hi", voice: "invalid" },
          headers: {},
          signal: AbortSignal.timeout(5000),
        },
        connection(server.url, "conn-key"),
      );
      assert.equal(result.status, 400);
      assert.equal(result.headers["content-type"], "application/json; charset=utf-8");
      const bytes = await readStreamBytes(result.body);
      assert.equal(bytes.toString("utf8"), rawError);
      assert.equal(calls, 1);
    } finally {
      await server.close();
    }
  });

  it("aborts the upstream speech request when the request signal fires", async () => {
    const handler = await registerProvider();
    const speech = requireAudioSpeech(handler);
    const received = Promise.withResolvers<void>();
    const aborted = Promise.withResolvers<void>();
    const server = await listen((req, res) => {
      received.resolve();
      const markAborted = () => aborted.resolve();
      req.on("aborted", markAborted);
      req.on("close", markAborted);
      res.writeHead(200, { "content-type": "audio/mpeg" });
    });
    const controller = new AbortController();
    try {
      const pending = speech(
        {
          body: { model: "tts-1", input: "cancel me", voice: "alloy" },
          headers: {},
          signal: controller.signal,
        },
        connection(server.url),
      );
      await withTimeout(received.promise, 3000, "upstream did not receive request");
      controller.abort();
      await assert.rejects(pending, (error: unknown) => {
        assert.equal(error instanceof Error && error.name === "AbortError", true);
        return true;
      });
      await withTimeout(aborted.promise, 3000, "upstream did not observe abort");
    } finally {
      controller.abort();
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

function headerValue(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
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
      if (!res.headersSent) {
        res.statusCode = 500;
      }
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

async function readStreamBytes(body: ReadableStream<Uint8Array> | null): Promise<Buffer> {
  assert.ok(body, "expected response body stream");
  return Buffer.from(await new Response(body).arrayBuffer());
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}
