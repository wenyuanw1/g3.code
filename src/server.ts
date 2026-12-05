import { readFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import type { AppConfig, JobEvent } from "./types.ts";
import { TERMINAL_STATUSES } from "./types.ts";
import {
  normalizeWorkflow,
  resolveWorkspace,
  sanitizeConfig,
} from "./config.ts";
import { JobStore } from "./store.ts";
import { Orchestrator } from "./orchestrator.ts";
import {
  asNonEmptyString,
  findExecutable,
  isRecord,
  NotFoundError,
  ValidationError,
} from "./util.ts";
import { VERSION } from "./version.ts";

const BODY_LIMIT = 1024 * 1024;
const GOAL_LIMIT = 20_000;
const TERMINAL_EVENTS = new Set(["job.completed", "job.failed", "job.cancelled"]);

const STATIC_FILES: Record<string, { file: string; type: string }> = {
  "/": { file: "index.html", type: "text/html; charset=utf-8" },
  "/index.html": { file: "index.html", type: "text/html; charset=utf-8" },
  "/app.js": { file: "app.js", type: "text/javascript; charset=utf-8" },
  "/styles.css": { file: "styles.css", type: "text/css; charset=utf-8" },
  "/favicon.svg": { file: "favicon.svg", type: "image/svg+xml" },
};

export interface StartServerOptions {
  config: AppConfig;
  store: JobStore;
  orchestrator: Orchestrator;
  publicDir?: string;
}

export interface RunningServer {
  server: http.Server;
  url: string;
  close: () => Promise<void>;
}

class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "HttpError";
    this.status = status;
  }
}

export async function startServer(options: StartServerOptions): Promise<RunningServer> {
  const publicDir = options.publicDir ?? path.resolve(import.meta.dirname, "..", "public");
  const startedAt = Date.now();

  const server = http.createServer((request, response) => {
    void handleRequest(request, response, options, publicDir, startedAt).catch((error: unknown) => {
      if (response.headersSent) {
        response.end();
        return;
      }
      const status =
        error instanceof HttpError
          ? error.status
          : error instanceof ValidationError
            ? 400
            : error instanceof NotFoundError
              ? 404
              : 500;
      if (status === 500) console.error("[t3-lite] request failed:", error);
      sendJson(response, status, {
        error: error instanceof Error ? error.message : "Internal server error",
      });
    });
  });

  server.requestTimeout = 0;
  server.headersTimeout = 60_000;
  server.keepAliveTimeout = 65_000;

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(options.config.server.port, options.config.server.host);
  });

  const address = server.address();
  const port =
    typeof address === "object" && address !== null ? address.port : options.config.server.port;
  const host =
    options.config.server.host === "0.0.0.0" || options.config.server.host === "::"
      ? "127.0.0.1"
      : options.config.server.host;

  return {
    server,
    url: `http://${formatHost(host)}:${port}`,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function handleRequest(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  options: StartServerOptions,
  publicDir: string,
  startedAt: number,
): Promise<void> {
  applySecurityHeaders(response);

  const url = new URL(request.url ?? "/", "http://localhost");
  let pathname: string;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    throw new HttpError(400, "Invalid URL encoding");
  }

  const method = request.method ?? "GET";
  const segments = pathname.split("/").filter(Boolean);

  if (pathname === "/api/health") {
    requireMethod(method, "GET");
    sendJson(response, 200, {
      ok: true,
      version: VERSION,
      uptimeMs: Date.now() - startedAt,
      jobs: {
        active: options.orchestrator.activeCount(),
        pending: options.orchestrator.pendingCount(),
      },
    });
    return;
  }

  if (pathname === "/api/config") {
    requireMethod(method, "GET");
    const opencode = await findExecutable("opencode");
    sendJson(response, 200, {
      version: VERSION,
      config: sanitizeConfig(options.config),
      backends: [
        { name: "opencode", available: opencode !== null },
        { name: "command", available: true, note: "Requires command/args in role config." },
        { name: "mock", available: true, note: "Deterministic demo backend." },
      ],
    });
    return;
  }

  if (segments[0] === "api" && segments[1] === "jobs") {
    const jobId = segments[2];
    const action = segments[3];

    if (!jobId) {
      if (method === "GET") {
        sendJson(response, 200, { jobs: await options.store.listJobs() });
        return;
      }
      if (method === "POST") {
        const body = await readJsonBody(request);
        if (!isRecord(body)) throw new ValidationError("Request body must be an object");
        const goal = asNonEmptyString(body.goal, "goal");
        if (goal.length > GOAL_LIMIT) {
          throw new ValidationError(`goal must be at most ${GOAL_LIMIT} characters`);
        }
        const workspaceInput = asNonEmptyString(body.workspace, "workspace");
        const maxReviewRounds = parseRounds(body.maxReviewRounds, options.config.maxReviewRounds);
        const roles = normalizeWorkflow(body.roles, options.config.roles);
        const workspace = await resolveWorkspace(options.config, workspaceInput);
        const job = await options.store.createJob({
          goal,
          workspace,
          roles,
          maxReviewRounds,
        });
        void options.orchestrator.enqueue(job);
        sendJson(response, 201, { job });
        return;
      }
      throw new HttpError(405, "Method not allowed");
    }

    if (!action) {
      requireMethod(method, "GET");
      const job = await options.store.getJob(jobId);
      sendJson(response, 200, { job, active: options.orchestrator.isActive(job.id) });
      return;
    }

    if (action === "events") {
      requireMethod(method, "GET");
      await streamEvents(request, response, options, jobId, url);
      return;
    }

    if (action === "cancel") {
      requireMethod(method, "POST");
      const job = await options.store.getJob(jobId);
      if (TERMINAL_STATUSES.has(job.status)) {
        throw new HttpError(409, `Job is already ${job.status}`);
      }
      if (!options.orchestrator.cancel(job.id)) {
        throw new HttpError(409, "Job is not currently scheduled");
      }
      sendJson(response, 202, { ok: true, id: job.id });
      return;
    }

    throw new HttpError(404, "API route not found");
  }

  if (method !== "GET" && method !== "HEAD") {
    throw new HttpError(405, "Method not allowed");
  }

  const staticFile = STATIC_FILES[pathname];
  if (!staticFile) throw new HttpError(404, "Not found");

  let content: Buffer;
  try {
    content = await readFile(path.join(publicDir, staticFile.file));
  } catch {
    throw new HttpError(404, "Not found");
  }
  response.writeHead(200, {
    "Content-Type": staticFile.type,
    "Cache-Control": "no-cache",
    "Content-Length": content.length,
  });
  if (method === "HEAD") response.end();
  else response.end(content);
}

async function streamEvents(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  options: StartServerOptions,
  jobId: string,
  url: URL,
): Promise<void> {
  const job = await options.store.getJob(jobId);

  const headerValue = request.headers["last-event-id"];
  const queryAfter = url.searchParams.get("after");
  const requested = Number(Array.isArray(headerValue) ? headerValue[0] : (headerValue ?? queryAfter ?? 0));
  const after = Number.isFinite(requested) && requested > 0 ? Math.floor(requested) : 0;

  response.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  response.flushHeaders?.();

  let lastSent = after;
  let replaying = true;
  let closed = false;
  let terminal = false;
  const buffered: JobEvent[] = [];

  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearInterval(keepalive);
    unsubscribe();
  };

  const finish = () => {
    cleanup();
    if (!response.writableEnded) response.end();
  };

  const send = (event: JobEvent) => {
    if (closed || event.seq <= lastSent) return;
    lastSent = event.seq;
    try {
      response.write(`id: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`);
    } catch {
      finish();
      return;
    }
    if (TERMINAL_EVENTS.has(event.type)) {
      terminal = true;
      // Prevent an EventSource reconnect loop if the client misses the terminal event.
      try {
        response.write("retry: 86400000\n\n");
      } catch {
        // The stream is already gone.
      }
      finish();
    }
  };

  const unsubscribe = options.orchestrator.onEvent(jobId, (event) => {
    if (replaying) buffered.push(event);
    else send(event);
  });

  const keepalive = setInterval(() => {
    if (closed) return;
    try {
      response.write(": keepalive\n\n");
    } catch {
      cleanup();
    }
  }, 15_000);
  keepalive.unref();

  request.on("close", () => {
    cleanup();
  });

  const events = await options.store.readEvents(jobId, after);
  for (const event of events) {
    send(event);
    if (closed) return;
  }
  replaying = false;
  if (terminal || TERMINAL_STATUSES.has(job.status)) {
    finish();
    return;
  }

  buffered.sort((a, b) => a.seq - b.seq);
  for (const event of buffered) {
    send(event);
    if (closed) return;
  }
}

async function readJsonBody(request: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    size += buffer.length;
    if (size > BODY_LIMIT) throw new HttpError(413, "Request body is too large");
    chunks.push(buffer);
  }
  if (size === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    throw new HttpError(400, "Request body must be valid JSON");
  }
}

function parseRounds(value: unknown, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 10) {
    throw new ValidationError("maxReviewRounds must be an integer between 1 and 10");
  }
  return value;
}

function requireMethod(actual: string, expected: string): void {
  if (actual !== expected) throw new HttpError(405, "Method not allowed");
}

function applySecurityHeaders(response: http.ServerResponse): void {
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader("X-Frame-Options", "DENY");
  response.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  );
}

function sendJson(response: http.ServerResponse, status: number, value: unknown): void {
  if (response.writableEnded) return;
  const body = Buffer.from(`${JSON.stringify(value)}\n`, "utf8");
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": body.length,
    "Cache-Control": "no-store",
  });
  response.end(body);
}

function formatHost(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}
