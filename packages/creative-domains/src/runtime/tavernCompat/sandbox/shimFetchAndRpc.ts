/**
 * Pure ES2022 JS source fragment for the virtual Fetch bridge, script lifecycle, and host RPC dispatcher.
 */

export function buildShimFetchAndRpcJs(): string {
  return `
  // ── Virtual Fetch Bridge (L3 Blind Bridge + Allowlist Clean Proxy) ──
  const pendingUpstream = new Map();
  const activeDispatchControllers = new Map();
  const activeDispatchQueue = [];
  const textEncoder = new TextEncoder();
  const textDecoder = new TextDecoder();
  const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  function bytesToBase64(bytes) {
    if (!bytes || bytes.byteLength === 0) return '';
    if (typeof globalThis.btoa === 'function') {
      let bin = '';
      const step = 0x8000;
      for (let i = 0; i < bytes.length; i += step) {
        bin += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(i + step, bytes.length)));
      }
      return globalThis.btoa(bin);
    }
    let out = '';
    for (let i = 0; i < bytes.length; i += 3) {
      const a = bytes[i];
      const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
      const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
      const n = (a << 16) | (b << 8) | c;
      out += B64_CHARS[(n >> 18) & 63] + B64_CHARS[(n >> 12) & 63]
        + (i + 1 < bytes.length ? B64_CHARS[(n >> 6) & 63] : '=')
        + (i + 2 < bytes.length ? B64_CHARS[n & 63] : '=');
    }
    return out;
  }
  function base64ToBytes(b64) {
    if (typeof b64 !== 'string' || !b64) return new Uint8Array(0);
    if (typeof globalThis.atob === 'function') {
      const bin = globalThis.atob(b64);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
      return out;
    }
    const clean = b64.replace(/[^A-Za-z0-9+/]/g, '');
    const out = new Uint8Array((clean.length * 3) >> 2);
    let o = 0;
    for (let i = 0; i < clean.length; i += 4) {
      const n =
        (B64_CHARS.indexOf(clean[i]) << 18) |
        (B64_CHARS.indexOf(clean[i + 1]) << 12) |
        ((i + 2 < clean.length ? B64_CHARS.indexOf(clean[i + 2]) : 0) << 6) |
        (i + 3 < clean.length ? B64_CHARS.indexOf(clean[i + 3]) : 0);
      if (o < out.length) out[o++] = (n >> 16) & 255;
      if (o < out.length) out[o++] = (n >> 8) & 255;
      if (o < out.length) out[o++] = n & 255;
    }
    return out;
  }
  function headersToRecord(raw) {
    const out = {};
    if (!raw) return out;
    try { new Headers(raw).forEach((v, k) => { out[k] = v; }); } catch (_) {}
    return out;
  }
  function serializeFetchBody(rawBody) {
    if (rawBody === undefined || rawBody === null) return undefined;
    if (typeof rawBody === 'string') return rawBody;
    if (rawBody instanceof Uint8Array) return textDecoder.decode(rawBody);
    if (rawBody instanceof ArrayBuffer) return textDecoder.decode(new Uint8Array(rawBody));
    if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(rawBody)) {
      return textDecoder.decode(new Uint8Array(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength));
    }
    if (typeof URLSearchParams !== 'undefined' && rawBody instanceof URLSearchParams) return rawBody.toString();
    return String(rawBody);
  }

  function baseVirtualFetch(input, init) {
    const url = typeof input === 'string' ? input : (input && typeof input.url === 'string' ? input.url : String(input));
    const method = ((init && init.method) || (input && input.method) || 'GET').toUpperCase();
    const headers = headersToRecord((init && init.headers) || (input && input.headers));
    const signal = (init && init.signal) || (input && input.signal) || null;
    const rawBody = init && init.body !== undefined ? init.body : undefined;
    const bodyText = serializeFetchBody(rawBody);
    const taggedDispatchId = headers['x-closure-dispatch-id'];
    if ('x-closure-dispatch-id' in headers) delete headers['x-closure-dispatch-id'];

    if (signal && signal.aborted) {
      const err = new Error('The operation was aborted.');
      err.name = 'AbortError';
      return Promise.reject(err);
    }
    const callId = nextId('uf');
    const isBridge = url.startsWith(BRIDGE_ORIGIN + '/') || url === BRIDGE_ORIGIN;
    let dispatchId = typeof taggedDispatchId === 'string' && taggedDispatchId ? taggedDispatchId : undefined;
    if (isBridge && !dispatchId && activeDispatchQueue.length > 0) {
      dispatchId = activeDispatchQueue.shift();
    } else if (isBridge && dispatchId) {
      const qIdx = activeDispatchQueue.indexOf(dispatchId);
      if (qIdx >= 0) activeDispatchQueue.splice(qIdx, 1);
    }

    return new Promise((resolve, reject) => {
      const slot = { resolveHead: resolve, rejectHead: reject, streamController: null, headResolved: false, closed: false };
      pendingUpstream.set(callId, slot);
      const onAbort = () => {
        if (slot.closed) return;
        slot.closed = true;
        pendingUpstream.delete(callId);
        postToHost({ type: 'bridge:upstreamCancel', laneId: CFG.laneId, callId, dispatchId });
        const err = new Error('The operation was aborted.');
        err.name = 'AbortError';
        if (!slot.headResolved) slot.rejectHead(err);
        else if (slot.streamController) { try { slot.streamController.error(err); } catch (_) {} }
      };
      if (signal && typeof signal.addEventListener === 'function') {
        signal.addEventListener('abort', onAbort, { once: true });
        slot.cleanupAbort = () => signal.removeEventListener('abort', onAbort);
      }
      postToHost({
        type: isBridge ? 'bridge:upstreamFetch' : 'allowlist:fetch',
        projectId: CFG.projectId, laneId: CFG.laneId, scriptId: currentScriptId,
        callId, dispatchId, url, method, headers, body: bodyText,
      });
    });
  }

  globalThis.fetch = baseVirtualFetch;
  globalThis.SillyTavern = SillyTavern;
  globalThis.TavernHelper = TavernHelper;
  Object.defineProperty(globalThis, 'oai_settings', {
    get() { return state.chatCompletionSettings; },
    set(v) { if (v && typeof v === 'object') { state.chatCompletionSettings = v; emitContextMirror('oai_settings'); } },
    configurable: true, enumerable: true,
  });
  globalThis.tavern_events = tavern_events;
  globalThis.eventOn = eventOn;
  globalThis.eventOnce = eventOnce;
  globalThis.eventMakeFirst = eventMakeFirst;
  globalThis.eventRemoveListener = eventRemoveListener;
  globalThis.eventEmit = eventEmit;
  globalThis.eventOnButton = eventOnButton;
  globalThis.getButtonEvent = getButtonEvent;
  globalThis.triggerSlash = triggerSlash;
  globalThis.deleteChatMessages = deleteChatMessages;
  globalThis.getScriptId = getScriptId;
  globalThis.substituteParams = substituteParams;
  globalThis.substitudeMacros = substituteParams;
  globalThis.substituteMacros = substituteParams;
  globalThis.getChatMessages = getChatMessages;
  globalThis.setChatMessages = setChatMessages;
  globalThis.getVariables = getVariables;
  globalThis.replaceVariables = replaceVariables;
  globalThis.getPreset = getPreset;
  globalThis.setPreset = setPreset;
  globalThis.updatePresetWith = updatePresetWith;
  globalThis.toastr = toastr;
  globalThis.YAML = YAML;

  const loadedScripts = new Set();
  function loadScript(scriptId, code, declaredButtons) {
    const prev = currentScriptId;
    currentScriptId = scriptId;
    loadedScripts.add(scriptId);
    if (Array.isArray(declaredButtons)) {
      for (const b of declaredButtons) {
        if (b && typeof b.name === 'string' && b.name.trim() && b.visible !== false) {
          registerButtonEntry(scriptId, b.name);
        }
      }
    }
    try { new Function(String(code || ''))(); } finally { currentScriptId = prev; }
  }
  function unloadScript(scriptId) {
    loadedScripts.delete(scriptId);
    for (const [ev, list] of listenersByEvent.entries()) {
      for (let i = list.length - 1; i >= 0; i -= 1) if (list[i].scriptId === scriptId) list.splice(i, 1);
      if (list.length === 0) listenersByEvent.delete(ev);
    }
    for (let i = formatterHooks.length - 1; i >= 0; i -= 1) if (formatterHooks[i].scriptId === scriptId) formatterHooks.splice(i, 1);
    let btnRemoved = false;
    for (const [k, v] of registeredButtons.entries()) {
      if (v.scriptId === scriptId) { registeredButtons.delete(k); btnRemoved = true; }
    }
    if (btnRemoved) syncButtonsToHost();
  }

  async function handleDispatchFetch(msg) {
    const dispatchId = msg.dispatchId;
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    if (ctrl) activeDispatchControllers.set(dispatchId, ctrl);
    activeDispatchQueue.push(dispatchId);
    try {
      const dispatchHeaders = { ...(msg.headers || {}), 'x-closure-dispatch-id': dispatchId };
      const resp = await globalThis.fetch(msg.url, { method: msg.method || 'POST', headers: dispatchHeaders, body: msg.body, ...(ctrl ? { signal: ctrl.signal } : {}) });
      const respHeaders = {};
      if (resp && resp.headers && typeof resp.headers.forEach === 'function') resp.headers.forEach((v, k) => { respHeaders[k] = v; });
      postToHost({ type: 'bridge:laneRespHead', laneId: CFG.laneId, dispatchId, status: resp ? resp.status : 200, statusText: (resp && resp.statusText) || 'OK', headers: respHeaders });
      if (resp && resp.body && typeof resp.body.getReader === 'function') {
        const reader = resp.body.getReader();
        const onAbort = () => { void reader.cancel().catch(() => {}); };
        if (ctrl) ctrl.signal.addEventListener('abort', onAbort, { once: true });
        try {
          for (;;) {
            const step = await reader.read();
            if (step.done) break;
            if (step.value && step.value.byteLength > 0) {
              const b64 = bytesToBase64(step.value);
              postToHost(
                b64
                  ? { type: 'bridge:laneRespChunk', laneId: CFG.laneId, dispatchId, chunkB64: b64 }
                  : { type: 'bridge:laneRespChunk', laneId: CFG.laneId, dispatchId, chunk: Array.from(step.value) },
              );
            }
          }
        } finally {
          if (ctrl) ctrl.signal.removeEventListener('abort', onAbort);
          reader.releaseLock();
        }
      } else if (resp && typeof resp.text === 'function') {
        const txt = await resp.text();
        if (txt) {
          const encoded = textEncoder.encode(txt);
          const b64 = bytesToBase64(encoded);
          postToHost(
            b64
              ? { type: 'bridge:laneRespChunk', laneId: CFG.laneId, dispatchId, chunkB64: b64 }
              : { type: 'bridge:laneRespChunk', laneId: CFG.laneId, dispatchId, chunk: Array.from(encoded) },
          );
        }
      }
      postToHost({ type: 'bridge:laneRespEnd', laneId: CFG.laneId, dispatchId });
    } catch (err) {
      postToHost({ type: 'bridge:laneRespError', laneId: CFG.laneId, dispatchId, message: err instanceof Error ? err.message : String(err) });
    } finally {
      activeDispatchControllers.delete(dispatchId);
      const qIdx = activeDispatchQueue.indexOf(dispatchId);
      if (qIdx >= 0) activeDispatchQueue.splice(qIdx, 1);
    }
  }

  globalThis.__closureHostReceive = async function (msg) {
    if (!msg || typeof msg !== 'object') return;
    switch (msg.type) {
      case 'script:load':
        try {
          loadScript(msg.scriptId, msg.code, msg.buttons);
          // Microtask + macrotask readiness barrier so async setTimeout(init, 0) hooks
          // finish wrapping fetch and registering buttons before the first request dispatches.
          await Promise.resolve();
          if (nativeSetTimeout) await new Promise((r) => nativeSetTimeout(r, 0));
          postToHost({ type: 'rpc:reply', rpcId: msg.rpcId, ok: true });
        }
        catch (err) { postToHost({ type: 'rpc:reply', rpcId: msg.rpcId, ok: false, error: err instanceof Error ? err.message : String(err) }); }
        break;
      case 'script:unload':
        unloadScript(msg.scriptId);
        postToHost({ type: 'rpc:reply', rpcId: msg.rpcId, ok: true });
        break;
      case 'context:sync':
        if (Array.isArray(msg.chat)) state.chat = msg.chat;
        if (msg.chatMetadata && typeof msg.chatMetadata === 'object') state.chatMetadata = msg.chatMetadata;
        if (msg.chatCompletionSettings && typeof msg.chatCompletionSettings === 'object') state.chatCompletionSettings = msg.chatCompletionSettings;
        if (typeof msg.isGenerating === 'boolean') state.isGenerating = msg.isGenerating;
        {
          const incomingVars =
            msg.variables && typeof msg.variables === 'object' && !Array.isArray(msg.variables)
              ? msg.variables
              : msg.chatMetadata && typeof msg.chatMetadata === 'object' && msg.chatMetadata.variables && typeof msg.chatMetadata.variables === 'object' && !Array.isArray(msg.chatMetadata.variables)
                ? msg.chatMetadata.variables
                : null;
          if (incomingVars) {
            const cleanVars = Object.create(null);
            for (const [k, v] of Object.entries(incomingVars)) {
              if (!FORBIDDEN_PROTO_KEYS.has(k)) cleanVars[k] = cloneSafe(v);
            }
            state.variables = cleanVars;
          }
        }
        if (msg.rpcId) postToHost({ type: 'rpc:reply', rpcId: msg.rpcId, ok: true });
        break;
      case 'event:emit': {
        const payload = msg.payload;
        await eventEmit(msg.eventName, payload);
        if (msg.rpcId) postToHost({ type: 'rpc:reply', rpcId: msg.rpcId, ok: true, result: payload, chatMetadata: state.chatMetadata, chatCompletionSettings: state.chatCompletionSettings });
        break;
      }
      case 'formatter:run': {
        const formatted = messageFormatter.run(msg.text, msg.meta, msg.stage);
        if (msg.rpcId) postToHost({ type: 'rpc:reply', rpcId: msg.rpcId, ok: true, result: formatted });
        break;
      }
      case 'button:trigger':
        await eventEmit(getButtonEvent(msg.name));
        if (msg.rpcId) postToHost({ type: 'rpc:reply', rpcId: msg.rpcId, ok: true });
        break;
      case 'panel:open': {
        const prev = currentScriptId;
        if (typeof msg.scriptId === 'string' && msg.scriptId) currentScriptId = msg.scriptId;
        try {
          if (globalThis.__twintailPlugin__ && typeof globalThis.__twintailPlugin__.openPanel === 'function') {
            try { globalThis.__twintailPlugin__.openPanel(); } catch (_) {}
          }
          for (const btn of registeredButtons.values()) {
            if (btn.scriptId === msg.scriptId) { await eventEmit(btn.eventName); break; }
          }
        } finally { currentScriptId = prev; }
        if (msg.rpcId) postToHost({ type: 'rpc:reply', rpcId: msg.rpcId, ok: true });
        break;
      }
      case 'bridge:dispatchFetch':
        void handleDispatchFetch(msg);
        break;
      case 'bridge:dispatchCancel': {
        const ctrl = activeDispatchControllers.get(msg.dispatchId);
        if (ctrl) { activeDispatchControllers.delete(msg.dispatchId); try { ctrl.abort(); } catch (_) {} }
        break;
      }
      case 'bridge:streamHead': {
        const slot = pendingUpstream.get(msg.callId);
        if (!slot || slot.closed) break;
        slot.headResolved = true;
        const stream = new ReadableStream({
          start(controller) { slot.streamController = controller; },
          cancel() {
            slot.closed = true; pendingUpstream.delete(msg.callId);
            if (slot.cleanupAbort) slot.cleanupAbort();
            postToHost({ type: 'bridge:upstreamCancel', laneId: CFG.laneId, callId: msg.callId });
          },
        });
        slot.resolveHead(new Response(stream, { status: msg.status || 200, statusText: msg.statusText || 'OK', headers: msg.headers || {} }));
        break;
      }
      case 'bridge:streamChunk': {
        const slot = pendingUpstream.get(msg.callId);
        if (slot && !slot.closed && slot.streamController) {
          try {
            const bytes =
              typeof msg.chunkB64 === 'string'
                ? base64ToBytes(msg.chunkB64)
                : msg.chunk instanceof Uint8Array
                  ? msg.chunk
                  : new Uint8Array(msg.chunk || []);
            if (bytes.byteLength > 0) slot.streamController.enqueue(bytes);
          } catch (_) {}
        }
        break;
      }
      case 'bridge:streamEnd': {
        const slot = pendingUpstream.get(msg.callId);
        if (!slot || slot.closed) break;
        slot.closed = true; pendingUpstream.delete(msg.callId);
        if (slot.cleanupAbort) slot.cleanupAbort();
        if (slot.streamController) { try { slot.streamController.close(); } catch (_) {} }
        break;
      }
      case 'bridge:streamError': {
        const slot = pendingUpstream.get(msg.callId);
        if (!slot || slot.closed) break;
        slot.closed = true; pendingUpstream.delete(msg.callId);
        if (slot.cleanupAbort) slot.cleanupAbort();
        const err = new Error(msg.message || 'Bridge upstream error');
        if (!slot.headResolved) slot.rejectHead(err); else if (slot.streamController) { try { slot.streamController.error(err); } catch (_) {} }
        break;
      }
    }
  };`;
}
