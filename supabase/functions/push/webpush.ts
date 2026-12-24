// Web Push só com Web Crypto: a biblioteca usual depende de partes do Node que falham em funções na nuvem.
// Cifra: RFC 8291 e 8188. Identificação do remetente (VAPID): RFC 8292.

export interface Subscription {
  endpoint: string
  p256dh: string
  auth: string
}

type Bytes = Uint8Array<ArrayBuffer>
const EC = { name: 'ECDH', namedCurve: 'P-256' }
const text = (value: string): Bytes => new TextEncoder().encode(value)

export const toBase64Url = (bytes: Bytes) =>
  btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
export const fromBase64Url = (value: string): Bytes =>
  Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), (c) => c.charCodeAt(0))

function concat(...parts: Bytes[]): Bytes {
  const all = new Uint8Array(parts.reduce((size, part) => size + part.length, 0))
  let at = 0
  for (const part of parts) {
    all.set(part, at)
    at += part.length
  }
  return all
}

async function hkdf(salt: Bytes, secret: Bytes, info: Bytes, size: number): Promise<Bytes> {
  const key = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveBits'])
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, size * 8))
}

/** `salt` e `keys` só são passados no teste, para comparar com o exemplo da RFC. */
export async function encrypt(
  message: string,
  { p256dh, auth }: Subscription,
  salt: Bytes = crypto.getRandomValues(new Uint8Array(16)),
  keys?: CryptoKeyPair,
): Promise<Bytes> {
  const { publicKey, privateKey } = keys ?? ((await crypto.subtle.generateKey(EC, true, ['deriveBits'])) as CryptoKeyPair)
  const device = fromBase64Url(p256dh)
  const sender = new Uint8Array(await crypto.subtle.exportKey('raw', publicKey))
  const deviceKey = await crypto.subtle.importKey('raw', device, EC, false, [])
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: deviceKey }, privateKey, 256))
  const secret = await hkdf(fromBase64Url(auth), shared, concat(text('WebPush: info\0'), device, sender), 32)
  const key = await hkdf(salt, secret, text('Content-Encoding: aes128gcm\0'), 16)
  const iv = await hkdf(salt, secret, text('Content-Encoding: nonce\0'), 12)
  const aes = await crypto.subtle.importKey('raw', key, 'AES-GCM', false, ['encrypt'])
  // O 2 marca o fim do único bloco.
  const body = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, aes, concat(text(message), new Uint8Array([2])))
  return concat(salt, new Uint8Array([0, 0, 16, 0, sender.length]), sender, new Uint8Array(body))
}

export async function createKey(): Promise<JsonWebKey> {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
  const { kty, crv, x, y, d } = await crypto.subtle.exportKey('jwk', (pair as CryptoKeyPair).privateKey)
  return { kty, crv, x, y, d }
}

export const publicKeyOf = ({ x, y }: JsonWebKey) =>
  toBase64Url(concat(new Uint8Array([4]), fromBase64Url(x!), fromBase64Url(y!)))

async function authorization(endpoint: string, jwk: JsonWebKey, contact: string) {
  const algorithm = { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' }
  const part = (value: object) => toBase64Url(text(JSON.stringify(value)))
  const exp = Math.floor(Date.now() / 1000) + 12 * 3600
  const data = `${part({ typ: 'JWT', alg: 'ES256' })}.${part({ aud: new URL(endpoint).origin, exp, sub: contact })}`
  const key = await crypto.subtle.importKey('jwk', jwk, algorithm, false, ['sign'])
  const signature = new Uint8Array(await crypto.subtle.sign(algorithm, key, text(data)))
  return `vapid t=${data}.${toBase64Url(signature)}, k=${publicKeyOf(jwk)}`
}

/** `contact` é o endereço que o serviço de notificação usa para achar o responsável pelo envio. */
export async function send(subscription: Subscription, message: string, jwk: JsonWebKey, contact: string) {
  const response = await fetch(subscription.endpoint, {
    method: 'POST',
    headers: {
      Authorization: await authorization(subscription.endpoint, jwk, contact),
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      // Aparelho desligado recebe ao voltar, se voltar em até 4 horas.
      TTL: '14400',
      Urgency: 'high',
    },
    body: await encrypt(message, subscription),
    // O endereço vem do aparelho: não seguir para outro lugar.
    redirect: 'manual',
    signal: AbortSignal.timeout(10_000),
  })
  await response.body?.cancel()
  return response.status
}
