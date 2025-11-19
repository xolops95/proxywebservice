const express = require('express');
const http = require('http');
const httpProxy = require('http-proxy');
const gotModule = require('got'); // handle both ESM and CJS exports
const got = gotModule.default || gotModule;
const cheerio = require('cheerio');
const { URL } = require('url');

const app = express();
const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || '0.0.0.0';

// create an http-proxy instance configured for ws and http
const wsProxy = httpProxy.createProxyServer({
  ws: true,
  changeOrigin: true,
  secure: false // don't fail on self-signed target certs; remove in production if not needed
});
wsProxy.on('error', (err, req, res) => {
  console.error('WebSocket proxy error', err && err.message);
  // If it's an HTTP request, respond; if it's an upgrade socket, socket will be closed by proxy
  try {
    if (res && !res.headersSent) {
      res.writeHead(502);
      res.end('WebSocket proxy error');
    }
  } catch (e) {}
});

// ----- NEW MIDDLEWARE: map plain paths back to proxied target based on Referer -----
// If the browser requests a path like "/apps/..." (not /proxy, /ws, /sse), try to reconstruct
// the intended target URL from the Referer (which should contain the ?url=<original> param).
// Then redirect the client to /proxy?url=<reconstructed-target> so the proxy handles it.
app.use((req, res, next) => {
  // allow explicit proxy/ws/sse routes and root/health to pass through
  if (req.path === '/' || req.path.startsWith('/proxy') || req.path.startsWith('/ws') || req.path.startsWith('/sse')) {
    return next();
  }

  // If the request already looks like an absolute proxied URL (contains ?url=), skip
  if (req.query && req.query.url) return next();

  const referer = req.get('referer') || req.get('referrer');
  if (!referer) {
    // no referer to infer the original target from — fallthrough to next handler (likely 404)
    return next();
  }

  try {
    const refUrl = new URL(referer);
    // Expect referer to be something like https://preview/.../proxy?url=<orig>
    const orig = refUrl.searchParams.get('url');
    if (!orig) return next();

    // Compute the full target URL by resolving the requested path against the original page URL
    // Use the original URL as base (so relative and root-relative paths both work)
    const base = new URL(orig);
    // req.originalUrl includes query string. Use pathname+search as requested.
    const requested = req.originalUrl; // includes leading '/'
    const target = new URL(requested, base).toString();

    // Redirect the browser to the proxy endpoint for that target
    const proxied = '/proxy?url=' + encodeURIComponent(target);
    return res.redirect(302, proxied);
  } catch (e) {
    // parsing failed: fallthrough
    return next();
  }
});
// ----- END middleware -----------------------------------------------------------

// Utility: build proxied path for a target URL
function toProxyPath(targetUrl) {
  return '/proxy?url=' + encodeURIComponent(targetUrl);
}

// Rewrite a URL (relative or absolute) to proxied URL based on the page's baseUrl
function rewriteAttr(attrValue, baseUrl) {
  if (!attrValue) return attrValue;
  const low = attrValue.trim();
  if (low.startsWith('data:') || low.startsWith('javascript:')) return attrValue;
  try {
    const absolute = new URL(attrValue, baseUrl).toString();
    return toProxyPath(absolute);
  } catch (e) {
    return attrValue;
  }
}

// Inject client-side proxy helper that intercepts fetch/XHR/forms/history and WebSocket
function injectionScript() {
  return `
(function(){
  // Unregister service workers to avoid them intercepting requests on the preview domain
  try {
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.getRegistrations().then(function(regs){
        regs.forEach(function(r){ try { r.unregister(); } catch(e){} });
      }).catch(function(){});
    }
  } catch(e){}

  // Turn any URL into a proxied URL relative to this proxy's endpoint
  function proxify(inputUrl){
    try {
      var absolute = new URL(inputUrl, location.href).toString();
    } catch(e) {
      absolute = inputUrl;
    }
    return '/proxy?url=' + encodeURIComponent(absolute);
  }

  // Wrap fetch
  var _fetch = window.fetch;
  window.fetch = function(input, init){
    try {
      if (typeof input === 'string') {
        input = proxify(input);
      } else if (input && input.url) {
        input = new Request(proxify(input.url), input);
      }
    } catch(e){}
    return _fetch.call(this, input, init);
  };

  // Wrap XMLHttpRequest.open
  var _XHROpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function(method, url){
    try { url = proxify(url); } catch(e){}
    return _XHROpen.apply(this, [method, url].concat(Array.prototype.slice.call(arguments,2)));
  };

  // Intercept forms to route through proxy
  document.addEventListener('submit', function(e){
    try {
      var form = e.target;
      if (form && form.action) {
        form.action = proxify(form.action);
      } else if (form && !form.action) {
        form.action = proxify(location.href);
      }
    } catch(err){}
  }, true);

  // Rewrite history.pushState/replaceState so SPA navigation stays proxied
  var _push = history.pushState;
  history.pushState = function(state, title, url){
    if (url) {
      try { url = proxify(url); } catch(e){}
    }
    return _push.apply(this, [state, title, url]);
  };
  var _replace = history.replaceState;
  history.replaceState = function(state, title, url){
    if (url) {
      try { url = proxify(url); } catch(e){}
    }
    return _replace.apply(this, [state, title, url]);
  };

  // Wrap WebSocket to go through the server's /ws endpoint.
  try {
    var _WS = window.WebSocket;
    function makeProxiedWS(url, protocols){
      try {
        var absolute = new URL(url, location.href).toString();
      } catch(e) {
        absolute = url;
      }
      var proxied = '/ws?url=' + encodeURIComponent(absolute);
      // Pass protocols through if provided
      return protocols ? new _WS(proxied, protocols) : new _WS(proxied);
    }
    // preserve static properties
    makeProxiedWS.CONNECTING = _WS.CONNECTING;
    makeProxiedWS.OPEN = _WS.OPEN;
    makeProxiedWS.CLOSING = _WS.CLOSING;
    makeProxiedWS.CLOSED = _WS.CLOSED;
    window.WebSocket = makeProxiedWS;
  } catch(e){ /* ignore if WebSocket not available */ }

  // Helpful global for debugging
  window.__proxify = proxify;
})();
`;
}

// Primary endpoint
app.get('/proxy', async (req, res) => {
  const target = req.query.url;
  if (!target) return res.status(400).send('Missing url param');

  let fetched;
  try {
    // follow redirects by default
    fetched = await got(target, {
      responseType: 'buffer',
      throwHttpErrors: false,
      headers: {
        // forward client headers that make sense; consider forwarding cookies from user to target
        'user-agent': req.get('user-agent') || 'mirror-proxy',
        'accept-language': req.get('accept-language') || 'en-US',
        'accept': req.get('accept') || '*/*',
        // forward origin/referrer maybe needed by some services
        'referer': req.get('referer') || '',
        'origin': req.get('origin') || ''
      },
      timeout: { request: 20000 }
    });
  } catch (err) {
    return res.status(502).send('Error fetching target: ' + err.message);
  }

  // Handle redirects (3xx) - translate Location to proxied url
  if (fetched.statusCode >= 300 && fetched.statusCode < 400 && fetched.headers.location) {
    const loc = new URL(fetched.headers.location, target).toString();
    res.set('Location', toProxyPath(loc));
    return res.status(fetched.statusCode).send();
  }

  const contentType = fetched.headers['content-type'] || '';
  ['connection','keep-alive','transfer-encoding','content-encoding','content-length'].forEach(h => {
    delete fetched.headers[h];
  });

  // If HTML, rewrite
  if (contentType.includes('text/html')) {
    const html = fetched.body.toString('utf8');
    const $ = cheerio.load(html, { decodeEntities: false });

    // Set / rewrite <base> to proxied base so relative URLs resolve via proxy
    const origin = new URL(target).origin + '/';
    const proxiedBase = toProxyPath(origin);
    if ($('base').length) {
      $('base').attr('href', proxiedBase);
    } else {
      $('head').prepend(`<base href="${proxiedBase}">`);
    }

    // Rewrite common attributes
    const attrs = [
      { sel: 'a', attr: 'href' },
      { sel: 'link', attr: 'href' },
      { sel: 'img', attr: 'src' },
      { sel: 'script', attr: 'src' },
      { sel: 'iframe', attr: 'src' },
      { sel: 'form', attr: 'action' },
      { sel: 'source', attr: 'src' },
      { sel: 'video', attr: 'src' },
      { sel: 'audio', attr: 'src' }
    ];

    attrs.forEach(({sel, attr}) => {
      $(sel).each((i, el) => {
        const val = $(el).attr(attr);
        if (val) $(el).attr(attr, rewriteAttr(val, target));
      });
    });

    // Handle srcset specially
    $('img[srcset], source[srcset]').each((i, el) => {
      const ss = $(el).attr('srcset');
      if (!ss) return;
      const rewritten = ss.split(',').map(part => {
        const [urlPart, descriptor] = part.trim().split(/\s+/,2);
        const prox = rewriteAttr(urlPart, target);
        return descriptor ? prox + ' ' + descriptor : prox;
      }).join(', ');
      $(el).attr('srcset', rewritten);
    });

    // Inject the runtime patch at end of <head>
    $('head').append(`<script>${injectionScript()}</script>`);

    // Return rewritten HTML
    const out = $.html({ decodeEntities: false });
    if (fetched.headers['cache-control']) res.set('cache-control', fetched.headers['cache-control']);
    res.set('content-type', 'text/html; charset=utf-8');
    return res.status(fetched.statusCode || 200).send(out);
  }

  // Non-HTML: stream/mirror content-type
  Object.keys(fetched.headers).forEach(h => {
    if (!['content-length'].includes(h)) res.set(h, fetched.headers[h]);
  });
  res.status(fetched.statusCode || 200).send(fetched.body);
});

// SSE endpoint proxy helper (optional but useful)
app.get('/sse', (req, res) => {
  // You can implement a server-side EventSource proxy here if needed.
  res.status(501).send('SSE proxy not implemented');
});

// Optional health check
app.get('/', (req, res) => {
  res.send('Simple mirror proxy. Use /proxy?url=https://example.com');
});

// Create http server from express app so we can handle 'upgrade' for websockets
const server = http.createServer(app);

// WebSocket upgrade handler. Clients should connect to /ws?url=<target-ws-or-wss-url>
server.on('upgrade', (req, socket, head) => {
  try {
    // parse the target from the request query string
    // req.url is like "/ws?url=https%3A%2F%2Fexample.com%2Fsocket"
    const parsed = new URL(req.url, 'http://example.local'); // base is dummy
    const target = parsed.searchParams.get('url');
    if (!target) {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\nMissing url');
      socket.destroy();
      return;
    }

    // Proxy the websocket to the actual target
    wsProxy.ws(req, socket, head, { target: target, changeOrigin: true }, (err) => {
      if (err) {
        try { socket.destroy(); } catch(e){}
      }
    });
  } catch (err) {
    console.error('Upgrade handling error', err && err.message);
    try { socket.destroy(); } catch(e){}
  }
});

// Start listening
server.listen(PORT, HOST, () => {
  console.log('Mirror proxy listening on', HOST + ':' + PORT);
});