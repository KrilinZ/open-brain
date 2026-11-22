const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('antigravity', {
  // ── Curro (agente de tareas de Simón en el Intel) ──
  curroSend: (prompt) => ipcRenderer.invoke('ag:curro-send', prompt),
  curroHealth: () => ipcRenderer.invoke('ag:curro-health'),

  // Sesiones / Conversaciones
  getSessions: () => ipcRenderer.invoke('ag:get-sessions'),

  // Salud del sistema
  getSystemHealth: () => ipcRenderer.invoke('ag:get-system-health'),

  // Bóveda de salidas
  getAllOutputs: () => ipcRenderer.invoke('ag:get-all-outputs'),

  // Base de conocimiento
  getKnowledge: () => ipcRenderer.invoke('ag:get-knowledge'),

  // Abrir la bóveda de conocimiento
  openVault: () => ipcRenderer.invoke('ag:open-vault'),

  // Abrir conversación en Antigravity / VS Code
  openConversation: (sessionId) => ipcRenderer.invoke('ag:open-conversation', sessionId),

  // ═══════════ KNOWLEDGE ITEMS ═══════════
  createKI: (data) => ipcRenderer.invoke('ag:create-ki', data),
  deleteKI: (kiId) => ipcRenderer.invoke('ag:delete-ki', kiId),

  // ═══════════ MODO AUTO-KI ═══════════
  getKiAutoMode: () => ipcRenderer.invoke('ag:get-ki-auto-mode'),
  setKiAutoMode: (auto) => ipcRenderer.invoke('ag:set-ki-auto-mode', auto),

  // ═══════════ SERVIDORES ═══════════
  getServers: () => ipcRenderer.invoke('ag:get-servers'),
  saveServer: (server) => ipcRenderer.invoke('ag:save-server', server),
  deleteServer: (serverId) => ipcRenderer.invoke('ag:delete-server', serverId),
  checkServer: (server) => ipcRenderer.invoke('ag:check-server', server),

  // ═══════════ APIs ═══════════
  getApis: () => ipcRenderer.invoke('ag:get-apis'),
  saveApi: (api) => ipcRenderer.invoke('ag:save-api', api),
  deleteApi: (apiId) => ipcRenderer.invoke('ag:delete-api', apiId),
  syncApis: () => ipcRenderer.invoke('ag:sync-apis'),

  // ═══════════ CONFIG / AJUSTES + KEYS CIFRADAS ═══════════
  getConfig: () => ipcRenderer.invoke('ag:get-config'),
  saveConfig: (partial) => ipcRenderer.invoke('ag:save-config', partial),
  revealConfigKey: () => ipcRenderer.invoke('ag:reveal-config-key'),
  testOpenRouterKey: (key) => ipcRenderer.invoke('ag:test-openrouter-key', key),
  getOpenRouterModels: () => ipcRenderer.invoke('ag:get-openrouter-models'),
  setApiKey: (id, key) => ipcRenderer.invoke('ag:set-api-key', { id, key }),
  hasApiKey: (id) => ipcRenderer.invoke('ag:has-api-key', id),
  // Guarda una credencial detectada en el chat (se cifra en el proceso main).
  saveSecret: (payload) => ipcRenderer.invoke('ag:save-secret', payload),

  // ═══════════ CHAT LLM (OpenRouter streaming) ═══════════
  chatStreamStart: (payload) => ipcRenderer.send('ag:chat-stream-start', payload),
  chatStreamCancel: (requestId) => ipcRenderer.send('ag:chat-stream-cancel', requestId),
  chatCheckCredits: () => ipcRenderer.invoke('ag:chat-check-credits'),
  onChatToken: (cb) => { const h = (_e, d) => cb(d); ipcRenderer.on('ag:chat-stream-token', h); return () => ipcRenderer.removeListener('ag:chat-stream-token', h); },
  onChatDone: (cb) => { const h = (_e, d) => cb(d); ipcRenderer.on('ag:chat-stream-done', h); return () => ipcRenderer.removeListener('ag:chat-stream-done', h); },
  onChatError: (cb) => { const h = (_e, d) => cb(d); ipcRenderer.on('ag:chat-stream-error', h); return () => ipcRenderer.removeListener('ag:chat-stream-error', h); },

  // ═══════════ RAG (grounding + guardar en Brain) ═══════════
  ragPrepare: (query) => ipcRenderer.invoke('ag:rag-prepare', { query }),
  ragSaveKI: (payload) => ipcRenderer.invoke('ag:rag-save-ki', payload),
  ragIndexStatus: () => ipcRenderer.invoke('ag:rag-index-status'),
  ragReindex: (opts) => ipcRenderer.invoke('ag:rag-reindex', opts),
  ragIndexKI: (kiId) => ipcRenderer.invoke('ag:rag-index-ki', kiId),
  onRagIndexProgress: (cb) => { const h = (_e, d) => cb(d); ipcRenderer.on('ag:rag-index-progress', h); return () => ipcRenderer.removeListener('ag:rag-index-progress', h); },

  // ═══════════ INGESTA (web + documentos) ═══════════
  ingestFetch: (url) => ipcRenderer.invoke('ag:ingest-fetch', { url }),
  ingestSummarize: (payload) => ipcRenderer.invoke('ag:ingest-summarize', payload),
  ingestSave: (payload) => ipcRenderer.invoke('ag:ingest-save', payload),
  pickDocuments: () => ipcRenderer.invoke('ag:pick-documents'),
  ingestDocuments: (paths) => ipcRenderer.invoke('ag:ingest-documents', { paths }),
  onIngestProgress: (cb) => { const h = (_e, d) => cb(d); ipcRenderer.on('ag:ingest-progress', h); return () => ipcRenderer.removeListener('ag:ingest-progress', h); },
  // Electron 41 quitó File.path → webUtils.getPathForFile para drag&drop
  resolveFilePath: (file) => { try { return webUtils.getPathForFile(file); } catch { return (file && file.path) || ''; } },

  // ═══════════ MANTENIMIENTO PROFUNDO ═══════════
  getMaintenanceInfo: () => ipcRenderer.invoke('ag:get-maintenance-info'),
  listExtensions: () => ipcRenderer.invoke('ag:list-extensions'),

  // ═══════════ AUTO-CHECK SERVIDORES ═══════════
  getServerStatuses: () => ipcRenderer.invoke('ag:get-server-statuses'),
  forceCheckServers: () => ipcRenderer.invoke('ag:force-check-servers'),
  onServerStatuses: (callback) => {
    ipcRenderer.on('ag:server-statuses', (_event, statuses) => callback(statuses));
    return () => ipcRenderer.removeAllListeners('ag:server-statuses');
  },

  // ═══════════ MCP — CLI-QUE BRAIN + ANTIGRAVITY ═══════════
  mcpListServers: ()           => ipcRenderer.invoke('ag:mcp-list-servers'),
  mcpSearchKI:    (query)      => ipcRenderer.invoke('ag:mcp-search-ki', query),
  mcpReadKI:      (kiId)       => ipcRenderer.invoke('ag:mcp-read-ki', kiId),
  mcpCreateKI:    (data)       => ipcRenderer.invoke('ag:mcp-create-ki', data),
  mcpGetProfile:  ()           => ipcRenderer.invoke('ag:mcp-get-profile'),
});

