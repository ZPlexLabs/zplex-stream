import { createMiddleware } from "hono/factory";
import { verifyJWT } from "../lib/jwt";
import type { Env } from "../types/env";
import type { Token } from "../types/token";

export type StreamEnv = { Bindings: Env; Variables: { user: Token } };

export const authMiddleware = createMiddleware<StreamEnv>(async (c, next) => {
    const fileId = c.req.param("fileId");
    if (!fileId || !/^[A-Za-z0-9_-]+$/.test(fileId)) {
        return c.json({ message: "Invalid file ID" }, 400);
    }

    const auth = c.req.header("authorization");
    if (!auth?.startsWith("Bearer ")) return c.text("Unauthorized", 401);

    const secret = c.env.STREAM_GRANT_SECRET ?? c.env.SECRET_KEY;
    if (!secret || (c.env.STREAM_GRANT_SECRET !== undefined && new TextEncoder().encode(secret).length < 32)) {
        console.error({ event: "stream_grant_secret_invalid" });
        return c.json({ message: "Streaming service is not configured" }, 500);
    }

    try {
        c.set("user", await verifyJWT(auth.slice(7), secret, fileId));
    } catch {
        return c.json({ message: "Unauthorized", details: "Missing or invalid JWT" }, 401);
    }
    await next();
});
