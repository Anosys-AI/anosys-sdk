'use strict';

/** The route template of an Express request, read from the app's own routing table. */

const decode = (value) => { try { return decodeURIComponent(value); } catch { return value; } };

/** [matched path, its template] of a router mounted at `layer`, or null. The template never holds a real value. */
function mountOf(layer, path) {
  if (layer.slash || layer.regexp?.fast_slash) return ['', ''];
  let matched;
  let params;
  if (Array.isArray(layer.matchers)) { // Express 5
    for (const matcher of layer.matchers) {
      const m = matcher(path);
      if (!m) continue;
      if (matcher.name === 'regexpMatcher') return [m.path, '/pattern'];
      ({ path: matched, params } = m);
      break;
    }
  } else if (layer.regexp) { // Express 4
    const m = layer.regexp.exec(path);
    if (m) {
      [matched] = m;
      params = Object.fromEntries((layer.keys || []).map((key, i) => [key.name, decode(m[i + 1])]));
    }
  }
  if (matched === undefined) return null;
  matched = matched.replace(/\/$/, '');
  const parts = matched.split('/').map(decode);
  const named = new Set();
  for (const [name, value] of Object.entries(params || {}).reverse()) {
    if (value === undefined) continue;
    const at = parts.findLastIndex((part, i) => part === value && !named.has(i));
    if (at < 0) return [matched, '/pattern']; // the value is only part of a segment, or several of them
    parts[at] = `:${name}`;
    named.add(at);
  }
  const source = layer.regexp?.source.replace(/\\/g, '').toLowerCase(); // a mount given as a regular expression
  if (source && parts.some((part, i) => !named.has(i) && !source.includes(part.toLowerCase()))) return [matched, '/pattern'];
  return [matched, parts.join('/')];
}

/** Template of the routers between `stack` and `route` for a request to `path`. */
function find(stack, path, route) {
  for (const layer of stack || []) {
    if (layer.route) {
      if (layer.route === route) return '';
      continue;
    }
    if (!layer.handle?.stack) continue;
    const mount = mountOf(layer, path);
    if (!mount) continue;
    const rest = find(layer.handle.stack, path.slice(mount[0].length) || '/', route);
    if (rest !== null) return mount[1] + rest;
  }
  return null;
}

/** `/orders/:orderId/pay` for a request to `/orders/9/pay`; null when no route matched. */
function routeTemplate(req) {
  const { route } = req;
  let path = route?.path;
  if (Array.isArray(path)) [path] = path;
  if (path === undefined || path === null) return null;

  let prefix = ''; // where this app is mounted in others
  for (let app = req.app; app?.parent; app = app.parent) prefix = `${[].concat(app.mountpath)[0]}`.replace(/\/$/, '') + prefix;
  const { stack } = req.app?._router ?? req.app?.router ?? {};
  const parts = String(req.originalUrl || '/').split('?', 1)[0].split('/').slice(1);
  let inside = null;
  for (let i = 0; i < Math.min(parts.length, 20) && inside === null; i++) { // a mounted app sees the rest of the path
    inside = find(stack, `/${parts.slice(i).join('/')}`, route);
  }
  const template = `${prefix}${inside ?? '/mounted'}${path instanceof RegExp ? '/pattern' : path}`;
  return template.replace(/(.)\/$/, '$1');
}

module.exports = { routeTemplate };
