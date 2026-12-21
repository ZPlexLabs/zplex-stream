import { verify } from "hono/jwt";
import type { Token } from "../types/token";

export async function verifyJWT(
    token: string, secretKey: string, expectedFileId: string, expectedGrantType: "stream" | "download",
): Promise<Token> {
    const payload = await verify(token, secretKey, "HS256");
    const now = Math.floor(Date.now() / 1000);

    if (typeof payload !== "object" || payload.iss !== "zplex-api" ||
        payload.grantType !== expectedGrantType || payload.fileId !== expectedFileId ||
        typeof payload.username !== "string" || !payload.username.trim() ||
        typeof payload.exp !== "number" || !Number.isFinite(payload.exp) || payload.exp <= now ||
        typeof payload.iat !== "number" || !Number.isFinite(payload.iat)) {
        throw new Error("Invalid grant claims");
    }
    return {
        iss: payload.iss,
        grantType: expectedGrantType,
        fileId: payload.fileId,
        username: payload.username,
        exp: payload.exp,
        iat: payload.iat,
    };
}
