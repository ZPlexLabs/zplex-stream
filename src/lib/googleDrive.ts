import jwt from "jsonwebtoken";
import type { GoogleToken } from "../types/GoogleToken";
import type { Env } from "../types/env";

const refreshBuffer = 60;
const memoryTokens = new Map<string, GoogleToken>();

function isFresh(token: GoogleToken | null | undefined): token is GoogleToken {
    return typeof token?.token === "string" && token.token.length > 0 &&
        Number.isFinite(token.expiresAt) && token.expiresAt > Date.now() / 1000 + refreshBuffer;
}

export class GoogleDrive {
    constructor(private env: Env) { }

    private getPrivateKey(): string {
        return this.env.GOOGLE_DRIVE_PRIVATE_KEY_PKCS8.replace(/\\n/g, "\n").trim();
    }

    private async fetchNewAccessToken(): Promise<GoogleToken> {
        const now = Math.floor(Date.now() / 1000);

        const payload = {
            iss: this.env.GOOGLE_DRIVE_CLIENT_EMAIL,
            scope: "https://www.googleapis.com/auth/drive.readonly",
            aud: "https://oauth2.googleapis.com/token",
            exp: now + 3600,
            iat: now,
        };

        const jwtToken = jwt.sign(payload, this.getPrivateKey(), {
            algorithm: "RS256",
            keyid: this.env.GOOGLE_DRIVE_CLIENT_ID,
            header: { typ: "JWT", alg: "RS256" },
        });

        const res = await fetch("https://oauth2.googleapis.com/token", {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
                grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
                assertion: jwtToken,
            }),
        });

        if (!res.ok) throw new Error(`Google OAuth failed: ${res.status}`);
        const data = await res.json<{
            access_token: string,
            expires_in: number,
            token_type: string
        }>();

        if (typeof data.access_token !== "string" || !data.access_token ||
            !Number.isFinite(data.expires_in) || data.expires_in <= 0) {
            throw new Error("Invalid Google OAuth token response");
        }
        return {
            token: data.access_token,
            expiresAt: now + data.expires_in,
            tokenType: data.token_type
        };
    }

    private async getAccessToken(rejectedToken?: string): Promise<string> {
        const kvKey = `google_drive_access_token:${this.env.GOOGLE_DRIVE_CLIENT_EMAIL}`;
        const memory = memoryTokens.get(kvKey);
        if (isFresh(memory) && memory.token !== rejectedToken) return memory.token;

        if (!rejectedToken) {
            const cached = await this.env.zplex.get<GoogleToken>(kvKey, "json");
            if (isFresh(cached)) {
                memoryTokens.set(kvKey, cached);
                return cached.token;
            }
        }

        const newToken = await this.fetchNewAccessToken();
        memoryTokens.set(kvKey, newToken);
        const expirationTtl = Math.floor(newToken.expiresAt - Date.now() / 1000);
        if (expirationTtl >= 60) {
            try {
                await this.env.zplex.put(kvKey, JSON.stringify(newToken), { expirationTtl });
            } catch {
                // KV can throttle concurrent writes to the same key. The token is still usable.
                console.warn({ event: "drive_token_cache_write_failed" });
            }
        }
        return newToken.token;
    }

    async getFileStream(fileId: string, range?: string): Promise<Response> {
        const url = new URL(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}`);
        url.searchParams.set("alt", "media");
        url.searchParams.set("supportsAllDrives", "true");
        const headers = new Headers();
        if (range) headers.set("Range", range);

        const token = await this.getAccessToken();
        headers.set("Authorization", `Bearer ${token}`);
        const res = await fetch(url, { headers });
        if (res.status !== 401) return res;

        await res.body?.cancel();
        headers.set("Authorization", `Bearer ${await this.getAccessToken(token)}`);
        return fetch(url, { headers });
    }
}
