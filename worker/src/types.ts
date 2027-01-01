export interface Env {
  // Bindings
  ASSETS: Fetcher
  R2: R2Bucket
  ACCOUNT_BACKUP_WRITER?: DurableObjectNamespace
  KV: KVNamespace

  // Vars
  USERNAME: string
  APPLE_HOST_ALLOWLIST: string
  SESSION_TTL_SECONDS: string
  /** Optional override for the UA used in the Apple SAP setup handshake. */
  SAP_USER_AGENT?: string
  /** Date release version injected at deploy; reported by /healthz only. */
  APP_VERSION?: string
  APP_COMMIT?: string
  APP_DEPLOYED_AT?: string
  /** TTL of minted /i/ /m/ /d/ links, clamped to 7 days. */
  INSTALL_LINK_TTL_SECONDS?: string
  /** Set to 'off' to refuse legacy unsigned links once they have aged out. */
  INSTALL_LEGACY_LINKS?: string
  /** Max parts a browser may register for one upload (default 2048 = 16 GiB). */
  UPLOAD_MAX_PARTS?: string

  // Secrets (wrangler secret put)
  PASSWORD_BCRYPT: string
  INSTALL_TOKEN_SECRET?: string
  R2_ACCOUNT_ID?: string
  R2_ACCESS_KEY_ID?: string
  R2_SECRET_ACCESS_KEY?: string
}

export interface SessionData {
  username: string
  createdAt: number
  lastSeenAt: number
  /** Session epoch at issue time; a logout bumps it and kills older sessions. */
  epoch?: number
}

export interface AssetMetadata {
  bundleId: string
  version: string
  title: string
  size: number
  sha256?: string
  contentType: string
  uploadedAt: number
  keep?: boolean
  expiresAt?: number | null
  r2Key: string
  /** appleId email used to patch */
  email?: string
  /** Lifecycle: 'ready' = complete and downloadable. */
  status?: 'ready'
  /** Set when the completed object failed post-upload reconciliation. */
  failed?: boolean
  /** Only set on failure records; never a real asset. */
  error?: string
}
