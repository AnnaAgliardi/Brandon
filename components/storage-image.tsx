'use client'

import { useEffect, useState } from 'react'
import { getSignedUrl, StorageBucket } from '@/lib/storage'

interface StorageImageProps
  extends Omit<React.ImgHTMLAttributes<HTMLImageElement>, 'src' | 'onError'> {
  bucket: StorageBucket
  path: string | null | undefined
  /** Shown while signing or when the object can't be loaded. Omit to render nothing on failure. */
  fallbackSrc?: string
}

/**
 * Renders an image from a private storage bucket via a short-lived signed URL.
 */
export function StorageImage({
  bucket,
  path,
  fallbackSrc,
  alt,
  ...imgProps
}: StorageImageProps) {
  const [src, setSrc] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let cancelled = false
    setSrc(null)
    setFailed(false)

    if (!path) return

    getSignedUrl(bucket, path).then((url) => {
      if (cancelled) return
      if (url) {
        setSrc(url)
      } else {
        setFailed(true)
      }
    })

    return () => {
      cancelled = true
    }
  }, [bucket, path])

  const effectiveSrc = !failed && src ? src : fallbackSrc
  if (!effectiveSrc) return null

  return (
    <img
      src={effectiveSrc}
      alt={alt}
      onError={() => setFailed(true)}
      {...imgProps}
    />
  )
}
