/**
 * Unified API fetch wrapper
 * Handles credentials, response parsing, and error handling
 */

import { markRequestFailed, markRequestSucceeded } from './connectivity.js'

/**
 * Fetch wrapper that includes credentials: 'include' and parses JSON response
 * @param {string} url - The URL to fetch
 * @param {object} options - Fetch options (method, headers, body, etc.)
 * @returns {Promise<{response: Response, data: any}>} Object containing response and parsed data
 * @throws {Error} If network error or invalid JSON
 */
export function notifyAdminSessionExpired(response) {
  if (response.status === 401) globalThis.window?.dispatchEvent(new Event('admin-session-expired'))
}

export const apiFetch = async (url, options = {}) => {
  // Ensure credentials are included
  const fetchOptions = {
    ...options,
    credentials: 'include',
  }

  // Perform the fetch. A network error also tells the offline banner that the
  // link is down even while navigator.onLine still claims otherwise.
  let response
  try {
    response = await fetch(url, fetchOptions)
  } catch (error) {
    markRequestFailed()
    throw error
  }
  markRequestSucceeded()

  if (url.startsWith('/r2/')) notifyAdminSessionExpired(response)

  // Parse JSON response
  let data
  try {
    data = await response.json()
  } catch {
    // If JSON parsing fails, create error data
    data = { ok: false, error: 'Invalid response format' }
  }

  return { response, data }
}
