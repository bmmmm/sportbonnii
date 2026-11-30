// Minimal Chrome DevTools Protocol client over Node's built-in WebSocket.
// Usage: const t = await openTarget(9333); await t.send('Page.enable'); t.on('Log.entryAdded', fn);
// No call waits forever: it rejects when the connection ends (Chrome gone, the target closed) or when
// no answer came within `timeout` ms; after the end every further call rejects at once. `t.gone` says why it ended.
export async function openTarget(port = 9333, url = 'about:blank', { timeout = 30_000 } = {}) {
  const res = await fetch(`http://127.0.0.1:${port}/json/new?${url}`, { method: 'PUT' });
  if (!res.ok) throw new Error(`json/new: ${res.status}`);
  const info = await res.json();
  const ws = new WebSocket(info.webSocketDebuggerUrl);
  await new Promise((ok, bad) => { ws.onopen = ok; ws.onerror = bad; });
  let id = 0;
  let gone = null; // why the connection ended, once it has
  const pending = new Map();
  const listeners = new Map();
  const end = (why) => {
    if (gone) return;
    gone = why;
    for (const { bad, method, timer } of pending.values()) {
      clearTimeout(timer);
      bad(new Error(`CDP connection closed (${why}) before ${method} was answered`));
    }
    pending.clear();
  };
  ws.onclose = (e) => end(e.reason || `code ${e.code}`);
  ws.onerror = (e) => end(e.message || e.error?.message || 'socket error');
  ws.onmessage = (m) => {
    const msg = JSON.parse(typeof m.data === 'string' ? m.data : m.data.toString());
    if (msg.id && pending.has(msg.id)) {
      const { ok, bad, timer } = pending.get(msg.id);
      pending.delete(msg.id);
      clearTimeout(timer);
      msg.error ? bad(new Error(JSON.stringify(msg.error))) : ok(msg.result);
    } else if (msg.method) {
      for (const fn of listeners.get(msg.method) || []) fn(msg.params);
    }
  };
  const send = (method, params = {}) => new Promise((ok, bad) => {
    if (gone || ws.readyState !== WebSocket.OPEN) { bad(new Error(`CDP connection closed (${gone ?? 'socket not open'}): ${method} not sent`)); return; }
    const n = ++id;
    const timer = setTimeout(() => { pending.delete(n); bad(new Error(`no answer to ${method} within ${timeout} ms`)); }, timeout);
    pending.set(n, { ok, bad, method, timer });
    ws.send(JSON.stringify({ id: n, method, params }));
  });
  const on = (method, fn) => { if (!listeners.has(method)) listeners.set(method, []); listeners.get(method).push(fn); };
  /** Evaluates `expr` (an expression, may be a promise) in the page; returns the value or throws the page exception. */
  const evaluate = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error('page: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    return r.result.value;
  };
  /** Closes the target on purpose: what is still pending rejects like after any other end, the socket's own close says nothing more. */
  const close = async () => {
    end('closed by the client');
    try { await fetch(`http://127.0.0.1:${port}/json/close/${info.id}`); } catch {}
    ws.close();
  };
  return { send, on, evaluate, close, info, get gone() { return gone; } };
}
