// Where the Hookpit API lives. Override with NEXT_PUBLIC_API_URL.
// NEXT_PUBLIC_ means the value is baked into the browser bundle.
export const API_URL =
  process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000';

// Where capture URLs (/h/<slug>) live. Defaults to the API address. Set NEXT_PUBLIC_CAPTURE_URL
// when the API serves them from a separate host name (see HOOKPIT_CAPTURE_HOST on the API).
export const CAPTURE_URL =
  process.env.NEXT_PUBLIC_CAPTURE_URL || API_URL;

// Same shape the API sends (see apps/api/src/capture/capture.service.ts).
export interface CapturedRequest {
  id: string;
  slug: string;
  method: string;
  path: string;
  query: Record<string, unknown>;
  headers: Record<string, string | string[] | undefined>;
  body: string;
  bodySize: number;
  ip: string;
  receivedAt: string;
  /** Only present when the endpoint has a signing secret configured. */
  signature?: SignatureResult;
}

export type SignatureProvider = 'github' | 'stripe' | 'slack';

export interface SignatureResult {
  provider: SignatureProvider;
  status: 'valid' | 'invalid' | 'missing';
  reason?: string;
}

export interface EndpointInfo {
  slug: string;
  createdAt: string;
  /** Captures deleted from this endpoint to stay within the storage limits. */
  evicted: number;
}
