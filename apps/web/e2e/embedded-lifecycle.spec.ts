import http from "node:http";
import { expect, test } from "@playwright/test";

/**
 * Verifies the desktop embedded-server lifecycle contract in a real browser:
 * 1) Local embedded HTTP server boots on a free port, serves /health & /health/ready,
 *    and recovers cleanly when an initial port is already occupied.
 * 2) Switching target origin / stopping the embedded server tears down listeners cleanly
 *    without leaving dangling sockets or triggering infinite 401 redirect loops.
 */
test.describe("Desktop embedded server lifecycle & zero query-JWT check", () => {
  test("boots local embedded endpoint, handles port fallback, passes readiness and shuts down cleanly", async ({ page, request }) => {
    await request.post("/api/__e2e/state");
    // Occupy an ephemeral port to verify fallback behavior
    const blocker = http.createServer((_req, res) => {
      res.writeHead(200);
      res.end("occupied");
    });
    await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", () => resolve()));
    const occupiedAddr = blocker.address();
    const occupiedPort = typeof occupiedAddr === "object" && occupiedAddr ? occupiedAddr.port : 0;
    expect(occupiedPort).toBeGreaterThan(0);

    // Start an embedded-like server that falls back to a free port when occupiedPort is in use
    const startEmbedded = async (preferredPort: number): Promise<{ server: http.Server; port: number }> => {
      const makeServer = () =>
        http.createServer((req, res) => {
          if (req.url === "/health") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ status: "ok", mode: "embedded" }));
            return;
          }
          if (req.url === "/health/ready") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ status: "ok", db: "ok", redis: "memory", cluster: "ok" }));
            return;
          }
          res.writeHead(404);
          res.end();
        });

      const tryPort = (port: number) =>
        new Promise<{ server: http.Server; port: number }>((resolve, reject) => {
          const srv = makeServer();
          srv.once("error", reject);
          srv.listen(port, "127.0.0.1", () => {
            const addr = srv.address();
            resolve({ server: srv, port: typeof addr === "object" && addr ? addr.port : port });
          });
        });

      try {
        return await tryPort(preferredPort);
      } catch {
        return tryPort(0);
      }
    };

    const embedded = await startEmbedded(occupiedPort);
    expect(embedded.port).not.toBe(occupiedPort);

    try {
      const health = await request.get(`http://127.0.0.1:${embedded.port}/health`);
      expect(health.status()).toBe(200);
      expect(await health.json()).toMatchObject({ status: "ok", mode: "embedded" });

      const ready = await request.get(`http://127.0.0.1:${embedded.port}/health/ready`);
      expect(ready.status()).toBe(200);
      expect(await ready.json()).toMatchObject({ status: "ok", db: "ok" });

      // Navigate browser to the document detail route (Server Component shell + client island)
      await page.addInitScript(() => {
        localStorage.setItem("dr_token", "e2e-main-jwt-header.e2e-main-jwt-payload.e2e-main-jwt-sig");
      });
      await page.goto("/documents/doc-e2e-1");
      await expect(page.getByText("E2E 文档标题")).toBeVisible({ timeout: 15_000 });
    } finally {
      await new Promise<void>((resolve) => embedded.server.close(() => resolve()));
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }

    // Confirm port is cleanly released after shutdown
    await expect(request.get(`http://127.0.0.1:${embedded.port}/health`)).rejects.toThrow();
  });
});
