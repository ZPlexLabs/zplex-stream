import { Hono } from "hono";
import { GoogleDrive } from "../lib/googleDrive";
import { authMiddleware, type StreamEnv } from "../middleware/auth";

export const streamRouter = new Hono<StreamEnv>();

const mediaHeaders = [
    "Accept-Ranges", "Content-Encoding", "Content-Length", "Content-Range",
    "Content-Type", "ETag", "Last-Modified",
];

const driveErrors = {
    400: "Invalid stream request",
    403: "File is not accessible",
    404: "File not found",
    416: "Requested range is not satisfiable",
    429: "Streaming service is rate limited",
    502: "Streaming service is temporarily unavailable",
} as const;

streamRouter.on("GET", ["/api/stream/:fileId", "/api/download/:fileId"], async (c, next) => {
    const start = Date.now();
    await next();
    const contentLength = c.res.headers.get("Content-Length");
    console.info({
        event: "stream_response",
        status: c.res.status,
        durationMs: Date.now() - start,
        contentLength: contentLength === null ? undefined : Number(contentLength),
    });
}, authMiddleware, async (c) => {
    const fileId = c.req.param("fileId");
    const { username } = c.get("user");
    const userLimit = await c.env.STREAM_USER_LIMIT.limit({ key: username });
    if (!userLimit.success ||
        !(await c.env.STREAM_USER_FILE_LIMIT.limit({ key: JSON.stringify([username, fileId]) })).success) {
        c.header("Retry-After", "60");
        return c.json({ message: "Too many stream requests" }, 429);
    }

    const range = c.req.header("range") ?? undefined;
    const drive = new GoogleDrive(c.env);

    let res: Response;
    try {
        res = await drive.getFileStream(fileId, range);
    } catch {
        console.error({ event: "drive_stream_failed" });
        return c.json({ message: driveErrors[502] }, 502);
    }

    if (res.status !== 200 && res.status !== 206) {
        await res.body?.cancel();
        const status = res.status === 400 || res.status === 403 || res.status === 404 ||
            res.status === 416 || res.status === 429 ? res.status : 502;
        if (status === 502) console.error({ event: "drive_stream_failed", upstreamStatus: res.status });
        const contentRange = res.headers.get("Content-Range");
        const retryAfter = res.headers.get("Retry-After");
        if (status === 416 && contentRange && /^bytes \*\/\d+$/.test(contentRange)) {
            c.header("Content-Range", contentRange);
        }
        if (status === 429 && retryAfter && /^\d+$/.test(retryAfter)) {
            c.header("Retry-After", retryAfter);
        }
        return c.json({ message: driveErrors[status] }, status);
    }

    const headers = new Headers({ "Cache-Control": "private, no-store" });
    for (const name of mediaHeaders) {
        const value = res.headers.get(name);
        if (value !== null) headers.set(name, value);
    }
    return new Response(res.body, { status: res.status, headers });
});
