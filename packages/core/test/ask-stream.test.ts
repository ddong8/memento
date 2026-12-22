import { describe, expect, it } from "vitest";

import { AskStream, type AskStreamEvent, type FetchLike } from "../src/index.js";

type Call = { url: string; method: string; body?: string };

/** An SSE body from frames; `hang` keeps the stream open after them (a silent dead connection). */
function sse(frames: string[], hang = false): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const f of frames) controller.enqueue(encoder.encode(f));
      if (!hang) controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

const frame = (id: number, event: object) => `id: ${id}\ndata: ${JSON.stringify(event)}\n\n`;

function fakeServer(responses: ((call: Call, signal?: AbortSignal) => Response | Promise<Response>)[]) {
  const calls: Call[] = [];
  const fetch: FetchLike = async (url, init) => {
    const call = { url, method: init?.method ?? "GET", body: init?.body as string | undefined };
    calls.push(call);
    const next = responses.shift();
    if (!next) throw new TypeError("no more responses");
    return next(call, init?.signal ?? undefined);
  };
  return { fetch, calls };
}

function run(start: (opts: Parameters<typeof AskStream.ask>[1]) => AskStream, fetch: FetchLike, idleTimeoutMs = 30_000) {
  const events: AskStreamEvent[] = [];
  let gone = false;
  return new Promise<{ events: AskStreamEvent[]; gone: boolean; stream: AskStream }>((resolve) => {
    const stream = start({
      baseUrl: "https://mem.example/",
      token: "tok",
      fetch,
      idleTimeoutMs,
      sleep: async () => {},
      onEvent: (e) => events.push(e),
      onRunGone: () => {
        gone = true;
      },
      onDone: () => resolve({ events, gone, stream }),
    });
  });
}

describe("AskStream", () => {
  it("streams a run to the end", async () => {
    const server = fakeServer([
      () =>
        sse([
          frame(1, { type: "conversation_id", id: "c1", title: "t" }),
          frame(2, { type: "delta", text: "你好" }),
          frame(3, { type: "done" }),
        ]),
    ]);
    const { events, stream } = await run((o) => AskStream.ask({ question: "hi" }, o), server.fetch);
    expect(events.map((e) => e.type)).toEqual(["conversation_id", "delta", "done"]);
    expect(server.calls).toHaveLength(1);
    expect(server.calls[0]!.url).toBe("https://mem.example/api/ask");
    expect(JSON.parse(server.calls[0]!.body!).request_id).toMatch(/^[0-9a-f]{32}$/);
    expect(stream.lastId).toBe(3);
  });

  it("reattaches after a dropped connection without resending", async () => {
    const server = fakeServer([
      () => sse([frame(1, { type: "conversation_id", id: "c1" }), frame(2, { type: "delta", text: "a" })]),
      () => sse([frame(3, { type: "delta", text: "b" }), frame(4, { type: "done" })]),
    ]);
    const { events } = await run((o) => AskStream.ask({ question: "hi" }, o), server.fetch);
    expect(events.filter((e) => e.type === "delta").map((e) => (e as { text: string }).text)).toEqual(["a", "b"]);
    expect(server.calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "POST https://mem.example/api/ask",
      "GET https://mem.example/api/ask/conversations/c1/stream?after=2",
    ]);
  });

  it("replays a partially received frame without advancing the cached cursor", async () => {
    for (const tail of ["id: 2\n", 'id: 2\ndata: {"type":"delta","text":"partial']) {
      const server = fakeServer([
        () => sse([frame(1, { type: "conversation_id", id: "c1" }), tail]),
        () => sse([frame(2, { type: "delta", text: "完整" }).replaceAll("\n", "\r\n"), frame(3, { type: "done" })]),
      ]);
      const cached: number[] = [];
      const { events } = await run(o => AskStream.ask({ question: "hi" }, {
        ...o, onActivity: id => { if (id !== null) cached.push(id); },
      }), server.fetch);
      expect(server.calls[1]?.url).toContain("?after=1");
      expect(cached).toEqual([1,2,3]);
      expect(events.map(e => e.type)).toEqual(["conversation_id", "delta", "done"]);
    }
  });

  it("retries a send the server never got, with the same request id", async () => {
    const server = fakeServer([
      () => new Response("busy", { status: 503 }),
      () => sse([frame(1, { type: "conversation_id", id: "c1" }), frame(2, { type: "done" })]),
    ]);
    await run((o) => AskStream.ask({ question: "hi" }, o), server.fetch);
    expect(server.calls).toHaveLength(2);
    expect(JSON.parse(server.calls[0]!.body!).request_id).toBe(JSON.parse(server.calls[1]!.body!).request_id);
  });

  it("reports a conversation that is still busy", async () => {
    const server = fakeServer([() => new Response("", { status: 409 })]);
    const { events } = await run((o) => AskStream.ask({ question: "hi" }, o), server.fetch);
    expect(events).toEqual([{ type: "error", message: "这个对话还有任务在运行，请等它结束或先停止" }]);
  });

  it("tells when the run is no longer on the server", async () => {
    const server = fakeServer([() => new Response("", { status: 404 })]);
    const { gone } = await run((o) => AskStream.attach("c9", 5, o), server.fetch);
    expect(gone).toBe(true);
    expect(server.calls[0]!.url).toContain("/conversations/c9/stream?after=5");
  });

  it("drops a silent connection and resumes from the last event", async () => {
    const server = fakeServer([
      (_c, signal) => {
        const res = sse([frame(1, { type: "conversation_id", id: "c1" })], true);
        signal?.addEventListener("abort", () => res.body?.cancel().catch(() => {}));
        return res;
      },
      () => sse([frame(2, { type: "done" })]),
    ]);
    const { events } = await run((o) => AskStream.ask({ question: "hi" }, o), server.fetch, 50);
    expect(events.map((e) => e.type)).toEqual(["conversation_id", "done"]);
    expect(server.calls[1]!.url).toContain("after=1");
  });

  it("stops reattaching immediately and emits error on non-retryable 400/401/403 status", async () => {
    for (const status of [400, 401, 403] as const) {
      const server = fakeServer([() => new Response("", { status })]);
      const { events } = await run((o) => AskStream.attach("c-auth", 3, o), server.fetch);
      expect(server.calls).toHaveLength(1);
      expect(events).toHaveLength(1);
      expect(events[0]!.type).toBe("error");
    }
  });

  it("reconnects immediately with zero backoff when reconnect() is called", async () => {
    const sleepCalls: number[] = [];
    let activeStream: AskStream | undefined;
    const server = fakeServer([
      (_c, signal) => {
        const res = sse([frame(1, { type: "run_started", conversation_id: "c-rec" }), frame(2, { type: "delta", text: "hi" })], true);
        signal?.addEventListener("abort", () => res.body?.cancel().catch(() => {}));
        setTimeout(() => activeStream?.reconnect(), 10);
        return res;
      },
      () => sse([frame(3, { type: "tool_stream", text: "ok" }), frame(4, { type: "cancelled", message: "stopped" })]),
    ]);
    const events: AskStreamEvent[] = [];
    await new Promise<void>((resolve) => {
      activeStream = AskStream.attach("c-rec", 0, {
        baseUrl: "https://mem.example/",
        token: "tok",
        fetch: server.fetch,
        sleep: async (ms) => {
          sleepCalls.push(ms);
        },
        onEvent: (e) => events.push(e),
        onDone: () => resolve(),
      });
    });
    expect(server.calls).toHaveLength(2);
    expect(sleepCalls).toEqual([]);
    expect(events.map((e) => e.type)).toEqual(["run_started", "delta", "tool_stream", "cancelled"]);
  });

  it("guards open() with a connect timeout watchdog so half-open connections cannot hang forever", async () => {
    const server = fakeServer([
      (_c, signal) =>
        new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        }),
      () =>
        sse([
          frame(1, { type: "conversation_id", id: "c-open" }),
          frame(2, { type: "context_stats", estimated_tokens: 1200, budget_tokens: 64000 }),
          frame(3, { type: "context_compacted", scope: "history", before_tokens: 50000, after_tokens: 10000 }),
          frame(4, { type: "done" }),
        ]),
    ]);
    const events: AskStreamEvent[] = [];
    await new Promise<void>((resolve) => {
      AskStream.ask(
        { question: "hi" },
        {
          baseUrl: "https://mem.example/",
          token: "tok",
          fetch: server.fetch,
          openTimeoutMs: 30,
          sleep: async () => {},
          onEvent: (e) => events.push(e),
          onDone: () => resolve(),
        },
      );
    });
    expect(server.calls).toHaveLength(2);
    expect(events.map((e) => e.type)).toEqual(["conversation_id", "context_stats", "context_compacted", "done"]);
  });

  it("formats error messages in English when locale is en-US", async () => {
    const serverBusy = fakeServer([() => new Response("", { status: 409 })]);
    const busyEvents: AskStreamEvent[] = [];
    await new Promise<void>((resolve) => {
      AskStream.ask(
        { question: "hi" },
        {
          baseUrl: "https://mem.example/",
          token: "tok",
          locale: "en-US",
          fetch: serverBusy.fetch,
          sleep: async () => {},
          onEvent: (e) => busyEvents.push(e),
          onDone: () => resolve(),
        },
      );
    });
    expect(busyEvents).toEqual([
      {
        type: "error",
        message: "A task is already running in this conversation. Wait for it to finish or stop it first.",
      },
    ]);

    const server401 = fakeServer([() => new Response("", { status: 401 })]);
    const authEvents: AskStreamEvent[] = [];
    await new Promise<void>((resolve) => {
      AskStream.attach("c-en", 0, {
        baseUrl: "https://mem.example/",
        token: "tok",
        locale: "en-US",
        fetch: server401.fetch,
        sleep: async () => {},
        onEvent: (e) => authEvents.push(e),
        onDone: () => resolve(),
      });
    });
    expect(authEvents).toEqual([{ type: "error", message: "Session expired, please sign in again" }]);
  });

  it("produces zero Chinese characters across all AskStream errors when locale is 'en' or 'en-US'", async () => {
    const hasCjk = /[\u4e00-\u9fff]/;

    const scenarios: Array<{
      name: string;
      run: (locale: string) => Promise<AskStreamEvent[]>;
    }> = [
      {
        name: "409 busy",
        run: (locale) =>
          new Promise((resolve) => {
            const events: AskStreamEvent[] = [];
            AskStream.ask(
              { question: "hi" },
              {
                baseUrl: "https://mem.example/",
                locale,
                fetch: async () => new Response("", { status: 409 }),
                sleep: async () => {},
                onEvent: (e) => events.push(e),
                onDone: () => resolve(events),
              },
            );
          }),
      },
      {
        name: "400 / 403 / 500 statuses",
        run: async (locale) => {
          const all: AskStreamEvent[] = [];
          for (const status of [400, 403, 500, 418] as const) {
            const events = await new Promise<AskStreamEvent[]>((resolve) => {
              const collected: AskStreamEvent[] = [];
              AskStream.ask(
                { question: "hi" },
                {
                  baseUrl: "https://mem.example/",
                  locale,
                  maxAskAttempts: 1,
                  fetch: async () => new Response("", { status }),
                  sleep: async () => {},
                  onEvent: (e) => collected.push(e),
                  onDone: () => resolve(collected),
                },
              );
            });
            all.push(...events);
          }
          return all;
        },
      },
      {
        name: "empty stream body",
        run: (locale) =>
          new Promise((resolve) => {
            const events: AskStreamEvent[] = [];
            AskStream.ask(
              { question: "hi" },
              {
                baseUrl: "https://mem.example/",
                locale,
                maxAskAttempts: 1,
                fetch: async () => ({ ok: true, status: 200, body: null } as unknown as Response),
                sleep: async () => {},
                onEvent: (e) => events.push(e),
                onDone: () => resolve(events),
              },
            );
          }),
      },
      {
        name: "open timeout",
        run: (locale) =>
          new Promise((resolve) => {
            const events: AskStreamEvent[] = [];
            AskStream.ask(
              { question: "hi" },
              {
                baseUrl: "https://mem.example/",
                locale,
                maxAskAttempts: 1,
                openTimeoutMs: 15,
                fetch: (_u, init) =>
                  new Promise<Response>((_res, rej) => {
                    init?.signal?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")));
                  }),
                sleep: async () => {},
                onEvent: (e) => events.push(e),
                onDone: () => resolve(events),
              },
            );
          }),
      },
      {
        name: "network TypeError and generic Error",
        run: async (locale) => {
          const all: AskStreamEvent[] = [];
          for (const err of [new TypeError("Failed to fetch"), new Error("socket closed")]) {
            const events = await new Promise<AskStreamEvent[]>((resolve) => {
              const collected: AskStreamEvent[] = [];
              AskStream.ask(
                { question: "hi" },
                {
                  baseUrl: "https://mem.example/",
                  locale,
                  maxAskAttempts: 1,
                  fetch: async () => {
                    throw err;
                  },
                  sleep: async () => {},
                  onEvent: (e) => collected.push(e),
                  onDone: () => resolve(collected),
                },
              );
            });
            all.push(...events);
          }
          return all;
        },
      },
    ];

    for (const loc of ["en", "en-US"] as const) {
      for (const scenario of scenarios) {
        const events = await scenario.run(loc);
        expect(events.length, `${scenario.name} (${loc})`).toBeGreaterThan(0);
        for (const ev of events) {
          expect(ev.type).toBe("error");
          const message = (ev as { message: string }).message;
          expect(message.length).toBeGreaterThan(0);
          expect(hasCjk.test(message), `${scenario.name} (${loc}): ${message}`).toBe(false);
        }
      }
    }
  });

  it("forwards custom headers, credentials, event ids, keepalive activity, and reconnect transitions", async () => {
    const seenInits: Array<RequestInit | undefined> = [];
    const seenEventIds: Array<number | null> = [];
    let activityCalls = 0;
    const reconnectStates: Array<[boolean, number]> = [];
    const responses = [
      () => sse([": keepalive\n\n", frame(1, { type: "conversation_id", id: "c-web" }), frame(2, { type: "delta", text: "hi" })]),
      () => new Response("restarting", { status: 503 }),
      () => sse([frame(3, { type: "delta", text: "!" }), frame(4, { type: "done" })]),
    ];
    const customFetch: FetchLike = async (_url, init) => {
      seenInits.push(init);
      const next = responses.shift();
      if (!next) throw new TypeError("unexpected fetch");
      return next();
    };

    const events: AskStreamEvent[] = [];
    const retryDelays: number[] = [];
    await new Promise<void>((resolve) => {
      AskStream.ask(
        { question: "hello", permission_mode: "acceptEdits" },
        {
          baseUrl: "https://mem.example",
          token: null,
          headers: { "X-Client": "web" },
          credentials: "same-origin",
          fetch: customFetch,
          retryDelayMs: (attempt) => {
            retryDelays.push(attempt);
            return 0;
          },
          sleep: async () => {},
          onActivity: () => {
            activityCalls += 1;
          },
          onReconnecting: (reconnecting, attempt) => {
            reconnectStates.push([reconnecting, attempt]);
          },
          onEvent: (e, id) => {
            events.push(e);
            seenEventIds.push(id);
          },
          onDone: () => resolve(),
        },
      );
    });

    expect(seenInits).toHaveLength(3);
    expect(seenInits[0]?.credentials).toBe("same-origin");
    expect((seenInits[0]?.headers as Record<string, string>)["X-Client"]).toBe("web");
    expect((seenInits[0]?.headers as Record<string, string>).Authorization).toBeUndefined();
    expect(seenEventIds).toEqual([1, 2, 3, 4]);
    expect(activityCalls).toBeGreaterThanOrEqual(4);
    expect(retryDelays).toEqual([1]);
    expect(reconnectStates.some(([r]) => r === true)).toBe(true);
    expect(reconnectStates[reconnectStates.length - 1]?.[0]).toBe(false);
    expect(events.map((e) => e.type)).toEqual(["conversation_id", "delta", "delta", "done"]);
  });

  it("honors beforeReconnect decisions (gone / stop) and external AbortSignal without waiting on backoff", async () => {
    let goneCount = 0;
    const goneServer = fakeServer([() => sse([frame(1, { type: "delta", text: "partial" })])]);
    await new Promise<void>((resolve) => {
      AskStream.attach("c-gone", 0, {
        baseUrl: "https://mem.example",
        fetch: goneServer.fetch,
        beforeReconnect: async () => "gone",
        onEvent: () => {},
        onRunGone: () => {
          goneCount += 1;
        },
        onDone: () => resolve(),
      });
    });
    expect(goneCount).toBe(1);
    expect(goneServer.calls).toHaveLength(1);

    // External AbortSignal aborts during backoff immediately
    const ctrl = new AbortController();
    const abortServer = fakeServer([() => new Response("down", { status: 503 })]);
    const startedAt = Date.now();
    await new Promise<void>((resolve) => {
      AskStream.attach("c-abort", 0, {
        baseUrl: "https://mem.example",
        fetch: abortServer.fetch,
        signal: ctrl.signal,
        retryDelayMs: () => 60_000,
        onReconnecting: (reconnecting) => {
          if (reconnecting) setTimeout(() => ctrl.abort(), 15);
        },
        onEvent: () => {},
        onDone: () => resolve(),
      });
    });
    expect(Date.now() - startedAt).toBeLessThan(2000);
  });

  it("stops immediately on terminal SSE error event and invokes onHttpError for HTTP 409", async () => {
    const errServer = fakeServer([
      () => sse([frame(1, { type: "conversation_id", id: "c-err" }), frame(2, { type: "error", message: "boom" })]),
    ]);
    const errEvents: AskStreamEvent[] = [];
    await new Promise<void>((resolve) => {
      AskStream.ask(
        { question: "hi" },
        {
          baseUrl: "https://mem.example",
          fetch: errServer.fetch,
          sleep: async () => {},
          onEvent: (e) => errEvents.push(e),
          onDone: () => resolve(),
        },
      );
    });
    expect(errServer.calls).toHaveLength(1);
    expect(errEvents.map((e) => e.type)).toEqual(["conversation_id", "error"]);

    const httpErrors: Array<[number, string]> = [];
    const busyServer = fakeServer([() => new Response("", { status: 409 })]);
    await new Promise<void>((resolve) => {
      AskStream.ask(
        { question: "hi" },
        {
          baseUrl: "https://mem.example",
          fetch: busyServer.fetch,
          onHttpError: (status, message) => httpErrors.push([status, message]),
          onEvent: () => {},
          onDone: () => resolve(),
        },
      );
    });
    expect(httpErrors).toHaveLength(1);
    expect(httpErrors[0]![0]).toBe(409);
  });

  it("retries with the same request_id when the stream closes prematurely before conversation_id arrives", async () => {
    const server = fakeServer([
      // Clean EOF before any conversation_id or terminal event
      () => sse([": keepalive\n\n"]),
      () => sse([frame(1, { type: "conversation_id", id: "c-recovered" }), frame(2, { type: "delta", text: "ok" }), frame(3, { type: "done" })]),
    ]);
    const { events, stream } = await run((o) => AskStream.ask({ question: "retry me" }, o), server.fetch);
    expect(server.calls).toHaveLength(2);
    expect(JSON.parse(server.calls[0]!.body!).request_id).toBe(JSON.parse(server.calls[1]!.body!).request_id);
    expect(events.map((e) => e.type)).toEqual(["conversation_id", "delta", "done"]);
    expect(stream.conversation).toBe("c-recovered");
  });

  it("retries idle-timed-out streams before conversation_id and surfaces a clear error when attempts exhaust", async () => {
    for (const locale of ["zh", "en-US"] as const) {
      const server = fakeServer([
        (_c, signal) => {
          const res = sse([": ping\n\n"], true);
          signal?.addEventListener("abort", () => res.body?.cancel().catch(() => {}));
          return res;
        },
        () => sse([]),
      ]);
      const events: AskStreamEvent[] = [];
      await new Promise<void>((resolve) => {
        AskStream.ask(
          { question: "hi" },
          {
            baseUrl: "https://mem.example/",
            token: "test-ask-token",
            locale,
            fetch: server.fetch,
            idleTimeoutMs: 30,
            maxAskAttempts: 2,
            sleep: async () => {},
            onEvent: (e) => events.push(e),
            onDone: () => resolve(),
          },
        );
      });
      expect(server.calls).toHaveLength(2);
      expect(events).toHaveLength(1);
      expect(events[0]!.type).toBe("error");
      const msg = (events[0] as { message: string }).message;
      expect(msg.length).toBeGreaterThan(0);
      if (locale === "en-US") {
        expect(/[\u4e00-\u9fff]/.test(msg)).toBe(false);
      }
    }
  });

  it("attaches a timeout AbortSignal to /cancel fetch in stop()", async () => {
    let cancelInit: RequestInit | undefined;
    let activeStream: AskStream | undefined;
    const customFetch: FetchLike = async (url, init) => {
      if (url.endsWith("/cancel")) {
        cancelInit = init;
        return new Response("{}", { status: 200 });
      }
      return sse([frame(1, { type: "conversation_id", id: "c-stop" })], true);
    };
    const donePromise = new Promise<void>((resolve) => {
      activeStream = AskStream.ask(
        { question: "hi" },
        {
          baseUrl: "https://mem.example/",
          token: "test-stop-token",
          fetch: customFetch,
          sleep: async () => {},
          onEvent: (e) => {
            if (e.type === "conversation_id") {
              void activeStream?.stop();
            }
          },
          onDone: () => resolve(),
        },
      );
    });
    await donePromise;
    // Wait a tick for stop()'s cancel fetch to run
    await new Promise((r) => setTimeout(r, 10));
    expect(cancelInit?.method).toBe("POST");
    expect(cancelInit?.signal).toBeInstanceOf(AbortSignal);
  });
});
