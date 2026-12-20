import { Hono } from "hono";
import { GoogleDrive } from "../lib/googleDrive";
import { authMiddleware, type StreamEnv } from "../middleware/auth";

export const streamRouter = new Hono<StreamEnv>();

streamRouter.get("/api/stream/:fileId", authMiddleware, async (c) => {
    const fileId = c.req.param("fileId");
    const range = c.req.header("range") ?? undefined;
    const drive = new GoogleDrive(c.env);

    try {
        const res = await drive.getFileStream(fileId, range);
        return new Response(res.body, {
            status: res.status,
            headers: res.headers,
        });
     } catch (err: any) {
        return c.json(
            {
                message: "An error occurred",
                details: err.message
            },
            500
        );
    }
});
