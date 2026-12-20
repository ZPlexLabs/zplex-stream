export interface Env {
    zplex: KVNamespace;
    SECRET_KEY?: string;
    STREAM_GRANT_SECRET?: string;
    ALLOWED_ORIGINS?: string;
    GOOGLE_DRIVE_CLIENT_EMAIL: string;
    GOOGLE_DRIVE_CLIENT_ID: string;
    GOOGLE_DRIVE_PRIVATE_KEY_ID: string;
    GOOGLE_DRIVE_PRIVATE_KEY_PKCS8: string;
}
