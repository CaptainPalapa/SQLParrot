// ABOUTME: API client for the SQL Parrot backend
// ABOUTME: Wraps fetch with session handling and a consistent response shape

/**
 * Normalize API responses to a consistent format: { success, data, messages, timestamp }.
 * Some endpoints return their payload directly instead of inside 'data'.
 * @param {string} endpoint - The API endpoint
 * @param {Object} response - The raw response from the backend
 * @returns {Object} Normalized response
 */
const normalizeResponse = (endpoint, response) => {
  const path = endpoint.replace(/^\/api\//, '');

  // Groups endpoint
  if (path === 'groups') {
    // { success, data: { groups: [...] }, ... } - lift groups array to data
    if (response.data?.groups) {
      return { ...response, data: response.data.groups };
    }
    return response;
  }

  // Snapshots endpoint (groups/:id/snapshots)
  if (path.match(/^groups\/[^/]+\/snapshots$/)) {
    // Direct { snapshots: [...], metadata } - convert to standard format
    if (response.snapshots !== undefined) {
      return {
        success: true,
        data: response.snapshots,
        metadata: response.metadata,
        messages: { error: [], warning: [], info: [], success: [] },
        timestamp: new Date().toISOString()
      };
    }
    return response;
  }

  // Databases endpoint
  if (path === 'databases') {
    // Direct { databases: [...] } - convert to standard format
    if (response.databases !== undefined && response.data === undefined) {
      return {
        success: true,
        data: response.databases,
        messages: { error: [], warning: [], info: [], success: [] },
        timestamp: new Date().toISOString()
      };
    }
    return response;
  }

  // Settings endpoint
  if (path === 'settings') {
    // Direct settings object { preferences, ... } - wrap in standard format
    if (response.preferences !== undefined && response.data === undefined) {
      return {
        success: true,
        data: response,
        messages: { error: [], warning: [], info: [], success: [] },
        timestamp: new Date().toISOString()
      };
    }
    return response;
  }

  // Default - return as-is
  return response;
};

// Fired when the server no longer accepts this login: it expired, or SQL Parrot restarted
export const SESSION_ENDED_EVENT = 'sqlparrot:session-ended';

/**
 * Make an API call
 * @param {string} endpoint - API endpoint path (e.g., '/api/groups')
 * @param {Object} options - Request options
 * @param {string} options.method - HTTP method (GET, POST, PUT, DELETE)
 * @param {Object} options.body - Request body (for POST/PUT)
 * @returns {Promise<Object>} API response
 */
export async function apiCall(endpoint, options = {}) {
  const method = options.method || 'GET';
  const body = options.body || null;

  const fetchOptions = {
    method,
    headers: {},
    // Prevent browser caching - always fetch fresh data on refresh
    cache: 'no-cache'
  };

  // Add session token if available (for password-protected routes)
  const sessionToken = sessionStorage.getItem('sessionToken');
  if (sessionToken) {
    fetchOptions.headers['X-Session-Token'] = sessionToken;
  }

  if (body) {
    fetchOptions.headers['Content-Type'] = 'application/json';
    fetchOptions.body = JSON.stringify(body);
  }

  const response = await fetch(endpoint, fetchOptions);

  // Handle 401 Unauthorized - password required. Under /api/auth it means a wrong password
  // was typed, and the answer says so, which is handled below with the other errors.
  if (response.status === 401 && !endpoint.startsWith('/api/auth/')) {
    // A late answer to an old login must not end a newer one
    if (sessionStorage.getItem('sessionToken') === sessionToken) {
      window.dispatchEvent(new Event(SESSION_ENDED_EVENT));
    }
    return {
      success: false,
      data: null,
      messages: {
        error: ['Authentication required'],
        warning: [],
        info: [],
        success: []
      },
      timestamp: new Date().toISOString(),
      requiresAuth: true
    };
  }

  // Handle other error status codes (400, 500, etc.)
  if (!response.ok) {
    let errorData;
    try {
      errorData = await response.json();
    } catch {
      errorData = { error: `HTTP ${response.status}: ${response.statusText}` };
    }
    // Keep the details, such as which databases failed or which snapshots are in the way
    return {
      ...errorData,
      success: false,
      error: errorData.error || errorData.messages?.error?.[0] || `HTTP ${response.status}`,
      messages: errorData.messages || { error: [errorData.error || `HTTP ${response.status}`], warning: [], info: [], success: [] },
      timestamp: new Date().toISOString()
    };
  }

  const result = await response.json();

  // Store session token if provided
  if (result.data?.sessionToken) {
    sessionStorage.setItem('sessionToken', result.data.sessionToken);
  }

  return normalizeResponse(endpoint, result);
}

// Convenience methods for common HTTP verbs
export const api = {
  get: (endpoint) => apiCall(endpoint, { method: 'GET' }),
  post: (endpoint, body) => apiCall(endpoint, { method: 'POST', body }),
  put: (endpoint, body) => apiCall(endpoint, { method: 'PUT', body }),
  delete: (endpoint, body) => apiCall(endpoint, { method: 'DELETE', body }),

  // Profile management
  getProfiles: () => apiCall('/api/profiles'),
  getProfile: (id) => apiCall(`/api/profiles/${id}`),
  createProfile: (profileData) => apiCall('/api/profiles', {
    method: 'POST',
    body: profileData
  }),
  updateProfile: (id, profileData) => apiCall(`/api/profiles/${id}`, {
    method: 'PUT',
    body: profileData
  }),
  deleteProfile: (id) => apiCall(`/api/profiles/${id}`, {
    method: 'DELETE'
  }),
  setActiveProfile: (id) => apiCall(`/api/profiles/${id}/activate`, {
    method: 'POST'
  }),
};
