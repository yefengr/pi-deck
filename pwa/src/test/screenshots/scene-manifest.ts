export type SceneLayout = "desktop" | "mobile";
export const SCENE_DEVICE_SCALE = 2;
export const SCENE_VIEWPORTS = {
  desktop: { viewport: { width: 1440, height: 900 }, outerViewport: { width: 1600, height: 1000 } },
  mobile: { viewport: { width: 390, height: 844 }, outerViewport: { width: 500, height: 920 } },
} as const;

export function scenePixelSize(layout: SceneLayout): [width: number, height: number] {
  const { width, height } = SCENE_VIEWPORTS[layout].viewport;
  return [width * SCENE_DEVICE_SCALE, height * SCENE_DEVICE_SCALE];
}

type SceneName = `${SceneLayout}-${string}`;
const scene = <const Id extends SceneName>(id: Id, label: string) => ({
  id, label, layout: (id.startsWith("desktop-") ? "desktop" : "mobile") as SceneLayout,
});
const row = <const Entries extends readonly ReturnType<typeof scene>[]>(label: string, ...scenes: Entries) => ({ label, scenes });
const group = <const Id extends string, const Rows extends readonly ReturnType<typeof row>[]>(id: Id, label: string, ...rows: Rows) => ({ id, label, rows });

/** 分组、行和列的先后顺序即索引顺序；同一场景只在这里登记一次。 */
export const PWA_SCENE_GROUPS = [
  group("onboarding", "启动、安装与配对",
    row("启动加载", scene("desktop-startup-loading", "单色标识（深色）"), scene("mobile-startup-loading", "单色标识")),
    row("安装引导", scene("desktop-install-chromium", "Chromium 安装"), scene("desktop-install-safari-dock", "Safari 添加到程序坞"), scene("mobile-install-ios-home-screen", "iOS 添加到主屏幕")),
    row("开始配对", scene("desktop-unpaired", "未配对工作区"), scene("mobile-pairing-step", "跳过安装后的配对步骤")),
    row("配对对话框", scene("desktop-pairing-code", "输入配对码"), scene("desktop-pairing-connecting", "连接中"), scene("desktop-pairing-expired", "配对码过期"), scene("mobile-pairing-scan", "扫码取景"), scene("mobile-pairing-code", "切到输入配对码"), scene("mobile-pairing-camera-denied", "摄像头不可用")),
    row("配对成功", scene("desktop-pairing-success", "进入新会话（尚未启动 Worker）")),
    row("启动失败", scene("desktop-startup-secure-context", "需要安全连接"), scene("desktop-startup-workspace-busy", "工作区被占用"), scene("mobile-startup-storage", "本地存储不可用"), scene("mobile-startup-timeout", "打开工作区超时")),
    row("PWA 浏览器提示", scene("desktop-offline-mode-unavailable", "不支持离线应用模式"), scene("mobile-update-ready", "发现可更新版本（深色）")),
  ),
  group("devices", "跨电脑工作区与电脑管理",
    row("新会话", scene("desktop-new-session", "准备发送首条消息"), scene("mobile-new-session", "准备发送首条消息（深色）")),
    row("没有在线电脑", scene("desktop-no-online-computers", "管理已配对电脑"), scene("mobile-no-online-computers", "管理已配对电脑（深色）")),
    row("新会话目标", scene("desktop-new-session-target", "电脑菜单与项目默认模型"), scene("mobile-new-session-target", "手机项目菜单与默认模型")),
    row("新会话工作区", scene("desktop-worktree-picker", "主工作区与已有工作树"), scene("mobile-worktree-picker", "使用中的工作树可选（深色）")),
    row("新建工作树", scene("desktop-worktree-create", "高级选项与自定义分支"), scene("mobile-worktree-create", "指定提交与初始化确认（深色）")),
    row("工作树选择器读取失败", scene("desktop-worktree-picker-unavailable", "检查 Git 仓库与工作树路径"), scene("mobile-worktree-picker-unavailable", "仍可选择主工作区（深色）")),
    row("新建工作树失败", scene("desktop-worktree-create-unavailable", "原表单内提示核对状态与 Git"), scene("mobile-worktree-create-unavailable", "冻结表单以免重复创建（深色）")),
    row("管理页项目工作树读取失败", scene("desktop-worktree-management-unavailable", "仅受影响项目显示 Git 排查提示"), scene("mobile-worktree-management-unavailable", "其他项目仍可查看（深色）")),
    row("删除工作树失败", scene("desktop-worktree-remove-unavailable", "管理页提示核对状态与 Git"), scene("mobile-worktree-remove-unavailable", "刷新后保留工作树（深色）")),
    row("新会话项目目录", scene("desktop-new-session-models", "项目模型选择列表"), scene("mobile-new-session-commands", "项目静态命令")),
    row("项目默认不可用", scene("desktop-project-default-unavailable", "禁发并暂时隐藏草稿"), scene("mobile-project-default-unavailable", "保留草稿与切换入口（深色、特大字号）")),
    row("项目默认保存", scene("desktop-project-default-saved", "切换模型后用单星保存"), scene("mobile-project-default-saved", "星标确认与恢复的草稿（深色、特大字号）")),
    row("新会话草稿与边界", scene("desktop-new-session-no-projects", "已选电脑没有项目"), scene("mobile-new-session-attachments", "首条消息的本地附件草稿")),
    row("首发附件", scene("desktop-first-message-attachments", "启动中可逐件移除附件"), scene("mobile-first-message-attachments", "窄屏首发附件")),
    row("首发状态预览", scene("desktop-launch-status", "模型、额度与工作区分支"), scene("mobile-launch-status", "发送前的配置与额度"), scene("desktop-launch-full-name", "查看被截断的模型名"), scene("mobile-launch-full-name", "点按查看完整模型名"), scene("desktop-launch-sending", "发送时保留状态卡"), scene("mobile-launch-sending", "首发中重新打开抽屉")),
    row("首条消息", scene("desktop-first-message-launching", "首条气泡与临时在线行"), scene("mobile-first-message-failed", "明确失败，原地重试"), scene("mobile-first-message-unconfirmed", "启动结果未知，仅核对")),
    row("首发环境失败", scene("desktop-first-message-shell-failed", "初始化失败，保留附件可重试"), scene("mobile-first-message-shell-timeout", "窄屏初始化超时，保留附件可重试"), scene("desktop-first-message-slot-unknown", "槽位未知，提示电脑端核对"), scene("mobile-first-message-slot-unknown", "窄屏槽位未知，禁重试")),
    row("跨电脑会话导航", scene("desktop-sidebar-collapsed", "侧栏收起"), scene("desktop-session-actions-menu", "会话菜单重命名与置顶"), scene("mobile-cross-device-navigation", "统一会话列表")),
    row("会话置顶", scene("desktop-pinned-sessions", "跨电脑置顶与普通会话"), scene("mobile-pinned-sessions", "取消置顶菜单")),
    row("会话续页加载", scene("desktop-session-page-loading", "侧栏保留已读列表"), scene("mobile-session-page-loading", "抽屉保留已读列表")),
    row("会话续页失败", scene("desktop-session-page-failed", "侧栏统一重试"), scene("mobile-session-page-failed", "抽屉统一重试")),
    row("置顶请求在途", scene("desktop-session-pin-pending", "先换位、保留重命名入口"), scene("mobile-session-pin-pending", "窄屏同条置顶防重复")),
    row("会话命名", scene("desktop-rename-session", "重命名在线会话"), scene("mobile-rename-session", "重命名在线会话")),
    row("按电脑筛选", scene("desktop-computer-management", "全部电脑面板"), scene("desktop-computer-selected", "单选与取消筛选"), scene("desktop-computer-filter", "只列出一台电脑的会话"), scene("mobile-computer-management", "筛选与管理抽屉"), scene("mobile-computer-filter", "筛选后保留导航")),
    row("筛选离线电脑后新建", scene("desktop-filter-offline-new", "提示另选在线电脑"), scene("mobile-filter-offline-new", "另选在线电脑前禁发")),
    row("电脑管理", scene("desktop-rename-computer", "重命名电脑"), scene("mobile-computer-actions-menu", "电脑操作菜单与外焦点框"), scene("mobile-remove-pairing-confirm", "删除配对确认")),
  ),
  group("session", "会话交互、命令与历史",
    row("会话终态", scene("desktop-completion-fault", "无缓存的阻断提示"), scene("mobile-completion-fault", "执行中断"), scene("desktop-completion-empty", "已完成但无输出"), scene("mobile-completion-empty", "无输出完成标记")),
    row("进入会话", scene("desktop-session-loading", "加载骨架"), scene("desktop-empty-session", "空热会话复用新会话空态"), scene("desktop-conversation", "完整对话与右侧状态卡"), scene("desktop-conversation-dark", "桌面深色对话"), scene("mobile-empty-session", "空热会话复用新会话空态"), scene("mobile-conversation-dark", "实时会话（深色）"), scene("mobile-session-status", "会话状态抽屉")),
    row("未命名会话", scene("desktop-unnamed-session", "项目顶栏与首条消息侧栏预览"), scene("mobile-unnamed-session-navigation", "窄屏导航中的首条消息预览")),
    row("导航焦点", scene("desktop-session-navigation-focus", "桌面会话行间距、去重与外焦点框"), scene("mobile-session-navigation-focus", "窄屏抽屉保留完整外框")),
    row("侧栏状态圆点", scene("desktop-session-status-dots", "运行中与有新回复，同列对齐"), scene("mobile-session-status-dots", "导航抽屉中的状态混排")),
    row("多轮对话", scene("desktop-multi-turn-spacing", "三轮对话与展开的工具组（大字号）"), scene("mobile-multi-turn-spacing", "窄屏三轮对话（深色）")),
    row("同轮工具组与正文", scene("desktop-collapsed-process-spacing", "正文与上下折叠工具组"), scene("mobile-collapsed-process-spacing", "窄屏正文与上下折叠工具组（深色）")),
    row("组头前景按压", scene("desktop-process-head-pressed", "按下无底色，行内圆形复制"), scene("mobile-process-head-pressed", "窄屏深色按下与行内圆形复制")),
    row("明细前景按压", scene("desktop-process-detail-pressed", "紧凑工具行按下无底色"), scene("mobile-process-detail-pressed", "窄屏深色工具行按下无底色")),
    row("回复复制按压", scene("desktop-turn-copy-pressed", "时间旁的圆形反馈"), scene("mobile-turn-copy-pressed", "窄屏深色复制按钮按住状态")),
    row("会话换代", scene("desktop-remote-empty-session", "Pi 端切换到空会话"), scene("mobile-remote-empty-session", "切换提示不撑开空态")),
    row("工作区切换", scene("desktop-workspace-switch", "切换中暂禁发送"), scene("desktop-workspace-draft", "切换成功并保留输入"), scene("mobile-workspace-switch", "切换中暂禁发送"), scene("mobile-workspace-draft", "切换成功并保留输入")),
    row("工作树标识", scene("desktop-worktree-label", "最窄侧栏与顶栏"), scene("mobile-worktree-label", "顶栏保留名称首尾"), scene("mobile-worktree-navigation", "导航中的工作树"), scene("mobile-worktree-details", "完整工作树名与 Git 分支")),
    row("独立会话链接", scene("desktop-worktree-links", "回复下方的工作树会话名"), scene("mobile-worktree-links", "回复下方的工作树会话名（深色）")),
    row("工作树会话开头", scene("desktop-worktree-source", "随消息滚动的来源会话名"), scene("mobile-worktree-source", "首条消息前的来源会话名（深色）")),
    row("工作树已移除", scene("desktop-worktree-removed", "来源会话名与只读历史"), scene("mobile-worktree-removed", "未命名时显示「主会话」与只读历史（深色）")),
    row("工作区异常", scene("desktop-workspace-failed", "已创建但未切换"), scene("desktop-workspace-unavailable", "工作区不可用"), scene("mobile-workspace-failed", "已创建但未切换"), scene("mobile-workspace-unavailable", "工作区不可用")),
    row("会话状态与反馈", scene("desktop-context-warning", "上下文占用告警"), scene("desktop-local-status-error", "会话内局部错误"), scene("mobile-agent-auto-retry", "自动重试倒计时")),
    row("重新进入阅读", scene("desktop-reading-window", "较远回看重开后直达最新"), scene("mobile-reading-window", "较远回看重开后直达最新")),
    row("历史加载中", scene("desktop-earlier-loading", "顶部留白内的加载图标"), scene("mobile-earlier-loading", "顶部加载不遮首行（深色）")),
    row("历史补页失败", scene("desktop-earlier-failed", "首次及三次重试失败后的纯文字提示"), scene("mobile-earlier-failed", "再次上翻重试的文字提示（深色）")),
    row("运行与投递", scene("desktop-switch-to-running-pi", "切入正在运行的 Pi"), scene("desktop-streaming-reply", "流式回复"), scene("desktop-message-delivery-status", "投递未确认与发送失败"), scene("desktop-stopping-task", "停止中，方块按钮禁用"), scene("desktop-floating-latest", "回看时出现最新输出入口")),
    row("撤回时已输入新草稿", scene("desktop-queue-restore", "保留新草稿，手动恢复或放弃"), scene("mobile-queue-restore", "窄屏撤回暂存")),
    row("排队时模型自动重试", scene("desktop-queue-retry", "倒计时与取消操作位于抽屉上方"), scene("mobile-queue-retry", "窄屏重试与排队抽屉（深色）")),
    row("共享排队抽屉", scene("desktop-queued-messages", "入队时默认展开"), scene("desktop-queued-messages-collapsed", "键盘收起，数字入口保留焦点"), scene("mobile-queued-messages", "窄屏默认展开，多条消息与操作（深色）"), scene("mobile-queued-messages-collapsed", "手动收起，工具栏只显示数字（深色）")),
    row("过程组焦点", scene("desktop-process-detail-focus", "工具明细的完整外焦点框"), scene("mobile-process-detail-focus", "窄屏工具明细的完整外焦点框")),
    row("仅后台执行", scene("desktop-background-stop", "停止已受理，后台退出前仍可停止"), scene("mobile-background-stop", "停止已受理，后台退出前仍可停止")),
    row("运行中的过程组", scene("desktop-running-process-collapsed", "默认折叠与并行工具"), scene("desktop-running-thinking-expanded", "手动展开思考预览"), scene("mobile-running-process-collapsed", "默认折叠与并行工具"), scene("mobile-running-thinking-expanded", "手动展开与左缘渐隐")),
    row("断线与离线历史", scene("desktop-relay-reconnecting", "Relay 重连与草稿保留"), scene("desktop-computer-disconnected", "当前电脑断线，保留最近确认状态与卡片高度"), scene("mobile-computer-disconnected-status", "电脑断线后的最近确认状态"), scene("desktop-offline-session-reading", "电脑离线时阅读本地记录"), scene("desktop-offline-no-cache", "本地暂无历史缓存"), scene("mobile-network-offline", "网络不可用与草稿保留")),
    row("正文缓存已回收", scene("desktop-evicted-offline", "电脑离线时保留入口与回读提示"), scene("mobile-evicted-offline", "离线时不可恢复（深色）")),
    row("已停止的受管会话", scene("desktop-stopped-resumable", "阅读本地历史并可直接输入"), scene("mobile-stopped-resumable", "回读电脑历史并可直接输入（深色）"), scene("desktop-history-retry", "读取失败时可重试"), scene("mobile-history-retry", "读取失败时可重试（深色）")),
    row("已停止会话的待发附件", scene("desktop-stopped-session-attachments", "选本地附件与编辑草稿，不唤醒实例"), scene("mobile-stopped-session-attachments", "窄屏预览待发附件，不上传（深色）")),
    row("发送时按需恢复", scene("desktop-resuming-session", "历史、待发消息与下一条草稿"), scene("mobile-resuming-session", "窄屏等待发送（深色）"), scene("desktop-resume-rejected", "恢复失败，重试或恢复编辑"), scene("mobile-resume-rejected", "窄屏恢复失败"), scene("desktop-resume-unconfirmed", "恢复结果未知，核对状态"), scene("mobile-resume-unconfirmed", "窄屏核对恢复结果")),
    row("恢复环境失败", scene("desktop-resume-shell-timeout", "初始化超时，重试或恢复编辑"), scene("mobile-resume-shell-failed", "窄屏初始化失败（深色）"), scene("desktop-resume-slot-unknown", "槽位未知，原气泡禁重试"), scene("mobile-resume-slot-unknown", "窄屏槽位未知（深色）")),
    row("运行实例换代", scene("desktop-runtime-replaced-draft", "同一会话保留正文和未发草稿"), scene("mobile-runtime-replaced-draft", "窄屏保留未发草稿及本地附件（深色）")),
    row("预计排队的附件", scene("desktop-queue-upload", "本窗口上传与下一条草稿"), scene("mobile-queue-upload", "窄屏排队区上传")),
    row("图片上传", scene("desktop-image-upload", "图片缩略图与上传进度（深色、大字号）"), scene("mobile-image-upload", "窄屏图片上传进度")),
    row("命令与附件", scene("desktop-slash-commands", "六类命令图标与技能聚焦"), scene("mobile-slash-commands", "窄屏斜杠命令"), scene("desktop-compact-in-progress", "正在压缩上下文"), scene("desktop-attachment-preview", "图片与文件草稿（深色、大字号）"), scene("mobile-attachment-preview", "发送前的附件预览"), scene("desktop-attachment-upload-in-progress", "普通文件上传中的名称、进度与大小"), scene("mobile-attachment-upload-in-progress", "窄屏普通文件上传中"), scene("mobile-attachment-upload-failed", "附件上传失败与重试")),
    row('命令名称', scene('desktop-command-labels', '待发模板与已选重命名命令'), scene('mobile-command-labels', '窄屏命令引用（深色）')),
    row('草稿行内引用', scene('desktop-draft-reference', '先写正文再选择技能'), scene('mobile-draft-reference', '技能引用与正文续排（深色）'), scene('desktop-draft-details', '草稿引用详情与更换、移除'), scene('mobile-draft-details', '窄屏草稿引用详情（深色）')),
    row('技能等待确认', scene('desktop-pending-skill', '发送后保留本次选择的技能'), scene('mobile-pending-skill', '窄屏等待确认的技能消息（深色）')),
    row("技能详情", scene("desktop-skill-description", "从命令面板查看技能原文"), scene("mobile-skill-description", "窄屏技能详情与填入入口")),
    row("正式技能消息", scene("desktop-skill-message", "已确认的技能引用"), scene("mobile-skill-message", "技能引用与正文换行（深色）"), scene("desktop-sent-skill-details", "只读详情与复制"), scene("mobile-sent-skill-details", "窄屏只读详情（深色）")),
    row("会话热重载", scene("desktop-session-reload-pending", "重载中保留草稿"), scene("mobile-session-reload-pending", "重载中保留草稿")),
    row("消息撤回编辑", scene("desktop-message-withdraw-action", "分支中间消息的撤回编辑入口"), scene("desktop-message-withdraw-confirm", "确认保留旧分支、不回滚文件"), scene("desktop-message-withdraw-pending", "撤回处理中，停止按钮禁用"), scene("mobile-message-withdraw-action", "窄屏消息操作入口"), scene("mobile-message-withdraw-confirm", "运行中确认先停止任务"), scene("mobile-message-withdraw-pending", "窄屏撤回处理中，停止按钮禁用")),
    row("撤回结果", scene("desktop-message-withdraw-preview", "撤回后回填原文和图片缩略图"), scene("desktop-message-withdraw-unconfirmed", "目标已变化，未发送撤回请求"), scene("mobile-message-withdraw-preview", "窄屏回填原文和图片缩略图"), scene("mobile-message-withdraw-unconfirmed", "窄屏未发送撤回请求提示")),
    row("模型与思考", scene("desktop-model-picker", "展开列表与外焦点框"), scene("desktop-thinking-levels", "键盘调整短滑杆"), scene("mobile-model-picker", "展开列表与外焦点框（深色、特大字号）"), scene("mobile-model-loading", "模型加载中"), scene("mobile-model-error", "模型加载失败"), scene("mobile-thinking-levels", "模型支持的思考档位（深色、特大字号）")),
    row("模型切换在途", scene("desktop-model-pending", "预览目标模型和档位，仅底部转圈"), scene("mobile-model-pending", "窄屏预览目标模型和档位（深色）")),
    row("模型切换失败", scene("desktop-model-fallback", "读回确认继续使用原模型"), scene("mobile-model-fallback", "读回确认继续使用原模型（深色）")),
    row("配置核实失败", scene("desktop-send-failed", "原气泡提示发送失败，保留下一条草稿"), scene("mobile-send-failed", "原气泡可重试，下一条草稿仍可编辑（深色）")),
    row("无正文的状态记录", scene("desktop-session-status-no-body", "离线恢复额度、渠道与扩展，无需正文"), scene("mobile-session-status-no-body", "抽屉只读展示最近确认值，不启动实例")),
    row("三组状态折叠", scene("desktop-status-expanded", "三组全开与模型账号额度"), scene("desktop-status-mixed", "仅收起用量，紧凑首行间距"), scene("desktop-status-collapsed", "全部收起后仍显示模型与低额度"), scene("desktop-status-expired", "收起模型后保留失效提示（深色）"), scene("mobile-status-expanded", "抽屉内三组全开（深色）"), scene("mobile-status-mixed", "两端同结构，仅收起用量（深色）"), scene("mobile-status-collapsed", "三组全收，Git 与时间独立（深色）")),
    row("供应商额度", scene("desktop-provider-quota", "会话状态卡显示账号和供应商额度"), scene("desktop-provider-quota-partial", "快项已到、慢项正在查询"), scene("desktop-provider-quota-failed", "同批刷新失败保留金额并标明超时"), scene("desktop-provider-quota-subscription-failed", "订阅失败后可在原卡片重试"), scene("mobile-provider-quota", "状态抽屉显示额度（深色）"), scene("mobile-provider-quota-partial", "快项已到、慢项正在查询（深色）"), scene("mobile-provider-quota-failed", "同批刷新失败保留金额和提示（深色）"), scene("mobile-provider-quota-subscription-failed", "订阅失败后可在原抽屉重试（深色）")),
  ),
  group("readers", "阅读器与文件",
    row("工具过程与详情", scene("desktop-tool-summary-expanded", "展开工具摘要"), scene("desktop-tool-demand-details", "按需获取详情"), scene("desktop-tool-command-and-output", "命令与输出"), scene("desktop-tool-diff-reader", "代码差异"), scene("mobile-tool-diff-reader", "窄屏代码差异"), scene("mobile-tool-details-loading", "详情加载中"), scene("mobile-tool-details-error", "获取详情失败"), scene("mobile-tool-details-live-preview", "运行中输出预览"), scene("mobile-tool-search-and-results", "搜索参数与结果")),
    row("压缩分隔线", scene("desktop-compaction-divider", "点击「上下文已压缩」阅读摘要"), scene("mobile-compaction-divider", "窄屏压缩记录与工具组")),
    row("模型服务错误", scene("desktop-model-error-reader", "错误描述与重试次数"), scene("mobile-model-error-reader", "窄屏错误详情")),
    row("思考与摘要", scene("desktop-compaction-summary", "上下文压缩摘要"), scene("mobile-thinking-reader", "思考正文"), scene("mobile-branch-summary", "分支摘要")),
    row("文档阅读", scene("desktop-document-markdown", "默认分屏阅读，目录收起"), scene("desktop-document-status", "阅读时查看会话状态")),
    row("文档目录", scene("desktop-document-contents", "从顶栏弹出目录"), scene("desktop-document-contents-side", "调宽分屏后的常驻目录"), scene("mobile-document-contents", "窄屏顶栏弹出目录")),
    row("视频封面", scene("desktop-video-cards", "用户附件与交付视频"), scene("mobile-video-cards", "窄屏静态封面与时长")),
    row("视频阅读器", scene("desktop-video-reader", "右侧分屏播放（完整缓存）"), scene("mobile-video-reader", "视频灯箱（完整缓存）")),
    row("视频加载", scene("desktop-video-loading", "准备播放时保留封面"), scene("mobile-video-loading", "窄屏准备播放与关闭入口")),
    row("交付音频", scene("desktop-published-audio-card", "长文件名与试听入口"), scene("desktop-published-audio-opening", "准备试听，可取消"), scene("desktop-published-audio-expanded", "原位展开，静音样本（完整缓存）"), scene("mobile-published-audio-card", "窄屏长文件名与试听入口"), scene("mobile-published-audio-opening", "窄屏准备试听，可取消"), scene("mobile-published-audio-expanded", "窄屏原位展开，静音样本（完整缓存）")),
    row("同轮文件交付", scene("desktop-delivery", "正文引用与交付物"), scene("mobile-delivery", "正文引用与交付物")),
    row("同一画面的单件交付", scene("desktop-media-single-image", "竖屏静帧"), scene("desktop-media-single-video", "同尺寸的视频封面"), scene("mobile-media-single-image", "竖屏静帧"), scene("mobile-media-single-video", "同尺寸的视频封面")),
    row("媒体组", scene("desktop-media-mixed", "三件图视频混排"), scene("desktop-media-folded", "12 件默认折叠"), scene("mobile-media-mixed", "三件图视频混排（深色）"), scene("mobile-media-folded", "12 件默认折叠（深色）")),
    row("媒体组文件清单", scene("desktop-media-list", "折叠时按序查找、下载单件"), scene("mobile-media-list", "包含折叠的成员（深色）")),
    row("组内阅读", scene("desktop-media-group-reader", "分屏翻到视频封面，未自动播放"), scene("mobile-media-group-reader", "灯箱翻到视频封面（深色）")),
    row("交付物下载", scene("desktop-delivery-downloads", "字节进度、取消、重试与大图"), scene("mobile-delivery-downloads", "字节进度、取消、重试与大图")),
    row("大文件下载", scene("desktop-file-transfer-reconnecting", "重连，可取消"), scene("desktop-file-transfer-verifying", "校验原件，尚不可保存"), scene("mobile-file-transfer-reconnecting", "窄屏重连，可取消"), scene("mobile-file-transfer-verifying", "窄屏校验原件，尚不可保存")),
    row("手机正文引用等待", scene("mobile-reference-wait", "等待文件类型"), scene("mobile-reference-image", "灯箱内等待图片")),
    row("会话文件链接", scene("desktop-file-links", "正文中的文件链接"), scene("mobile-file-links", "正文中的文件链接")),
    row("会话文件链接：加载中", scene("desktop-file-link-states", "阅读器内正在获取"), scene("mobile-file-link-states", "阅读器内正在获取")),
    row("会话文件链接：读取失败", scene("desktop-file-link-error", "文件不可用，可重试"), scene("mobile-file-link-error", "文件不可用，可重试")),
    row("会话文件链接：无预览", scene("desktop-file-link-download", "下载压缩包原件"), scene("mobile-file-link-download", "下载压缩包原件")),
    row("会话文件链接：下载完成", scene("desktop-file-link-save", "原件可保存"), scene("mobile-file-link-save", "原件可保存")),
    row("发布文件", scene("desktop-published-code", "发布的源码"), scene("desktop-image-lightbox", "在预览上方打开灯箱"), scene("desktop-published-error", "原件获取失败与重试"), scene("desktop-published-offline-original", "离线历史中的原件不可用"), scene("mobile-published-markdown", "Markdown"), scene("mobile-published-plain-text", "纯文本"), scene("mobile-published-image", "直接打开图片灯箱"), scene("mobile-published-fetch-states", "阅读器内获取进度")),
    row("已发送附件", scene("desktop-sent-image-original", "分屏预览图片原件"), scene("mobile-sent-attachment-cards", "图片与文档附件卡")),
  ),
  group("settings", "设置与帮助",
    row("系统通知", scene("desktop-notification-settings", "多台电脑的通知状态"), scene("mobile-notification-settings", "继续启用与隐私提示")),
    row("设置首屏", scene("desktop-appearance-and-workspace", "外观选项焦点、字号与工作区"), scene("mobile-appearance-dark", "深色外观选项焦点与字号"), scene("mobile-text-size-large", "大字号排版"), scene("mobile-install-guide", "设置中的安装引导")),
    row("首次配置",scene("desktop-provider-empty","尚未配置"),scene("mobile-provider-empty","尚未配置（深色）")),
    row("管理错误",scene("desktop-provider-error","连接中断"),scene("mobile-provider-error","重新加载（深色）")),
    row("供应商管理", scene("desktop-provider-manager", "分组和默认选择"), scene("mobile-provider-manager", "分组和默认选择（深色）")),
    row("模型与思考", scene("desktop-provider-panel", "当前分组、模型与思考档位"), scene("mobile-provider-panel", "紧凑面板（深色、大字号）")),
    row("分组详情", scene("desktop-provider-detail", "多账号、API 线路与独立生图"), scene("mobile-provider-detail", "多账号与独立生图（深色）")),
    row("供应商与账号", scene("desktop-provider-accounts", "凭据和引用"), scene("mobile-provider-accounts", "凭据和引用（深色）")),
    row("Codex 授权", scene("desktop-provider-auth", "登录并授权 Codex"), scene("mobile-provider-auth", "等待授权（深色）")),
    row("添加来源", scene("desktop-provider-source", "先选供应商或订阅账号"), scene("mobile-provider-source", "区分 API、已授权与未授权账号（深色）")),
    row("模型搜索与多选", scene("desktop-provider-search", "在所选来源内批量勾选模型"), scene("mobile-provider-search", "多选与重复项禁选（深色）")),
    row("选择线路", scene("desktop-provider-route", "已有模型单独更换线路"), scene("mobile-provider-route", "切换现有线路（深色）")),
    row("只读关联分组", scene("desktop-provider-linked", "账号同时关联聊天与生图"), scene("mobile-provider-linked", "账号详情不提供关联跳转（深色）")),
    row("切换分组", scene("desktop-provider-switch", "同一模型的不同渠道"), scene("mobile-provider-switch", "立即切换（深色）")),
    row("工作树管理", scene("desktop-worktree-management", "按项目查看工作树与关联会话"), scene("mobile-worktree-management", "使用状态与操作（深色）")),
    row("删除工作树", scene("desktop-worktree-remove", "默认保留本地分支"), scene("mobile-worktree-remove", "删除确认（深色）")),
    row("语言、键盘与连接", scene("desktop-language-keyboard-and-connection", "语言、键盘与 Relay"), scene("desktop-language-english", "切换到英文"), scene("desktop-relay-saved", "Relay 设置已保存"), scene("mobile-workspace-language-and-keyboard", "工作区、语言与键盘"), scene("mobile-relay-and-browser-data", "Relay 与浏览器数据")),
    row("版本与下载", scene("desktop-channel-release", "渠道切换与 Mac 安装包直链"), scene("mobile-channel-release", "当前版本与安装包文件名折行")),
    row("其他版本", scene("desktop-other-releases", "回退与下载直链"), scene("mobile-other-releases", "展开其他版本")),
    row("旧站迁移", scene("desktop-legacy-selector", "迁移前下载 Mac 安装包"), scene("mobile-legacy-selector", "迁移选择与安装提醒")),
    row("浏览器数据、诊断与版本", scene("desktop-data-diagnostics-and-about", "浏览器数据、滚动诊断与关于"), scene("desktop-reset-defaults-confirm", "恢复默认设置确认"), scene("mobile-diagnostics-and-about", "滚动诊断与关于"), scene("mobile-clear-browser-data-confirm", "清除本地数据确认")),
    row("键盘快捷键", scene("desktop-keyboard-shortcuts", "桌面帮助弹窗"), scene("mobile-keyboard-shortcuts", "窄屏帮助弹窗")),
  ),
] as const;

export type SceneGroup = (typeof PWA_SCENE_GROUPS)[number]["id"];
export type SceneId = (typeof PWA_SCENE_GROUPS)[number]["rows"][number]["scenes"][number]["id"];
type Scene = { id: SceneId; label: string; layout: SceneLayout; group: SceneGroup; row: string; path: string };

export const PWA_SCENES: readonly Scene[] = (() => {
  const scenes: Scene[] = [];
  for (const group of PWA_SCENE_GROUPS) {
    for (const row of group.rows) {
      for (const scene of row.scenes) {
        scenes.push({ ...scene, group: group.id, row: row.label, path: `${group.id}/${scene.id}.png` });
      }
    }
  }
  return scenes;
})();

export function sceneById(id: SceneId): Scene {
  const scene = PWA_SCENES.find((entry) => entry.id === id);
  if (!scene) throw new Error(`未登记截图场景：${id}`);
  return scene;
}
