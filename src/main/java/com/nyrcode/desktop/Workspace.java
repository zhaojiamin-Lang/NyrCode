// NyrCode 桌面客户端 —— 后端桥接层
//
// 桌面客户端（Electron）与 Java 后端之间的协议：
//   传输：WebSocket，JSON 帧 {type, data}
//   职责：把 Agent 事件流翻译成前端可渲染的增量事件，
//        同时提供项目/会话/模型等静态信息查询接口。
//
// 与既有 RemoteServer 的区别：
//   RemoteServer  —— 面向浏览器远程控制，单会话、单目录、广播式
//   本包          —— 面向桌面客户端，多项目多会话、点对点、增量流式
//
// 设计原则：不修改 RemoteServer，保证终端用户现有功能零影响。

package com.nyrcode.desktop;

import com.nyrcode.agent.Agent;
import com.nyrcode.agent.AgentEvent;
import com.nyrcode.config.AppConfig;
import com.nyrcode.config.HookConfig;
import com.nyrcode.config.McpServerConfig;
import com.nyrcode.config.ProviderConfig;
import com.nyrcode.conversation.ConversationManager;
import com.nyrcode.filehistory.FileHistory;
import com.nyrcode.hook.HookEngine;
import com.nyrcode.llm.LlmClient;
import com.nyrcode.mcp.McpManager;
import com.nyrcode.memory.MemoryManager;
import com.nyrcode.permission.PermissionChecker;
import com.nyrcode.permission.PermissionMode;
import com.nyrcode.permission.PermissionResponse;
import com.nyrcode.plan.PlanFile;
import com.nyrcode.prompt.PromptBuilder;
import com.nyrcode.session.SessionManager;
import com.nyrcode.skill.SkillCatalog;
import com.nyrcode.subagent.AgentTool;
import com.nyrcode.subagent.SubAgentTaskManager;
import com.nyrcode.task.TaskList;
import com.nyrcode.task.TaskTools;
import com.nyrcode.teams.TeamManager;
import com.nyrcode.teams.TeamTools;
import com.nyrcode.tool.ToolRegistry;
import com.nyrcode.tool.impl.AskUserTool;
import com.nyrcode.tool.impl.EditFileTool;
import com.nyrcode.tool.impl.ExitPlanModeTool;
import com.nyrcode.tool.impl.ReadFileTool;
import com.nyrcode.tool.impl.ToolSearchTool;
import com.nyrcode.tool.impl.WriteFileTool;
import com.nyrcode.tui.dialog.AskUserDialog;

import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

/**
 * 一个工作区 = 一个项目目录 + 一套完整的 Agent 运行时。
 *
 * <p>桌面客户端可以同时打开多个工作区（项目），每个工作区独立持有
 * 自己的会话、工具注册表和 Agent 实例，彼此不干扰。
 *
 * <p>配置是「按工作区」解析的：每个项目目录下的 {@code .nyrcode/config.yaml}
 * 决定该工作区可用的模型、MCP 与权限模式。
 */
public class Workspace {

    // ── 静态身份 ───────────────────────────────────────────────

    /** 项目根目录 */
    private final String root;

    /** 本工作区可用的模型列表（来自该项目目录下的配置） */
    private final List<ProviderConfig> providers;

    private final List<McpServerConfig> mcpConfigs;
    private final List<HookConfig> hookConfigs;
    private final boolean enableCoordinatorMode;
    private final PermissionMode configuredPermissionMode;

    // ── Agent 运行时 ─────────────────────────────────────────────
    private LlmClient client;
    private ToolRegistry registry;
    private Agent agent;
    private ConversationManager conversation;
    private PermissionChecker permChecker;
    private FileHistory fileHistory;
    private AskUserTool askUserTool;
    private AgentTool agentTool;
    private SubAgentTaskManager subAgentTaskManager;
    private TeamManager teamManager;
    private TaskList taskList;
    private SkillCatalog skillCatalog;
    private HookEngine hookEngine;
    private McpManager mcpManager;
    private MemoryManager memoryManager;
    private com.nyrcode.worktree.WorktreeManager worktreeManager;

    private String instructionsContent = "";
    private String memoryContent = "";
    private volatile String mcpInstructions = "";

    /** 当前选中的模型 */
    private volatile ProviderConfig providerCfg;

    /** 当前会话 ID */
    private volatile String sessionId;

    /** 会话标题（取首条用户消息） */
    private volatile String title = "";

    /** 是否正在流式输出 */
    private volatile boolean streaming;

    /** 当前流式线程（用于中断） */
    private volatile Thread streamThread;

    /** 当前事件队列 */
    private volatile BlockingQueue<AgentEvent> agentQueue;

    /** 待决权限请求 */
    private final Map<String, CompletableFuture<PermissionResponse>> pendingPerms = new ConcurrentHashMap<>();

    /** 待决 AskUser 请求 */
    private final Map<String, CompletableFuture<Map<String, String>>> pendingAsks = new ConcurrentHashMap<>();

    /** MCP 工具列表（连接成功后缓存，供新会话补充） */
    private final List<com.nyrcode.tool.Tool> mcpTools = new ArrayList<>();

    /** 初始化完成信号（前端可能在 init 完成前就发消息） */
    private final CountDownLatch ready = new CountDownLatch(1);
    private volatile String initError;

    public Workspace(String root, AppConfig config) {
        this.root = root;
        this.providers = config.getProviders() != null ? List.copyOf(config.getProviders()) : List.of();
        this.mcpConfigs = config.getMcpServers() != null ? List.copyOf(config.getMcpServers()) : List.of();
        this.hookConfigs = config.getHooks() != null ? List.copyOf(config.getHooks()) : List.of();
        this.enableCoordinatorMode = config.isEnableCoordinatorMode();
        this.configuredPermissionMode = parsePermissionMode(config.getPermissionMode());
        // 默认 provider：优先选第一个凭据可用的。
        // 配置模板常把未填写的项留成占位 key（如 "your-api-key-here"），
        // 如果默认选它，用户一打开客户端发消息就会撞上上游 403。
        this.providerCfg = pickDefaultProvider();
    }

    /** 选出默认 provider：跳过占位 key，优先第一个凭据可用的 */
    private ProviderConfig pickDefaultProvider() {
        if (providers.isEmpty()) return null;
        for (var p : providers) {
            if (p.hasUsableCredentials()) return p;
        }
        // 全都不可用时退回第一个，保持与原行为一致（报错信息由上游给出）
        return providers.get(0);
    }

    /** 把配置里的 permission_mode 字符串解析成枚举 */
    private static PermissionMode parsePermissionMode(String s) {
        if (s == null || s.isBlank()) return PermissionMode.DEFAULT;
        try {
            return PermissionMode.valueOf(s.trim().toUpperCase().replace('-', '_'));
        } catch (IllegalArgumentException ignored) {
            return PermissionMode.DEFAULT;
        }
    }

    public String root() { return root; }
    public String name() {
        Path p = Path.of(root);
        String n = p.getFileName() != null ? p.getFileName().toString() : root;
        return n.isEmpty() ? root : n;
    }
    public String sessionId() { return sessionId; }
    public String title() { return title; }
    public boolean isStreaming() { return streaming; }
    public PermissionChecker permChecker() { return permChecker; }
    public ConversationManager conversation() { return conversation; }
    public List<ProviderConfig> providers() { return providers; }
    public ProviderConfig provider() { return providerCfg; }

    // ─────────────────────────────────────────────────────────────
    // 初始化
    // ─────────────────────────────────────────────────────────────

    /**
     * 构建 Agent 运行时。
     *
     * <p>初始化失败不抛出，而是记录 {@link #initError} 并释放就绪信号，
     * 这样前端能拿到明确的错误提示，而不是连接超时。
     */
    public void init() {
        try {
            doInit();
            initError = null;
        } catch (Exception e) {
            initError = e.getMessage() != null ? e.getMessage() : e.toString();
            System.err.println("[desktop] workspace init failed (" + root + "): " + initError);
        } finally {
            ready.countDown();
        }
    }

    private synchronized void doInit() {
        if (providerCfg == null) {
            throw new IllegalStateException(
                    "该项目目录下没有可用的模型配置，请检查 .nyrcode/config.yaml");
        }

        memoryManager = new MemoryManager(root);
        instructionsContent = MemoryManager.loadInstructions(root);

        registry = ToolRegistry.createDefault();

        var exitPlanTool = new ExitPlanModeTool();
        exitPlanTool.setIsPlanMode(() -> permChecker != null && permChecker.getMode() == PermissionMode.PLAN);
        exitPlanTool.setPlanExists(() -> PlanFile.planExists());
        registry.register(exitPlanTool);

        askUserTool = new AskUserTool();
        registry.register(askUserTool);

        subAgentTaskManager = new SubAgentTaskManager();

        worktreeManager = new com.nyrcode.worktree.WorktreeManager(root, List.of(), 720);
        sessionId = SessionManager.newId();
        registry.register(new com.nyrcode.tool.impl.EnterWorktreeTool(worktreeManager, sessionId));
        registry.register(new com.nyrcode.tool.impl.ExitWorktreeTool(worktreeManager));

        taskList = new TaskList("default", root);
        registry.register(new TaskTools.TaskCreateTool(taskList));
        registry.register(new TaskTools.TaskGetTool(taskList));
        registry.register(new TaskTools.TaskListTool(taskList));
        registry.register(new TaskTools.TaskUpdateTool(taskList));

        teamManager = new TeamManager();
        registry.register(new TeamTools.TeamCreateTool(teamManager));
        registry.register(new TeamTools.TeamDeleteTool(teamManager));
        registry.register(new TeamTools.SendMessageTool(teamManager, "lead"));

        permChecker = new PermissionChecker(configuredPermissionMode, Path.of(root));

        // OS 级沙箱
        var sandbox = com.nyrcode.sandbox.SandboxFactory.create();
        if (sandbox != null && sandbox.isAvailable()) {
            var sandboxConfig = new com.nyrcode.sandbox.SandboxConfig(
                    List.of(root, "/tmp"), permChecker.getDenyWrite(), true);
            for (var t : registry.listTools()) {
                if (t instanceof com.nyrcode.tool.impl.BashTool bt) {
                    bt.setSandbox(sandbox);
                    bt.setSandboxConfig(sandboxConfig);
                }
            }
        }

        fileHistory = new FileHistory(root, sessionId);
        var fileStateCache = new com.nyrcode.tool.FileStateCache();
        for (var t : registry.listTools()) {
            if (t instanceof EditFileTool ef) { ef.setFileHistory(fileHistory); ef.setFileStateCache(fileStateCache); }
            if (t instanceof WriteFileTool wf) { wf.setFileHistory(fileHistory); wf.setFileStateCache(fileStateCache); }
            if (t instanceof ReadFileTool rf) rf.setFileStateCache(fileStateCache);
        }

        hookEngine = new HookEngine();
        if (!hookConfigs.isEmpty()) {
            List<HookEngine.Hook> hooks = hookConfigs.stream().map(hc -> {
                HookEngine.EventName event = parseEventName(hc.getEvent());
                HookEngine.ActionType actionType = parseActionType(hc.getType());
                Duration timeout = hc.getTimeout() > 0 ? Duration.ofSeconds(hc.getTimeout()) : Duration.ZERO;
                var action = new HookEngine.Action(actionType, hc.getCommand(), hc.getMessage(),
                        hc.getUrl(), hc.getMethod(), hc.getHeaders(), hc.getBody(), timeout);
                return new HookEngine.Hook(hc.getId(), event, hc.getCondition(), action,
                        hc.isReject(), hc.isOnce(), hc.isAsync(), hc.getOnError());
            }).toList();
            hookEngine.loadHooks(hooks);
        }

        skillCatalog = new SkillCatalog();
        var skillDir = Path.of(root, ".nyrcode", "skills");
        if (Files.isDirectory(skillDir)) skillCatalog.loadFromDirectory(skillDir);

        // 模型相关的运行时（client / agentTool / agent）在这里构建
        applyProvider(providerCfg);

        conversation = new ConversationManager();
    }

    /**
     * 应用一个模型配置：重建 LLM 客户端与 Agent。
     *
     * <p>切换模型时 conversation 与 sessionId 保持不变，用户可以无缝换模型继续对话。
     */
    private synchronized void applyProvider(ProviderConfig cfg) {
        this.providerCfg = cfg;

        var env = PromptBuilder.detectEnvironment(cfg.getModel());
        var options = new PromptBuilder.BuildOptions(null, null, null);
        String systemPrompt = PromptBuilder.buildSystemPrompt(env, options);

        client = LlmClient.create(cfg, systemPrompt);
        String protocol = cfg.getProtocol();

        // ToolSearchTool 依赖 protocol，重新注册会覆盖同名工具
        registry.register(new ToolSearchTool(registry, protocol));

        agentTool = new AgentTool(client, registry, protocol, cfg);
        agentTool.setTaskManager(subAgentTaskManager);
        agentTool.setProgressListener(p -> { /* 桌面端由事件流驱动，无需 TUI 回调 */ });
        agentTool.setWorktreeManager(worktreeManager);
        agentTool.setTeamManager(teamManager);
        registry.register(agentTool);

        agent = new Agent(client, registry, protocol, cfg);
        agent.setFileHistory(fileHistory);
        agent.setInstructions(instructionsContent);
        agent.setMemoryContent(memoryContent);
        agent.setChecker(permChecker);
        agent.setWorkDir(root);
        agent.setSessionId(sessionId != null ? sessionId : SessionManager.newId());

        var teamMgrCapture = teamManager;
        agent.setNotificationFn(() -> {
            var notes = new ArrayList<String>();
            notes.addAll(com.nyrcode.teams.TeammateRunner.drainLeadMailbox(teamMgrCapture));
            if (subAgentTaskManager != null) {
                for (var n : subAgentTaskManager.drainNotifications()) {
                    notes.add("<task-notification>Task %s: %s (%s)</task-notification>"
                            .formatted(n.taskId(), n.name(), n.status()));
                }
            }
            return notes;
        });

        agent.setToolNameFilter(name -> {
            if (!enableCoordinatorMode) return true;
            if (teamManager.listTeams().isEmpty()) return true;
            return com.nyrcode.teams.Coordinator.isCoordinatorTool(name);
        });

        agent.setHookEngine(hookEngine);
    }

    /**
     * 切换当前工作区使用的模型。
     *
     * @return true 表示切换成功
     */
    public synchronized boolean switchProvider(String name) {
        if (name == null || name.isBlank()) return false;
        if (streaming) return false;
        var target = providers.stream()
                .filter(p -> name.equals(p.getName()))
                .findFirst()
                .orElse(null);
        if (target == null) return false;
        if (target == providerCfg) return true;
        applyProvider(target);
        return true;
    }

    /**
     * 等待初始化完成。
     *
     * @param timeoutMillis 最长等待时间
     * @throws IllegalStateException 初始化失败
     */
    public void awaitReady(long timeoutMillis) {
        try {
            if (!ready.await(timeoutMillis, TimeUnit.MILLISECONDS)) {
                throw new IllegalStateException("工作区初始化超时");
            }
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException("工作区初始化被中断");
        }
        if (initError != null) {
            throw new IllegalStateException(initError);
        }
    }

    /**
     * 连接 MCP 服务器。独立于 init()，因为连接可能耗时且允许失败降级。
     */
    public synchronized void connectMcp() {
        if (mcpConfigs.isEmpty()) return;
        try {
            mcpManager = new McpManager(mcpConfigs);
            var result = mcpManager.connectAll();
            synchronized (mcpTools) {
                mcpTools.clear();
                mcpTools.addAll(result.tools());
                for (var t : mcpTools) registry.register(t);
            }
            if (!result.servers().isEmpty()) {
                var mcpParts = new ArrayList<String>();
                for (var s : result.servers()) {
                    var sb = new StringBuilder();
                    sb.append("## ").append(s.name()).append("\n");
                    if (s.instructions() != null && !s.instructions().isBlank()) {
                        sb.append(s.instructions()).append("\n");
                    }
                    var toolNames = registry.listTools().stream()
                            .filter(t -> t.name().startsWith("mcp__" + s.name() + "__"))
                            .map(com.nyrcode.tool.Tool::name)
                            .toList();
                    if (!toolNames.isEmpty()) {
                        sb.append("Available tools: ").append(String.join(", ", toolNames));
                    }
                    mcpParts.add(sb.toString());
                }
                mcpInstructions = "# MCP Server Instructions\n\n"
                        + "The following MCP servers are connected. Use their tools when the user asks.\n\n"
                        + String.join("\n\n", mcpParts);
            }
        } catch (Exception e) {
            System.err.println("[desktop] MCP init failed: " + e.getMessage());
        }
    }

    /** MCP 状态描述 */
    public String mcpStatus() {
        if (mcpConfigs.isEmpty()) return "未配置";
        synchronized (mcpTools) {
            if (mcpTools.isEmpty()) return "连接中或失败";
            return mcpTools.size() + " 个工具";
        }
    }

    // ─────────────────────────────────────────────────────────────
    // 会话管理
    // ─────────────────────────────────────────────────────────────

    /**
     * 开启一个新会话（清空对话）。
     *
     * <p>如果当前会话本来就是「空的」（用户开了新会话但没在里面发过任何消息），
     * 就直接复用它 —— 不新建 sessionId、不落盘。
     * 否则用户连点几次「新会话」会在列表里堆出一串空条目，
     * 而且再次点「新会话」还会跳回上一个空会话。
     *
     * <p>新会话同样不落占位记录：只有用户真的发了第一条消息，
     * 会话才会被写入磁盘并出现在会话列表里。
     */
    public synchronized void newSession() {
        // 当前会话是空的 → 复用，不新建
        if (sessionId != null && !sessionId.isBlank()
                && SessionManager.isSessionEmpty(root, sessionId)) {
            conversation = new ConversationManager();
            title = "";
            if (agent != null) agent.setSessionId(sessionId);
            fileHistory = new FileHistory(root, sessionId);
            if (agent != null) agent.setFileHistory(fileHistory);
            for (var t : registry.listTools()) {
                if (t instanceof EditFileTool ef) ef.setFileHistory(fileHistory);
                if (t instanceof WriteFileTool wf) wf.setFileHistory(fileHistory);
            }
            return;
        }

        conversation = new ConversationManager();
        sessionId = SessionManager.newId();
        title = "";
        if (agent != null) agent.setSessionId(sessionId);
        fileHistory = new FileHistory(root, sessionId);
        if (agent != null) agent.setFileHistory(fileHistory);
        for (var t : registry.listTools()) {
            if (t instanceof EditFileTool ef) ef.setFileHistory(fileHistory);
            if (t instanceof WriteFileTool wf) wf.setFileHistory(fileHistory);
        }
        // 不落占位记录：空会话不进列表。
        // 用户在这个会话里发出第一条消息时，才真正写盘。
    }

    /**
     * 恢复一个历史会话。
     *
     * @return 恢复后的消息列表，供前端重放
     */
    public synchronized List<SessionManager.SessionMessage> resumeSession(String targetId) {
        var messages = SessionManager.loadSession(root, targetId);
        if (messages.isEmpty()) {
            // 空会话（用户开了新会话但还没发过消息）没有落盘文件。
            // 仍然要切换当前会话 id，否则后续发消息会落到别的会话里。
            if (targetId != null && !targetId.isBlank()) {
                sessionId = targetId;
                title = "";
                if (agent != null) agent.setSessionId(sessionId);
                fileHistory = new FileHistory(root, sessionId);
                if (agent != null) agent.setFileHistory(fileHistory);
                for (var t : registry.listTools()) {
                    if (t instanceof EditFileTool ef) ef.setFileHistory(fileHistory);
                    if (t instanceof WriteFileTool wf) wf.setFileHistory(fileHistory);
                }
            }
            return List.of();
        }

        var scan = SessionManager.findLastCompactBoundary(messages);
        List<SessionManager.SessionMessage> replay;
        if (scan.found()) {
            replay = new ArrayList<>();
            replay.add(new SessionManager.SessionMessage("user", scan.boundary().summary(), 0));
            for (var k : scan.boundary().keep()) {
                replay.add(new SessionManager.SessionMessage(k.role(), k.content(), 0));
            }
            replay.addAll(scan.after());
        } else {
            replay = messages;
        }

        // 空会话占位记录不是对话内容，不应被重放进聊天区
        replay = replay.stream()
                .filter(m -> !m.isSessionPlaceholder())
                .collect(java.util.stream.Collectors.toList());

        conversation = SessionManager.rebuildConversation(messages);
        sessionId = targetId;
        if (agent != null) agent.setSessionId(sessionId);
        title = replay.stream()
                .filter(t -> "user".equals(t.role()))
                .map(SessionManager.SessionMessage::content)
                .findFirst()
                .orElse("");
        if (title.length() > 60) title = title.substring(0, 60);
        return replay;
    }

    /** 列出本工作区的历史会话 */
    public List<SessionManager.SessionInfo> listSessions() {
        return SessionManager.listSessions(root);
    }

    // ─────────────────────────────────────────────────────────────
    // 消息处理
    // ─────────────────────────────────────────────────────────────

    /**
     * 处理一条用户消息，并流式产出事件。
     *
     * @param content    用户输入
     * @param emit       事件回调（每个 Agent 事件转换后调用一次）
     */
    public void handleUserMessage(String content, EventEmitter emit) {
        if (streaming) return;

        content = content != null ? content.strip() : "";
        if (content.isEmpty()) return;

        // 等待工作区就绪（前端可能在 init 完成前就发了消息）
        awaitReady(60_000);

        streaming = true;
        streamThread = Thread.currentThread();
        try {
            SessionManager.saveMessage(root, sessionId, "user", content);
            conversation.addUserMessage(content);
            if (title.isEmpty()) {
                title = content.length() > 60 ? content.substring(0, 60) : content;
            }

            if (!mcpInstructions.isEmpty()) {
                conversation.addSystemReminder(mcpInstructions);
                mcpInstructions = "";
            }

            agentQueue = agent.run(conversation);
            if (askUserTool != null) askUserTool.setEventQueue(agentQueue);
            consumeAgentEvents(emit);
        } finally {
            streaming = false;
            streamThread = null;
            agentQueue = null;
        }
    }

    /** 中断当前流式输出 */
    public void cancel() {
        Thread t = streamThread;
        if (t != null) t.interrupt();
    }

    /** 响应权限请求 */
    public void respondPermission(String id, String response) {
        var future = pendingPerms.remove(id);
        if (future == null) return;
        PermissionResponse resp = switch (response) {
            case "allow" -> PermissionResponse.ALLOW;
            case "allowAlways" -> PermissionResponse.ALLOW_ALWAYS;
            default -> PermissionResponse.DENY;
        };
        future.complete(resp);
    }

    /** 响应 AskUser 提问 */
    public void respondAskUser(String id, Map<String, String> answers) {
        var future = pendingAsks.remove(id);
        if (future == null) return;
        future.complete(answers != null ? answers : Map.of());
    }

    /** 切换权限模式 */
    public void setPermissionMode(String modeName) {
        if (permChecker == null) return;
        try {
            permChecker.setMode(PermissionMode.valueOf(modeName.toUpperCase()));
        } catch (IllegalArgumentException ignored) {
            // 未知模式忽略
        }
    }

    /** 当前权限模式名 */
    public String permissionModeName() {
        return permChecker == null ? "DEFAULT" : permChecker.getMode().name();
    }

    /**
     * 消费 Agent 事件并翻译成前端事件。
     */
    private void consumeAgentEvents(EventEmitter emit) {
        var streamBuf = new StringBuilder();
        long startTime = System.currentTimeMillis();
        int turn = 0;
        long lastTurnEnd = startTime;

        // Agent 在 ToolCallStart 时会先发一次「无参数」的工具调用，
        // ToolCallComplete 时再发一次带参数的。
        // 前端只需要一张工具卡片，且要有完整参数，
        // 所以这里按 toolId 累积状态，等拿到完整的那次再上报。
        var pendingToolArgs = new java.util.HashMap<String, ToolCallState>();

        while (true) {
            AgentEvent event;
            try {
                event = agentQueue.poll(60, TimeUnit.SECONDS);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                break;
            }

            if (event == null) {
                emit.emit("error", Map.of("message", "响应超时"));
                break;
            }

            switch (event) {
                case AgentEvent.StreamText e -> {
                    streamBuf.append(e.text());
                    // 增量推流：前端边收边渲染
                    emit.emit("stream_text", Map.of("text", e.text()));
                }
                case AgentEvent.ThinkingText e ->
                        emit.emit("thinking_text", Map.of("text", e.text()));
                case AgentEvent.ThinkingComplete e ->
                        emit.emit("thinking_complete", Map.of("thinking", e.thinking()));
                case AgentEvent.ToolUseEvent e -> {
                    Map<String, Object> args = e.args() != null ? e.args() : Map.of();
                    var st = pendingToolArgs.computeIfAbsent(e.toolId(), k -> new ToolCallState());
                    if (st.emitted) break;
                    st.count++;
                    if (!args.isEmpty()) st.args = args;

                    // 判定「这次是 Complete 事件」：
                    //   1. 带了参数 → 一定是 Complete（Start 不带参数）
                    //   2. 同一 toolId 出现第二次 → Start + Complete 配对完成
                    // 这样即使工具本身没有参数（args 始终为空）也不会漏报。
                    boolean isComplete = !args.isEmpty() || st.count >= 2;
                    if (!isComplete) break;

                    st.emitted = true;
                    emit.emit("tool_use", Map.of(
                            "toolId", e.toolId(),
                            "toolName", e.toolName(),
                            "args", st.args));
                }
                case AgentEvent.ToolResultEvent e -> {
                    if (!streamBuf.isEmpty()) {
                        emit.emit("stream_end", Map.of("text", streamBuf.toString()));
                        streamBuf.setLength(0);
                    }
                    emit.emit("tool_result", Map.of(
                            "toolId", e.toolId(),
                            "toolName", e.toolName(),
                            "output", e.output() != null ? e.output() : "",
                            "isError", e.isError(),
                            "elapsed", e.elapsed()));
                }
                case AgentEvent.PermissionRequestEvent e -> {
                    String id = "perm_" + System.nanoTime();
                    pendingPerms.put(id, e.future());
                    emit.emit("permission_request", Map.of(
                            "id", id, "toolName", e.toolName(), "description", e.description()));
                }
                case AgentEvent.AskUserRequestEvent e -> {
                    String id = "ask_" + System.nanoTime();
                    pendingAsks.put(id, e.future());
                    var questions = e.questions().stream().map(q -> Map.of(
                            "question", q.text() != null ? q.text() : "",
                            "options", q.options() != null
                                    ? q.options().stream().map(o -> Map.of(
                                    "label", o.label() != null ? o.label() : "",
                                    "description", o.description() != null ? o.description() : ""
                            )).toList()
                                    : List.of()
                    )).toList();
                    emit.emit("ask_user", Map.of("id", id, "questions", questions));
                }
                case AgentEvent.TurnComplete e -> {
                    turn = e.turn();
                    long now = System.currentTimeMillis();
                    double turnElapsed = (now - lastTurnEnd) / 1000.0;
                    lastTurnEnd = now;
                    emit.emit("turn_complete", Map.of(
                            "turn", turn,
                            "elapsed", (now - startTime) / 1000.0,
                            "turnElapsed", turnElapsed,
                            // 平均每轮耗时：前端据此估算剩余时间
                            "avgTurnElapsed", turn > 0 ? (now - startTime) / 1000.0 / turn : 0.0));
                }
                case AgentEvent.LoopComplete e -> {
                    if (!streamBuf.isEmpty()) {
                        SessionManager.saveMessage(root, sessionId, "assistant", streamBuf.toString());
                        emit.emit("stream_end", Map.of("text", streamBuf.toString()));
                        streamBuf.setLength(0);
                    }
                    double elapsed = (System.currentTimeMillis() - startTime) / 1000.0;
                    emit.emit("loop_complete", Map.of(
                            "totalTurns", e.totalTurns() > 0 ? e.totalTurns() : turn,
                            "elapsed", elapsed));
                    return;
                }
                case AgentEvent.UsageEvent e ->
                        emit.emit("usage", Map.of(
                                "inputTokens", e.inputTokens(), "outputTokens", e.outputTokens()));
                case AgentEvent.ErrorEvent e ->
                        emit.emit("error", Map.of("message", e.message()));
                case AgentEvent.CompactEvent e ->
                        emit.emit("compact", Map.of("message", e.message()));
                case AgentEvent.RetryEvent e ->
                        emit.emit("retry", Map.of("reason", e.reason(), "waitMs", e.waitMs()));
            }
        }
    }

    // ─────────────────────────────────────────────────────────────
    // 静态信息
    // ─────────────────────────────────────────────────────────────

    /** 本工作区可用的模型列表（供前端模型下拉框） */
    public List<Map<String, Object>> providerList() {
        var out = new ArrayList<Map<String, Object>>();
        for (var p : providers) {
            var m = new LinkedHashMap<String, Object>();
            m.put("name", p.getName());
            m.put("model", p.getModel());
            m.put("protocol", p.getProtocol());
            m.put("thinking", p.isThinking());
            m.put("current", p == providerCfg);
            // 凭据可用性：占位 key 的 provider 用了会被上游 403 拒掉
            m.put("usable", p.hasUsableCredentials());
            out.add(m);
        }
        return out;
    }

    /** 工作区静态信息（前端侧边栏用） */
    public Map<String, Object> info() {
        var m = new LinkedHashMap<String, Object>();
        m.put("root", root);
        m.put("name", name());
        m.put("sessionId", sessionId);
        m.put("title", title);
        if (providerCfg != null) {
            m.put("model", providerCfg.getModel());
            m.put("provider", providerCfg.getName());
            m.put("thinking", providerCfg.isThinking());
            m.put("contextWindow", providerCfg.resolvedContextWindow());
        }
        m.put("providers", providerList());
        m.put("permissionMode", permissionModeName());
        m.put("mcp", mcpStatus());
        m.put("toolCount", registry != null ? registry.listTools().size() : 0);
        if (initError != null) m.put("error", initError);
        return m;
    }

    /** 历史会话摘要列表 */
    public List<Map<String, Object>> sessionSummaries() {
        var out = new ArrayList<Map<String, Object>>();
        for (var s : listSessions()) {
            var m = new LinkedHashMap<String, Object>();
            m.put("id", s.id());
            m.put("title", s.firstMessage());
            m.put("messageCount", s.messageCount());
            m.put("modTime", s.modTime() != null ? s.modTime().toEpochMilli() : 0L);
            m.put("branch", s.gitBranch());
            out.add(m);
        }
        return out;
    }

    /** 事件发射回调 */
    @FunctionalInterface
    public interface EventEmitter {
        void emit(String type, Map<String, Object> data);
    }

    /**
     * 单个工具调用的上报状态。
     *
     * <p>用于把 Agent 的「ToolCallStart（无参数）+ ToolCallComplete（完整参数）」
     * 两次事件合并成一次前端可见的工具调用。
     */
    private static final class ToolCallState {
        /** 该 toolId 已收到的 ToolUseEvent 次数 */
        int count;
        /** 已收到的完整参数（可能为空 map，代表工具本身无参） */
        Map<String, Object> args = Map.of();
        /** 是否已经上报给前端 */
        boolean emitted;
    }

    // ── Hook 解析（复刻 NyrCodeModel） ────────────────────────────
    private static HookEngine.EventName parseEventName(String s) {
        if (s == null) return HookEngine.EventName.SESSION_START;
        return switch (s.toLowerCase()) {
            case "session_start" -> HookEngine.EventName.SESSION_START;
            case "session_end" -> HookEngine.EventName.SESSION_END;
            case "turn_start" -> HookEngine.EventName.TURN_START;
            case "turn_end" -> HookEngine.EventName.TURN_END;
            case "pre_send" -> HookEngine.EventName.PRE_SEND;
            case "post_receive" -> HookEngine.EventName.POST_RECEIVE;
            case "pre_tool_use" -> HookEngine.EventName.PRE_TOOL_USE;
            case "post_tool_use" -> HookEngine.EventName.POST_TOOL_USE;
            case "shutdown" -> HookEngine.EventName.SHUTDOWN;
            default -> HookEngine.EventName.SESSION_START;
        };
    }

    private static HookEngine.ActionType parseActionType(String s) {
        if (s == null) return HookEngine.ActionType.COMMAND;
        return switch (s.toLowerCase()) {
            case "command" -> HookEngine.ActionType.COMMAND;
            case "prompt" -> HookEngine.ActionType.PROMPT;
            case "http" -> HookEngine.ActionType.HTTP;
            case "agent" -> HookEngine.ActionType.AGENT;
            default -> HookEngine.ActionType.COMMAND;
        };
    }
}
