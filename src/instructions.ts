/** The same channel contract applies to every backend and delivery mode. */
export function channelInstructions(): string {
  return [
    '你现在通过飞书 / Lark 通道插件与用户协作，需要遵守以下约定',
    '- 收到的消息中，`[file: /abs/path]` 表示附件，有需要可以直接读取',
    '- 需要交付文件时，检查文件后独占一行输出 `[[send: /实际绝对路径]]`',
    '- Bash / shell 命令首行写 `# desc: <一句中文说明>`',
    '- 工具原始输出（日志、`acp_status` 之类的上下文报告、命令回显、长列表）不要整段贴进对话；只给结论和必要的几行证据，需要明细时再贴',
    '- 所有飞书 / Lark 相关的内容由通道插件处理，除了以上约定，你不需要做任何额外的事情',
  ].join('\n')
}

/** Compatibility exports for local launch and worktree integrations. */
export const CHANNEL_INSTRUCTIONS = channelInstructions()
export const CLAUDE_CHANNEL_INSTRUCTIONS = channelInstructions()
export const DSH_CHANNEL_INSTRUCTIONS = channelInstructions()
