// src/lib/jwt.ts
import jwt from "jsonwebtoken";
import type { Token } from "../types/token";

export function verifyJWT(token: string, secretKey: string, expectedFileId: string): Token {
    const payload = jwt.verify(token, secretKey, { algorithms: ["HS256"], issuer: "zplex-api" });

    if (typeof payload !== "object" || payload.iss !== "zplex-api" ||
        payload.grantType !== "stream" || payload.fileId !== expectedFileId ||
        typeof payload.username !== "string" || !payload.username.trim() ||
        typeof payload.exp !== "number" || !Number.isFinite(payload.exp) ||
        typeof payload.iat !== "number" || !Number.isFinite(payload.iat)) {
        throw new Error("Invalid stream grant claims");
    }
    return {
        iss: payload.iss,
        grantType: payload.grantType,
        fileId: payload.fileId,
        username: payload.username,
        exp: payload.exp,
        iat: payload.iat,
    };
}
