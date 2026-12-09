import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import nodeDataChannel from "node-datachannel";
import { afterAll, describe, expect, it, vi } from "vitest";

import { DirectPullError, P2PHost, pullDirect } from "../src/p2p.js";

const host = new P2PHost();
afterAll(() => {
  host.dispose();
  nodeDataChannel.cleanup();
});

/** Plays the page: offers, takes the device's answer, then talks the file protocol on the channel. */
async function connect() {
  const pc = new nodeDataChannel.PeerConnection("page", { iceServers: [] });
  // Listen before negotiating: gathering host candidates completes within milliseconds
  const gathered = new Promise<void>((resolve) => {
    pc.onGatheringStateChange((s) => {
      if (s === "complete") resolve();
    });
  });
  const dc = pc.createDataChannel("files");
  await gathered;
  const offer = pc.localDescription()!.sdp;
  const answer = await host.answer(offer, []);
  expect(answer.error).toBeUndefined();
  pc.setRemoteDescription(answer.sdp!, "answer" as never);
  await new Promise<void>((resolve) => dc.onOpen(() => resolve()));

  const texts: Record<string, unknown>[] = [];
  const frames = new Map<number, Buffer[]>();
  dc.onMessage((msg) => {
    if (typeof msg === "string") texts.push(JSON.parse(msg) as Record<string, unknown>);
    else {
      const b = Buffer.from(msg as ArrayBuffer);
      const id = b.readUInt32BE(0);
      frames.set(id, [...(frames.get(id) ?? []), b.subarray(4)]);
    }
  });
  const reply = async (id: number) => {
    for (let i = 0; i < 400; i++) {
      const r = texts.find((t) => t.id === id);
      if (r) return r;
      await new Promise((res) => setTimeout(res, 10));
    }
    throw new Error(`no reply for ${id}`);
  };
  return { pc, dc, frames, reply };
}

describe("direct (WebRTC) file transfer", () => {
  it("answers an offer, then serves file size and byte ranges on the data channel", async () => {
    const dir = await mkdtemp(join(tmpdir(), "p2p-"));
    const file = join(dir, "clip.mp4");
    const data = randomBytes(300 * 1024 + 7);
    await writeFile(file, data);
    const { pc, dc, frames, reply } = await connect();

    dc.sendMessage(JSON.stringify({ id: 1, op: "stat", path: `file://${file}` }));
    expect(await reply(1)).toEqual({ id: 1, size: data.length });

    // A range spanning several 64 KB frames, as a video element asks for one
    dc.sendMessage(JSON.stringify({ id: 2, op: "read", path: file, start: 1000, end: 200_000 }));
    expect(await reply(2)).toEqual({ id: 2, done: true });
    expect(Buffer.concat(frames.get(2)!).equals(data.subarray(1000, 200_001))).toBe(true);

    dc.sendMessage(JSON.stringify({ id: 3, op: "stat", path: join(dir, "missing.mp4") }));
    expect(String((await reply(3)).error)).toContain("File not found");

    pc.close();
    await rm(dir, { recursive: true, force: true });
  }, 20_000);

  it("a device pulls a file from another directly, in order, across more than one read window", async () => {
    const dir = await mkdtemp(join(tmpdir(), "p2p-"));
    const file = join(dir, "ws.bundle");
    const data = randomBytes(17 * 1024 * 1024 + 123);
    await writeFile(file, data);
    const got = Buffer.alloc(data.length);
    const size = await pullDirect({
      size: data.length,
      iceServers: [],
      // The server's part: carries the offer to the device holding the file, and says where it is there
      signal: async (sdp) => ({ sdp: (await host.answer(sdp, [])).sdp!, path: file }),
      write: async (chunk, at) => chunk.copy(got, at),
      // Loopback ICE on a busy shared CI runner has taken longer than the 10 s a real pull waits ("no direct path")
      openTimeoutMs: 30_000,
    });
    expect(size).toBe(data.length);
    expect(got.equals(data)).toBe(true);
    await rm(dir, { recursive: true, force: true });
  }, 60_000);

  it("a pull that can't connect says how much arrived (nothing), for the rest to come through the server", async () => {
    const err = await pullDirect({
      size: 10,
      iceServers: [],
      signal: async () => {
        throw new Error("source offline");
      },
      write: async () => {},
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DirectPullError);
    expect((err as DirectPullError).written).toBe(0);
    expect((err as DirectPullError).message).toContain("source offline");
  }, 20_000);
});

describe("answering an offer", () => {
  it("tries a new connection once when ICE fails as the offer is set, and reports a bad offer as it is", async () => {
    const h = new P2PHost();
    const once = vi.spyOn(h as unknown as { answerOnce: () => Promise<unknown> }, "answerOnce");
    once
      .mockResolvedValueOnce({ error: "the connection failed while the offer was set (Got a remote candidate without ICE transport)", transient: true })
      .mockResolvedValueOnce({ sdp: "v=0 answer" });
    expect(await h.answer("v=0 offer", [])).toEqual({ sdp: "v=0 answer", error: undefined });
    expect(once).toHaveBeenCalledTimes(2);

    once.mockClear();
    once.mockResolvedValueOnce({ error: "bad offer: Invalid SDP" });
    expect(await h.answer("garbage", [])).toEqual({ error: "bad offer: Invalid SDP" });
    expect(once).toHaveBeenCalledTimes(1);
    h.dispose();
  });

  it("wakes all concurrent backpressure waiters on drain or channel close without deadlocking", async () => {
    const dir = await mkdtemp(join(tmpdir(), "p2p-bp-"));
    const file = join(dir, "chunked.bin");
    await writeFile(file, randomBytes(128 * 1024));
    const h = new P2PHost();
    try {
      let buffered = 5 * 1024 * 1024; // above HIGH_WATER (4MB)
      let lowCb: (() => void) | undefined;
      let closeCb: (() => void) | undefined;
      let msgCb: ((msg: string | Buffer | ArrayBuffer) => void) | undefined;
      const sentJson: Record<string, unknown>[] = [];
      const sentBinIds: number[] = [];
      const fakeDc = {
        setBufferedAmountLowThreshold: () => {},
        onBufferedAmountLow: (cb: () => void) => {
          lowCb = cb;
        },
        onClosed: (cb: () => void) => {
          closeCb = cb;
        },
        bufferedAmount: () => buffered,
        sendMessage: (m: string) => sentJson.push(JSON.parse(m) as Record<string, unknown>),
        sendMessageBinary: (b: Buffer) => sentBinIds.push(b.readUInt32BE(0)),
        onMessage: (cb: (msg: string | Buffer | ArrayBuffer) => void) => {
          msgCb = cb;
        },
      };
      (h as unknown as { serve: (dc: unknown, session: { lastActive: number }) => void }).serve(fakeDc, { lastActive: Date.now() });

      // Start two concurrent reads while channel is congested above HIGH_WATER
      msgCb!(JSON.stringify({ id: 10, op: "read", path: file, start: 0, end: 1024 }));
      msgCb!(JSON.stringify({ id: 11, op: "read", path: file, start: 0, end: 1024 }));
      await new Promise((r) => setTimeout(r, 40));
      expect(sentJson).toHaveLength(0);

      // Draining must wake BOTH waiters (not just the second one)
      buffered = 0;
      lowCb!();
      await new Promise((r) => setTimeout(r, 60));
      expect(sentJson.map((m) => m.id).sort()).toEqual([10, 11]);
      expect(sentBinIds.sort()).toEqual([10, 11]);

      // Start another blocked read and close the channel: must cleanly exit without throwing or hanging
      buffered = 5 * 1024 * 1024;
      msgCb!(JSON.stringify({ id: 12, op: "read", path: file, start: 0, end: 1024 }));
      await new Promise((r) => setTimeout(r, 30));
      closeCb!();
      await new Promise((r) => setTimeout(r, 40));
      expect(sentJson.some((m) => m.id === 12)).toBe(false);
    } finally {
      h.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
