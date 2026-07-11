import { getSupabaseClientOrNull } from './supabase-browser'

// Client-side helpers for the private storage buckets. Objects are accessed
// via short-lived signed URLs (or authenticated downloads) instead of public
// URLs, so nothing is fetchable without a valid session. Signing uses the
// caller's JWT and is authorized by the buckets' SELECT policies.

export type StorageBucket = 'assets-full' | 'assets-preview'

const SIGNED_URL_TTL_SECONDS = 60 * 60 // 1 hour

// Re-sign a little before the URL actually expires so a cached URL never goes
// stale while it's still on screen.
const EXPIRY_MARGIN_MS = 5 * 60 * 1000

const signedUrlCache = new Map<string, { url: string; expiresAt: number }>()

export async function getSignedUrl(
  bucket: StorageBucket,
  path: string
): Promise<string | null> {
  const key = `${bucket}/${path}`
  const cached = signedUrlCache.get(key)
  if (cached && cached.expiresAt > Date.now()) {
    return cached.url
  }

  const supabase = getSupabaseClientOrNull()
  if (!supabase) return null

  const { data, error } = await supabase.storage
    .from(bucket)
    .createSignedUrl(path, SIGNED_URL_TTL_SECONDS)

  if (error || !data?.signedUrl) {
    console.error(`Failed to sign storage URL for ${key}:`, error)
    return null
  }

  signedUrlCache.set(key, {
    url: data.signedUrl,
    expiresAt: Date.now() + SIGNED_URL_TTL_SECONDS * 1000 - EXPIRY_MARGIN_MS,
  })
  return data.signedUrl
}

/** Download a storage object with the user's session and save it locally. */
export async function downloadFromStorage(
  bucket: StorageBucket,
  path: string
): Promise<void> {
  const supabase = getSupabaseClientOrNull()
  if (!supabase) {
    throw new Error('Supabase is not configured')
  }

  const { data, error } = await supabase.storage.from(bucket).download(path)
  if (error || !data) {
    throw new Error('Failed to download file')
  }

  const url = URL.createObjectURL(data)
  const link = document.createElement('a')
  link.href = url
  link.download = path.split('/').pop() || 'asset'
  document.body.appendChild(link)
  link.click()
  document.body.removeChild(link)
  URL.revokeObjectURL(url)
}
