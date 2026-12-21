import { Hono } from "hono";
import { cors } from "hono/cors";
import { streamRouter } from "./routes/stream";
import type { Env } from "./types/env";

const app = new Hono<{ Bindings: Env }>();

app.onError((_err, c) => {
    console.error({ event: "worker_request_failed", method: c.req.method });
    return c.json({ message: "An internal error occurred" }, 500);
});

app.use("*", (c, next) => {
    const allowed = (c.env.ALLOWED_ORIGINS ?? "")
        .split(",")
        .map((origin) => origin.trim())
        .filter(Boolean);
    return cors({
        origin: (origin) => (allowed.includes(origin) ? origin : null),
        allowMethods: ["GET", "OPTIONS"],
        exposeHeaders: ["Accept-Ranges", "Content-Encoding", "Content-Range", "ETag", "Last-Modified", "Retry-After"],
    })(c, next);
});

app.get("/health", (c) => c.json({ status: "ok" }));
app.route("/", streamRouter);

export default app;
