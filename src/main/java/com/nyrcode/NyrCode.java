package com.nyrcode;

import com.nyrcode.config.AppConfig;
import com.nyrcode.config.ConfigLoader;
import com.nyrcode.desktop.DesktopServer;
import com.nyrcode.print.PrintMode;
import com.nyrcode.remote.RemoteServer;
import com.nyrcode.tui.NyrCodeModel;

import com.nyrcode.tui.tea.Program;

import java.util.List;
import sun.misc.Signal;

public class NyrCode {

    // 默认 Remote 模式监听端口
    private static final String DEFAULT_REMOTE_ADDR = ":18888";

    // 默认 Desktop 模式监听端口
    private static final String DEFAULT_DESKTOP_ADDR = ":18890";

    public static void main(String[] args) {
        // 解析 CLI 参数：-p "prompt"、--output-format、--remote[=addr]、--desktop[=addr] 和配置文件路径
        String configPath = null;
        boolean remoteMode = false;
        String remoteAddr = DEFAULT_REMOTE_ADDR;
        boolean desktopMode = false;
        String desktopAddr = DEFAULT_DESKTOP_ADDR;
        String printPrompt = null;
        String outputFormat = "text";

        for (int i = 0; i < args.length; i++) {
            String arg = args[i];
            if (arg.equals("-p") && i + 1 < args.length) {
                printPrompt = args[++i];
            } else if (arg.startsWith("-p=")) {
                printPrompt = arg.substring("-p=".length());
            } else if (arg.equals("--output-format") && i + 1 < args.length) {
                outputFormat = args[++i];
            } else if (arg.startsWith("--output-format=")) {
                outputFormat = arg.substring("--output-format=".length());
            } else if (arg.equals("--remote")) {
                remoteMode = true;
            } else if (arg.startsWith("--remote=")) {
                remoteMode = true;
                remoteAddr = arg.substring("--remote=".length());
            } else if (arg.equals("--desktop")) {
                desktopMode = true;
            } else if (arg.startsWith("--desktop=")) {
                desktopMode = true;
                desktopAddr = arg.substring("--desktop=".length());
            } else if (configPath == null) {
                configPath = arg;
            }
        }

        // 环境变量回退
        if (configPath == null) {
            String envPath = System.getenv("NYRCODE_CONFIG");
            if (envPath != null && !envPath.isBlank()) {
                configPath = envPath;
            }
        }

        // --desktop 模式：为桌面客户端（Electron）提供 HTTP + WebSocket 后端
        //
        // 注意：桌面模式下 **不** 在这里强制加载配置。
        // 桌面客户端可以同时打开多个项目，每个项目目录可能有独立的
        // .nyrcode/config.yaml（不同模型、不同 MCP、不同权限模式），
        // 因此配置由 DesktopServer 按工作区根目录延迟解析。
        if (desktopMode) {
            var server = new DesktopServer(configPath, desktopAddr);
            try {
                server.run();
            } catch (Exception e) {
                System.err.println("Desktop server error: " + e.getMessage());
                System.exit(1);
            }
            return;
        }

        AppConfig config;
        try {
            config = ConfigLoader.load(configPath);
        } catch (ConfigLoader.ConfigException e) {
            System.err.println("Configuration error: " + e.getMessage());
            System.exit(1);
            return;
        }

        // -p 模式：非交互式运行，输出结果到 stdout
        if (printPrompt != null) {
            PrintMode.OutputFormat fmt = "stream-json".equals(outputFormat)
                    ? PrintMode.OutputFormat.STREAM_JSON
                    : PrintMode.OutputFormat.TEXT;
            PrintMode.run(config, printPrompt, fmt);
            return;
        }

        // --remote 模式：启动 HTTP + WebSocket 服务器，不进入 TUI
        if (remoteMode) {
            var server = new RemoteServer(
                    config.getProviders(),
                    config.getMcpServers() != null ? config.getMcpServers() : List.of(),
                    config.getHooks() != null ? config.getHooks() : List.of(),
                    remoteAddr,
                    config.isEnableCoordinatorMode()
            );
            try {
                server.run();
            } catch (Exception e) {
                System.err.println("Remote server error: " + e.getMessage());
                System.exit(1);
            }
            return;
        }

        // TUI 模式（默认）
        var model = new NyrCodeModel(
                config.getProviders(),
                config.getMcpServers() != null ? config.getMcpServers() : List.of(),
                config.getHooks() != null ? config.getHooks() : List.of(),
                config.isEnableCoordinatorMode()
        );

        var program = new Program(model);

        model.setProgram(program);

        System.out.print("\033[?25l");

        // Re-register SIGINT handler after TUI4J's program.run() starts,
        // overriding the framework's default quit-on-SIGINT behavior.
        Thread.ofVirtual().start(() -> {
            try { Thread.sleep(500); } catch (InterruptedException ignored) {}
            try {
                Signal.handle(new Signal("INT"), sig -> model.handleSigint());
            } catch (IllegalArgumentException ignored) {}
        });

        try {
            program.run();
        } finally {
            System.out.print("\033[?25h");
            System.out.flush();
        }
    }
}

