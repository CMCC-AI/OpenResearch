import { randomUUID } from "node:crypto";
import { WebSocket } from "ws";
import { HttpError, check } from "./security.mjs";
import { t } from "./i18n.mjs";

export const MAX_BODY = 8 * 1024 * 1024;
export const MAX_MATERIAL_UPLOAD = 32 * 1024 * 1024;
// HTTP bodies use base64 inside a JSON frame. Reserve room for headers/path.
export const MAX_RUNNER_FRAME =
  Math.ceil(MAX_MATERIAL_UPLOAD / 3) * 4 + 64 * 1024;
export const MAX_TUNNEL_BUFFER = MAX_RUNNER_FRAME + MAX_BODY;
export function requestBodyLimit(method, path) {
  const pathname = new URL(path, "http://localhost").pathname;
  return method === "PUT" &&
    /^\/api\/projects\/[a-zA-Z0-9_-]+\/materials\/[a-zA-Z0-9_-]+\/files$/.test(
      pathname,
    )
    ? MAX_MATERIAL_UPLOAD
    : MAX_BODY;
}
// File previews and case exports allow the same 128 MiB artifact limit.
// Ordinary JSON responses retain their independent 64 MiB bound.
export function responseBodyLimit(method, path) {
  const pathname = new URL(path, "http://localhost").pathname;
  return ["GET", "HEAD"].includes(method) &&
    /^\/api\/(?:projects\/[^/]+\/(?:files\/file|file\/raw)|files\/abs\/raw|chat\/attachments\/[^/]+|materials\/[^/]+\/[^/]+\/(?:download|preview)|research\/studies\/[^/]+\/package)$/.test(
      pathname,
    )
    ? 128 * 1024 * 1024
    : 64 * 1024 * 1024;
}
export function send(ws, message) {
  if (
    ws.readyState !== WebSocket.OPEN ||
    ws.bufferedAmount > MAX_TUNNEL_BUFFER
  ) {
    ws.terminate();
    throw new Error("Tunnel unavailable or overloaded");
  }
  ws.send(JSON.stringify(message));
}
export function decoded(value) {
  check(
    typeof value === "string" && value.length <= 1024 * 1024,
    400,
    "Invalid tunnel frame",
  );
  return Buffer.from(value, "base64");
}
export async function body(req, max = MAX_BODY) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    check(size <= max, 413, t("Request body is too large.", "请求体过大"));
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
export class Tunnel {
  constructor(ws) {
    this.ws = ws;
    this.pending = new Map();
    this.reading = 0;
    ws.on("error", () => {});
    ws.on("close", () => {
      for (const item of this.pending.values()) item.fail();
      this.pending.clear();
    });
    ws.on("message", (data) => {
      try {
        const msg = JSON.parse(data.toString());
        const item = this.pending.get(msg.id);
        if (item) item.message(msg);
      } catch {
        ws.terminate();
      }
    });
  }
  open(message, handler) {
    check(
      this.pending.size < 64,
      429,
      t("Workspace concurrency limit reached.", "工作空间并发已达上限"),
    );
    const id = randomUUID();
    this.pending.set(id, handler);
    try {
      send(this.ws, { ...message, id });
    } catch (error) {
      this.pending.delete(id);
      throw error;
    }
    return id;
  }
  cancel(id) {
    this.pending.delete(id);
    if (this.ws.readyState === WebSocket.OPEN) {
      try {
        send(this.ws, { type: "cancel", id });
      } catch {
        this.ws.terminate();
      }
    }
  }
  notify(message) {
    if (this.ws.readyState !== WebSocket.OPEN) return false;
    try {
      send(this.ws, message);
      return true;
    } catch {
      return false;
    }
  }
  async http(req, res, session, authorize) {
    const interruptedError = t(
      "Executor connection interrupted.",
      "执行器连接中断",
    );
    check(
      this.reading < 8 && this.pending.size < 64,
      429,
      t("Workspace concurrency limit reached.", "工作空间并发已达上限"),
    );
    this.reading++;
    let payload;
    try {
      payload = await body(req, requestBodyLimit(req.method, req.url));
    } finally {
      this.reading--;
    }
    // Uploads can outlive membership/session revocation; recheck before dispatch.
    await authorize();
    let count = 0;
    let started = false;
    let stream = false;
    let flowControlled = false;
    let sequence = 0;
    let id;
    let timeout;
    let recheck;
    const cleanup = () => {
      clearTimeout(timeout);
      clearInterval(recheck);
      if (id) this.cancel(id);
    };
    const fail = () => {
      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: interruptedError }));
      } else res.destroy();
      cleanup();
    };
    id = this.open(
      {
        type: "http",
        flowControl: "ack-v1",
        path: req.url,
        method: req.method,
        headers: {
          "content-type": req.headers["content-type"],
          range: req.headers.range,
          accept: req.headers.accept,
        },
        body: payload.toString("base64"),
      },
      {
        session,
        fail,
        message: (msg) => {
          if (msg.type === "head") {
            check(
              !started &&
                Number.isInteger(msg.status) &&
                msg.status >= 200 &&
                msg.status <= 599,
            );
            started = true;
            flowControlled = msg.flowControl === "ack-v1";
            stream = (msg.headers?.["content-type"] || "").includes(
              "text/event-stream",
            );
            const headers = {
              "cache-control": "no-store",
              "x-content-type-options": "nosniff",
            };
            for (const name of [
              "content-type",
              "content-disposition",
              "content-range",
              "accept-ranges",
            ]) {
              if (typeof msg.headers?.[name] === "string")
                headers[name] = msg.headers[name];
            }
            // Research artifacts must not execute scripts with the workspace's authority.
            headers["content-security-policy"] =
              "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:";
            res.writeHead(msg.status, headers);
            res.flushHeaders();
            clearTimeout(timeout);
            timeout = setTimeout(fail, stream ? 30 * 60_000 : 120_000);
          } else if (msg.type === "chunk") {
            check(started);
            const chunk = decoded(msg.body);
            count += chunk.length;
            check(stream || count <= responseBodyLimit(req.method, req.url));
            if (res.writableLength > MAX_BODY) return fail();
            if (!stream) timeout.refresh();
            if (flowControlled) {
              check(msg.sequence === sequence++);
              // Acknowledge only once the downstream socket accepts the bytes.
              // Pausing the runner keeps slow readers from filling this process.
              res.write(chunk, (error) => {
                if (error) return fail();
                if (!this.pending.has(id)) return;
                try {
                  send(this.ws, {
                    type: "http-ack",
                    id,
                    sequence: msg.sequence,
                  });
                } catch {
                  fail();
                }
              });
            } else res.write(chunk);
          } else if (msg.type === "end") {
            res.end();
            cleanup();
          } else if (msg.type === "error") fail();
        },
      },
    );
    timeout = setTimeout(fail, 120_000);
    recheck = setInterval(() => authorize().catch(fail), 5000);
    res.on("close", cleanup);
  }
  socket(req, browser, session, authorize) {
    let id;
    let interval;
    const fail = () => {
      browser.close(1008, "Access ended");
      clearInterval(interval);
      if (id) this.cancel(id);
    };
    id = this.open(
      { type: "ws-open", path: req.url },
      {
        session,
        fail,
        message: (msg) => {
          if (msg.type === "ws-data") {
            if (browser.bufferedAmount > MAX_BODY) return fail();
            if (browser.readyState === WebSocket.OPEN)
              browser.send(decoded(msg.body), { binary: !!msg.binary });
          } else if (["ws-close", "error"].includes(msg.type)) fail();
        },
      },
    );
    browser.on("message", (data, binary) => {
      try {
        send(this.ws, {
          type: "ws-data",
          id,
          body: data.toString("base64"),
          binary,
        });
      } catch {
        fail();
      }
    });
    browser.on("error", fail);
    browser.on("close", fail);
    interval = setInterval(() => authorize().catch(fail), 5000);
  }
  revokeSession(hash) {
    for (const item of this.pending.values())
      if (item.session === hash) item.fail();
  }
  close() {
    for (const item of this.pending.values()) item.fail();
    this.pending.clear();
    this.ws.terminate();
  }
}
