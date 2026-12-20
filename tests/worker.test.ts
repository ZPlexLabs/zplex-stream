import { env } from "cloudflare:workers";
import { decode, sign, verify } from "hono/jwt";
import { afterEach, expect, it, vi } from "vitest";
import app from "../src";
import type { Env } from "../src/types/env";

declare module "cloudflare:workers" {
    interface ProvidedEnv extends Cloudflare.Env {}
}

const dedicatedKey = "dedicated test secret for stream grants";
const legacyKey = "legacy test secret for application JWTs";
const streamPath = "/api/stream/media_1";
const tokenPath = "https://oauth2.googleapis.com/token";
const drivePath = "https://www.googleapis.com/drive/v3/files/media_1?alt=media&supportsAllDrives=true";

async function grant(overrides: Record<string, unknown> = {}, key = dedicatedKey) {
    const now = Math.floor(Date.now() / 1000);
    return sign({
        username: "viewer", fileId: "media_1", grantType: "stream", iss: "zplex-api",
        iat: now, exp: now + 120, ...overrides,
    }, key, "HS256");
}

function bindings(overrides: Partial<Env> = {}): Env {
    return {
        ...env,
        SECRET_KEY: legacyKey,
        STREAM_GRANT_SECRET: dedicatedKey,
        GOOGLE_DRIVE_CLIENT_EMAIL: "primary@example.test",
        GOOGLE_DRIVE_PRIVATE_KEY_PKCS8: "",
        STREAM_USER_LIMIT: { limit: async () => ({ success: true }) },
        STREAM_USER_FILE_LIMIT: { limit: async () => ({ success: true }) },
        ...overrides,
    };
}

async function stream(testEnv: Env, token?: string, path = streamPath) {
    return app.request(path, {
        headers: { Authorization: `Bearer ${token ?? await grant()}`, Range: "bytes=1-2" },
    }, testEnv);
}

async function seedToken(email: string, token: string) {
    await env.zplex.put(`google_drive_access_token:${email}`, JSON.stringify({
        token, expiresAt: Math.floor(Date.now() / 1000) + 3600,
    }));
}

afterEach(() => vi.unstubAllGlobals());

it.each([
    { iss: "another-service" }, { fileId: "another-file" }, { grantType: "access" },
    { username: "" }, { exp: undefined }, { exp: 0 },
])("rejects invalid claims: %j", async (overrides) => {
    expect((await stream(bindings(), await grant(overrides))).status).toBe(401);
});

it("rejects old-key grants after cutover and rejects invalid path parameters", async () => {
    expect((await stream(bindings(), await grant({}, legacyKey))).status).toBe(401);
    expect((await stream(bindings(), undefined, "/api/stream/bad%2Fid")).status).toBe(400);
});

it("rate limits an authenticated user and file before calling Drive", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const limit = vi.fn(async () => ({ success: false }));
    const res = await stream(bindings({
        STREAM_GRANT_SECRET: undefined,
        STREAM_USER_FILE_LIMIT: { limit },
    }), await grant({}, legacyKey));
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("60");
    expect(limit).toHaveBeenCalledWith({ key: '["viewer","media_1"]' });
    expect(fetchMock).not.toHaveBeenCalled();
});

it("refreshes a rejected KV token, signs a Google assertion, and preserves the byte range", async () => {
    const keys = await crypto.subtle.generateKey({
        name: "RSASSA-PKCS1-v1_5", modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256",
    }, true, ["sign", "verify"]);
    if (!("privateKey" in keys)) throw new Error("Expected an RSA key pair");
    const keyData = await crypto.subtle.exportKey("pkcs8", keys.privateKey);
    if (!(keyData instanceof ArrayBuffer)) throw new Error("Expected a binary private key");
    const pkcs8 = new Uint8Array(keyData);
    const pem = `-----BEGIN PRIVATE KEY-----\\n${btoa(String.fromCharCode(...pkcs8))}\\n-----END PRIVATE KEY-----`;
    const email = "refresh@example.test";
    await seedToken(email, "rejected");
    const requests: string[] = [];
    const write = vi.fn(env.zplex.put.bind(env.zplex));
    vi.stubGlobal("fetch", async (input: URL | string, init: RequestInit) => {
        const url = String(input);
        if (url === tokenPath) {
            expect(init.body).toBeInstanceOf(URLSearchParams);
            if (!(init.body instanceof URLSearchParams)) throw new Error("Missing token exchange body");
            const assertion = init.body.get("assertion") ?? "";
            expect(await verify(assertion, keys.publicKey, "RS256")).toMatchObject({ iss: email, aud: tokenPath });
            expect(decode(assertion).header).not.toHaveProperty("kid");
            return Response.json({ access_token: "fresh", expires_in: 3600, token_type: "Bearer" });
        }
        expect(url).toBe(drivePath);
        const headers = new Headers(init.headers);
        expect(headers.get("Range")).toBe("bytes=1-2");
        const auth = headers.get("Authorization") ?? "";
        requests.push(auth);
        if (auth === "Bearer rejected") return new Response("Invalid credentials", { status: 401 });
        return new Response("bc", {
            status: 206,
            headers: { "Content-Range": "bytes 1-2/3", "X-Guploader-Uploadid": "private" },
        });
    });
    const res = await stream(bindings({
        GOOGLE_DRIVE_CLIENT_EMAIL: email,
        GOOGLE_DRIVE_PRIVATE_KEY_PKCS8: pem,
        zplex: { ...env.zplex, get: env.zplex.get.bind(env.zplex), put: write },
    }));
    expect(res.status).toBe(206);
    expect(res.headers.get("Content-Range")).toBe("bytes 1-2/3");
    expect(res.headers.has("X-Guploader-Uploadid")).toBe(false);
    expect(await res.text()).toBe("bc");
    expect(requests).toEqual(["Bearer rejected", "Bearer fresh"]);
    expect(write).toHaveBeenCalledWith(`google_drive_access_token:${email}`, expect.any(String),
        { expirationTtl: expect.any(Number) });
    expect(write.mock.calls[0]?.[2]?.expirationTtl).toBeGreaterThanOrEqual(3590);
});

it.each([
    { reason: "userRateLimitExceeded", status: 206, calls: ["Bearer primary", "Bearer fallback"] },
    { reason: "downloadQuotaExceeded", status: 429, calls: ["Bearer primary"] },
    { reason: "insufficientFilePermissions", status: 403, calls: ["Bearer primary"] },
])("only fails over on an account-specific quota ($reason)", async ({ reason, status, calls }) => {
    const primary = `primary-${reason}@example.test`;
    const fallback = `fallback-${reason}@example.test`;
    await seedToken(primary, "primary");
    await seedToken(fallback, "fallback");
    const requests: (string | null)[] = [];
    vi.stubGlobal("fetch", async (input: URL, init: RequestInit) => {
        expect(String(input)).toBe(drivePath);
        const auth = new Headers(init.headers).get("Authorization");
        requests.push(auth);
        if (auth === "Bearer fallback") return new Response("bc", { status: 206 });
        return Response.json({ error: { message: "upstream detail", errors: [{ reason }] } }, { status: 403 });
    });
    const res = await stream(bindings({
        GOOGLE_DRIVE_CLIENT_EMAIL: primary,
        GOOGLE_DRIVE_PRIVATE_KEY_PKCS8: "unused; seeded in KV",
        GOOGLE_DRIVE_FALLBACK_ACCOUNTS: JSON.stringify([{ clientEmail: fallback, privateKey: "unused" }]),
    }));
    expect(res.status).toBe(status);
    expect(await res.text()).not.toContain("upstream detail");
    expect(requests).toEqual(calls);
});

it("keeps the total size on a 416 and hides upstream error details", async () => {
    const email = "range@example.test";
    await seedToken(email, "token");
    vi.stubGlobal("fetch", async () => new Response("upstream detail", {
        status: 416, headers: { "Content-Range": "bytes */3", "Set-Cookie": "private=1" },
    }));
    const res = await stream(bindings({
        GOOGLE_DRIVE_CLIENT_EMAIL: email, GOOGLE_DRIVE_PRIVATE_KEY_PKCS8: "unused",
    }));
    expect(res.status).toBe(416);
    expect(res.headers.get("Content-Range")).toBe("bytes */3");
    expect(res.headers.has("Set-Cookie")).toBe(false);
    expect(await res.json()).toEqual({ message: "Requested range is not satisfiable" });
});

it("reports liveness without Drive credentials", async () => {
    const res = await app.request("/health", undefined, bindings({
        GOOGLE_DRIVE_CLIENT_EMAIL: "",
        GOOGLE_DRIVE_PRIVATE_KEY_PKCS8: "",
    }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok" });
});
