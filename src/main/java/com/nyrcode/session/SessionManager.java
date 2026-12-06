package com.nyrcode.session;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.nyrcode.conversation.ConversationManager;

import java.io.BufferedReader;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.time.*;
import java.time.format.DateTimeFormatter;
import java.util.*;
import java.util.stream.Stream;

public class SessionManager {

    /**
     * TYPE_COMPACT_BOUNDARY marks a session record as a compaction boundary
     * rather than a plain conversation message. A boundary record's content
     * holds a JSON blob (see {@link CompactBoundary}) carrying the summary text
     * plus the recent tail (keep) preserved verbatim at compaction time. Plain
     * messages leave {@code type} null/empty, so old sessions and normal turns
     * are unaffected (append-only, backward-compatible).
     */
    public static final String TYPE_COMPACT_BOUNDARY = "compact_boundary";

    /**
     * TYPE_SESSION_PLACEHOLDER marks a record that only exists to make an
     * otherwise-empty session visible in session lists.
     *
     * <p>注意：新版的「新建会话」默认<em>不</em>落这条占位记录 —— 用户连点几次
     * 「新会话」不应该在列表里堆出一串空条目。只有当用户在一个会话里真的
     * 发过消息、会话有了内容，才需要落盘。这条常量与相关方法保留，
     * 用于兼容此前已落盘的旧记录（读取时跳过、不重放进聊天区）。
     *
     * <p>The record is <em>not</em> a conversation message: it must not be
     * replayed into the chat view. Consumers should skip records whose type
     * equals this value (see {@link #isSessionPlaceholder()}).
     */
    public static final String TYPE_SESSION_PLACEHOLDER = "session_placeholder";

    /**
     * 会话标题覆盖表的文件名（放在 {@code .nyrcode/} 下，与会话文件同目录）。
     *
     * <p>会话标题默认取第一条用户消息。用户右键「重命名」后，新标题存在这里，
     * 不去改会话文件本身 —— 会话文件是只追加的对话记录，
     * 改写它会破坏追加语义和已有的 chain validation。
     */
    private static final String TITLES_FILE = "session_titles.json";

    /**
     * A session record. {@code type} distinguishes record kinds: empty/null (the
     * default) means a plain conversation message; {@link #TYPE_COMPACT_BOUNDARY}
     * means {@code content} is a {@link CompactBoundary} JSON blob written by
     * {@link #saveCompactBoundary}.
     * <p>
     * {@code toolUseId} records the tool_use block ID from the API response so
     * that chain validation can work correctly on resume — the model requires
     * tool_result blocks to reference the exact tool_use_id they respond to.
     */
    public record SessionMessage(String role, String type, String content, long timestamp, String toolUseId) {
        /** Convenience constructor for plain (non-boundary) messages (无 toolUseId). */
        public SessionMessage(String role, String content, long timestamp) {
            this(role, null, content, timestamp, null);
        }

        /** Convenience constructor with type but no toolUseId. */
        public SessionMessage(String role, String type, String content, long timestamp) {
            this(role, type, content, timestamp, null);
        }

        public boolean isCompactBoundary() {
            return TYPE_COMPACT_BOUNDARY.equals(type);
        }

        /** 是否为「空会话占位记录」——不应被重放进对话界面 */
        public boolean isSessionPlaceholder() {
            return TYPE_SESSION_PLACEHOLDER.equals(type);
        }
    }

    /**
     * One verbatim message preserved in the recent tail at compaction time. Only
     * role + content text is stored, matching how the session log already
     * persists messages (text only, no tool blocks).
     */
    public record KeepMessage(String role, String content) {}

    /**
     * Structured payload stored (as JSON) in the content of a boundary record.
     * {@code summary} is the LLM-produced summary of the older prefix; {@code keep}
     * is the recent tail kept verbatim. On resume the compacted state is rebuilt
     * as: [user message = summary] + keep + any plain messages appended after the
     * boundary.
     */
    public record CompactBoundary(String summary, List<KeepMessage> keep) {}

    /** Result of {@link #findLastCompactBoundary}: the boundary and the plain messages after it. */
    public record BoundaryScan(CompactBoundary boundary, List<SessionMessage> after, boolean found) {}

    public record SessionInfo(String id, String firstMessage, int messageCount,
                              long fileSize, String gitBranch, Instant modTime) {}

    private static final ObjectMapper MAPPER = new ObjectMapper();

    private static Path sessionsDir(String workDir) {
        return Path.of(workDir, ".nyrcode", "sessions");
    }

    // ---- ID generation ----

    /**
     * 生成带随机后缀的 session ID，格式为 yyyyMMdd-HHmmss-xxxx。
     * 随机后缀使用 SecureRandom 生成 2 字节十六进制，防止同秒并发冲突。
     */
    public static String newId() {
        String timestamp = LocalDateTime.now().format(DateTimeFormatter.ofPattern("yyyyMMdd-HHmmss"));
        byte[] randomBytes = new byte[2];
        try {
            java.security.SecureRandom.getInstanceStrong().nextBytes(randomBytes);
        } catch (java.security.NoSuchAlgorithmException e) {
            // SecureRandom 极少失败；兜底用纳秒低 16 位
            int fallback = (int) (System.nanoTime() & 0xFFFF);
            return "%s-%04x".formatted(timestamp, fallback);
        }
        return "%s-%s".formatted(timestamp,
                java.util.HexFormat.of().formatHex(randomBytes));
    }

    // ---- Persistence ----

    public static void saveMessage(String workDir, String sessionId, String role, String content) {
        saveRecord(workDir, sessionId, role, null, content, null);
    }

    /**
     * 保存带 toolUseId 的消息，用于 resume 时的 chain validation。
     */
    public static void saveMessageWithToolUseId(String workDir, String sessionId,
                                                 String role, String content, String toolUseId) {
        saveRecord(workDir, sessionId, role, null, content, toolUseId);
    }

    /**
     * 为新建的空会话写入一条占位记录，使其能出现在会话列表中。
     *
     * <p>见 {@link #TYPE_SESSION_PLACEHOLDER}：该记录不是对话消息，
     * 恢复会话时会被跳过。
     *
     * <p>注意：新版的「新建会话」已经不再调用本方法 —— 空会话不落盘，
     * 避免用户连点「新会话」时列表里堆出一串空条目。
     * 本方法保留用于兼容旧行为与既有测试。
     */
    public static void saveSessionPlaceholder(String workDir, String sessionId, String title) {
        if (workDir == null || workDir.isBlank() || sessionId == null || sessionId.isBlank()) {
            return;
        }
        saveRecord(workDir, sessionId, "user", TYPE_SESSION_PLACEHOLDER,
                title == null || title.isBlank() ? "新会话" : title, null);
    }

    // ---- Session title overrides ----

    private static Path titlesFile(String workDir) {
        return Path.of(workDir, ".nyrcode", TITLES_FILE);
    }

    /**
     * 给会话设置一个自定义标题（用户右键「重命名」）。
     *
     * <p>标题存在独立的 {@code .nyrcode/session_titles.json} 里，
     * 不动会话文件本身。会话文件是只追加的对话记录，
     * 改写它会破坏追加语义和 resume 时的 chain validation。
     *
     * @param title 新标题；传空串表示取消自定义标题，恢复为「第一条用户消息」
     * @return true 表示写入成功
     */
    public static boolean renameSession(String workDir, String sessionId, String title) {
        if (workDir == null || workDir.isBlank() || sessionId == null || sessionId.isBlank()) {
            return false;
        }
        try {
            Path file = titlesFile(workDir);
            Files.createDirectories(file.getParent());
            Map<String, Object> data = readTitles(file);
            String clean = (title == null) ? "" : title.trim();
            if (clean.isEmpty()) {
                data.remove(sessionId);
            } else {
                data.put(sessionId, clean);
            }
            String json = MAPPER.writerWithDefaultPrettyPrinter().writeValueAsString(data);
            Path tmp = file.resolveSibling(TITLES_FILE + ".tmp");
            Files.writeString(tmp, json, StandardCharsets.UTF_8);
            try {
                Files.move(tmp, file, StandardCopyOption.REPLACE_EXISTING);
            } catch (IOException e) {
                Files.move(tmp, file, StandardCopyOption.REPLACE_EXISTING);
            }
            return true;
        } catch (Exception e) {
            System.err.println("[session] 会话重命名失败: " + e.getMessage());
            return false;
        }
    }

    /**
     * 读一个会话的自定义标题。
     *
     * @return 自定义标题；没有自定义标题时返回 null（此时用第一条用户消息作标题）
     */
    public static String customTitle(String workDir, String sessionId) {
        if (workDir == null || workDir.isBlank() || sessionId == null || sessionId.isBlank()) {
            return null;
        }
        try {
            Path file = titlesFile(workDir);
            if (!Files.exists(file)) return null;
            Object v = readTitles(file).get(sessionId);
            return (v instanceof String s && !s.isBlank()) ? s : null;
        } catch (Exception e) {
            return null;
        }
    }

    @SuppressWarnings("unchecked")
    private static Map<String, Object> readTitles(Path file) {
        Map<String, Object> data = new LinkedHashMap<>();
        try {
            if (!Files.exists(file)) return data;
            String json = Files.readString(file, StandardCharsets.UTF_8);
            Map<String, Object> parsed = MAPPER.readValue(json, Map.class);
            data.putAll(parsed);
        } catch (Exception e) {
            System.err.println("[session] 会话标题表读取失败（按空处理）: " + e.getMessage());
        }
        return data;
    }

    /**
     * 删除一个会话 —— 连同它的落盘文件、标题覆盖一起清掉。
     *
     * <p>只删会话数据，不影响工作目录里的任何代码文件。
     *
     * @return true 表示确实删掉了会话文件
     */
    public static boolean deleteSession(String workDir, String sessionId) {
        if (workDir == null || workDir.isBlank() || sessionId == null || sessionId.isBlank()) {
            return false;
        }
        boolean deleted = false;
        try {
            Path file = sessionsDir(workDir).resolve(sessionId + ".jsonl");
            deleted = Files.deleteIfExists(file);
        } catch (IOException e) {
            System.err.println("[session] 会话删除失败: " + e.getMessage());
        }
        // 顺手清掉标题覆盖，避免留下无主数据
        try {
            renameSession(workDir, sessionId, null);
        } catch (Exception ignored) {
            // best-effort
        }
        return deleted;
    }

    /**
     * 判断一个会话是否「空」—— 没有任何真实对话消息。
     *
     * <p>占位记录不算内容：一个只写过占位记录的会话，用户从来没在上面说过话，
     * 视为空会话。用户在新会话里发了第一条消息后，会话才真正「有内容」。
     *
     * @param workDir   工作目录
     * @param sessionId 会话 id
     * @return true 表示该会话没有真实消息（或文件不存在）
     */
    public static boolean isSessionEmpty(String workDir, String sessionId) {        if (workDir == null || workDir.isBlank() || sessionId == null || sessionId.isBlank()) {
            return true;
        }
        for (var m : loadSession(workDir, sessionId)) {
            if (!m.isSessionPlaceholder()) {
                return false;
            }
        }
        return true;
    }

    /**
     * 删除一个空会话的落盘文件。
     *
     * <p>用于清理历史遗留：旧版本每次点「新会话」都会落一条占位记录，
     * 连点多次就在列表里堆出一串空条目。新版不再产生新的空会话，
     * 这个方法负责把历史遗留的空会话清掉。
     *
     * @return true 表示确实删除了文件
     */
    public static boolean deleteSessionIfEmpty(String workDir, String sessionId) {
        if (workDir == null || workDir.isBlank() || sessionId == null || sessionId.isBlank()) {
            return false;
        }
        if (!isSessionEmpty(workDir, sessionId)) {
            return false;
        }
        try {
            Path file = sessionsDir(workDir).resolve(sessionId + ".jsonl");
            return Files.deleteIfExists(file);
        } catch (IOException ignored) {
            return false;
        }
    }

    /**
     * Append a compaction boundary record so a later resume can rebuild the
     * compacted state (summary + kept tail) instead of replaying the full
     * pre-compaction transcript. Append-only: the original prefix messages stay
     * in the file but won't be replayed past this boundary (see
     * {@link #findLastCompactBoundary}). The summary + keep are inlined into the
     * record's content as a {@link CompactBoundary} JSON blob. No-op when
     * workDir/sessionId is null/blank (tests, one-shot callers).
     */
    public static void saveCompactBoundary(String workDir, String sessionId,
                                           String summary, List<KeepMessage> keep) {
        if (workDir == null || workDir.isBlank() || sessionId == null || sessionId.isBlank()) {
            return;
        }
        try {
            String blob = MAPPER.writeValueAsString(
                    new CompactBoundary(summary, keep == null ? List.of() : keep));
            saveRecord(workDir, sessionId, "system", TYPE_COMPACT_BOUNDARY, blob, null);
        } catch (JsonProcessingException ignored) {
            // best-effort: a failed boundary just means the next resume replays
            // verbatim, which is still correct (backward-compatible).
        }
    }

    private static void saveRecord(String workDir, String sessionId,
                                   String role, String type, String content, String toolUseId) {
        try {
            Path baseDir = sessionsDir(workDir);
            Files.createDirectories(baseDir);
            Path file = baseDir.resolve(sessionId + ".jsonl");
            Map<String, Object> line = new LinkedHashMap<>();
            line.put("role", role);
            // omit `type` for plain messages so old readers and old sessions are
            // unaffected (matches Go's `omitempty`).
            if (type != null && !type.isEmpty()) {
                line.put("type", type);
            }
            line.put("content", content);
            line.put("ts", Instant.now().getEpochSecond());
            // toolUseId 用于 resume 时的 chain validation，仅在有值时写入
            if (toolUseId != null && !toolUseId.isEmpty()) {
                line.put("tool_use_id", toolUseId);
            }
            String json = MAPPER.writeValueAsString(line) + "\n";
            Files.writeString(file, json, StandardOpenOption.CREATE, StandardOpenOption.APPEND);
        } catch (IOException ignored) {
            // best-effort
        }
    }

    public static List<SessionMessage> loadSession(String workDir, String sessionId) {
        Path file = sessionsDir(workDir).resolve(sessionId + ".jsonl");
        if (!Files.exists(file)) {
            return List.of();
        }
        List<SessionMessage> messages = new ArrayList<>();
        try (BufferedReader reader = Files.newBufferedReader(file)) {
            String line;
            while ((line = reader.readLine()) != null) {
                if (line.isBlank()) continue;
                try {
                    @SuppressWarnings("unchecked")
                    Map<String, Object> map = MAPPER.readValue(line, Map.class);
                    String role = (String) map.get("role");
                    String type = (String) map.get("type");
                    String content = (String) map.get("content");
                    long ts = map.get("ts") instanceof Number n ? n.longValue() : 0L;
                    // 读取 toolUseId，用于 resume 时的 chain validation
                    String toolUseId = (String) map.get("tool_use_id");
                    if (content != null && !content.isEmpty()) {
                        messages.add(new SessionMessage(role, type, content, ts, toolUseId));
                    }
                } catch (IOException ignored) {
                    // skip malformed lines
                }
            }
        } catch (IOException ignored) {
            // return whatever we collected so far
        }
        return messages;
    }

    // ---- Compaction-boundary scanning ----

    /**
     * Scan the loaded records for the LAST compaction boundary. Returns the
     * parsed boundary plus the plain (non-boundary) messages appended after it.
     * When no boundary exists (or its blob is corrupt) {@code found} is false and
     * the caller should replay all records verbatim — backward-compatible with
     * old sessions that have no boundary records.
     */
    public static BoundaryScan findLastCompactBoundary(List<SessionMessage> messages) {
        int last = -1;
        for (int i = 0; i < messages.size(); i++) {
            if (messages.get(i).isCompactBoundary()) {
                last = i;
            }
        }
        if (last < 0) {
            return new BoundaryScan(null, List.of(), false);
        }
        CompactBoundary boundary;
        try {
            boundary = MAPPER.readValue(messages.get(last).content(), CompactBoundary.class);
        } catch (IOException e) {
            // Corrupt boundary blob — fall back to full replay rather than losing
            // the conversation.
            return new BoundaryScan(null, List.of(), false);
        }
        List<SessionMessage> after = new ArrayList<>();
        for (int i = last + 1; i < messages.size(); i++) {
            SessionMessage m = messages.get(i);
            if (m.isCompactBoundary()) continue; // defensive; we targeted the final one
            after.add(m);
        }
        return new BoundaryScan(boundary, after, true);
    }

    // ---- Conversation rebuild ----

    /**
     * Compaction-aware rebuild. If the session contains a {@code compact_boundary},
     * the live conversation is the compacted state — [summary as user message] +
     * kept tail + any plain messages appended after the boundary — and the
     * original pre-compaction prefix is NOT replayed (it stays in the file for
     * audit). Without a boundary (old sessions) everything is replayed verbatim.
     */
    public static ConversationManager rebuildConversation(List<SessionMessage> messages) {
        // 空会话占位记录不是对话内容，不进入模型上下文
        List<SessionMessage> real = messages.stream()
                .filter(m -> !m.isSessionPlaceholder())
                .collect(java.util.stream.Collectors.toList());
        BoundaryScan scan = findLastCompactBoundary(real);
        if (!scan.found()) {
            return replay(real);
        }
        List<SessionMessage> replay = new ArrayList<>();
        // Summary becomes the leading user message with the same Chinese framing
        // as autoCompact, so the model sees a consistent context header on resume.
        String resumeSummary = "本次会话延续自之前的对话，因上下文空间不足进行了压缩。以下是早期对话的摘要：\n\n"
                + scan.boundary().summary();
        if (!scan.boundary().keep().isEmpty()) {
            resumeSummary += "\n\n近期消息已原样保留。";
        }
        replay.add(new SessionMessage("user", resumeSummary, 0L));
        for (KeepMessage k : scan.boundary().keep()) {
            replay.add(new SessionMessage(k.role(), k.content(), 0L));
        }
        replay.addAll(scan.after());
        return replay(replay);
    }

    private static ConversationManager replay(List<SessionMessage> messages) {
        ConversationManager conversation = new ConversationManager();
        for (SessionMessage msg : messages) {
            if (msg.isCompactBoundary()) continue; // never replay the raw boundary blob
            switch (msg.role()) {
                case "assistant" -> conversation.addAssistantMessage(msg.content());
                default -> conversation.addUserMessage(msg.content());
            }
        }
        return conversation;
    }

    // ---- Session expiry cleanup ----

    /**
     * 清理「空会话」文件 —— 只有占位记录、没有任何真实对话消息的会话。
     *
     * <p>旧版本的「新建会话」每次都会落一条占位记录，用户连点几次「新会话」
     * 就会在列表里堆出一串空条目。这些空会话没有任何保留价值，
     * 在列举会话列表时顺手把它们删掉。
     *
     * <p>失败时静默忽略 —— 清理是尽力而为，不应影响正常流程。
     *
     * @return 删掉的文件数
     */
    public static int cleanEmptySessions(String workDir) {
        Path baseDir = sessionsDir(workDir);
        if (!Files.isDirectory(baseDir)) {
            return 0;
        }
        int removed = 0;
        try (Stream<Path> paths = Files.list(baseDir)) {
            List<Path> files = paths.filter(p -> p.toString().endsWith(".jsonl"))
                    .filter(Files::isRegularFile)
                    .toList();
            for (Path p : files) {
                String fileName = p.getFileName().toString();
                String id = fileName.substring(0, fileName.length() - ".jsonl".length());
                // deleteSessionIfEmpty 内部已吞掉 IO 异常，单个失败不影响其它
                if (deleteSessionIfEmpty(workDir, id)) {
                    removed++;
                }
            }
        } catch (IOException ignored) {
            // 目录不可读时静默忽略
        }
        return removed;
    }

    /** 过期阈值：30 天 */
    private static final long EXPIRY_DAYS = 30;

    /**
     * 自动清理超过 30 天的过期 session 文件。
     * 根据文件的最后修改时间判断是否过期。
     * 失败时静默忽略——清理是尽力而为，不应影响正常流程。
     */
    public static void cleanExpiredSessions(String workDir) {
        Path baseDir = sessionsDir(workDir);
        if (!Files.isDirectory(baseDir)) {
            return;
        }
        long cutoffMs = System.currentTimeMillis() - EXPIRY_DAYS * 24 * 60 * 60 * 1000L;
        try (Stream<Path> paths = Files.list(baseDir)) {
            paths.filter(p -> p.toString().endsWith(".jsonl"))
                 .filter(Files::isRegularFile)
                 .forEach(p -> {
                     try {
                         long mtime = Files.getLastModifiedTime(p).toMillis();
                         if (mtime < cutoffMs) {
                             Files.deleteIfExists(p);
                         }
                     } catch (IOException ignored) {
                         // 单个文件清理失败不影响其它
                     }
                 });
        } catch (IOException ignored) {
            // 目录不可读时静默忽略
        }
    }

    // ---- Listing ----

    public static List<SessionInfo> listSessions(String workDir) {
        Path baseDir = sessionsDir(workDir);
        if (!Files.isDirectory(baseDir)) {
            return List.of();
        }
        // 顺手清掉历史遗留的空会话文件（只有占位记录、没有真实消息的）
        cleanEmptySessions(workDir);
        String branch = currentGitBranch(workDir);
        List<SessionInfo> sessions = new ArrayList<>();
        try (Stream<Path> paths = Files.list(baseDir)) {
            paths.filter(p -> p.toString().endsWith(".jsonl"))
                 .filter(Files::isRegularFile)
                 .forEach(p -> {
                     String fileName = p.getFileName().toString();
                     String id = fileName.substring(0, fileName.length() - ".jsonl".length());
                     try {
                         long fileSize = Files.size(p);
                         Instant modTime = Files.getLastModifiedTime(p).toInstant();
                         List<SessionMessage> msgs = loadSession(workDir, id);
                        // 标题取第一条真实用户消息（跳过空会话占位记录）
                        String first = msgs.stream()
                                .filter(m -> "user".equals(m.role()))
                                .filter(m -> !m.isSessionPlaceholder())
                                .map(SessionMessage::content)
                                .findFirst()
                                .orElse("");
                        // 用户右键重命名过 → 用自定义标题优先
                        String custom = customTitle(workDir, id);
                        if (custom != null && !custom.isBlank()) {
                            first = custom;
                        }
                         // 消息数只统计真实对话消息，不含占位记录
                         int realCount = (int) msgs.stream()
                                 .filter(m -> !m.isSessionPlaceholder())
                                 .count();
                         // 没有任何真实消息的会话是「空会话」——用户开了新会话
                         // 却没在里面说过话。这种会话没有保留价值，
                         // 旧版本每次点「新会话」都会产生一个，列表里堆成一串空条目。
                         // 这里直接过滤掉，不出现在会话列表里。
                         if (realCount == 0) {
                             return;
                         }
                         sessions.add(new SessionInfo(id, first, realCount,
                                 fileSize, branch, modTime));
                     } catch (IOException ignored) {
                         // skip this file
                     }
                 });
        } catch (IOException ignored) {
            // return empty
        }
        sessions.sort(Comparator.comparing(SessionInfo::modTime).reversed());
        return sessions;
    }

    // ---- Git branch ----

    public static String currentGitBranch(String workDir) {
        try {
            Process proc = new ProcessBuilder("git", "-C", workDir, "rev-parse", "--abbrev-ref", "HEAD")
                    .redirectErrorStream(true)
                    .start();
            String output = new String(proc.getInputStream().readAllBytes()).trim();
            int code = proc.waitFor();
            return code == 0 ? output : "";
        } catch (IOException | InterruptedException e) {
            return "";
        }
    }

    // ---- Formatting helpers ----

    public static String formatRelativeTime(Instant t) {
        Duration d = Duration.between(t, Instant.now());
        long seconds = d.getSeconds();
        if (seconds < 60) {
            return "just now";
        }
        long minutes = seconds / 60;
        if (minutes < 60) {
            return minutes == 1 ? "1 minute ago" : minutes + " minutes ago";
        }
        long hours = minutes / 60;
        if (hours < 24) {
            return hours == 1 ? "1 hour ago" : hours + " hours ago";
        }
        long days = hours / 24;
        if (days < 7) {
            return days == 1 ? "1 day ago" : days + " days ago";
        }
        long weeks = days / 7;
        return weeks == 1 ? "1 week ago" : weeks + " weeks ago";
    }

    public static String formatFileSize(long bytes) {
        if (bytes < 1024) {
            return bytes + "B";
        }
        if (bytes < 1024 * 1024) {
            double kb = bytes / 1024.0;
            return kb == (long) kb
                    ? String.format("%.0fKB", kb)
                    : String.format("%.1fKB", kb);
        }
        double mb = bytes / 1024.0 / 1024.0;
        return String.format("%.1fMB", mb);
    }

    // ---- Search ----

    public static boolean matchesSearch(SessionInfo s, String query) {
        if (query == null || query.isBlank()) {
            return true;
        }
        String q = query.toLowerCase();
        return s.firstMessage().toLowerCase().contains(q)
                || s.id().toLowerCase().contains(q);
    }
}
