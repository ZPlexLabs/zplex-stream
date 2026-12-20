import { sign } from "hono/jwt";
import type { GoogleToken } from "../types/GoogleToken";
import type { Env } from "../types/env";

const refreshBuffer = 60;
const memoryTokens = new Map<string, GoogleToken>();

interface ServiceAccount {
    clientEmail: string;
    privateKey: string;
}

function isServiceAccount(value: unknown): value is ServiceAccount {
    return typeof value === "object" && value !== null &&
        "clientEmail" in value && typeof value.clientEmail === "string" && !!value.clientEmail.trim() &&
        "privateKey" in value && typeof value.privateKey === "string" && !!value.privateKey.trim();
}

function getServiceAccounts(env: Env): ServiceAccount[] {
    const primary = {
        clientEmail: env.GOOGLE_DRIVE_CLIENT_EMAIL,
        privateKey: env.GOOGLE_DRIVE_PRIVATE_KEY_PKCS8,
    };
    if (!isServiceAccount(primary)) throw new Error("Missing primary Drive credentials");
    if (env.GOOGLE_DRIVE_FALLBACK_ACCOUNTS === undefined) return [primary];

    const fallback: unknown = JSON.parse(env.GOOGLE_DRIVE_FALLBACK_ACCOUNTS);
    if (!Array.isArray(fallback) || !fallback.every(isServiceAccount)) {
        throw new Error("Invalid Drive fallback accounts");
    }
    const accounts = [primary, ...fallback];
    if (new Set(accounts.map(({ clientEmail }) => clientEmail)).size !== accounts.length) {
        throw new Error("Duplicate Drive service accounts");
    }
    return accounts;
}

function quotaResponse(res: Response): Response {
    const retryAfter = res.headers.get("Retry-After");
    return new Response(null, {
        status: 429,
        headers: retryAfter ? { "Retry-After": retryAfter } : undefined,
    });
}

async function driveQuota(res: Response): Promise<"account" | "other" | undefined> {
    const data = await res.json<{ error?: { errors?: { reason?: string }[] } }>().catch((err: unknown) => {
        if (!(err instanceof SyntaxError)) throw err;
        return null;
    });
    const errors = data?.error?.errors;
    if (!Array.isArray(errors)) return;
    if (errors.some((entry) => entry?.reason === "downloadQuotaExceeded" ||
        entry?.reason === "rateLimitExceeded" || entry?.reason === "dailyLimitExceeded")) return "other";
    if (errors.some((entry) => entry?.reason === "userRateLimitExceeded")) return "account";
}

function isFresh(token: GoogleToken | null | undefined): token is GoogleToken {
    return typeof token?.token === "string" && token.token.length > 0 &&
        Number.isFinite(token.expiresAt) && token.expiresAt > Date.now() / 1000 + refreshBuffer;
}

export class GoogleDrive {
    constructor(private env: Env) { }

    private async fetchNewAccessToken(account: ServiceAccount): Promise<GoogleToken> {
        const now = Math.floor(Date.now() / 1000);

        const payload = {
            iss: account.clientEmail,
            scope: "https://www.googleapis.com/auth/drive.readonly",
            aud: "https://oauth2.googleapis.com/token",
            exp: now + 3600,
            iat: now,
        };

        const jwtToken = await sign(payload, account.privateKey.replace(/\\n/g, "\n").trim(), "RS256");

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

    private async getAccessToken(account: ServiceAccount, rejectedToken?: string): Promise<string> {
        const kvKey = `google_drive_access_token:${account.clientEmail}`;
        const memory = memoryTokens.get(kvKey);
        if (isFresh(memory) && memory.token !== rejectedToken) return memory.token;

        if (!rejectedToken) {
            const cached = await this.env.zplex.get<GoogleToken>(kvKey, "json");
            if (isFresh(cached)) {
                memoryTokens.set(kvKey, cached);
                return cached.token;
            }
        }

        const newToken = await this.fetchNewAccessToken(account);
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

    private async download(account: ServiceAccount, url: URL, range?: string): Promise<Response> {
        const headers = new Headers();
        if (range) headers.set("Range", range);

        const token = await this.getAccessToken(account);
        headers.set("Authorization", `Bearer ${token}`);
        const res = await fetch(url, { headers });
        if (res.status !== 401) return res;

        await res.body?.cancel();
        headers.set("Authorization", `Bearer ${await this.getAccessToken(account, token)}`);
        return fetch(url, { headers });
    }

    async getFileStream(fileId: string, range?: string): Promise<Response> {
        const accounts = getServiceAccounts(this.env);
        const url = new URL(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}`);
        url.searchParams.set("alt", "media");
        url.searchParams.set("supportsAllDrives", "true");

        for (const [index, account] of accounts.entries()) {
            const res = await this.download(account, url, range);
            if (res.status !== 403) return res;

            const quota = await driveQuota(res);
            if (!quota) return new Response(null, { status: 403 });
            if (quota !== "account" || index === accounts.length - 1) return quotaResponse(res);
            console.warn({ event: "drive_account_rate_limited", accountIndex: index });
        }
        throw new Error("No Drive service account available");
    }
}
