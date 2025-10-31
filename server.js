const express = require('express');
const got = require('got');
const cheerio = require('cheerio');
const { URL } = require('url');

const app = express();
const PORT = process.env.PORT || 3000;

// Utility: build proxied path for a target URL
function toProxyPath(targetUrl) {
  return '/proxy?url=' + encodeURIComponent(targetUrl);
}

// Rewrite a URL (relative or absolute) to proxied URL based on the page's baseUrl
function rewriteAttr(attrValue, baseUrl) {
  if (!attrValue || attrValue.trim().startsWith('data:') || attrValue.trim().startsWith('javascript:')) return attrValue;
  try {
    const absolute = new URL(attrValue, baseUrl).toString();
    return toProxyPath(absolute);
  } catch (e) {
    return attrValue;
  }
}

// Inject client-side proxy helper that intercepts fetch/XHR/forms/history
function injectionScript() {
  return `
(function(){
  // Turn any URL into a proxied URL relative to this proxy's endpoint
  function proxify(inputUrl){
    try {
      var absolute = new URL(inputUrl, location.href).toString();
    } catch(e) {
      // if inputUrl is a Request object or a relative form action, fallback to the href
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
        // if relative action, set absolute proxied URL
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
        'accept': req.get('accept') || '*/*'
      },
      // set a reasonable timeout in production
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

  // Copy most headers (content-type, caching headers), but be careful with set-cookie/domain
  const contentType = fetched.headers['content-type'] || '';
  // Remove hop-by-hop headers or those that leak internal info; here keep it minimal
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
    // Set some headers
    if (fetched.headers['cache-control']) res.set('cache-control', fetched.headers['cache-control']);
    res.set('content-type', 'text/html; charset=utf-8');
    return res.status(fetched.statusCode || 200).send(out);
  }

  // Non-HTML: stream/mirror content-type
  // Forward content-type and other safe headers
  Object.keys(fetched.headers).forEach(h => {
    if (!['content-length'].includes(h)) res.set(h, fetched.headers[h]);
  });
  res.status(fetched.statusCode || 200).send(fetched.body);
});

// Optional health check
app.get('/', (req, res) => {
  res.send('Simple mirror proxy. Use /proxy?url=https://example.com');
});

app.listen(PORT, () => {
  console.log('Mirror proxy listening on', PORT);
});