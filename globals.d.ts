// globals.d.ts — ambient declarations for the window-bridge surface (AUTO-GENERATED
// during the ESM migration; regenerate when bridges change). The hybrid module model
// resolves cross-file references through globalThis at runtime (see AGENTS.md).
// Declaring the bridge surface turns free-variable TYPOS into compile errors while
// accepting the architecture. Types are `any` until call sites import directly.

declare global {
    // ── bridged by git-ui.ts ──
    var openGitPanel: (opts?: { controller?: any }) => Promise<void>;

    // ── bridged by browser-tools.ts ──
    var setBrowserBridge: (url: string) => void;
    var browserPromptGuidance: (allows: (name: string) => boolean) => string;

    // CDN globals loaded before the module graph (katex, hljs, DOMPurify via <script> tags)
    var DOMPurify: any;
    var katex: any;
    var hljs: any;
    // ── bridged by key-vault-ui.ts ── (key-vault.ts has no bridge: it patches Storage.prototype and is imported)
    var unlockKeysAtStartup: () => Promise<void>;
    var renderKeyLock: () => void;
    // ── bridged by help.ts ──
    var toggleHelp: () => void;
    var startTour: (view?: string) => void;
    // ── bridged by openrouter-oauth.ts ──
    var connectOpenRouter: () => Promise<void>;
    var handleOpenRouterCallback: () => Promise<boolean | null>;
    // ── bridged by chat-attachments.ts ──
    var addImageAttachment: any;
    var clearImageAttachments: any;
    var isToolOffByUser: any;
    var addFileAttachment: any;
    var readAttachmentsInto: any;
    var hasPendingAttachments: () => boolean;
    var waitForAttachments: () => Promise<boolean | void>;
    var restoreFileAttachment: any;
    var addWorkspaceAttachment: any;
    var getPendingAttachments: any;
    var setupChatDropZone: any;
    var _fileIcon: any;
    var _audioFmt: any;
    // ── bridged by agent-core.ts ──
    var _htmlToMarkdown: any;
    var _readInputText: any;
    var _setInputText: any;
    var _updateSendBtnVisibility: () => void;
    var agentSend: (container?: HTMLElement | null) => Promise<void>;
    var turnsInFlight: () => number;
    var runAgentTurn: (prompt: string, container?: HTMLElement | null, session?: any, opts?: { placeholder?: any; forceToolCall?: boolean; maxSteps?: number; excludeTools?: string[] }) => Promise<import('./types.js').TurnResult>;
    var autoResizeTextarea: any;
    var clearCheckpoints: any;
    var deleteChatCheckpoints: any;
    var createNewChat: () => void;
    var handleSendButton: () => void;
    var userSend: () => void;
    var newChat: () => void;
    var rerunCheckpoint: any;
    var rewindToCheckpoint: any;
    var retryLastTurn: (container?: HTMLElement | null) => Promise<void>;
    var setInputState: (enabled: boolean) => void;
    var showCheckpointDiff: any;
    var stopAfterStep: () => void;
    var stopNow: () => void;
    var _startEditUserMsg: any;
    var _onQueueDequeue: ((msg: any) => void | Promise<void>) | undefined;
    // ── bridged by runner.ts ──
    var runnerInterrupt: any;
    var runnerPause: () => void;
    var runnerRestart: () => void;
    var runnerResume: () => void;
    var runnerSendUnblock: () => void;
    var runnerStart: () => void;
    var runnerAutopilot: () => void;
    var runnerStop: () => void;
    var runnerStartTask: (path: string) => void;
    var runnerAbort: () => void;
    var runnerSteer: (text: string) => void;
    var initRunner: () => void;
    var isRunnerRunning: () => boolean;
    var getRunnerChatId: () => string | null;
    // ── bridged by ast.ts ──
    var _astFormatResults: any;
    var _astQueryContent: any;
    // ── bridged by bootstrap-jsdom.ts ──
    var AbortController: any;
    var AbortSignal: any;
    var alert: any;
    var confirm: any;
    var fetch: any;
    var indexedDB: any;
    var marked: any;
    // ── bridged by chat-render.ts ──
    var appendMessage: any;
    var cleanResponse: any;
    var createResponsePlaceholder: any;
    // ── bridged by chat-state.ts ──
    var autoNameChat: any;
    var deleteCurrentChat: any;
    var searchMessages: any;
    var updateRailRecentChats: () => void;
    var clearChatStorage: (id: string) => void;
    var refreshStorageUsage: () => void;
    // ── bridged by init.ts (inside DOMContentLoaded) ──
    var scrollToLatest: any;
    var _updateScrollBtn: any;
    var openMsgSearch: any;
    var closeMsgSearch: any;
    var runMsgSearch: any;
    var msgSearchKeydown: any;
    var msgSearchSelect: any;
    var clearInputDraft: any;
    var _restoreDraft: any;
    var toggleDarkMode: any;
    var togglePrivacyMenu: any;
    var pickPrivacyLevel: any;
    var getChatList: any;
    var evictOldChatCaches: any;
    var loadChatHistory: any;
    var renderChatsDropdown: any;
    var renderHistoryFallback: any;
    var saveHistory: any;
    var setChatName: any;
    var switchToChat: any;
    var beginChatLoad: (id: string) => () => void;
    var chatLoadSeq: () => number;
    var isChatLoading: () => boolean;
    var whenChatReady: () => Promise<void>;
    var reloadChatIfChangedElsewhere: any;
    var chatChangedElsewhere: any;
    var getChatStats: (chatId: string) => Promise<{ turns: number; models: { model: string; steps: number }[] }>;
    var getChatSnapshotInfo: (chatId: string) => Promise<any>;
    var restoreChatWorkspace: (chatId: string, ckptId: string) => Promise<boolean>;
    var updateChatMetaLastAt: any;
    // ── bridged by config.ts ──
    var ALL_TOOL_NAMES: any;
    var OPT_IN_TOOLS: any;
    var _pyodideImageStore: any;
    var agentsContext: any;
    var chatsDropdownOpen: any;
    var enabledTools: any;
    var setMode: (m: 'chat' | 'cowork') => void;
    var getActiveMainModelList: any;
    var getAgentLedger: any;
    var getRunnerMaxConsecutiveFails: any;
    var getRunnerQa: any;
    var getAllModels: any;
    var isBlacklistedModel: (spec: string) => boolean;
    var getContextUsage: () => { used: number; limit: number };
    var getCustomModels: any;
    var getEffectiveProxy: any;
    var getSingleRequestPerEndpoint: any;
    var getLocalApiProxy: any;
    var getMainModelList: any;
    var getMediaCapableSpec: any;
    var getOAIContextTokens: any;
    var getOpenRouterKey: any;
    var getPausedMainModels: any;
    var getProvider: any;
    var _compactThreshold: any;
    var browserBashAvailable: () => boolean;
    var getShowNudges: any;
    var getTemperature: any;
    var getCfKeysDiagnostics: (() => Record<string, any>) | undefined;
    var loadCfWorkerKeys: (() => Promise<void>) | undefined;
    var ls: any;
    var parseFrontmatter: any;
    var pyodideStatus: any;
    var runWithWasm: any;
    var saveCustomModels: any;
    var rememberModelCreated: any;
    var savePausedMainModels: any;
    var saveSamplingSetting: any;
    var setDisabledTools: any;
    var skillsRegistry: any;
    var startPyodide: any;
    // ── bridged by convo-log.ts ──
    var conversationLog: any;
    var convoLogTurn: any;
    var esc: any;
    var exportChat: any;
    var sendChatLog: any;
    var exportChatMarkdown: any;
    var importChat: any;
    var loadChatLog: any;
    var pruneConvoLogFrom: any;
    // ── bridged by deep-research.ts ──
    var extractRelevant: any;
    // ── bridged by editor.ts ──
    var createEditor: any;
    var setEditorContent: any;
    // ── bridged by headless-runner.ts ──
    var _fgHeadless: boolean | undefined;
    var fgPipPackages: any;
    var fgTargetContainer: any;
    var nativeExec: any;
    var hasLocalFolder: any;
    var hasFsaFolder: any;
    // ── bridged by history-util.ts ──
    var activeHistory: any;
    var isRealUserMessage: any;
    var lastExchange: any;
    var msgText: any;
    var stripInjected: any;
    var extractAttachmentNames: ((s: string) => { text: string; names: string[] }) | undefined;
    // ── bridged by init.ts ──
    var _addPriorityItem: any;
    var _addVoiceItem: any;
    var _movePriorityItem: any;
    var _moveVoiceItem: any;
    var _removePriorityItem: any;
    var _removeVoiceItem: any;
    var activateTab: any;
    var addCustomModel: any;
    var addVoiceButtons: any;
    var applyHdrCompactTokens: any;
    var applyHdrReasoning: any;
    var closeFileTab: any;
    var applyToolbarDefault: () => void;
    var deleteCustomModel: any;
    var installSkillFromFiles: any;
    var loadSkills: any;
    var notifyLocalFileChanged: any;
    var scheduleArtifactRefresh: any;
    var openFileTab: any;
    var populateVoiceTab: any;
    var profileDelete: any;
    var profileDownload: any;
    var profilePreview: any;
    var profileSaveCurrent: any;
    var profileUpload: any;
    var refreshTasks: any;
    var renderMainModelList: any;
    var renderMediaModelSelectors: any;
    var renderModelCatalogTable: any;
    var renderProfilesTab: any;
    var renderSkillsChecklist: any;
    var renderToolsChecklist: any;
    var saveAgentSetting: any;
    var saveMediaModel: any;
    var saveSettings: any;
    var saveVoiceSettings: any;
    var showAddCustomModelForm: any;
    var showSettings: any;
    var speakText: any;
    var stopSpeaking: any;
    var switchSettingsTab: any;
    var toggleVoiceInput: any;
    var updateActiveModelDisplay: any;
    var _resetModelWarmup: () => void;
    // ── bridged by turn-protocol.ts (some are defined in turn-terminal.ts, which it re-exports) ──
    var _BLOCKED_DECLARATION_RE: any;
    var _handleTurnState: any;
    var _isComplete: any;
    var _isUserQuestion: any;
    var _stripTerminal: any;
    var _lastStreamChunkAt: number;
    var _TERMINAL_RE: any;
    // ── bridged by llm-loops.ts ──
    var callLLM: (ep: any, payload: any, onChunk: (text: string, kind: string) => void, opts?: { onRequest?: (p: any) => void; signal?: AbortSignal }) => Promise<any>;
    var _runToolCalls: any;
    var _validateStepOutput: any;
    var _saveAnswer: any;
    var callOAI: (onChunk: (chunk: string, type?: string) => void, onRequest: ((r: any) => void) | null, opts?: { localHistory?: any[] | null; forWorker?: boolean; endpointOverride?: any; roleOverride?: any; toolFilterOverride?: Set<string> | null; maxTokens?: number | null; inputTokensHint?: number; evtSession?: any; evtStep?: number; forkPrefix?: { system: string; tools: any[] | null } | null; forceToolCall?: boolean; signal?: AbortSignal }) => Promise<any>;
    var getLastMainRequest: () => { system: string; tools: any[] | null; messages: any[] } | null;
    var clearReplaceState: any;
    var clearSessionFallback: any;
    var repairOAIHistory: any;
    var runTurn: any;
    // ── bridged by llm-shared.ts ──
    var _takesTools: any;
    var firstFreeEndpoint: any;
    var utilityEndpoint: any;
    var isUtilityDisabled: any;
    var _isRateLimit: any;
    var _lcsMatrix: any;
    var _switchToFreeModel: any;
    var compactHistory: any;
    var getCooldownRemaining: any;
    var loadAgentsContext: any;
    var oaiEndpoint: any;
    var specToEndpoint: any;
    // ── bridged by mcp.ts ──
    var addMcpServer: any;
    var setMcpToolEnabled: any;
    var mcpToolSpecs: any;
    // ── bridged by model-caps.ts ──
    var getModelToolFormat: any;
    var getTurnStopInfo: any;
    var parseFnTagCalls: any;
    // ── bridged by nudge-emitter.ts ──
    var emitNudge: (name: string, textOrEntry: string | { role: string; content: string }, opts?: { role?: string; history?: any[]; step?: string; suppressLog?: boolean; suppressRender?: boolean; suppressHistory?: boolean; appendPartTo?: any[] }) => void;
    // ── bridged by payload-builder.ts ──
    var buildChatPayload: any;
    var isCustomEndpoint: any;
    var metricsNote: any;
    var _stripThinking: any; // llm-loops.ts — consumed by history.ts repair
    // ── bridged by retry.ts ──
    // ── bridged by stream-decode.ts ──
    // ── bridged by model-router.ts ──
    // ── bridged by history.ts ──
    var _extractCodeBlocks: any;
    var _historyResult: any;
    var _summarizeToolResult: any;
    // ── bridged by tool-call-repair.ts ──
    // ── bridged by detectors.ts ──
    var _checkTextResponse: any;
    var _fpTrunc: any;
    var _updateStuckDetector: any;
    // ── bridged by post-turn.ts ──
    var maybeRunInitAgent: any;
    var rebuildLedger: any;
    var repairLedgerIfBroken: any;
    var runPostTurnAgents: any;
    // ── bridged by prompt-suggest.ts ──
    var generateAndShowSuggestion: any;
    var clearSuggestion: any;
    var acceptSuggestion: any;
    var _tuiSetPromptSuggestion: ((text: string) => void) | undefined;
    // ── bridged by qa.ts ──
    var _updateLedgerRow: any;
    var setTaskStatus: any;
    var transitionTask: any;
    var forceTaskStatus: any;
    // ── bridged by fetch-blacklist.ts ──
    var blacklistAdd: (url: string) => void;
    var blacklistRemove: (url: string) => void;
    var blacklistHas: (url: string) => boolean;
    var annotateUrl: (url: string) => string;
    var stripUnavailable: (url: string) => string;
    // ── bridged by search-providers.ts ──
    // ── bridged by session-schema.ts ──
    var SESSION_SCHEMA_SQL: any;
    // ── bridged by session-store.ts ──
    var setSessionStore: any;
    var sessionSyncChatList: any;
    var sessionDeleteChat: any;
    var sessionSetChatRole: any;
    var sessionSaveHistory: any;
    var sessionCompactHistory: any;
    var sessionLogTurn: any;
    var sessionSaveRawMessage: any;
    var sessionLoadRawMessages: any;
    var sessionPruneRawFrom: any;
    var sessionMigrateLocalStorage: any;
    var migrateCheckpointAttachments: any;
    var sessionLoadHistory: (chatId: string) => Promise<any[] | null>;
    var markChatCacheUnacknowledged: (id: string) => void;
    // ── bridged by idb-session-adapter.ts ──
    // ── bridged by settings-ui.ts ──
    var renderMcpTab: any;
    var showAddMcpForm: any;
    var _onNewMcpAuthChange: any;
    var submitAddMcpServer: any;
    var _handleDragLeave: any;
    var _handleDragOver: any;
    var _handleDragStart: any;
    var _handleDrop: any;
    var _settingsPopulating: any;
    var _togglePauseItem: any;
    var hideModelCooldownPopup: any;
    var initHdrPicker: any;
    var onPyodideAutoloadChange: any;
    var onSandboxProviderChange: any;
    var populateSamplingSettings: any;
    var populateSettingsForm: any;
    var renderRolesTab: any;
    var saveSamplingSetting: any;
    var showModelCooldownPopup: any;
    var showModelUpdateModal: () => void;
    var updateInputModelBtn: () => void;
    // ── bridged by skill-guidance.ts ──
    // ── bridged by turn-context.ts ──
    var isTaskCompletionRequest: (text: string, llm?: any, timeoutMs?: number) => Promise<boolean>;
    var collectWorkspacePaths: any;
    var applyTurnTriggers: any;
    var buildTurnPrelude: any;
    // ── bridged by skills.ts ──
    var BUILTIN_RULES: any;
    var BUILTIN_SKILLS: any;
    // ── bridged by state.ts ──
    var setChatHistory: any;
    var getChatHistory: any;
    var createSession: any;
    var setMainAgentRoleObject: any;
    var setWorkflowMode: any;
    var _clearHistory: any;
    var _currentUserIntent: any;
    var _failureCounts: any;
    var _lastTurnDoneToken: any;
    var _reactiveFired: any;
    var _seenListFiles: any;
    var _seenReadFiles: any;
    var _toolCallHistory: any;
    var activeAbortController: any;
    var activeChatId: any;
    var activePlaceholder: any;
    var setActivePlaceholder: any;
    var setSessionToolFilter: (v: Set<string> | null) => void;
    var softStopPending: any;
    var agentStreaming: any;
    var aiJob: string;
    var setAiJob: (v: string) => void;
    var aiBusy: () => boolean;
    var workflowMode: boolean;
    var currentTurnSkills: any;
    var lastProvider: any;
    var lastUserMessageText: any;
    var _userInputHistory: string[];
    var mainAgentRole: any;
    var pendingAgentsContextInject: any;
    var setActiveAbortController: any;
    var setActiveChatId: any;
    var setSoftStopPending: any;
    var setAgentStreaming: any;
    var setCurrentTurnSkills: any;
    var setCurrentUserIntent: any;
    var setFailureCounts: any;
    var setLastProvider: any;
    var setLastTurnDoneToken: any;
    var setLastUserMessageText: any;
    var setPendingAgentsContextInject: any;
    var setReactiveFired: any;
    var setSeenListFiles: any;
    var setSeenReadFiles: any;
    var setToolCallHistory: any;
    // ── bridged by step-validator.ts ──
    var AGENT_TOOL_NAMES: any;
    var validateOutput: any;
    // ── bridged by system-prompt.ts ──
    var buildSystemPrompt: () => string;
    // ── bridged by tabs.ts ──
    var openArtifactTab: any;
    var runPageCheck: (path: string, opts?: { actions?: any[]; probes?: string[]; waitMs?: number; expect?: any[]; askToOpenWindow?: boolean; quiet?: boolean }) => Promise<any>;
    // ── bridged by tasks.ts ──
    var loadTaskFiles: any;
    var syncLedgerWithTaskFiles: any;
    // ── bridged by tool-schemas.ts ──
    var _hasBashOrCode: any;
    var activeTools: any;
    var _sessionToolFilter: any;
    var buildOAITools: any;
    // ── bridged by tools.ts ──
    var executeToolAsync: any;
    var resolveToolApproval: any;
    var toolLabel: any;
    // ── bridged by workers.ts ──
    var callLLMComplete: (prompt: string, opts?: { temperature?: number; maxTokens?: number; endpoint?: any; label?: string; history?: any[] | null; maxAttempts?: number; allowPartial?: boolean; allowTokenCap?: boolean; signal?: AbortSignal }, handle?: any) => Promise<string>;
    var diffRegions: any;
    var loadRoles: any;
    var rolesRegistry: any;
    var setMainAgentRole: any;
    var splitLines: any;
    // ── bridged by workspace.ts ──
    var extractDocumentText: (name: string, content: string) => Promise<string>;
    var _fgAudioCtx: any;
    var _fgPlayRaw: any;
    var agentDeleteFile: any;
    var agentListFiles: any;
    var agentListFilesInDir: (dir: string) => Promise<Array<{name: string}>>;
    var agentListFilesNoStat: () => Promise<Array<{name: string}>>;
    var agentReadFile: any;
    var agentWriteFile: any;
    var agentReadFileBytes: any;
    var buildPyRunnerHtml: any;
    var clearProject: any;
    var deleteWorkspaceFile: any;
    var exportProject: any;
    var fsaHandle: any;
    var getWorkspaceFilesDict: any;
    var importProject: any;
    var initDB: any;
    var listWorkspaceFiles: any;
    var loadProjectUI: any;
    var onerror: any;
    var onunhandledrejection: any;
    var openLocalFolder: any;
    var readFileAsDataUrl: any;
    var readWorkspaceFile: any;
    var renderFileList: any;
    var restoreCheckpointWorkspace: any;
    var saveProject: any;
    var setWorkspaceAdapter: any;
    var takeWorkspaceSnapshot: any;
    var writeWorkspaceFile: any;
    // ── CDN / environment globals ──
    var TurndownService: any; // turndown, vendored (public/vendor/)
    var XLSX: any; // xlsx, vendored (public/vendor/)
    var importScripts: any; // WebWorker global (pyodide-worker.ts)
    var loadPyodide: any; // pyodide CDN
    var mammoth: any; // mammoth, vendored (public/vendor/)
    var marked: any; // marked, vendored (public/vendor/)
    var pdfjsLib: any; // pdf.js, vendored (public/vendor/pdf.min.mjs, an ES module imported on demand)

    // ── File System Access API — not (yet) in lib.dom.d.ts ──
    var showDirectoryPicker: ((opts?: any) => Promise<any>) | undefined;
    interface Window {
        showDirectoryPicker?: (opts?: any) => Promise<any>;
        SpeechRecognition?: any;
        webkitSpeechRecognition?: any;
    }
    interface FileSystemHandle {
        requestPermission?: (opts?: any) => Promise<string>;
        queryPermission?: (opts?: any) => Promise<string>;
    }

    // ── Error expando fields used by the retry/cooldown machinery ──
    // (llm-loops.ts, llm-shared.ts, workers.ts stash rate-limit metadata on caught errors)
    interface Error {
        retryAfterMs?: number;
        status?: number;
        preFlight?: boolean;
        code?: string;
    }
}

export {};
