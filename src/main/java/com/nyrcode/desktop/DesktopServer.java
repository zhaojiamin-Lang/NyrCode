// NyrCode 桌面客户端 —— 后端 HTTP + WebSocket 服务
//
// 与既有 RemoteServer 并存，互不影响：
//   RemoteServer   --remote=:port     浏览器远程控制（单会话）
//   DesktopServer  --desktop=:port    桌面客户端（多项目多会话，点对点）
//
// 协议（WebSocket，JSON 帧 {type, data}）：
//   客户端 → 服务端
//     open_workspace   {root}                 打开/切换到某个项目目录
//     new_session      {}                     新建会话
//     resume_session   {sessionId}            恢复历史会话
//     user_message     {content}              发送用户消息
//     permission_response {id, response}      权限审批回复
//     ask_user_response   {id, answers}       提问回复
//     cancel           {}                     中断当前输出
//     set_permission_mode {mode}              切换权限模式
//     select_provider  {name}                 切换模型
//     ping             {}                     保活
//
//   服务端 → 客户端
//     ready            {workspaces, cwd, home}
//     workspace_info   {…}                    当前工作区信息
//     sessions         {items}                历史会话列表
//     replay           {messages}             历史消息重放
//     stream_text      {text}                 增量文本（流式）
//     thinking_text    {text}                 思考增量
//     tool_use         {toolId, toolName, args}
//     tool_result      {toolId, toolName, output, isError, elapsed}
//     permission_request {id, toolName, description}
//     ask_user         {id, questions}
//     turn_complete    {turn, elapsed, avgTurnElapsed}
//     loop_complete    {totalTurns, elapsed}
//     usage            {inputTokens, outputTokens}
//     error            {message}
//     pong             {}

package com.nyrcode.desktop;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.nyrcode.config.AppConfig;
import com.nyrcode.config.ConfigLoader;
import com.nyrcode.session.SessionManager;

import io.javalin.Javalin;
import io.javalin.websocket.WsContext;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * 桌面客户端后端服务。
 *
 * <p>与 RemoteServer 的关键差异：配置是<b>按工作区</b>解析的。
 * 每个项目目录下的 {@code .nyrcode/config.yaml} 决定该项目的模型列表、
 * MCP 与权限模式，因此这里不预先加载一份全局配置，而是在打开工作区时
 * 按需解析。
 */
public class DesktopServer {

    private static final ObjectMapper MAPPER = new ObjectMapper();

    /** 显式指定的全局配置文件（可为空） */
    private final String configPath;

    private final String addr;

    /** 工作区缓存：root → Workspace */
    private final Map<String, Workspace> workspaces = new ConcurrentHashMap<>();

    /** 每个连接当前打开的工作区 */
    private final Map<WsContext, Workspace> bindings = new ConcurrentHashMap<>();

    /** 每个连接的主工作区 */
    private final Map<WsContext, String> primaryRoot = new ConcurrentHashMap<>();

    /** 客户端最近打开的项目目录（跨会话保留，供前端侧边栏展示） */
    private final List<String> recentRoots = java.util.Collections.synchronizedList(new ArrayList<>());

    /** 用户添加的本地项目清单（持久化到 .nyrcode/projects.json） */
    private final ProjectStore projectStore;

    /**
     * 每个连接的串行执行队列。
     *
     * <p>{@code new_session} / {@code resume_session} / {@code user_message}
     * 都会改变工作区状态，必须按客户端到达顺序执行。
     * 之前三者各自起一个虚拟线程并发跑，用户「点新聊天后立刻发消息」时，
     * 可能出现 user_message 先执行、随后 newSession 把会话重置，
     * 或者 clear 事件晚到把正在渲染的气泡清掉 —— 表现为「消息发出去没反应」。
     *
     * <p>key 用连接的 session id 字符串，而不是 {@code WsContext} 对象：
     * 后者的 identity hashCode 不保证稳定，用它做 map key 可能取不到已存在的队列。
     */
    private final Map<String, ExecutorService> serialQueues = new ConcurrentHashMap<>();

    /** 取得（必要时创建）某个连接的串行执行器 */
    private ExecutorService serial(WsContext ctx) {
        String key = ctx.sessionId();
        return serialQueues.computeIfAbsent(key, k -> Executors.newSingleThreadExecutor(r -> {
            Thread t = Thread.ofVirtual().name("nyrcode-ws-" + k).unstarted(r);
            return t;
        }));
    }

    public DesktopServer(String configPath, String addr) {
        this.configPath = configPath;
        this.addr = addr;
        this.projectStore = new ProjectStore(Path.of(System.getProperty("user.dir")));
    }

    public void run() throws Exception {
        int port = parsePort(addr);

        Javalin app = Javalin.create(config -> {
            // 渲染进程以 file:// 加载，Origin 为 null，需要放开本地 CORS。
            // 服务只绑定 127.0.0.1，不对外暴露，因此放开是安全的。
            config.bundledPlugins.enableCors(cors -> {
                cors.addRule(it -> it.anyHost());
            });
            config.showJavalinBanner = false;
        })
                .get("/api/health", ctx -> ctx.json(Map.of("ok", true)))
                .get("/api/providers", ctx -> ctx.json(providerList(ctx.queryParam("root"))))
                .get("/api/workspaces", ctx -> ctx.json(workspaceList()))
                .get("/api/recent", ctx -> ctx.json(Map.of("items", List.copyOf(recentRoots))))
                .get("/api/projects", ctx -> ctx.json(Map.of("items", projectEntries())))
                .post("/api/projects", ctx -> {
                    // 添加本地项目目录。路径放在 query 里，避免依赖请求体解析。
                    String root = ctx.queryParam("root");
                    if (root == null || root.isBlank()) {
                        ctx.status(400).json(Map.of("ok", false, "error", "缺少项目路径"));
                        return;
                    }
                    Path p = Path.of(root);
                    if (!Files.isDirectory(p)) {
                        ctx.status(400).json(Map.of("ok", false, "error", "目录不存在: " + root));
                        return;
                    }
                    boolean added = projectStore.add(root);
                    // 同步进「最近」，让前端立刻能看到
                    recentRoots.remove(root);
                    recentRoots.add(0, root);
                    while (recentRoots.size() > 12) recentRoots.remove(recentRoots.size() - 1);
                    ctx.json(Map.of("ok", true, "added", added, "items", projectEntries()));
                })
                .delete("/api/projects", ctx -> {
                    String root = ctx.queryParam("root");
                    if (root == null || root.isBlank()) {
                        ctx.status(400).json(Map.of("ok", false, "error", "缺少项目路径"));
                        return;
                    }
                    boolean removed = projectStore.remove(root);
                    recentRoots.remove(root);
                    ctx.json(Map.of("ok", true, "removed", removed, "items", projectEntries()));
                })
                .patch("/api/projects", ctx -> {
                    // 重命名项目 —— 改的是侧边栏显示名，不动磁盘目录
                    String root = ctx.queryParam("root");
                    if (root == null || root.isBlank()) {
                        ctx.status(400).json(Map.of("ok", false, "error", "缺少项目路径"));
                        return;
                    }
                    String name = ctx.queryParam("name");
                    boolean renamed = projectStore.rename(root, name);
                    if (!renamed) {
                        ctx.status(500).json(Map.of("ok", false, "error", "重命名失败"));
                        return;
                    }
                    ctx.json(Map.of("ok", true, "items", projectEntries()));
                })
                .get("/api/browse", ctx -> ctx.json(browse(ctx.queryParam("path"))))
                .get("/api/sessions", ctx -> {
                    String root = ctx.queryParam("root");
                    if (root == null || root.isBlank()) root = defaultRoot();
                    ctx.json(sessionList(root));
                })
                .patch("/api/sessions", ctx -> {
                    // 重命名会话 —— 改的是显示标题，不动会话内容
                    String root = ctx.queryParam("root");
                    if (root == null || root.isBlank()) root = defaultRoot();
                    String id = ctx.queryParam("id");
                    if (id == null || id.isBlank()) {
                        ctx.status(400).json(Map.of("ok", false, "error", "缺少会话 id"));
                        return;
                    }
                    boolean renamed = SessionManager.renameSession(root, id, ctx.queryParam("title"));
                    if (!renamed) {
                        ctx.status(500).json(Map.of("ok", false, "error", "重命名失败"));
                        return;
                    }
                    ctx.json(Map.of("ok", true, "id", id, "items", sessionList(root)));
                })
                .delete("/api/sessions", ctx -> {
                    // 删除会话 —— 只删会话数据，不动工作目录里的代码文件
                    String root = ctx.queryParam("root");
                    if (root == null || root.isBlank()) root = defaultRoot();
                    String id = ctx.queryParam("id");
                    if (id == null || id.isBlank()) {
                        ctx.status(400).json(Map.of("ok", false, "error", "缺少会话 id"));
                        return;
                    }
                    boolean deleted = SessionManager.deleteSession(root, id);
                    if (!deleted) {
                        ctx.status(404).json(Map.of("ok", false, "error", "会话不存在"));
                        return;
                    }
                    // 如果删掉的正是当前打开的会话，让工作区重置到一个新会话，
                    // 否则后续发消息会写进已被删除的会话文件里。
                    resetWorkspaceSession(root, id);
                    ctx.json(Map.of("ok", true, "id", id, "items", sessionList(root)));
                })
                .ws("/ws", ws -> {
                    ws.onConnect(ctx -> {
                        // 默认工作区 = 进程 cwd。桌面客户端启动时就打开它，
                        // 前端不必等用户手动选项目。
                        String cwd = defaultRoot();
                        Workspace ws0 = null;
                        try {
                            ws0 = workspaceFor(cwd);
                        } catch (Exception e) {
                            System.err.println("[desktop] 默认工作区不可用: " + e.getMessage());
                        }
                        if (ws0 != null) {
                            bindings.put(ctx, ws0);
                            primaryRoot.put(ctx, ws0.root());
                        }
                        send(ctx, "ready", Map.of(
                                "workspaces", ws0 != null ? List.of(ws0.info()) : List.of(),
                                "recent", List.copyOf(recentRoots),
                                "projects", projectEntries(),
                                "cwd", cwd,
                                "home", System.getProperty("user.home"),
                                "session", "connected"));
                    });
                    ws.onClose(ctx -> {
                        bindings.remove(ctx);
                        primaryRoot.remove(ctx);
                        // 回收该连接的串行队列，避免线程池泄漏
                        var q = serialQueues.remove(ctx.sessionId());
                        if (q != null) q.shutdown();
                    });
                    ws.onMessage(ctx -> handleMessage(ctx, ctx.message()));
                })
                .start("127.0.0.1", port);

        System.out.printf("%n  Desktop API: http://127.0.0.1:%d%n%n", port);
        Thread.currentThread().join();
    }

    /** 默认根目录：进程 cwd */
    private String defaultRoot() {
        return System.getProperty("user.dir");
    }

    // ── 工作区管理 ────────────────────────────────────────────────────

    /**
     * 获取（或创建）某个目录的工作区。
     *
     * <p>配置在这里按 root 解析：{@code <root>/.nyrcode/config.yaml} 优先，
     * 回退到 {@code ~/.nyrcode/config.yaml}。
     */
    private Workspace workspaceFor(String root) {
        String key = normalizeRoot(root);
        Workspace existing = workspaces.get(key);
        if (existing != null) return existing;

        AppConfig config;
        try {
            config = ConfigLoader.loadForRoot(Path.of(key), configPath);
        } catch (ConfigLoader.ConfigException e) {
            throw new IllegalStateException(
                    "无法加载 " + key + " 的配置：" + e.getMessage()
                            + "（请在该目录下创建 .nyrcode/config.yaml，或复制一份 config.yaml.example）");
        }

        var ws = new Workspace(key, config);
        workspaces.put(key, ws);
        // 初始化放到虚拟线程，避免阻塞主流程
        Thread.ofVirtual().name("workspace-init-" + new File_name(key)).start(() -> {
            ws.init();
            ws.connectMcp();
        });
        return ws;
    }

    private static String normalizeRoot(String root) {
        try {
            return Path.of(root).toAbsolutePath().normalize().toString();
        } catch (Exception e) {
            return root;
        }
    }

    // ── HTTP 辅助数据 ────────────────────────────────────────────────

    /**
     * 模型列表。
     *
     * <p>指定 root 时返回该项目的模型；否则返回当前进程 cwd 项目的模型。
     */
    private List<Map<String, Object>> providerList(String root) {
        String target = root == null || root.isBlank() ? defaultRoot() : root;
        var ws = workspaces.get(normalizeRoot(target));
        if (ws != null) return ws.providerList();
        try {
            var config = ConfigLoader.loadForRoot(Path.of(normalizeRoot(target)), configPath);
            var out = new ArrayList<Map<String, Object>>();
            var ps = config.getProviders();
            if (ps != null) {
                for (var p : ps) {
                    var m = new LinkedHashMap<String, Object>();
                    m.put("name", p.getName());
                    m.put("model", p.getModel());
                    m.put("protocol", p.getProtocol());
                    m.put("thinking", p.isThinking());
                    m.put("current", out.isEmpty());
                    out.add(m);
                }
            }
            return out;
        } catch (Exception e) {
            return List.of();
        }
    }

    private List<Map<String, Object>> workspaceList() {
        var out = new ArrayList<Map<String, Object>>();
        for (var ws : workspaces.values()) out.add(ws.info());
        return out;
    }

    /**
     * 项目清单（带显示名）—— 前端侧边栏直接用这个渲染。
     *
     * <p>没设过自定义名的项目，{@code name} 返回 null，
     * 前端就显示目录自身的名字。
     */
    private List<Map<String, Object>> projectEntries() {
        var out = new ArrayList<Map<String, Object>>();
        for (var e : projectStore.entries()) {
            var m = new LinkedHashMap<String, Object>();
            m.put("root", e.root());
            m.put("name", e.name());
            out.add(m);
        }
        return out;
    }

    /**
     * 删掉当前打开的会话后，把对应工作区重置到一个新会话。
     *
     * <p>否则工作区仍持有旧的 sessionId，用户接着发消息时
     * 会往已删除的会话文件里追加记录，界面上却看不到这个会话。
     */
    private void resetWorkspaceSession(String root, String deletedId) {
        var ws = workspaces.get(normalizeRoot(root));
        if (ws == null) return;
        if (!deletedId.equals(ws.sessionId())) return;
        try {
            ws.newSession();
        } catch (Exception e) {
            System.err.println("[desktop] 删除当前会话后重置工作区失败: " + e.getMessage());
        }
    }

    private List<Map<String, Object>> sessionList(String root) {
        var ws = workspaces.get(normalizeRoot(root));
        if (ws == null) {
            // 未预热的工作区直接读磁盘
            var out = new ArrayList<Map<String, Object>>();
            for (var s : SessionManager.listSessions(root)) {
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
        return ws.sessionSummaries();
    }

    /**
     * 列出某个目录下的子目录，供前端「打开项目」对话框使用。
     */
    private Map<String, Object> browse(String path) {
        Path target;
        try {
            target = (path == null || path.isBlank())
                    ? Path.of(System.getProperty("user.home"))
                    : Path.of(path);
        } catch (Exception e) {
            return Map.of("path", "", "error", "路径无效");
        }
        if (!Files.isDirectory(target)) {
            target = target.getParent();
            if (target == null || !Files.isDirectory(target)) {
                return Map.of("path", "", "error", "目录不存在");
            }
        }
        var dirs = new ArrayList<Map<String, Object>>();
        try (var stream = Files.list(target)) {
            stream.filter(Files::isDirectory)
                    .filter(p -> !p.getFileName().toString().startsWith("."))
                    .sorted((a, b) -> a.getFileName().toString().compareToIgnoreCase(b.getFileName().toString()))
                    .forEach(p -> {
                        var m = new LinkedHashMap<String, Object>();
                        m.put("name", p.getFileName().toString());
                        m.put("path", p.toAbsolutePath().normalize().toString());
                        dirs.add(m);
                    });
        } catch (Exception e) {
            return Map.of("path", target.toString(), "error", "无法读取目录");
        }
        var m = new LinkedHashMap<String, Object>();
        m.put("path", target.toAbsolutePath().normalize().toString());
        m.put("parent", target.getParent() == null ? "" : target.getParent().toString());
        m.put("dirs", dirs);
        return m;
    }

    // ── WebSocket 消息处理 ───────────────────────────────────────────

    @SuppressWarnings("unchecked")
    private void handleMessage(WsContext ctx, String raw) {
        try {
            var msg = MAPPER.readValue(raw, Map.class);
            String type = (String) msg.get("type");
            Object data = msg.get("data");
            Map<String, Object> d = data instanceof Map<?, ?> m ? (Map<String, Object>) m : Map.of();

            switch (type) {
                case "open_workspace" -> {
                    String root = (String) d.get("root");
                    if (root == null || root.isBlank()) break;
                    Workspace ws;
                    try {
                        ws = workspaceFor(root);
                    } catch (Exception e) {
                        send(ctx, "error", Map.of("message", String.valueOf(e.getMessage())));
                        break;
                    }
                    bindings.put(ctx, ws);
                    primaryRoot.put(ctx, ws.root());
                    recentRoots.remove(ws.root());
                    recentRoots.add(0, ws.root());
                    while (recentRoots.size() > 12) recentRoots.remove(recentRoots.size() - 1);

                    // 等待工作区初始化完成，这样 workspace_info 里的
                    // 工具数量、模型等信息才是最终状态；失败则把原因带回前端。
                    Thread.startVirtualThread(() -> {
                        try {
                            ws.awaitReady(60_000);
                        } catch (Exception e) {
                            send(ctx, "error", Map.of("message", String.valueOf(e.getMessage())));
                        }
                        send(ctx, "workspace_info", ws.info());
                        send(ctx, "sessions", Map.of("items", ws.sessionSummaries()));
                    });
                }
                case "new_session" -> {
                    var ws = bindings.get(ctx);
                    if (ws == null) break;
                    // 走串行队列：保证「新建会话」先于之后到达的 user_message 执行
                    serial(ctx).submit(() -> {
                        try {
                            ws.awaitReady(60_000);
                            ws.newSession();
                        } catch (Exception e) {
                            send(ctx, "error", Map.of("message", String.valueOf(e.getMessage())));
                            return;
                        }
                        send(ctx, "clear", Map.of());
                        send(ctx, "workspace_info", ws.info());
                        // 回传新会话 id 与最新会话列表，让前端能真正切换到新会话
                        send(ctx, "session_created", Map.of(
                                "sessionId", ws.sessionId(),
                                "items", ws.sessionSummaries()));
                    });
                }
                case "resume_session" -> {
                    var ws = bindings.get(ctx);
                    if (ws == null) break;
                    String sid = (String) d.get("sessionId");
                    if (sid == null || sid.isBlank()) break;
                    // 与 new_session / user_message 共用串行队列
                    serial(ctx).submit(() -> {
                        List<SessionManager.SessionMessage> replay;
                        try {
                            ws.awaitReady(60_000);
                            replay = ws.resumeSession(sid);
                        } catch (Exception e) {
                            send(ctx, "error", Map.of("message", String.valueOf(e.getMessage())));
                            return;
                        }
                        var items = new ArrayList<Map<String, Object>>();
                        for (var m : replay) {
                            if (m.isCompactBoundary()) continue;
                            items.add(Map.of("role", m.role(), "content", m.content()));
                        }
                        send(ctx, "clear", Map.of());
                        // replay 必须带上 sessionId：前端要靠它丢弃过期的回放。
                        // 用户快速切换会话时，先点的那个会话的回放可能后到，
                        // 不带标识的话会覆盖掉当前会话的内容 —— 表现为「点开 A 显示的却是 B」。
                        send(ctx, "replay", Map.of("messages", items, "sessionId", sid));
                        send(ctx, "workspace_info", ws.info());
                    });
                }
                case "user_message" -> {
                    var ws = bindings.get(ctx);
                    if (ws == null) break;
                    String content = (String) d.get("content");
                    if (content == null || content.isBlank()) break;
                    // 走串行队列：与 new_session / resume_session 严格保序，
                    // 避免「点新聊天后立刻发消息」时会话被重置或气泡被 clear 清空
                    serial(ctx).submit(() -> {
                        try {
                            ws.handleUserMessage(content, (evType, evData) -> send(ctx, evType, evData));
                        } catch (Exception e) {
                            send(ctx, "error", Map.of("message", String.valueOf(e.getMessage())));
                        }
                    });
                }
                case "permission_response" -> {
                    var ws = bindings.get(ctx);
                    if (ws == null) break;
                    ws.respondPermission((String) d.get("id"), (String) d.get("response"));
                }
                case "ask_user_response" -> {
                    var ws = bindings.get(ctx);
                    if (ws == null) break;
                    Object answers = d.get("answers");
                    ws.respondAskUser((String) d.get("id"),
                            answers instanceof Map<?, ?> m ? castMap(m) : Map.of());
                }
                case "cancel" -> {
                    var ws = bindings.get(ctx);
                    if (ws != null) ws.cancel();
                }
                case "set_permission_mode" -> {
                    var ws = bindings.get(ctx);
                    if (ws == null) break;
                    String mode = (String) d.get("mode");
                    if (mode == null || mode.isBlank()) break;
                    ws.setPermissionMode(mode);
                    send(ctx, "workspace_info", ws.info());
                }
                case "select_provider" -> {
                    var ws = bindings.get(ctx);
                    if (ws == null) break;
                    String name = (String) d.get("name");
                    if (name == null || name.isBlank()) break;
                    boolean ok = ws.switchProvider(name);
                    send(ctx, "workspace_info", ws.info());
                    if (!ok) {
                        send(ctx, "error", Map.of("message", "切换模型失败：" + name));
                    }
                }
                case "ping" -> send(ctx, "pong", Map.of());
            }
        } catch (Exception e) {
            System.err.println("[desktop] WS message error: " + e.getMessage());
        }
    }

    @SuppressWarnings("unchecked")
    private static Map<String, String> castMap(Map<?, ?> m) {
        var out = new LinkedHashMap<String, String>();
        for (var e : m.entrySet()) {
            out.put(String.valueOf(e.getKey()), e.getValue() != null ? String.valueOf(e.getValue()) : "");
        }
        return out;
    }

    /** 向单个连接发送事件（点对点，不广播） */
    private void send(WsContext ctx, String type, Map<String, Object> data) {
        try {
            var frame = new LinkedHashMap<String, Object>();
            frame.put("type", type);
            frame.put("data", data != null ? data : Map.of());
            ctx.send(MAPPER.writeValueAsString(frame));
        } catch (Exception e) {
            System.err.println("[desktop] WS send error: " + e.getMessage());
        }
    }

    private static int parsePort(String addr) {
        if (addr == null || addr.isEmpty()) return 18890;
        int colonIdx = addr.lastIndexOf(':');
        if (colonIdx >= 0) {
            try {
                return Integer.parseInt(addr.substring(colonIdx + 1));
            } catch (NumberFormatException ignored) {
                return 18890;
            }
        }
        try {
            return Integer.parseInt(addr);
        } catch (NumberFormatException e) {
            return 18890;
        }
    }

    /** 把路径转成安全的文件名片段（用于线程名） */
    private static final class File_name {
        private final String raw;
        File_name(String raw) { this.raw = raw; }
        @Override public String toString() {
            String n = raw.replaceAll("[^A-Za-z0-9]", "_");
            return n.length() > 24 ? n.substring(n.length() - 24) : n;
        }
    }
}
