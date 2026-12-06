package com.nyrcode.tui.tea;

/**
 * 周期性心跳消息：用于在没有用户输入时也触发重绘。
 *
 * 后台任务（如 MCP 连接）完成时只修改了模型状态，若主循环不重绘，
 * 界面就会一直停留在旧状态（例如状态栏永远显示 "MCP connecting…"）。
 */
public record TickMessage() implements Message {}
