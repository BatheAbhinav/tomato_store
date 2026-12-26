import { createHmac, timingSafeEqual } from 'node:crypto';

export const signPayload = (secret: string, timestamp: number, rawBody: string | Buffer) =>
    createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest('hex');

/** Header format: `t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`. */
export function verifySignature(
    header: string | undefined,
    rawBody: Buffer | undefined,
    secret: string,
    toleranceSeconds: number,
    nowSeconds = Math.floor(Date.now() / 1000),
): boolean {
    if (!header || !rawBody) return false;
    const parts = header
        .split(',')
        .map((part) => part.trim().split('=') as [string, string | undefined]);
    const rawTime = parts.find(([k]) => k === 't')?.[1];
    if (!rawTime || !/^\d{1,12}$/.test(rawTime)) return false;
    if (Math.abs(nowSeconds - Number(rawTime)) > toleranceSeconds) return false;

    const expected = createHmac('sha256', secret).update(`${rawTime}.`).update(rawBody).digest();
    return parts
        .filter(([k, v]) => k === 'v1' && v && /^[0-9a-f]{64}$/i.test(v))
        .some(([, v]) => timingSafeEqual(Buffer.from(v!, 'hex'), expected));
}
