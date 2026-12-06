package com.nyrcode.desktop;

import com.fasterxml.jackson.databind.ObjectMapper;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * 桌面客户端的「项目清单」。
 *
 * <p>用户在侧边栏添加的本地项目目录会存进 {@code .nyrcode/projects.json}，
 * 这样客户端重启后项目列表还在，不会退回「只有当前打开的那一个」。
 *
 * <p>每条记录包含目录路径与一个可选的显示名：
 * <ul>
 *   <li>显示名为空时，侧边栏显示目录自身的名字（{@code NyrCode}）；</li>
 *   <li>用户右键重命名后，显示名被固定下来，不再跟随目录名。</li>
 * </ul>
 *
 * <p>存储格式为 {@code {"projects":[{"root":"...","name":"..."}]}}。
 * 早期版本只存纯字符串数组，本类在读取时做了兼容，旧清单可以直接用。
 *
 * <p>存储位置取当前工作目录（{@code user.dir}）下的 {@code .nyrcode/}，
 * 与会话文件（{@code .nyrcode/sessions/}）保持同一套约定。
 */
public class ProjectStore {

    private static final ObjectMapper MAPPER = new ObjectMapper();
    private static final String FILE_NAME = "projects.json";

    /** 一个项目条目：目录路径 + 显示名（显示名可为空，表示跟随目录名） */
    public record Entry(String root, String name) {}

    private final Path file;
    /** 有序列表，顺序即侧边栏展示顺序 */
    private final List<Entry> entries = new ArrayList<>();

    public ProjectStore(Path baseDir) {
        this.file = baseDir.resolve(".nyrcode").resolve(FILE_NAME);
        load();
    }

    /** 项目清单文件路径 */
    public Path file() {
        return file;
    }

    /** 当前项目列表（按添加顺序，最近添加的在前） */
    public synchronized List<String> list() {
        return entries.stream().map(Entry::root).toList();
    }

    /** 当前项目条目列表（含显示名） */
    public synchronized List<Entry> entries() {
        return List.copyOf(entries);
    }

    /** 查某个项目的显示名；没有自定义名时返回 null（表示跟随目录名） */
    public synchronized String nameOf(String root) {
        String norm = normalize(root);
        for (Entry e : entries) {
            if (e.root().equals(norm)) return e.name();
        }
        return null;
    }

    /**
     * 添加一个项目目录。
     *
     * @return true 表示新增成功；false 表示已在列表中
     */
    public synchronized boolean add(String root) {
        if (root == null || root.isBlank()) return false;
        String norm = normalize(root);
        if (entries.stream().anyMatch(e -> e.root().equals(norm))) return false;
        entries.add(0, new Entry(norm, null));
        save();
        return true;
    }

    /** 移除一个项目目录（只动清单，不删磁盘目录） */
    public synchronized boolean remove(String root) {
        String norm = normalize(root);
        boolean removed = entries.removeIf(e -> e.root().equals(norm));
        if (removed) save();
        return removed;
    }

    /**
     * 重命名项目 —— 改的是侧边栏显示名，不是磁盘目录名。
     *
     * <p>项目不在清单里也没关系：侧边栏还会显示「当前工作区」和「最近打开过」
     * 的目录，用户同样可以对它们重命名。这种情况下把它登记进清单，
     * 这样自定义名字才能持久化。
     *
     * @param name 新的显示名；传空串或 null 表示恢复成「跟随目录名」
     * @return true 表示已改名
     */
    public synchronized boolean rename(String root, String name) {
        String norm = normalize(root);
        String clean = (name == null) ? null : name.trim();
        if (clean != null && clean.isEmpty()) clean = null;
        for (int i = 0; i < entries.size(); i++) {
            if (entries.get(i).root().equals(norm)) {
                entries.set(i, new Entry(norm, clean));
                save();
                return true;
            }
        }
        // 不在清单里 —— 登记进去，让自定义名字能存下来
        entries.add(0, new Entry(norm, clean));
        save();
        return true;
    }

    /** 统一路径写法，避免同一目录因斜杠差异重复出现 */
    private static String normalize(String root) {
        String s = root.trim().replace('/', '\\');
        // 去掉末尾多余的斜杠，但保留根目录的 "C:\"
        while (s.length() > 3 && s.endsWith("\\")) {
            s = s.substring(0, s.length() - 1);
        }
        return s;
    }

    @SuppressWarnings("unchecked")
    private synchronized void load() {
        entries.clear();
        try {
            if (!Files.exists(file)) return;
            String json = Files.readString(file, StandardCharsets.UTF_8);
            Map<String, Object> data = MAPPER.readValue(json, Map.class);
            Object items = data.get("projects");
            if (!(items instanceof List<?> list)) return;
            for (Object o : list) {
                if (o instanceof String s && !s.isBlank()) {
                    // 兼容旧格式：纯字符串数组，没有显示名
                    String norm = normalize(s);
                    if (entries.stream().noneMatch(e -> e.root().equals(norm))) {
                        entries.add(new Entry(norm, null));
                    }
                } else if (o instanceof Map<?, ?> m) {
                    Object r = m.get("root");
                    if (!(r instanceof String s) || s.isBlank()) continue;
                    String norm = normalize(s);
                    if (entries.stream().anyMatch(e -> e.root().equals(norm))) continue;
                    Object n = m.get("name");
                    String name = (n instanceof String ns && !ns.isBlank()) ? ns.trim() : null;
                    entries.add(new Entry(norm, name));
                }
            }
        } catch (Exception e) {
            // 清单损坏时不阻断启动，按空清单处理
            System.err.println("[desktop] 项目清单读取失败（按空清单处理）: " + e.getMessage());
            entries.clear();
        }
    }

    private synchronized void save() {
        try {
            Files.createDirectories(file.getParent());
            var data = new LinkedHashMap<String, Object>();
            var list = new ArrayList<Map<String, Object>>();
            for (Entry e : entries) {
                var m = new LinkedHashMap<String, Object>();
                m.put("root", e.root());
                m.put("name", e.name());
                list.add(m);
            }
            data.put("projects", list);
            String json = MAPPER.writerWithDefaultPrettyPrinter().writeValueAsString(data);
            // 先写临时文件再原子替换，避免中途崩溃写坏清单
            Path tmp = file.resolveSibling(FILE_NAME + ".tmp");
            Files.writeString(tmp, json, StandardCharsets.UTF_8);
            try {
                Files.move(tmp, file, StandardCopyOption.REPLACE_EXISTING);
            } catch (IOException e) {
                Files.move(tmp, file, StandardCopyOption.REPLACE_EXISTING);
            }
        } catch (Exception e) {
            System.err.println("[desktop] 项目清单保存失败: " + e.getMessage());
        }
    }
}
