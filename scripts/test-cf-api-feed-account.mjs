/**
 * Try Cloudflare API token against feed R2 account (no secrets printed).
 */
import dotenv from "dotenv";
dotenv.config();

const accountId = (process.env.FEED_R2_ENDPOINT || "").match(/https:\/\/([a-f0-9]+)/)?.[1];
const token = process.env.CF_API_TOKEN;

if (!accountId || !token) {
    console.log(JSON.stringify({ ok: false, reason: "missing FEED_R2_ENDPOINT or CF_API_TOKEN" }));
    process.exit(0);
}

const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/r2/buckets`;
const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
});
const body = await res.json().catch(() => ({}));
console.log(JSON.stringify({
    ok: res.ok,
    status: res.status,
    feedAccountId: accountId,
    bucketCount: body?.result?.buckets?.length ?? null,
    errors: body?.errors?.map((e) => e.message)?.slice(0, 2) ?? null,
}, null, 2));
