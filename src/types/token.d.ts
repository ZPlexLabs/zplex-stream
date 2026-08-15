export interface Token {
    username: string;
    fileId: string;
    grantType: string;
    iss: string;
    iat: number;
    exp: number;
}
