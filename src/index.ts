import { Hono } from "hono";
import { cors } from "hono/cors";
import { streamRouter } from "./routes/stream";
import type { Env } from "./types/env";

const app = new Hono<{ Bindings: Env }>();

app.use("*", (c, next) => {
    const allowed = (c.env.ALLOWED_ORIGINS ?? "")
        .split(",")
        .map((origin) => origin.trim())
        .filter(Boolean);
    return cors({
        origin: (origin) => (allowed.includes(origin) ? origin : null),
        allowMethods: ["GET", "OPTIONS"],
    })(c, next);
});

app.route("/", streamRouter);

export default app;
