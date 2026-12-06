package com.nyrcode.config;

import org.yaml.snakeyaml.LoaderOptions;
import org.yaml.snakeyaml.Yaml;
import org.yaml.snakeyaml.constructor.Constructor;
import org.yaml.snakeyaml.introspector.Property;
import org.yaml.snakeyaml.introspector.PropertyUtils;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Set;

public class ConfigLoader {

    private static final Set<String> VALID_PROTOCOLS = Set.of("anthropic", "openai", "openai-compat");

    public static AppConfig load(String path) throws ConfigException {
        if (path != null && !path.isEmpty()) {
            var cfg = loadSingleFile(Path.of(path));
            validate(cfg);
            return cfg;
        }

        var cwd = Path.of(System.getProperty("user.dir"));
        var home = Path.of(System.getProperty("user.home"));
        var candidates = List.of(
                home.resolve(".nyrcode").resolve("config.yaml"),
                cwd.resolve(".nyrcode").resolve("config.yaml"),
                cwd.resolve(".nyrcode").resolve("config.local.yaml")
        );

        return mergeAll(candidates);
    }

    /**
     * 按「工作区根目录」解析配置。
     *
     * <p>桌面客户端（{@code --desktop}）同时打开多个项目目录时，每个项目可能
     * 拥有自己的 {@code .nyrcode/config.yaml}（不同的模型、不同的 MCP、不同的
     * 权限模式）。因此不能再依赖进程 cwd 来定位配置，必须按 root 解析。
     *
     * <p>解析顺序（后者覆盖前者）：
     * <ol>
     *   <li>{@code ~/.nyrcode/config.yaml} —— 全局兜底</li>
     *   <li>{@code globalPath} —— 显式指定的全局配置文件（可为 null）</li>
     *   <li>{@code <root>/.nyrcode/config.yaml} —— 工作区配置</li>
     *   <li>{@code <root>/.nyrcode/config.local.yaml} —— 工作区本地覆盖</li>
     * </ol>
     *
     * @param root      工作区根目录
     * @param globalPath 显式指定的全局配置文件路径；null 表示不参与
     */
    public static AppConfig loadForRoot(Path root, String globalPath) throws ConfigException {
        var home = Path.of(System.getProperty("user.home"));
        var candidates = new ArrayList<Path>();
        candidates.add(home.resolve(".nyrcode").resolve("config.yaml"));
        if (globalPath != null && !globalPath.isBlank()) {
            var p = Path.of(globalPath);
            if (!candidates.contains(p)) candidates.add(p);
        }
        candidates.add(root.resolve(".nyrcode").resolve("config.yaml"));
        candidates.add(root.resolve(".nyrcode").resolve("config.local.yaml"));
        return mergeAll(candidates);
    }

    /**
     * 依次加载候选配置文件并逐层覆盖，返回合并结果。
     *
     * <p>注意：{@code mergeConfig} 会就地修改 base，因此这里返回的永远是新建对象，
     * 不会污染调用方持有的实例。
     */
    private static AppConfig mergeAll(List<Path> candidates) throws ConfigException {
        AppConfig merged = null;
        for (var p : candidates) {
            if (!Files.exists(p)) continue;
            var layer = loadSingleFile(p);
            if (merged == null) {
                merged = layer;
            } else {
                mergeConfig(merged, layer);
            }
        }

        if (merged == null) {
            throw new ConfigException(
                    "No config file found. Expected .nyrcode/config.yaml in project or ~/.nyrcode/config.yaml");
        }

        validate(merged);
        return merged;
    }

    private static AppConfig loadSingleFile(Path configPath) throws ConfigException {
        if (!Files.exists(configPath)) {
            throw new ConfigException("Config file not found: " + configPath);
        }
        String content;
        try {
            content = Files.readString(configPath);
        } catch (IOException e) {
            throw new ConfigException("Failed to read config " + configPath + ": " + e.getMessage());
        }
        var loaderOptions = new LoaderOptions();
        var constructor = new Constructor(AppConfig.class, loaderOptions);
        constructor.setPropertyUtils(new SnakeCasePropertyUtils());
        var yaml = new Yaml(constructor);
        AppConfig cfg;
        try {
            cfg = yaml.load(content);
        } catch (Exception e) {
            throw new ConfigException("Failed to parse config " + configPath + ": " + e.getMessage());
        }
        if (cfg == null) cfg = new AppConfig();
        return cfg;
    }

    private static void mergeConfig(AppConfig base, AppConfig override) {
        if (override.getProviders() != null && !override.getProviders().isEmpty()) {
            base.setProviders(override.getProviders());
        }
        if (override.getPermissionMode() != null && !override.getPermissionMode().isBlank()) {
            base.setPermissionMode(override.getPermissionMode());
        }
        if (override.getMcpServers() != null && !override.getMcpServers().isEmpty()) {
            var servers = base.getMcpServers() != null
                    ? new ArrayList<>(base.getMcpServers()) : new ArrayList<McpServerConfig>();
            var byName = new java.util.LinkedHashMap<String, Integer>();
            for (int i = 0; i < servers.size(); i++) {
                byName.put(servers.get(i).getName(), i);
            }
            for (var s : override.getMcpServers()) {
                var idx = byName.get(s.getName());
                if (idx != null) {
                    servers.set(idx, s);
                } else {
                    servers.add(s);
                    byName.put(s.getName(), servers.size() - 1);
                }
            }
            base.setMcpServers(servers);
        }
        if (override.getHooks() != null) {
            var hooks = base.getHooks() != null
                    ? new ArrayList<>(base.getHooks()) : new ArrayList<HookConfig>();
            hooks.addAll(override.getHooks());
            base.setHooks(hooks);
        }
        // 沙箱配置：override 层级可以覆盖
        if (override.getSandbox() != null) {
            if (base.getSandbox() == null) {
                base.setSandbox(override.getSandbox());
            } else {
                if (override.getSandbox().isEnabled()) base.getSandbox().setEnabled(true);
                if (override.getSandbox().isNetworkEnabled()) base.getSandbox().setNetworkEnabled(true);
            }
        }
        if (override.isEnableCoordinatorMode()) {
            base.setEnableCoordinatorMode(true);
        }
    }

    private static void validate(AppConfig cfg) throws ConfigException {
        for (int i = 0; i < cfg.getProviders().size(); i++) {
            var p = cfg.getProviders().get(i);
            var missing = new ArrayList<String>();

            if (isBlank(p.getName())) missing.add("name");
            if (isBlank(p.getProtocol())) missing.add("protocol");
            if (isBlank(p.getBaseUrl())) missing.add("base_url");
            if (isBlank(p.getModel())) missing.add("model");

            if (!missing.isEmpty()) {
                throw new ConfigException(
                        "Provider #%d: missing fields: %s".formatted(i + 1, String.join(", ", missing))
                );
            }

            if (!VALID_PROTOCOLS.contains(p.getProtocol())) {
                throw new ConfigException(
                        "Provider #%d: invalid protocol '%s', must be one of: anthropic, openai, openai-compat"
                                .formatted(i + 1, p.getProtocol())
                );
            }
        }
    }

    private static boolean isBlank(String s) {
        return s == null || s.isBlank();
    }

    private static class SnakeCasePropertyUtils extends PropertyUtils {

        @Override
        public Property getProperty(Class<?> type, String name) {
            String camel = snakeToCamel(name);
            return super.getProperty(type, camel);
        }

        private static String snakeToCamel(String snake) {
            if (!snake.contains("_")) return snake;
            var sb = new StringBuilder();
            boolean upper = false;
            for (char c : snake.toCharArray()) {
                if (c == '_') {
                    upper = true;
                } else {
                    sb.append(upper ? Character.toUpperCase(c) : c);
                    upper = false;
                }
            }
            return sb.toString();
        }
    }

    public static class ConfigException extends Exception {
        public ConfigException(String message) {
            super(message);
        }
    }
}
