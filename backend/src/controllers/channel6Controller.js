/**
 * Full-Stack Internet Radio Streaming System
 * Channel 6 Queue Proxy Controller (backend/src/controllers/channel6Controller.js)
 * Securely proxies admin Up Next queue operations to the dedicated Channel 6 streaming server.
 */

const http = require('http');
const https = require('https');
const db = require('../config/db');

let cachedStreamerUrl = null;
let cacheExpiresAt = 0;

/**
 * Extracts authentication token from Authorization header, cookie, or query parameter
 */
function extractToken(req) {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    return authHeader.substring(7).trim();
  }
  if (req.cookies && req.cookies.token) {
    return req.cookies.token;
  }
  if (req.query && req.query.token) {
    return String(req.query.token).trim();
  }
  return null;
}

/**
 * Resolves the Channel 6 streamer base URL.
 * Priority:
 * 1. process.env.CHANNEL6_STREAMER_URL
 * 2. Station #6 `stream_url` origin from database (cached 60s)
 * 3. Default fallback: http://localhost:8000
 */
async function getStreamerBaseUrl() {
  if (process.env.CHANNEL6_STREAMER_URL) {
    return process.env.CHANNEL6_STREAMER_URL.replace(/\/+$/, '');
  }

  const now = Date.now();
  if (cachedStreamerUrl && cacheExpiresAt > now) {
    return cachedStreamerUrl;
  }

  try {
    const stations = await db.query('SELECT stream_url FROM stations WHERE id = 6 LIMIT 1');
    if (stations && stations.length > 0 && stations[0].stream_url) {
      const parsed = new URL(stations[0].stream_url);
      cachedStreamerUrl = `${parsed.protocol}//${parsed.host}`;
      cacheExpiresAt = now + 60000;
      return cachedStreamerUrl;
    }
  } catch (err) {
    console.warn('[Channel6Proxy] Error reading station 6 stream_url from DB:', err.message);
  }

  return 'http://localhost:8000';
}

/**
 * Generic HTTP proxy handler forwarding JSON REST calls to Channel 6 Streamer
 */
async function proxyToStreamer(req, res, targetPath, method = 'GET') {
  let baseUrl;
  try {
    baseUrl = await getStreamerBaseUrl();
  } catch (err) {
    return res.status(500).json({
      success: false,
      message: 'Failed to resolve Channel 6 streaming server configuration.',
      error: err.message
    });
  }

  const token = extractToken(req);

  let targetUrl;
  try {
    targetUrl = new URL(targetPath, baseUrl);
  } catch (err) {
    return res.status(500).json({
      success: false,
      message: 'Invalid Channel 6 streamer URL path.',
      error: err.message
    });
  }

  const client = targetUrl.protocol === 'https:' ? https : http;
  const headers = {
    'Accept': 'application/json',
    'User-Agent': 'PulseCast-Backend-Proxy/1.0'
  };

  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  let bodyData = null;
  if (req.body && (method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE')) {
    if (Object.keys(req.body).length > 0) {
      bodyData = JSON.stringify(req.body);
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(bodyData);
    }
  }

  const proxyReq = client.request(
    targetUrl,
    {
      method,
      headers,
      timeout: 10000
    },
    (proxyRes) => {
      const chunks = [];
      proxyRes.on('data', chunk => chunks.push(chunk));
      proxyRes.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        const contentType = proxyRes.headers['content-type'] || '';
        res.status(proxyRes.statusCode || 200);

        if (contentType.includes('application/json')) {
          try {
            return res.json(JSON.parse(raw));
          } catch (_) {
            return res.send(raw);
          }
        }
        res.send(raw);
      });
    }
  );

  proxyReq.on('timeout', () => {
    proxyReq.destroy();
    if (!res.headersSent) {
      res.status(504).json({
        success: false,
        message: 'Channel 6 streamer timed out. Please check server load or connection.'
      });
    }
  });

  proxyReq.on('error', (err) => {
    console.error(`[Channel6Proxy] Error connecting to streamer at ${targetUrl.href}:`, err.message);
    if (!res.headersSent) {
      res.status(502).json({
        success: false,
        message: 'Channel 6 streaming server is currently unavailable or unreachable.',
        error: err.message
      });
    }
  });

  if (bodyData) {
    proxyReq.write(bodyData);
  }
  proxyReq.end();
}

/**
 * GET /api/admin/channel6/queue
 * Proxies to Channel 6 Streamer GET /api/admin/channel6/queue
 */
async function getQueue(req, res) {
  return proxyToStreamer(req, res, '/api/admin/channel6/queue', 'GET');
}

/**
 * GET /api/admin/channel6/tracks
 * Proxies to Channel 6 Streamer GET /api/admin/channel6/tracks
 */
async function getTracks(req, res) {
  return proxyToStreamer(req, res, '/api/admin/channel6/tracks', 'GET');
}

/**
 * POST /api/admin/channel6/queue
 * Proxies to Channel 6 Streamer POST /api/admin/channel6/queue
 */
async function enqueueTracks(req, res) {
  return proxyToStreamer(req, res, '/api/admin/channel6/queue', 'POST');
}

/**
 * PUT /api/admin/channel6/queue/reorder
 * Proxies to Channel 6 Streamer PUT /api/admin/channel6/queue/reorder
 */
async function reorderQueue(req, res) {
  return proxyToStreamer(req, res, '/api/admin/channel6/queue/reorder', 'PUT');
}

/**
 * DELETE /api/admin/channel6/queue/:itemId
 * Proxies to Channel 6 Streamer DELETE /api/admin/channel6/queue/:itemId
 */
async function removeQueueItem(req, res) {
  const itemId = encodeURIComponent(req.params.itemId || '');
  return proxyToStreamer(req, res, `/api/admin/channel6/queue/${itemId}`, 'DELETE');
}

/**
 * DELETE /api/admin/channel6/queue
 * Proxies to Channel 6 Streamer DELETE /api/admin/channel6/queue
 */
async function clearQueue(req, res) {
  return proxyToStreamer(req, res, '/api/admin/channel6/queue', 'DELETE');
}

/**
 * POST /api/admin/channel6/rescan
 * Proxies to Channel 6 Streamer POST /api/admin/channel6/rescan
 */
async function rescanLibrary(req, res) {
  return proxyToStreamer(req, res, '/api/admin/channel6/rescan', 'POST');
}

/**
 * GET /api/admin/channel6/queue/events
 * Proxies the SSE stream from Channel 6 Streamer GET /api/admin/channel6/queue/events
 */
async function streamQueueEvents(req, res) {
  let baseUrl;
  try {
    baseUrl = await getStreamerBaseUrl();
  } catch (err) {
    return res.status(500).json({
      success: false,
      message: 'Failed to resolve Channel 6 streaming server configuration.',
      error: err.message
    });
  }

  const token = extractToken(req);

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    'Access-Control-Allow-Origin': '*',
    'X-Accel-Buffering': 'no'
  });
  if (typeof res.flushHeaders === 'function') {
    res.flushHeaders();
  }

  let targetUrl;
  try {
    targetUrl = new URL('/api/admin/channel6/queue/events', baseUrl);
    if (token) {
      targetUrl.searchParams.set('token', token);
    }
  } catch (err) {
    res.write(`event: error\ndata: ${JSON.stringify({ message: 'Invalid streamer URL configuration' })}\n\n`);
    res.end();
    return;
  }

  const client = targetUrl.protocol === 'https:' ? https : http;
  const proxyReq = client.request(
    targetUrl,
    {
      method: 'GET',
      headers: {
        'Accept': 'text/event-stream',
        'Authorization': token ? `Bearer ${token}` : '',
        'User-Agent': 'PulseCast-Backend-Proxy/1.0'
      }
    },
    (proxyRes) => {
      if (proxyRes.statusCode !== 200) {
        let errData = '';
        proxyRes.on('data', chunk => { errData += chunk; });
        proxyRes.on('end', () => {
          res.write(`event: error\ndata: ${JSON.stringify({ status: proxyRes.statusCode, message: errData || 'Streamer returned an error' })}\n\n`);
          res.end();
        });
        return;
      }

      proxyRes.on('data', (chunk) => {
        res.write(chunk);
      });

      proxyRes.on('end', () => {
        res.end();
      });

      proxyRes.on('error', (err) => {
        console.error('[Channel6Proxy] SSE proxy response stream error:', err.message);
        res.end();
      });
    }
  );

  proxyReq.on('error', (err) => {
    console.error('[Channel6Proxy] SSE connection error to streamer:', err.message);
    res.write(`event: error\ndata: ${JSON.stringify({ message: 'Channel 6 streamer unreachable: ' + err.message })}\n\n`);
    res.end();
  });

  req.on('close', () => {
    proxyReq.destroy();
  });
}

module.exports = {
  getQueue,
  getTracks,
  enqueueTracks,
  reorderQueue,
  removeQueueItem,
  clearQueue,
  rescanLibrary,
  streamQueueEvents
};
