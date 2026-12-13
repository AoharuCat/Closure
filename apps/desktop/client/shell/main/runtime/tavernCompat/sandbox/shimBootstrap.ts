/**
 * Pure ES2022 JS source fragments for the L2 TavernHelper sandbox bootstrap.
 * Kept strictly `<= 500L`.
 */

export function buildShimCoreRuntimeJs(): string {
  return `
  // ── Async Lexical scriptId Attribution (prevents setTimeout/Promise init from losing scriptId) ──
  const nativeSetTimeout = typeof globalThis.setTimeout === 'function' ? globalThis.setTimeout.bind(globalThis) : null;
  const nativeQueueMicrotask = typeof globalThis.queueMicrotask === 'function' ? globalThis.queueMicrotask.bind(globalThis) : null;
  const nativeRaf = typeof globalThis.requestAnimationFrame === 'function' ? globalThis.requestAnimationFrame.bind(globalThis) : null;

  function wrapWithScriptId(fn) {
    if (typeof fn !== 'function') return fn;
    const capturedSid = currentScriptId;
    return function (...args) {
      const prev = currentScriptId;
      currentScriptId = capturedSid;
      try { return fn.apply(this, args); } finally { currentScriptId = prev; }
    };
  }
  if (nativeSetTimeout) {
    globalThis.setTimeout = function (fn, delay, ...args) {
      return nativeSetTimeout(typeof fn === 'function' ? wrapWithScriptId(fn) : fn, delay, ...args);
    };
  }
  if (nativeQueueMicrotask) {
    globalThis.queueMicrotask = function (fn) {
      return nativeQueueMicrotask(typeof fn === 'function' ? wrapWithScriptId(fn) : fn);
    };
  }
  if (nativeRaf) {
    globalThis.requestAnimationFrame = function (fn) {
      return nativeRaf(typeof fn === 'function' ? wrapWithScriptId(fn) : fn);
    };
  }

  // ── Per-(projectId, scriptId) Isolated Storage Proxy ──
  const storageByScript = Object.create(null);
  for (const [sid, entries] of Object.entries(CFG.initialStorage || {})) {
    if (FORBIDDEN_PROTO_KEYS.has(sid) || !entries || typeof entries !== 'object') continue;
    const bucket = Object.create(null);
    for (const [k, v] of Object.entries(entries)) {
      if (!FORBIDDEN_PROTO_KEYS.has(k) && typeof v === 'string') bucket[k] = v;
    }
    storageByScript[sid] = bucket;
  }

  function ensureScriptBucket(scriptId) {
    const fallback = CFG.isIsolatedLane && CFG.isolatedScriptId ? CFG.isolatedScriptId : 'shared-lane';
    const sid = CFG.isIsolatedLane && CFG.isolatedScriptId
      ? CFG.isolatedScriptId
      : (typeof scriptId === 'string' && scriptId && !FORBIDDEN_PROTO_KEYS.has(scriptId) ? scriptId : fallback);
    if (!storageByScript[sid]) storageByScript[sid] = Object.create(null);
    return { sid, bucket: storageByScript[sid] };
  }

  function createScopedStorageProxy(fixedScriptId) {
    const getTarget = () => ensureScriptBucket(fixedScriptId || currentScriptId);
    return {
      get length() { return Object.keys(getTarget().bucket).length; },
      key(index) {
        const keys = Object.keys(getTarget().bucket);
        return index >= 0 && index < keys.length ? keys[index] : null;
      },
      getItem(key) {
        const k = String(key);
        if (FORBIDDEN_PROTO_KEYS.has(k)) return null;
        const { bucket } = getTarget();
        return Object.prototype.hasOwnProperty.call(bucket, k) ? bucket[k] : null;
      },
      setItem(key, value) {
        const k = String(key);
        if (FORBIDDEN_PROTO_KEYS.has(k)) return;
        const v = String(value);
        if (v.length > MAX_STORAGE_VALUE_CHARS) throw new Error('QuotaExceededError: value exceeds isolated storage limit');
        const { sid, bucket } = getTarget();
        if (!Object.prototype.hasOwnProperty.call(bucket, k) && Object.keys(bucket).length >= MAX_STORAGE_KEYS_PER_SCRIPT) {
          throw new Error('QuotaExceededError: key limit reached for script');
        }
        bucket[k] = v;
        postToHost({ type: 'storage:set', projectId: CFG.projectId, scriptId: sid, key: k, value: v });
      },
      removeItem(key) {
        const k = String(key);
        if (FORBIDDEN_PROTO_KEYS.has(k)) return;
        const { sid, bucket } = getTarget();
        delete bucket[k];
        postToHost({ type: 'storage:remove', projectId: CFG.projectId, scriptId: sid, key: k });
      },
      clear() { const { sid } = getTarget(); storageByScript[sid] = Object.create(null); postToHost({ type: 'storage:clear', projectId: CFG.projectId, scriptId: sid }); },
    };
  }

  const dynamicLocalStorage = createScopedStorageProxy(null);
  try {
    Object.defineProperty(globalThis, 'localStorage', { value: dynamicLocalStorage, configurable: true, enumerable: true, writable: false });
  } catch (_) {}

  // ── Core Event Bus with Per-Script Ownership & Priority ──
  const tavern_events = Object.freeze({
    CHAT_COMPLETION_PROMPT_READY: 'chat_completion_prompt_ready',
    CHAT_COMPLETION_SETTINGS_READY: 'chat_completion_settings_ready',
    GENERATION_STARTED: 'generation_started',
    GENERATION_ENDED: 'generation_ended',
    MESSAGE_RECEIVED: 'message_received',
    STREAM_TOKEN_RECEIVED: 'stream_token_received',
    STREAM_TOKEN_RECEIVED_FULLY: 'stream_token_received_fully',
    CHAT_CHANGED: 'chat_changed',
  });

  const listenersByEvent = new Map();
  const BUTTON_EVENT_PREFIX = 'tavern_button::';
  function registerButtonEntry(scriptId, rawName) {
    const btnName = String(rawName || '').trim();
    if (!btnName) return null;
    const eventName = getButtonEvent(btnName);
    const key = scriptId + '\\u0000' + btnName;
    if (!registeredButtons.has(key)) {
      registeredButtons.set(key, { scriptId, name: btnName, eventName });
      syncButtonsToHost();
    }
    return { key, btnName, eventName };
  }
  function addListener(eventName, handler, opts) {
    if (typeof eventName !== 'string' || !eventName || typeof handler !== 'function') return () => {};
    const ownerSid = currentScriptId;
    if (eventName.startsWith(BUTTON_EVENT_PREFIX)) {
      registerButtonEntry(ownerSid, eventName.slice(BUTTON_EVENT_PREFIX.length));
    }
    let list = listenersByEvent.get(eventName);
    if (!list) { list = []; listenersByEvent.set(eventName, list); }
    const entry = { handler, scriptId: ownerSid, once: Boolean(opts && opts.once), priority: opts && opts.first ? 0 : 1 };
    if (entry.priority === 0) {
      let insertIdx = 0;
      while (insertIdx < list.length && list[insertIdx].priority === 0) insertIdx += 1;
      list.splice(insertIdx, 0, entry);
    } else {
      list.push(entry);
    }
    return () => eventRemoveListener(eventName, handler);
  }
  function eventOn(eventName, handler) { return addListener(eventName, handler, { first: false, once: false }); }
  function eventOnce(eventName, handler) { return addListener(eventName, handler, { first: false, once: true }); }
  function eventMakeFirst(eventName, handler) { return addListener(eventName, handler, { first: true, once: false }); }
  function eventRemoveListener(eventName, handler) {
    const list = listenersByEvent.get(eventName);
    if (!list) return;
    for (let i = list.length - 1; i >= 0; i -= 1) if (list[i].handler === handler) list.splice(i, 1);
  }
  async function eventEmit(eventName, ...args) {
    const list = listenersByEvent.get(eventName);
    if (!list || list.length === 0) return;
    for (const item of list.slice()) {
      if (item.once) eventRemoveListener(eventName, item.handler);
      const prev = currentScriptId;
      currentScriptId = item.scriptId;
      try { await item.handler(...args); }
      catch (err) {
        postToHost({ type: 'diagnostic:scriptError', laneId: CFG.laneId, scriptId: item.scriptId, eventName, message: err instanceof Error ? err.message : String(err) });
      } finally { currentScriptId = prev; }
    }
  }

  // ── Buttons & Slash Commands ──
  const registeredButtons = new Map();
  function getButtonEvent(name) { return 'tavern_button::' + String(name || ''); }
  function syncButtonsToHost() { postToHost({ type: 'buttons:changed', projectId: CFG.projectId, laneId: CFG.laneId, buttons: [...registeredButtons.values()] }); }
  function eventOnButton(name, handler) {
    const btnName = String(name || '').trim();
    if (!btnName || typeof handler !== 'function') return () => {};
    const info = registerButtonEntry(currentScriptId, btnName);
    if (!info) return () => {};
    const unsub = eventOn(info.eventName, handler);
    return () => { unsub(); registeredButtons.delete(info.key); syncButtonsToHost(); };
  }
  async function triggerSlash(command) {
    const cmd = String(command || '').trim();
    if (cmd) postToHost({ type: 'slash:execute', projectId: CFG.projectId, laneId: CFG.laneId, scriptId: currentScriptId, command: cmd });
    return '';
  }
  async function deleteChatMessages(indices, opts) {
    const valid = Array.isArray(indices) ? [...new Set(indices.filter((n) => Number.isInteger(n) && n >= 0 && n < state.chat.length))].sort((a, b) => b - a) : [];
    for (const idx of valid) state.chat.splice(idx, 1);
    postToHost({ type: 'chat:deleteMessages', projectId: CFG.projectId, laneId: CFG.laneId, scriptId: currentScriptId, indices: valid, opts: opts || {} });
  }

  // ── MessageFormatter Hooks (BEFORE_REGEX / AFTER_REGEX) ──
  const formatterHooks = [];
  const messageFormatter = {
    stage: Object.freeze({ BEFORE_REGEX: 'beforeRegex', AFTER_REGEX: 'afterRegex' }),
    addHook(fn, opts) {
      if (typeof fn !== 'function') return () => {};
      formatterHooks.push({ fn, scriptId: currentScriptId, stage: (opts && opts.stage) || 'beforeRegex', order: typeof (opts && opts.order) === 'number' ? opts.order : 0 });
      formatterHooks.sort((a, b) => a.order - b.order);
      return () => messageFormatter.removeHook(fn);
    },
    removeHook(fn) { for (let i = formatterHooks.length - 1; i >= 0; i -= 1) if (formatterHooks[i].fn === fn) formatterHooks.splice(i, 1); },
    run(text, meta, stage) {
      let out = typeof text === 'string' ? text : '';
      const targetStage = stage || 'beforeRegex';
      for (const hook of formatterHooks.slice()) {
        if (hook.stage !== targetStage) continue;
        const prev = currentScriptId;
        currentScriptId = hook.scriptId;
        try { const next = hook.fn(out, meta || {}); if (typeof next === 'string') out = next; }
        catch (err) { postToHost({ type: 'diagnostic:scriptError', laneId: CFG.laneId, scriptId: hook.scriptId, eventName: 'messageFormatter:' + targetStage, message: err instanceof Error ? err.message : String(err) }); }
        finally { currentScriptId = prev; }
      }
      return out;
    },
  };

  // ── Controlled SillyTavern Context & Bidirectional Settings Mirror ──
  const state = {
    chat: Array.isArray(CFG.initialContext.chat) ? CFG.initialContext.chat : [],
    chatMetadata: CFG.initialContext.chatMetadata || {},
    chatCompletionSettings: CFG.initialContext.chatCompletionSettings || {},
    variables: (CFG.initialContext.chatMetadata && typeof CFG.initialContext.chatMetadata.variables === 'object' && CFG.initialContext.chatMetadata.variables) ? { ...CFG.initialContext.chatMetadata.variables } : Object.create(null),
    isGenerating: Boolean(CFG.initialContext.isGenerating),
  };
  function emitContextMirror(reason) {
    postToHost({ type: 'context:mirrorSync', projectId: CFG.projectId, laneId: CFG.laneId, reason, chatMetadata: state.chatMetadata, chatCompletionSettings: state.chatCompletionSettings });
  }
  function cloneSafe(val) {
    try { return JSON.parse(JSON.stringify(val)); } catch (_) { return val; }
  }
  function getScriptId() { return currentScriptId; }
  function substituteParams(raw) {
    let text = String(raw ?? '');
    if (!text.includes('{{')) return text;
    const vars = state.variables || {};
    const lastMsg = state.chat.length > 0 ? String((state.chat[state.chat.length - 1] && (state.chat[state.chat.length - 1].mes ?? state.chat[state.chat.length - 1].message)) ?? '') : '';
    text = text.replace(/\{\{\s*lastmessage\s*\}\}/gi, lastMsg);
    text = text.replace(/\{\{\s*(?:getvar|xbgetvar|getglobalvar)::?([^{}]+)\}\}/gi, (_m, k) => {
      const key = String(k || '').trim();
      return key && !FORBIDDEN_PROTO_KEYS.has(key) && Object.prototype.hasOwnProperty.call(vars, key) ? String(vars[key]) : '';
    });
    return text;
  }
  function getChatMessages(range) {
    const mapped = state.chat.map((m, idx) => ({
      message_id: idx,
      name: (m && m.name) || (m && m.is_user ? 'User' : 'Assistant'),
      role: (m && m.role) || (m && m.is_user ? 'user' : 'assistant'),
      is_user: Boolean(m && (m.is_user || m.role === 'user')),
      message: String((m && (m.mes ?? m.message ?? m.content)) ?? ''),
      mes: String((m && (m.mes ?? m.message ?? m.content)) ?? ''),
    }));
    if (typeof range === 'number' && Number.isInteger(range)) {
      const idx = range < 0 ? mapped.length + range : range;
      return idx >= 0 && idx < mapped.length ? [mapped[idx]] : [];
    }
    return mapped;
  }
  async function setChatMessages(updates) {
    if (!Array.isArray(updates)) return;
    for (const item of updates) {
      if (!item || typeof item !== 'object') continue;
      const idx = Number.isInteger(item.message_id) ? item.message_id : -1;
      if (idx >= 0 && idx < state.chat.length) {
        const text = typeof item.message === 'string' ? item.message : (typeof item.mes === 'string' ? item.mes : undefined);
        if (text !== undefined) {
          state.chat[idx] = { ...state.chat[idx], mes: text, message: text };
          postToHost({ type: 'chat:updateMessageBlock', projectId: CFG.projectId, laneId: CFG.laneId, index: idx, message: state.chat[idx] });
        }
      }
    }
  }
  function getVariables() {
    const out = {};
    for (const [k, v] of Object.entries(state.variables || {})) {
      if (!FORBIDDEN_PROTO_KEYS.has(k)) out[k] = cloneSafe(v);
    }
    return out;
  }
  function replaceVariables(nextVars) {
    const clean = Object.create(null);
    if (nextVars && typeof nextVars === 'object') {
      for (const [k, v] of Object.entries(nextVars)) {
        if (!FORBIDDEN_PROTO_KEYS.has(k)) clean[k] = cloneSafe(v);
      }
    }
    state.variables = clean;
    postToHost({ type: 'variables:sync', projectId: CFG.projectId, laneId: CFG.laneId, scriptId: currentScriptId, variables: getVariables() });
    return getVariables();
  }
  function getPreset(_name) {
    return cloneSafe(state.chatCompletionSettings || {});
  }
  function extractPromptOverridesFromPreset(nextPreset) {
    const overrides = {};
    if (!nextPreset || typeof nextPreset !== 'object') return overrides;
    if (Array.isArray(nextPreset.prompts)) {
      for (const p of nextPreset.prompts) {
        if (p && typeof p === 'object' && typeof p.identifier === 'string' && typeof p.enabled === 'boolean') {
          overrides[p.identifier] = p.enabled;
        }
      }
    }
    if (Array.isArray(nextPreset.prompt_order)) {
      const grp = nextPreset.prompt_order.find((g) => g && g.character_id === 100001 && Array.isArray(g.order))
        || nextPreset.prompt_order.find((g) => g && g.character_id === 100000 && Array.isArray(g.order))
        || nextPreset.prompt_order[0];
      if (grp && Array.isArray(grp.order)) {
        for (const item of grp.order) {
          if (item && typeof item.identifier === 'string' && typeof item.enabled === 'boolean') {
            overrides[item.identifier] = item.enabled;
          }
        }
      }
    }
    return overrides;
  }
  function setPreset(name, nextPreset) {
    if (!nextPreset || typeof nextPreset !== 'object') return false;
    state.chatCompletionSettings = cloneSafe(nextPreset);
    const promptEnabledOverrides = extractPromptOverridesFromPreset(nextPreset);
    postToHost({
      type: 'preset:override',
      projectId: CFG.projectId,
      laneId: CFG.laneId,
      scriptId: currentScriptId,
      presetName: String(name || 'in_use'),
      promptEnabledOverrides,
    });
    return true;
  }
  function updatePresetWith(name, updater) {
    const cur = getPreset(name);
    const updated = typeof updater === 'function' ? updater(cur) : cur;
    return setPreset(name, updated && typeof updated === 'object' ? updated : cur);
  }
  const eventSource = { on: eventOn, once: eventOnce, makeFirst: eventMakeFirst, removeListener: eventRemoveListener, emit: eventEmit };
  const stContext = {
    get chat() { return state.chat; },
    set chat(v) { if (Array.isArray(v)) state.chat = v; },
    get chatMetadata() { return state.chatMetadata; },
    set chatMetadata(v) { if (v && typeof v === 'object') { state.chatMetadata = v; emitContextMirror('chatMetadata'); } },
    get chatCompletionSettings() { return state.chatCompletionSettings; },
    set chatCompletionSettings(v) { if (v && typeof v === 'object') { state.chatCompletionSettings = v; emitContextMirror('settings'); } },
    get isGenerating() { return state.isGenerating; },
    eventSource,
    event_types: tavern_events,
    messageFormatter,
    substituteParams,
    getPresetManager(_apiType) {
      return {
        getSelectedPresetName: () => String((state.chatCompletionSettings && state.chatCompletionSettings.name) || 'in_use'),
        getCompletionPresetByName: (n) => getPreset(n),
        getPresetList: () => ({ presets: [], preset_names: {} }),
        savePreset: (n, d) => setPreset(n, d),
      };
    },
    updateMessageBlock(index, msgObj) {
      if (Number.isInteger(index) && index >= 0 && msgObj && typeof msgObj === 'object') {
        state.chat[index] = msgObj;
        postToHost({ type: 'chat:updateMessageBlock', projectId: CFG.projectId, laneId: CFG.laneId, index, message: msgObj });
      }
    },
    async saveChat() {
      emitContextMirror('saveChat');
      postToHost({ type: 'chat:save', projectId: CFG.projectId, laneId: CFG.laneId, chat: state.chat, chatMetadata: state.chatMetadata });
    },
    async reloadCurrentChat() { postToHost({ type: 'chat:reload', projectId: CFG.projectId, laneId: CFG.laneId }); },
    executeSlashCommandsWithOptions: triggerSlash,
  };
  const SillyTavern = { getContext: () => stContext };
  const TavernHelper = Object.freeze({
    getScriptId,
    substituteParams,
    substitudeMacros: substituteParams,
    substituteMacros: substituteParams,
    getChatMessages,
    setChatMessages,
    getVariables,
    replaceVariables,
    getPreset,
    setPreset,
    updatePresetWith,
    eventOn,
    eventOnce,
    eventMakeFirst,
    eventRemoveListener,
    eventEmit,
    eventOnButton,
    getButtonEvent,
    triggerSlash,
    deleteChatMessages,
    tavern_events,
  });

  // ── Lightweight Toastr & Prototype-Safe YAML Subset ──
  function emitToast(level, message, title) {
    postToHost({ type: 'toastr:notify', projectId: CFG.projectId, laneId: CFG.laneId, scriptId: currentScriptId, level, message: String(message ?? ''), title: title !== undefined ? String(title) : undefined });
  }
  const toastr = {
    info: (m, t) => emitToast('info', m, t), success: (m, t) => emitToast('success', m, t),
    warning: (m, t) => emitToast('warning', m, t), error: (m, t) => emitToast('error', m, t),
    clear: () => {}, remove: () => {},
  };
  function parseScalar(raw) {
    const s = raw.trim();
    if (s === '' || s === 'null' || s === '~') return null;
    if (s === 'true') return true;
    if (s === 'false') return false;
    if (/^-?(?:0|[1-9]\\d*)(?:\\.\\d+)?$/.test(s)) return Number(s);
    return (s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")) ? s.slice(1, -1) : s;
  }
  const YAML = {
    parse(text) {
      const root = Object.create(null);
      if (typeof text !== 'string') return root;
      for (const rawLine of text.split(/\\r?\\n/)) {
        const line = rawLine.trim();
        const colon = !line || line.startsWith('#') ? -1 : line.indexOf(':');
        if (colon <= 0) continue;
        const key = line.slice(0, colon).trim();
        if (key && !FORBIDDEN_PROTO_KEYS.has(key)) root[key] = parseScalar(line.slice(colon + 1));
      }
      return root;
    },
    stringify(obj) {
      if (!obj || typeof obj !== 'object') return '';
      return Object.entries(obj).filter(([k]) => !FORBIDDEN_PROTO_KEYS.has(k)).map(([k, v]) => k + ': ' + (typeof v === 'string' ? JSON.stringify(v) : String(v))).join('\\n');
    },
  };`;
}

export { buildShimFetchAndRpcJs } from './shimFetchAndRpc';
