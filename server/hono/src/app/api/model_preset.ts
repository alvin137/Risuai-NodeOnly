import { Hono } from 'hono'
import crypto from 'node:crypto'

export const modelPresetApp = new Hono()


// Vertex / google-service-account access tokens. The browser cannot sign the
// RS256 JWT itself: crypto.subtle needs a Secure Context that HTTP remote
// access lacks, and node:crypto isn't in the client bundle. So the client
// forwards the SA JSON here and the server signs + exchanges it. Google's token
// response is forwarded verbatim so the client maps statuses unchanged.
// Never log the SA JSON / private key / assertion / OAuth body.
const GOOGLE_OAUTH_TOKEN_URI = 'https://oauth2.googleapis.com/token'
modelPresetApp.post('/google-service-account/token', async (c) => {
    try {
        const body = await c.req.json()
        const serviceAccountJson = body.serviceAccountJson
        const scope = (body && typeof body.scope === 'string' && body.scope.length > 0)
            ? body.scope
            : 'https://www.googleapis.com/auth/cloud-platform'
        if (typeof serviceAccountJson !== 'string' || serviceAccountJson.length === 0) {
            return c.json({ error: 'serviceAccountJson required' }, 400)
        }
        let sa
        try {
            sa = JSON.parse(serviceAccountJson)
        } catch {
            return c.json({ error: 'invalid service account JSON' }, 400)
            return
        }
        const clientEmail = sa && sa.client_email
        const privateKey = sa && sa.private_key
        const kid = sa && sa.private_key_id
        const tokenUri = (sa && typeof sa.token_uri === 'string' && sa.token_uri.length > 0)
            ? sa.token_uri
            : GOOGLE_OAUTH_TOKEN_URI
        if (typeof clientEmail !== 'string' || typeof privateKey !== 'string') {
            return c.json({ error: 'service account missing client_email / private_key' }, 400)
        }
        // SSRF / signed-JWT exfiltration guard: only Google's documented endpoint.
        if (tokenUri !== GOOGLE_OAUTH_TOKEN_URI) {
            return c.json({ error: 'unsupported token_uri' }, 400)
        }
        const nowSec = Math.floor(Date.now() / 1000)
        const header = { alg: 'RS256', typ: 'JWT' }
        if (typeof kid === 'string' && kid.length > 0) header.kid = kid
        const payload = { iss: clientEmail, scope, aud: tokenUri, iat: nowSec, exp: nowSec + 3600 }
        const signingInput =
            `${Buffer.from(JSON.stringify(header)).toString('base64url')}.` +
            `${Buffer.from(JSON.stringify(payload)).toString('base64url')}`
        let signature
        try {
            const signer = crypto.createSign('RSA-SHA256')
            signer.update(signingInput)
            signer.end()
            signature = signer.sign(privateKey).toString('base64url')
        } catch {
            return c.json({ error: 'failed to sign with the provided private key' }, 400)
        }
        const assertion = `${signingInput}.${signature}`

        let googleRes
        try {
            googleRes = await fetch(tokenUri, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/x-www-form-urlencoded',
                    Accept: 'application/json',
                },
                body: new URLSearchParams({
                    grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
                    assertion,
                }).toString(),
            })
        } catch {
            return c.json({ error: 'OAuth token endpoint unreachable' }, 502)
        }

        // Forward Google's status + body verbatim (client maps errors).
        const text = await googleRes.text().catch(() => '')

        const headers = new Headers()
        const contentType = googleRes.headers.get('content-type')

        if (contentType) headers.set('content-type', contentType)

        return new Response(text, {
            status: googleRes.status,
            headers,
            })
    } catch {
        return c.json({ error: 'service account token exchange failed' }, 500)
    }
})
