const failures = {
  network: [502, 'Upstream connection failed'],
  timeout: [504, 'Upstream request timed out'],
  rate_limit: [429, 'Too many requests'],
  auth: [401, 'Authorization failed'],
  upstream: [502, 'Upstream service failed'],
  unknown: [500, 'Internal server error'],
} as const

export function errorResponse(code: keyof typeof failures, status = failures[code][0] as number, headers?: HeadersInit): Response {
  return Response.json({ code, error: failures[code][1] }, { status, headers })
}
