// src/lib/jwt.ts
import jwt from "jsonwebtoken";
import type { Token } from "../types/token";

export function verifyJWT(token: string, secretKey: string, expectedFileId: string): Token {
    try {
        const payload = jwt.verify(token, secretKey, { algorithms: ["HS256"] }) as Token;

        if (payload.grantType !== "stream") {
            throw new Error("Invalid grant type");
        }
        if (payload.fileId !== expectedFileId) {
            throw new Error("Grant file does not match request");
        }

        return payload;
    } catch (err: any) {
        throw new Error(`JWT verification failed: ${err.message}`);
    }
}
