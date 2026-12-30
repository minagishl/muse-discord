const authdSocket = process.env.JARVIS_AUTHD_SOCK ?? '/run/hatch/auth/authd.sock'
const surrogatePath = '/v1/credentials/surrogate'

type CredentialEntry = {
  name?: string
  surrogate?: string
  placement?: string | Record<string, string>
}

export class CredentialError extends Error {}

export async function authorizationSurrogate(
  credentialName: string,
  allowedHosts: string[],
  url: URL,
): Promise<{ header: string; value: string }> {
  if (url.protocol !== 'https:') {
    throw new CredentialError('refusing authenticated request without https')
  }
  if (!allowedHosts.includes(url.hostname.toLowerCase())) {
    throw new CredentialError(`refusing authenticated request to ${url.hostname}`)
  }

  const response = await fetch(`http://authd.local${surrogatePath}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: credentialName }),
    // Bun-specific option for HTTP over a Unix domain socket.
    unix: authdSocket,
    signal: AbortSignal.timeout(5_000),
  } as RequestInit & { unix: string })

  if (!response.ok) {
    throw new CredentialError(`authd returned http ${response.status}`)
  }

  const payload = (await response.json()) as { credentials?: CredentialEntry[] }
  const entry = payload.credentials?.find((item) => item.name === 'access_token')
  const surrogate = entry?.surrogate?.trim()
  if (!surrogate?.startsWith('hsurr:')) {
    throw new CredentialError(`missing access_token surrogate for ${credentialName}`)
  }

  if (entry?.placement === 'bearer_header') {
    return { header: 'authorization', value: `Bearer ${surrogate}` }
  }
  if (
    entry?.placement &&
    typeof entry.placement === 'object' &&
    typeof entry.placement.custom_header === 'string'
  ) {
    return { header: entry.placement.custom_header, value: surrogate }
  }
  throw new CredentialError('unsupported credential placement')
}
