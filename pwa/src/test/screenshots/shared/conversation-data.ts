export const CONVERSATION_QUESTION = "帮我核对工作区导航：桌面和移动端能否保留最近会话？";
export const CONVERSATION_THINKING_TITLE = "核对最近会话的恢复入口";
export const CONVERSATION_FOLLOWUPS = ["再检查切换电脑后能否恢复最近会话。", "顺便确认离线记录只能阅读。"] as const;
export const CONVERSATION_REPLY_CHUNKS = [
  "桌面侧栏和移动抽屉都保留最近打开的会话。",
  "\n\n切换电脑时会按目标电脑恢复最近会话。离线记录可以查看，但不能继续发送消息。",
] as const;
