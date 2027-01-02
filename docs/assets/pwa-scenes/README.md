# Pi Air PWA 界面截图

<!-- 由 pwa/scripts/sync-pwa-scenes.mjs 根据 scene-manifest.ts 生成，请勿手工编辑。 -->

涵盖工作区、设置、弹层、阅读器和异常状态，共 **380 张**。桌面视口 **1440 × 900**（PNG 2880 × 1800），手机触屏视口 **390 × 844**（PNG 780 × 1688）。点击链接查看原图。

本地 Chromium 运行实际 PWA 组件及合成数据，不连接真实设备、Relay 或模型，不读取个人配置。iOS 与 macOS 的安装图是应用内引导，不含原生弹窗；配对扫码不访问真实摄像头。手机触屏仿真不代替真机验收。

## 1. 启动、安装与配对

| 场景 | 桌面 | 手机触屏 |
| --- | --- | --- |
| 启动加载 | [单色标识（深色）](onboarding/desktop-startup-loading.png) | [单色标识](onboarding/mobile-startup-loading.png) |
| 安装引导 | [Chromium 安装](onboarding/desktop-install-chromium.png) · [Safari 添加到程序坞](onboarding/desktop-install-safari-dock.png) | [iOS 添加到主屏幕](onboarding/mobile-install-ios-home-screen.png) |
| 开始配对 | [未配对工作区](onboarding/desktop-unpaired.png) | [跳过安装后的配对步骤](onboarding/mobile-pairing-step.png) |
| 配对对话框 | [输入配对码](onboarding/desktop-pairing-code.png) · [连接中](onboarding/desktop-pairing-connecting.png) · [配对码过期](onboarding/desktop-pairing-expired.png) | [扫码取景](onboarding/mobile-pairing-scan.png) · [切到输入配对码](onboarding/mobile-pairing-code.png) · [摄像头不可用](onboarding/mobile-pairing-camera-denied.png) |
| 配对成功 | [进入新会话（尚未启动 Worker）](onboarding/desktop-pairing-success.png) | — |
| 启动失败 | [需要安全连接](onboarding/desktop-startup-secure-context.png) · [工作区被占用](onboarding/desktop-startup-workspace-busy.png) | [本地存储不可用](onboarding/mobile-startup-storage.png) · [打开工作区超时](onboarding/mobile-startup-timeout.png) |
| PWA 浏览器提示 | [不支持离线应用模式](onboarding/desktop-offline-mode-unavailable.png) | [发现可更新版本（深色）](onboarding/mobile-update-ready.png) |

## 2. 跨电脑工作区与电脑管理

| 场景 | 桌面 | 手机触屏 |
| --- | --- | --- |
| 新会话 | [准备发送首条消息](devices/desktop-new-session.png) | [准备发送首条消息（深色）](devices/mobile-new-session.png) |
| 没有在线电脑 | [管理已配对电脑](devices/desktop-no-online-computers.png) | [管理已配对电脑（深色）](devices/mobile-no-online-computers.png) |
| 新会话目标 | [电脑菜单与项目默认模型](devices/desktop-new-session-target.png) | [手机项目菜单与默认模型](devices/mobile-new-session-target.png) |
| 新会话工作区 | [主工作区与已有工作树](devices/desktop-worktree-picker.png) | [使用中的工作树可选（深色）](devices/mobile-worktree-picker.png) |
| 新建工作树 | [高级选项与自定义分支](devices/desktop-worktree-create.png) | [指定提交与初始化确认（深色）](devices/mobile-worktree-create.png) |
| 工作树选择器读取失败 | [检查 Git 仓库与工作树路径](devices/desktop-worktree-picker-unavailable.png) | [仍可选择主工作区（深色）](devices/mobile-worktree-picker-unavailable.png) |
| 新建工作树失败 | [原表单内提示核对状态与 Git](devices/desktop-worktree-create-unavailable.png) | [冻结表单以免重复创建（深色）](devices/mobile-worktree-create-unavailable.png) |
| 管理页项目工作树读取失败 | [仅受影响项目显示 Git 排查提示](devices/desktop-worktree-management-unavailable.png) | [其他项目仍可查看（深色）](devices/mobile-worktree-management-unavailable.png) |
| 删除工作树失败 | [管理页提示核对状态与 Git](devices/desktop-worktree-remove-unavailable.png) | [刷新后保留工作树（深色）](devices/mobile-worktree-remove-unavailable.png) |
| 新会话项目目录 | [项目模型选择列表](devices/desktop-new-session-models.png) | [项目静态命令](devices/mobile-new-session-commands.png) |
| 项目默认不可用 | [禁发并暂时隐藏草稿](devices/desktop-project-default-unavailable.png) | [保留草稿与切换入口（深色、特大字号）](devices/mobile-project-default-unavailable.png) |
| 项目默认保存 | [切换模型后用单星保存](devices/desktop-project-default-saved.png) | [星标确认与恢复的草稿（深色、特大字号）](devices/mobile-project-default-saved.png) |
| 新会话草稿与边界 | [已选电脑没有项目](devices/desktop-new-session-no-projects.png) | [首条消息的本地附件草稿](devices/mobile-new-session-attachments.png) |
| 首发附件 | [启动中可逐件移除附件](devices/desktop-first-message-attachments.png) | [窄屏首发附件](devices/mobile-first-message-attachments.png) |
| 首发状态预览 | [模型、额度与工作区分支](devices/desktop-launch-status.png) · [查看被截断的模型名](devices/desktop-launch-full-name.png) · [发送时保留状态卡](devices/desktop-launch-sending.png) | [发送前的配置与额度](devices/mobile-launch-status.png) · [点按查看完整模型名](devices/mobile-launch-full-name.png) · [首发中重新打开抽屉](devices/mobile-launch-sending.png) |
| 首条消息 | [首条气泡与临时在线行](devices/desktop-first-message-launching.png) | [明确失败，原地重试](devices/mobile-first-message-failed.png) · [启动结果未知，仅核对](devices/mobile-first-message-unconfirmed.png) |
| 首发环境失败 | [初始化失败，保留附件可重试](devices/desktop-first-message-shell-failed.png) · [槽位未知，提示电脑端核对](devices/desktop-first-message-slot-unknown.png) | [窄屏初始化超时，保留附件可重试](devices/mobile-first-message-shell-timeout.png) · [窄屏槽位未知，禁重试](devices/mobile-first-message-slot-unknown.png) |
| 跨电脑会话导航 | [侧栏收起](devices/desktop-sidebar-collapsed.png) · [会话菜单重命名与置顶](devices/desktop-session-actions-menu.png) | [统一会话列表](devices/mobile-cross-device-navigation.png) |
| 会话置顶 | [跨电脑置顶与普通会话](devices/desktop-pinned-sessions.png) | [取消置顶菜单](devices/mobile-pinned-sessions.png) |
| 会话续页加载 | [侧栏保留已读列表](devices/desktop-session-page-loading.png) | [抽屉保留已读列表](devices/mobile-session-page-loading.png) |
| 会话续页失败 | [侧栏统一重试](devices/desktop-session-page-failed.png) | [抽屉统一重试](devices/mobile-session-page-failed.png) |
| 置顶请求在途 | [先换位、保留重命名入口](devices/desktop-session-pin-pending.png) | [窄屏同条置顶防重复](devices/mobile-session-pin-pending.png) |
| 会话命名 | [重命名在线会话](devices/desktop-rename-session.png) | [重命名在线会话](devices/mobile-rename-session.png) |
| 按电脑筛选 | [全部电脑面板](devices/desktop-computer-management.png) · [单选与取消筛选](devices/desktop-computer-selected.png) · [只列出一台电脑的会话](devices/desktop-computer-filter.png) | [筛选与管理抽屉](devices/mobile-computer-management.png) · [筛选后保留导航](devices/mobile-computer-filter.png) |
| 筛选离线电脑后新建 | [提示另选在线电脑](devices/desktop-filter-offline-new.png) | [另选在线电脑前禁发](devices/mobile-filter-offline-new.png) |
| 电脑管理 | [重命名电脑](devices/desktop-rename-computer.png) | [电脑操作菜单与外焦点框](devices/mobile-computer-actions-menu.png) · [删除配对确认](devices/mobile-remove-pairing-confirm.png) |

## 3. 会话交互、命令与历史

| 场景 | 桌面 | 手机触屏 |
| --- | --- | --- |
| 会话终态 | [无缓存的阻断提示](session/desktop-completion-fault.png) · [已完成但无输出](session/desktop-completion-empty.png) | [执行中断](session/mobile-completion-fault.png) · [无输出完成标记](session/mobile-completion-empty.png) |
| 进入会话 | [加载骨架](session/desktop-session-loading.png) · [空热会话复用新会话空态](session/desktop-empty-session.png) · [完整对话与右侧状态卡](session/desktop-conversation.png) · [桌面深色对话](session/desktop-conversation-dark.png) | [空热会话复用新会话空态](session/mobile-empty-session.png) · [实时会话（深色）](session/mobile-conversation-dark.png) · [会话状态抽屉](session/mobile-session-status.png) |
| 未命名会话 | [项目顶栏与首条消息侧栏预览](session/desktop-unnamed-session.png) | [窄屏导航中的首条消息预览](session/mobile-unnamed-session-navigation.png) |
| 导航焦点 | [桌面会话行间距、去重与外焦点框](session/desktop-session-navigation-focus.png) | [窄屏抽屉保留完整外框](session/mobile-session-navigation-focus.png) |
| 侧栏状态圆点 | [运行中与有新回复，同列对齐](session/desktop-session-status-dots.png) | [导航抽屉中的状态混排](session/mobile-session-status-dots.png) |
| 多轮对话 | [三轮对话与展开的工具组（大字号）](session/desktop-multi-turn-spacing.png) | [窄屏三轮对话（深色）](session/mobile-multi-turn-spacing.png) |
| 同轮工具组与正文 | [正文与上下折叠工具组](session/desktop-collapsed-process-spacing.png) | [窄屏正文与上下折叠工具组（深色）](session/mobile-collapsed-process-spacing.png) |
| 组头前景按压 | [按下无底色，行内圆形复制](session/desktop-process-head-pressed.png) | [窄屏深色按下与行内圆形复制](session/mobile-process-head-pressed.png) |
| 明细前景按压 | [紧凑工具行按下无底色](session/desktop-process-detail-pressed.png) | [窄屏深色工具行按下无底色](session/mobile-process-detail-pressed.png) |
| 回复复制按压 | [时间旁的圆形反馈](session/desktop-turn-copy-pressed.png) | [窄屏深色复制按钮按住状态](session/mobile-turn-copy-pressed.png) |
| 会话换代 | [Pi 端切换到空会话](session/desktop-remote-empty-session.png) | [切换提示不撑开空态](session/mobile-remote-empty-session.png) |
| 工作区切换 | [切换中暂禁发送](session/desktop-workspace-switch.png) · [切换成功并保留输入](session/desktop-workspace-draft.png) | [切换中暂禁发送](session/mobile-workspace-switch.png) · [切换成功并保留输入](session/mobile-workspace-draft.png) |
| 工作树标识 | [最窄侧栏与顶栏](session/desktop-worktree-label.png) | [顶栏保留名称首尾](session/mobile-worktree-label.png) · [导航中的工作树](session/mobile-worktree-navigation.png) · [完整工作树名与 Git 分支](session/mobile-worktree-details.png) |
| 独立会话链接 | [回复下方的工作树会话名](session/desktop-worktree-links.png) | [回复下方的工作树会话名（深色）](session/mobile-worktree-links.png) |
| 工作树会话开头 | [随消息滚动的来源会话名](session/desktop-worktree-source.png) | [首条消息前的来源会话名（深色）](session/mobile-worktree-source.png) |
| 工作树已移除 | [来源会话名与只读历史](session/desktop-worktree-removed.png) | [未命名时显示「主会话」与只读历史（深色）](session/mobile-worktree-removed.png) |
| 工作区异常 | [已创建但未切换](session/desktop-workspace-failed.png) · [工作区不可用](session/desktop-workspace-unavailable.png) | [已创建但未切换](session/mobile-workspace-failed.png) · [工作区不可用](session/mobile-workspace-unavailable.png) |
| 会话状态与反馈 | [上下文占用告警](session/desktop-context-warning.png) · [会话内局部错误](session/desktop-local-status-error.png) | [自动重试倒计时](session/mobile-agent-auto-retry.png) |
| 重新进入阅读 | [较远回看重开后直达最新](session/desktop-reading-window.png) | [较远回看重开后直达最新](session/mobile-reading-window.png) |
| 历史加载中 | [顶部留白内的加载图标](session/desktop-earlier-loading.png) | [顶部加载不遮首行（深色）](session/mobile-earlier-loading.png) |
| 历史补页失败 | [首次及三次重试失败后的纯文字提示](session/desktop-earlier-failed.png) | [再次上翻重试的文字提示（深色）](session/mobile-earlier-failed.png) |
| 运行与投递 | [切入正在运行的 Pi](session/desktop-switch-to-running-pi.png) · [流式回复](session/desktop-streaming-reply.png) · [投递未确认与发送失败](session/desktop-message-delivery-status.png) · [停止中，方块按钮禁用](session/desktop-stopping-task.png) · [回看时出现最新输出入口](session/desktop-floating-latest.png) | — |
| 撤回时已输入新草稿 | [保留新草稿，手动恢复或放弃](session/desktop-queue-restore.png) | [窄屏撤回暂存](session/mobile-queue-restore.png) |
| 排队时模型自动重试 | [倒计时与取消操作位于抽屉上方](session/desktop-queue-retry.png) | [窄屏重试与排队抽屉（深色）](session/mobile-queue-retry.png) |
| 共享排队抽屉 | [入队时默认展开](session/desktop-queued-messages.png) · [键盘收起，数字入口保留焦点](session/desktop-queued-messages-collapsed.png) | [窄屏默认展开，多条消息与操作（深色）](session/mobile-queued-messages.png) · [手动收起，工具栏只显示数字（深色）](session/mobile-queued-messages-collapsed.png) |
| 过程组焦点 | [工具明细的完整外焦点框](session/desktop-process-detail-focus.png) | [窄屏工具明细的完整外焦点框](session/mobile-process-detail-focus.png) |
| 仅后台执行 | [停止已受理，后台退出前仍可停止](session/desktop-background-stop.png) | [停止已受理，后台退出前仍可停止](session/mobile-background-stop.png) |
| 运行中的过程组 | [默认折叠与并行工具](session/desktop-running-process-collapsed.png) · [手动展开思考预览](session/desktop-running-thinking-expanded.png) | [默认折叠与并行工具](session/mobile-running-process-collapsed.png) · [手动展开与左缘渐隐](session/mobile-running-thinking-expanded.png) |
| 断线与离线历史 | [Relay 重连与草稿保留](session/desktop-relay-reconnecting.png) · [当前电脑断线，保留最近确认状态与卡片高度](session/desktop-computer-disconnected.png) · [电脑离线时阅读本地记录](session/desktop-offline-session-reading.png) · [本地暂无历史缓存](session/desktop-offline-no-cache.png) | [电脑断线后的最近确认状态](session/mobile-computer-disconnected-status.png) · [网络不可用与草稿保留](session/mobile-network-offline.png) |
| 正文缓存已回收 | [电脑离线时保留入口与回读提示](session/desktop-evicted-offline.png) | [离线时不可恢复（深色）](session/mobile-evicted-offline.png) |
| 已停止的受管会话 | [阅读本地历史并可直接输入](session/desktop-stopped-resumable.png) · [读取失败时可重试](session/desktop-history-retry.png) | [回读电脑历史并可直接输入（深色）](session/mobile-stopped-resumable.png) · [读取失败时可重试（深色）](session/mobile-history-retry.png) |
| 已停止会话的待发附件 | [选本地附件与编辑草稿，不唤醒实例](session/desktop-stopped-session-attachments.png) | [窄屏预览待发附件，不上传（深色）](session/mobile-stopped-session-attachments.png) |
| 发送时按需恢复 | [历史、待发消息与下一条草稿](session/desktop-resuming-session.png) · [恢复失败，重试或恢复编辑](session/desktop-resume-rejected.png) · [恢复结果未知，核对状态](session/desktop-resume-unconfirmed.png) | [窄屏等待发送（深色）](session/mobile-resuming-session.png) · [窄屏恢复失败](session/mobile-resume-rejected.png) · [窄屏核对恢复结果](session/mobile-resume-unconfirmed.png) |
| 恢复环境失败 | [初始化超时，重试或恢复编辑](session/desktop-resume-shell-timeout.png) · [槽位未知，原气泡禁重试](session/desktop-resume-slot-unknown.png) | [窄屏初始化失败（深色）](session/mobile-resume-shell-failed.png) · [窄屏槽位未知（深色）](session/mobile-resume-slot-unknown.png) |
| 运行实例换代 | [同一会话保留正文和未发草稿](session/desktop-runtime-replaced-draft.png) | [窄屏保留未发草稿及本地附件（深色）](session/mobile-runtime-replaced-draft.png) |
| 预计排队的附件 | [本窗口上传与下一条草稿](session/desktop-queue-upload.png) | [窄屏排队区上传](session/mobile-queue-upload.png) |
| 图片上传 | [图片缩略图与上传进度（深色、大字号）](session/desktop-image-upload.png) | [窄屏图片上传进度](session/mobile-image-upload.png) |
| 命令与附件 | [六类命令图标与技能聚焦](session/desktop-slash-commands.png) · [正在压缩上下文](session/desktop-compact-in-progress.png) · [图片与文件草稿（深色、大字号）](session/desktop-attachment-preview.png) · [普通文件上传中的名称、进度与大小](session/desktop-attachment-upload-in-progress.png) | [窄屏斜杠命令](session/mobile-slash-commands.png) · [发送前的附件预览](session/mobile-attachment-preview.png) · [窄屏普通文件上传中](session/mobile-attachment-upload-in-progress.png) · [附件上传失败与重试](session/mobile-attachment-upload-failed.png) |
| 命令名称 | [待发模板与已选重命名命令](session/desktop-command-labels.png) | [窄屏命令引用（深色）](session/mobile-command-labels.png) |
| 草稿行内引用 | [先写正文再选择技能](session/desktop-draft-reference.png) · [草稿引用详情与更换、移除](session/desktop-draft-details.png) | [技能引用与正文续排（深色）](session/mobile-draft-reference.png) · [窄屏草稿引用详情（深色）](session/mobile-draft-details.png) |
| 技能等待确认 | [发送后保留本次选择的技能](session/desktop-pending-skill.png) | [窄屏等待确认的技能消息（深色）](session/mobile-pending-skill.png) |
| 技能详情 | [从命令面板查看技能原文](session/desktop-skill-description.png) | [窄屏技能详情与填入入口](session/mobile-skill-description.png) |
| 正式技能消息 | [已确认的技能引用](session/desktop-skill-message.png) · [只读详情与复制](session/desktop-sent-skill-details.png) | [技能引用与正文换行（深色）](session/mobile-skill-message.png) · [窄屏只读详情（深色）](session/mobile-sent-skill-details.png) |
| 会话热重载 | [重载中保留草稿](session/desktop-session-reload-pending.png) | [重载中保留草稿](session/mobile-session-reload-pending.png) |
| 消息撤回编辑 | [分支中间消息的撤回编辑入口](session/desktop-message-withdraw-action.png) · [确认保留旧分支、不回滚文件](session/desktop-message-withdraw-confirm.png) · [撤回处理中，停止按钮禁用](session/desktop-message-withdraw-pending.png) | [窄屏消息操作入口](session/mobile-message-withdraw-action.png) · [运行中确认先停止任务](session/mobile-message-withdraw-confirm.png) · [窄屏撤回处理中，停止按钮禁用](session/mobile-message-withdraw-pending.png) |
| 撤回结果 | [撤回后回填原文和图片缩略图](session/desktop-message-withdraw-preview.png) · [目标已变化，未发送撤回请求](session/desktop-message-withdraw-unconfirmed.png) | [窄屏回填原文和图片缩略图](session/mobile-message-withdraw-preview.png) · [窄屏未发送撤回请求提示](session/mobile-message-withdraw-unconfirmed.png) |
| 模型与思考 | [展开列表与外焦点框](session/desktop-model-picker.png) · [键盘调整短滑杆](session/desktop-thinking-levels.png) | [展开列表与外焦点框（深色、特大字号）](session/mobile-model-picker.png) · [模型加载中](session/mobile-model-loading.png) · [模型加载失败](session/mobile-model-error.png) · [模型支持的思考档位（深色、特大字号）](session/mobile-thinking-levels.png) |
| 模型切换在途 | [预览目标模型和档位，仅底部转圈](session/desktop-model-pending.png) | [窄屏预览目标模型和档位（深色）](session/mobile-model-pending.png) |
| 模型切换失败 | [读回确认继续使用原模型](session/desktop-model-fallback.png) | [读回确认继续使用原模型（深色）](session/mobile-model-fallback.png) |
| 配置核实失败 | [原气泡提示发送失败，保留下一条草稿](session/desktop-send-failed.png) | [原气泡可重试，下一条草稿仍可编辑（深色）](session/mobile-send-failed.png) |
| 无正文的状态记录 | [离线恢复额度、渠道与扩展，无需正文](session/desktop-session-status-no-body.png) | [抽屉只读展示最近确认值，不启动实例](session/mobile-session-status-no-body.png) |
| 三组状态折叠 | [三组全开与模型账号额度](session/desktop-status-expanded.png) · [仅收起用量，紧凑首行间距](session/desktop-status-mixed.png) · [全部收起后仍显示模型与低额度](session/desktop-status-collapsed.png) · [收起模型后保留失效提示（深色）](session/desktop-status-expired.png) | [抽屉内三组全开（深色）](session/mobile-status-expanded.png) · [两端同结构，仅收起用量（深色）](session/mobile-status-mixed.png) · [三组全收，Git 与时间独立（深色）](session/mobile-status-collapsed.png) |
| 供应商额度 | [会话状态卡显示账号和供应商额度](session/desktop-provider-quota.png) · [快项已到、慢项正在查询](session/desktop-provider-quota-partial.png) · [同批刷新失败保留金额并标明超时](session/desktop-provider-quota-failed.png) · [订阅失败后可在原卡片重试](session/desktop-provider-quota-subscription-failed.png) | [状态抽屉显示额度（深色）](session/mobile-provider-quota.png) · [快项已到、慢项正在查询（深色）](session/mobile-provider-quota-partial.png) · [同批刷新失败保留金额和提示（深色）](session/mobile-provider-quota-failed.png) · [订阅失败后可在原抽屉重试（深色）](session/mobile-provider-quota-subscription-failed.png) |

## 4. 阅读器与文件

| 场景 | 桌面 | 手机触屏 |
| --- | --- | --- |
| 工具过程与详情 | [展开工具摘要](readers/desktop-tool-summary-expanded.png) · [按需获取详情](readers/desktop-tool-demand-details.png) · [命令与输出](readers/desktop-tool-command-and-output.png) · [代码差异](readers/desktop-tool-diff-reader.png) | [窄屏代码差异](readers/mobile-tool-diff-reader.png) · [详情加载中](readers/mobile-tool-details-loading.png) · [获取详情失败](readers/mobile-tool-details-error.png) · [运行中输出预览](readers/mobile-tool-details-live-preview.png) · [搜索参数与结果](readers/mobile-tool-search-and-results.png) |
| 压缩分隔线 | [点击「上下文已压缩」阅读摘要](readers/desktop-compaction-divider.png) | [窄屏压缩记录与工具组](readers/mobile-compaction-divider.png) |
| 模型服务错误 | [错误描述与重试次数](readers/desktop-model-error-reader.png) | [窄屏错误详情](readers/mobile-model-error-reader.png) |
| 思考与摘要 | [上下文压缩摘要](readers/desktop-compaction-summary.png) | [思考正文](readers/mobile-thinking-reader.png) · [分支摘要](readers/mobile-branch-summary.png) |
| 文档阅读 | [默认分屏阅读，目录收起](readers/desktop-document-markdown.png) · [阅读时查看会话状态](readers/desktop-document-status.png) | — |
| 文档目录 | [从顶栏弹出目录](readers/desktop-document-contents.png) · [调宽分屏后的常驻目录](readers/desktop-document-contents-side.png) | [窄屏顶栏弹出目录](readers/mobile-document-contents.png) |
| 视频封面 | [用户附件与交付视频](readers/desktop-video-cards.png) | [窄屏静态封面与时长](readers/mobile-video-cards.png) |
| 视频阅读器 | [右侧分屏播放（完整缓存）](readers/desktop-video-reader.png) | [视频灯箱（完整缓存）](readers/mobile-video-reader.png) |
| 视频加载 | [准备播放时保留封面](readers/desktop-video-loading.png) | [窄屏准备播放与关闭入口](readers/mobile-video-loading.png) |
| 交付音频 | [长文件名与试听入口](readers/desktop-published-audio-card.png) · [准备试听，可取消](readers/desktop-published-audio-opening.png) · [原位展开，静音样本（完整缓存）](readers/desktop-published-audio-expanded.png) | [窄屏长文件名与试听入口](readers/mobile-published-audio-card.png) · [窄屏准备试听，可取消](readers/mobile-published-audio-opening.png) · [窄屏原位展开，静音样本（完整缓存）](readers/mobile-published-audio-expanded.png) |
| 同轮文件交付 | [正文引用与交付物](readers/desktop-delivery.png) | [正文引用与交付物](readers/mobile-delivery.png) |
| 同一画面的单件交付 | [竖屏静帧](readers/desktop-media-single-image.png) · [同尺寸的视频封面](readers/desktop-media-single-video.png) | [竖屏静帧](readers/mobile-media-single-image.png) · [同尺寸的视频封面](readers/mobile-media-single-video.png) |
| 媒体组 | [三件图视频混排](readers/desktop-media-mixed.png) · [12 件默认折叠](readers/desktop-media-folded.png) | [三件图视频混排（深色）](readers/mobile-media-mixed.png) · [12 件默认折叠（深色）](readers/mobile-media-folded.png) |
| 媒体组文件清单 | [折叠时按序查找、下载单件](readers/desktop-media-list.png) | [包含折叠的成员（深色）](readers/mobile-media-list.png) |
| 组内阅读 | [分屏翻到视频封面，未自动播放](readers/desktop-media-group-reader.png) | [灯箱翻到视频封面（深色）](readers/mobile-media-group-reader.png) |
| 交付物下载 | [字节进度、取消、重试与大图](readers/desktop-delivery-downloads.png) | [字节进度、取消、重试与大图](readers/mobile-delivery-downloads.png) |
| 大文件下载 | [重连，可取消](readers/desktop-file-transfer-reconnecting.png) · [校验原件，尚不可保存](readers/desktop-file-transfer-verifying.png) | [窄屏重连，可取消](readers/mobile-file-transfer-reconnecting.png) · [窄屏校验原件，尚不可保存](readers/mobile-file-transfer-verifying.png) |
| 手机正文引用等待 | — | [等待文件类型](readers/mobile-reference-wait.png) · [灯箱内等待图片](readers/mobile-reference-image.png) |
| 会话文件链接 | [正文中的文件链接](readers/desktop-file-links.png) | [正文中的文件链接](readers/mobile-file-links.png) |
| 会话文件链接：加载中 | [阅读器内正在获取](readers/desktop-file-link-states.png) | [阅读器内正在获取](readers/mobile-file-link-states.png) |
| 会话文件链接：读取失败 | [文件不可用，可重试](readers/desktop-file-link-error.png) | [文件不可用，可重试](readers/mobile-file-link-error.png) |
| 会话文件链接：无预览 | [下载压缩包原件](readers/desktop-file-link-download.png) | [下载压缩包原件](readers/mobile-file-link-download.png) |
| 会话文件链接：下载完成 | [原件可保存](readers/desktop-file-link-save.png) | [原件可保存](readers/mobile-file-link-save.png) |
| 发布文件 | [发布的源码](readers/desktop-published-code.png) · [在预览上方打开灯箱](readers/desktop-image-lightbox.png) · [原件获取失败与重试](readers/desktop-published-error.png) · [离线历史中的原件不可用](readers/desktop-published-offline-original.png) | [Markdown](readers/mobile-published-markdown.png) · [纯文本](readers/mobile-published-plain-text.png) · [直接打开图片灯箱](readers/mobile-published-image.png) · [阅读器内获取进度](readers/mobile-published-fetch-states.png) |
| 已发送附件 | [分屏预览图片原件](readers/desktop-sent-image-original.png) | [图片与文档附件卡](readers/mobile-sent-attachment-cards.png) |

## 5. 设置与帮助

| 场景 | 桌面 | 手机触屏 |
| --- | --- | --- |
| 系统通知 | [多台电脑的通知状态](settings/desktop-notification-settings.png) | [继续启用与隐私提示](settings/mobile-notification-settings.png) |
| 设置首屏 | [外观选项焦点、字号与工作区](settings/desktop-appearance-and-workspace.png) | [深色外观选项焦点与字号](settings/mobile-appearance-dark.png) · [大字号排版](settings/mobile-text-size-large.png) · [设置中的安装引导](settings/mobile-install-guide.png) |
| 首次配置 | [尚未配置](settings/desktop-provider-empty.png) | [尚未配置（深色）](settings/mobile-provider-empty.png) |
| 管理错误 | [连接中断](settings/desktop-provider-error.png) | [重新加载（深色）](settings/mobile-provider-error.png) |
| 供应商管理 | [分组和默认选择](settings/desktop-provider-manager.png) | [分组和默认选择（深色）](settings/mobile-provider-manager.png) |
| 模型与思考 | [当前分组、模型与思考档位](settings/desktop-provider-panel.png) | [紧凑面板（深色、大字号）](settings/mobile-provider-panel.png) |
| 分组详情 | [多账号、API 线路与独立生图](settings/desktop-provider-detail.png) | [多账号与独立生图（深色）](settings/mobile-provider-detail.png) |
| 供应商与账号 | [凭据和引用](settings/desktop-provider-accounts.png) | [凭据和引用（深色）](settings/mobile-provider-accounts.png) |
| Codex 授权 | [登录并授权 Codex](settings/desktop-provider-auth.png) | [等待授权（深色）](settings/mobile-provider-auth.png) |
| 添加来源 | [先选供应商或订阅账号](settings/desktop-provider-source.png) | [区分 API、已授权与未授权账号（深色）](settings/mobile-provider-source.png) |
| 模型搜索与多选 | [在所选来源内批量勾选模型](settings/desktop-provider-search.png) | [多选与重复项禁选（深色）](settings/mobile-provider-search.png) |
| 选择线路 | [已有模型单独更换线路](settings/desktop-provider-route.png) | [切换现有线路（深色）](settings/mobile-provider-route.png) |
| 只读关联分组 | [账号同时关联聊天与生图](settings/desktop-provider-linked.png) | [账号详情不提供关联跳转（深色）](settings/mobile-provider-linked.png) |
| 切换分组 | [同一模型的不同渠道](settings/desktop-provider-switch.png) | [立即切换（深色）](settings/mobile-provider-switch.png) |
| 工作树管理 | [按项目查看工作树与关联会话](settings/desktop-worktree-management.png) | [使用状态与操作（深色）](settings/mobile-worktree-management.png) |
| 删除工作树 | [默认保留本地分支](settings/desktop-worktree-remove.png) | [删除确认（深色）](settings/mobile-worktree-remove.png) |
| 语言、键盘与连接 | [语言、键盘与 Relay](settings/desktop-language-keyboard-and-connection.png) · [切换到英文](settings/desktop-language-english.png) · [Relay 设置已保存](settings/desktop-relay-saved.png) | [工作区、语言与键盘](settings/mobile-workspace-language-and-keyboard.png) · [Relay 与浏览器数据](settings/mobile-relay-and-browser-data.png) |
| 版本与下载 | [渠道切换与 Mac 安装包直链](settings/desktop-channel-release.png) | [当前版本与安装包文件名折行](settings/mobile-channel-release.png) |
| 其他版本 | [回退与下载直链](settings/desktop-other-releases.png) | [展开其他版本](settings/mobile-other-releases.png) |
| 旧站迁移 | [迁移前下载 Mac 安装包](settings/desktop-legacy-selector.png) | [迁移选择与安装提醒](settings/mobile-legacy-selector.png) |
| 浏览器数据、诊断与版本 | [浏览器数据、滚动诊断与关于](settings/desktop-data-diagnostics-and-about.png) · [恢复默认设置确认](settings/desktop-reset-defaults-confirm.png) | [滚动诊断与关于](settings/mobile-diagnostics-and-about.png) · [清除本地数据确认](settings/mobile-clear-browser-data-confirm.png) |
| 键盘快捷键 | [桌面帮助弹窗](settings/desktop-keyboard-shortcuts.png) | [窄屏帮助弹窗](settings/mobile-keyboard-shortcuts.png) |

## 重新生成

在仓库根目录运行：

```sh
pnpm --filter pwa screenshots:scenes
```

需要安装项目依赖及 Chromium（`pnpm --filter pwa exec playwright install chromium`）。全量重拍先写入独立 staging，校验场景全集和图片尺寸后才逐文件更新本目录。
只重拍一组时，可直接运行 `pnpm --filter pwa exec vitest run --config vitest.scenes.config.ts settings.scene.tsx`（先构建协议包）；定向重拍只更新命中的 PNG，不重写索引或清理其他图片。

截图独立于常规测试，也不覆盖单独维护的 README 宣传图。查看转场与连续操作可运行 `pnpm --filter pwa record:flows`，再打开 `.pi/tmp/pwa-recordings/index.html`。
