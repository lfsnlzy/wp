// Cloudflare Worker: R2 file manager + WebDAV
// Bindings: BUCKET (R2 bucket), PASSWORD (secret/var), PUBLIC (optional var)
// Routes:
//   /{password}        management page (path password auth)
//   /{password}?up     PUT upload (X-Filename header, raw body)
//   /{password}?del=   POST delete (query value = filename)
//   /dav, /dav/<file>  WebDAV (Basic auth: username=password, password=password)
//   /<file>            public direct link
//   /                  404

export default {
  async fetch(request, env) {
    const pwd = env.PASSWORD;
    if (!env.BUCKET || !pwd) return notFound();

    const url = new URL(request.url);
    const pathname = url.pathname;
    const method = request.method.toUpperCase();

    if (pathname === '/') return notFound();

    // WebDAV
    if (pathname === '/dav' || pathname === '/dav/' || pathname.startsWith('/dav/')) {
      return handleDav(request, env, url, pwd, method);
    }

    const parts = pathname.split('/');
    let first;
    try {
      first = decodeURIComponent(parts[1] || '');
    } catch {
      return badRequest();
    }

    const isMgmt =
      parts[1] !== '' && first === pwd &&
      ((parts.length === 2) || (parts.length === 3 && parts[2] === ''));

    if (isMgmt) return handleManagement(request, env, url, pwd, method);

    // Public direct link: /<file>
    if (parts.length === 2 && parts[1] !== '') {
      if (!isValidName(first, pwd)) return notFound();
      if (method !== 'GET' && method !== 'HEAD') return notAllowed();
      return serveFile(request, env, first);
    }

    return notFound();
  }
};

async function handleManagement(request, env, url, pwd, method) {
  if (url.searchParams.has('up')) {
    if (method !== 'PUT') return notAllowed();
    const raw = request.headers.get('X-Filename');
    if (!raw) return badRequest();
    let name;
    try {
      name = decodeURIComponent(raw);
    } catch {
      return badRequest();
    }
    if (!isValidName(name, pwd)) return badRequest();
    await env.BUCKET.put(name, request.body ?? new Uint8Array(0), {
      httpMetadata: { contentType: request.headers.get('content-type') || 'application/octet-stream' }
    });
    return new Response('OK', { status: 201 });
  }

  if (url.searchParams.has('del')) {
    if (method !== 'POST') return notAllowed();
    const name = url.searchParams.get('del');
    if (!name || !isValidName(name, pwd)) return badRequest();
    await env.BUCKET.delete(name);
    return new Response(null, { status: 302, headers: { Location: '/' + encodeURIComponent(pwd) } });
  }

  if (method !== 'GET') return notAllowed();
  return renderPage(env, pwd);
}

async function renderPage(env, pwd) {
  const list = await env.BUCKET.list({ limit: 1000 });
  const files = list.objects.filter(o => !o.key.includes('/'));
  const base = '/' + encodeURIComponent(pwd);
  const r2Base = (env.PUBLIC || '').replace(/\/+$/, '');

  const rows = files.map(f => {
    const key = f.key;
    const enc = encodeURIComponent(key);
    const safeKey = esc(key);
    const time = new Date(f.uploaded).toISOString().replace('T', ' ').slice(0, 19);
    return `<tr>
<td><a href="/${enc}">${safeKey}</a></td>
<td>${fmtSize(f.size)}</td>
<td>${esc(time)}</td>
<td>
<button type="button" data-k="${safeKey}" onclick="copyR2(this.dataset.k)">复制 R2 链接</button>
<button type="button" data-k="${safeKey}" onclick="copyW(this.dataset.k)">复制 Worker 链接</button>
<form method="post" action="${base}?del=${enc}" onsubmit="return confirm('确定删除？')" style="display:inline"><button type="submit">删除</button></form>
</td>
</tr>`;
  }).join('');

  const html = `<!doctype html>
<html lang="zh">
<head><meta charset="utf-8"><title>R2</title></head>
<body>
<p><input type="file" id="files" multiple> <button type="button" id="up">上传</button></p>
<pre id="status"></pre>
<table border="1" cellpadding="4">
<tr><th>名称</th><th>大小</th><th>时间</th><th>操作</th></tr>
${rows || '<tr><td colspan="4">空</td></tr>'}
</table>
<script>
const BASE = ${jsString(base)};
const R2 = ${jsString(r2Base)};
function copy(text) {
  if (navigator.clipboard) {
    navigator.clipboard.writeText(text).catch(function(){ prompt('复制', text); });
  } else {
    prompt('复制', text);
  }
}
function copyW(k) { copy(location.origin + '/' + encodeURIComponent(k)); }
function copyR2(k) {
  if (!R2) { alert('未配置 PUBLIC'); return; }
  copy(R2 + '/' + encodeURIComponent(k));
}
document.getElementById('up').onclick = async function() {
  const files = document.getElementById('files').files;
  if (!files.length) return;
  const status = document.getElementById('status');
  for (const f of files) {
    status.textContent = '上传中: ' + f.name;
    const res = await fetch(BASE + '?up', {
      method: 'PUT',
      headers: {
        'X-Filename': encodeURIComponent(f.name),
        'Content-Type': f.type || 'application/octet-stream'
      },
      body: f
    });
    if (!res.ok) {
      status.textContent = '失败: ' + f.name + ' (' + res.status + ')';
      return;
    }
  }
  status.textContent = '完成';
  location.reload();
};
</script>
</body>
</html>`;

  return new Response(html, {
    status: 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }
  });
}

async function handleDav(request, env, url, pwd, method) {
  if (!davAuth(request, pwd)) {
    return new Response('Unauthorized', {
      status: 401,
      headers: { 'WWW-Authenticate': 'Basic realm="R2"' }
    });
  }

  if (method === 'OPTIONS') {
    return new Response(null, {
      status: 200,
      headers: {
        'DAV': '1, 2',
        'Allow': 'OPTIONS, PROPFIND, GET, HEAD, PUT, DELETE, LOCK, UNLOCK',
        'MS-Author-Via': 'DAV'
      }
    });
  }

  const rest = url.pathname === '/dav' ? '' : url.pathname.slice(5);
  let key = '';
  if (rest !== '') {
    if (rest.includes('/')) return badRequest();
    try {
      key = decodeURIComponent(rest);
    } catch {
      return badRequest();
    }
    if (!isValidName(key, pwd)) return badRequest();
  }

  if (method === 'PROPFIND') return davPropfind(request, env, key);

  if (method === 'GET' || method === 'HEAD') {
    if (!key) return notAllowed();
    return serveFile(request, env, key);
  }

  if (method === 'PUT') {
    if (!key) return notAllowed();
    const existed = await env.BUCKET.head(key);
    await env.BUCKET.put(key, request.body ?? new Uint8Array(0), {
      httpMetadata: { contentType: request.headers.get('content-type') || 'application/octet-stream' }
    });
    return new Response(null, { status: existed ? 204 : 201 });
  }

  if (method === 'DELETE') {
    if (!key) return notAllowed();
    if (!(await env.BUCKET.head(key))) return notFound();
    await env.BUCKET.delete(key);
    return new Response(null, { status: 204 });
  }

  if (method === 'LOCK') {
    const token = 'opaquelocktoken:' + crypto.randomUUID();
    const xml = `<?xml version="1.0" encoding="utf-8"?><D:prop xmlns:D="DAV:"><D:lockdiscovery><D:activelock><D:locktype><D:write/></D:locktype><D:lockscope><D:exclusive/></D:lockscope><D:depth>infinity</D:depth><D:timeout>Second-3600</D:timeout><D:locktoken><D:href>${token}</D:href></D:locktoken></D:activelock></D:lockdiscovery></D:prop>`;
    return new Response(xml, {
      status: 200,
      headers: { 'Content-Type': 'application/xml; charset=utf-8', 'Lock-Token': '<' + token + '>' }
    });
  }

  if (method === 'UNLOCK') return new Response(null, { status: 204 });

  return notAllowed();
}

function davAuth(request, pwd) {
  const auth = request.headers.get('Authorization') || '';
  if (auth.slice(0, 6).toLowerCase() !== 'basic ') return false;
  let decoded;
  try {
    decoded = atob(auth.slice(6).trim());
  } catch {
    return false;
  }
  const idx = decoded.indexOf(':');
  if (idx < 0) return false;
  return decoded.slice(0, idx) === pwd && decoded.slice(idx + 1) === pwd;
}

async function davPropfind(request, env, key) {
  const depth = (request.headers.get('Depth') || 'infinity').toLowerCase();

  if (key) {
    const obj = await env.BUCKET.head(key);
    if (!obj) return notFound();
    const xml = `<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">${davFileResponse(obj)}</D:multistatus>`;
    return xmlResponse(xml, 207);
  }

  const parts = [davCollectionResponse()];
  if (depth !== '0') {
    const list = await env.BUCKET.list({ limit: 1000, include: ['httpMetadata'] });
    for (const obj of list.objects) {
      if (!obj.key.includes('/')) parts.push(davFileResponse(obj));
    }
  }
  const xml = `<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">${parts.join('')}</D:multistatus>`;
  return xmlResponse(xml, 207);
}

function davCollectionResponse() {
  return `<D:response><D:href>/dav/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype><D:displayname>dav</D:displayname><D:getlastmodified>${new Date().toUTCString()}</D:getlastmodified></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
}

function davFileResponse(obj) {
  const href = '/dav/' + encodeURIComponent(obj.key);
  const etag = obj.httpEtag || '"' + obj.etag + '"';
  const ct = (obj.httpMetadata && obj.httpMetadata.contentType) || 'application/octet-stream';
  const modified = new Date(obj.uploaded).toUTCString();
  return `<D:response><D:href>${esc(href)}</D:href><D:propstat><D:prop><D:resourcetype/><D:displayname>${esc(obj.key)}</D:displayname><D:getcontentlength>${obj.size}</D:getcontentlength><D:getcontenttype>${esc(ct)}</D:getcontenttype><D:getlastmodified>${esc(modified)}</D:getlastmodified><D:getetag>${esc(etag)}</D:getetag></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
}

function fileHeaders(obj) {
  return {
    'Content-Type': (obj.httpMetadata && obj.httpMetadata.contentType) || 'application/octet-stream',
    'Content-Length': String(obj.size),
    'Last-Modified': new Date(obj.uploaded).toUTCString(),
    'ETag': obj.httpEtag || '"' + obj.etag + '"',
    'Accept-Ranges': 'bytes'
  };
}

async function serveFile(request, env, key) {
  const headOnly = request.method === 'HEAD';
  const meta = await env.BUCKET.head(key);
  if (!meta) return notFound();

  const total = meta.size;
  const headers = fileHeaders(meta);
  let range = request.headers.get('Range');
  const ifRange = request.headers.get('If-Range');
  if (range && ifRange && ifRange !== headers.ETag && ifRange !== headers['Last-Modified']) range = null;

  let start = 0, end = total - 1;
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (!m || (m[1] === '' && m[2] === '')) range = null;
    else if (total === 0) return rangeNotSatisfiable(0);
    else if (m[1] === '') {
      const n = Number(m[2]);
      if (n === 0) return rangeNotSatisfiable(total);
      start = Math.max(0, total - n);
    } else {
      start = Number(m[1]);
      if (m[2] !== '') {
        const last = Number(m[2]);
        if (last < start) range = null;
        else end = Math.min(last, total - 1);
      }
      if (range && start >= total) return rangeNotSatisfiable(total);
    }
  }

  const partial = !!range;
  if (partial) {
    headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + total;
    headers['Content-Length'] = String(end - start + 1);
  }
  if (headOnly) return new Response(null, { status: partial ? 206 : 200, headers });
  const obj = partial
    ? await env.BUCKET.get(key, { range: { offset: start, length: end - start + 1 } })
    : await env.BUCKET.get(key);
  if (!obj) return notFound();
  return new Response(obj.body, { status: partial ? 206 : 200, headers });
}

function rangeNotSatisfiable(total) {
  return new Response(null, {
    status: 416,
    headers: { 'Content-Range': 'bytes */' + total, 'Accept-Ranges': 'bytes' }
  });
}

function isValidName(name, pwd) {
  return name && name !== '.' && name !== '..' && name !== 'dav' && name !== pwd && !/[/\\\x00-\x1f\x7f]/.test(name);
}

function xmlResponse(xml, status) {
  return new Response(xml, {
    status,
    headers: { 'Content-Type': 'application/xml; charset=utf-8' }
  });
}

function notFound() {
  return new Response('Not Found', { status: 404 });
}

function badRequest() {
  return new Response('Bad Request', { status: 400 });
}

function notAllowed() {
  return new Response('Method Not Allowed', { status: 405 });
}

function fmtSize(n) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return (i ? parseFloat(n.toFixed(2)) : n) + ' ' + units[i];
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function jsString(s) {
  return JSON.stringify(s).replace(/</g, '\\u003c');
}
