# Pi Deck PWA 界面截图

覆盖 `/app` 工作区、`/app/settings` 设置页，以及关键的弹层、阅读器和异常状态。截图来自项目实际组件，由本地 Chromium 渲染：桌面 **1440 × 900**，手机窄屏 **390 × 844**。主要使用简体中文，附有深色和英文示例。点击下表中的链接查看原图。

截图使用合成的设备、会话、草稿及文件数据，不连接真实设备、Relay 或模型，不读取个人配置。iOS 与 macOS 的安装图展示 **Pi Deck 页面内**的引导，扫码图不调用真实摄像头；不包含操作系统原生弹窗，也不作为真机验收。

## 启动、安装与配对

| 场景 | 桌面 | 手机窄屏 |
| --- | --- | --- |
| 首次打开／还未配对 | [未配对工作区](onboarding/desktop-unpaired.png) | [跳过安装后的配对步骤](onboarding/mobile-pairing-step.png) |
| 安装引导 | [Chromium 安装](onboarding/desktop-install-chromium.png) · [Safari 添加到程序坞](onboarding/desktop-install-safari-dock.png) | [iOS 添加到主屏幕](onboarding/mobile-install-ios-home-screen.png) |
| 配对对话框 | [输入配对码](onboarding/desktop-pairing-code.png) · [连接中](onboarding/desktop-pairing-connecting.png) · [配对码过期](onboarding/desktop-pairing-expired.png) | [扫码取景](onboarding/mobile-pairing-scan.png) · [切到输入配对码](onboarding/mobile-pairing-code.png) · [摄像头不可用](onboarding/mobile-pairing-camera-denied.png) |
| 配对成功 | [进入新会话（尚未启动 Worker）](onboarding/desktop-pairing-success.png) | — |
| 启动加载与环境错误 | [需要安全连接](onboarding/desktop-startup-secure-context.png) | [启动加载](onboarding/mobile-startup-loading.png) · [浏览器加密不可用](onboarding/mobile-startup-crypto.png) · [本地存储不可用](onboarding/mobile-startup-storage.png) |
| 启动时的本地工作区错误 | [工作区被占用](onboarding/desktop-startup-workspace-busy.png) · [工作区已变更](onboarding/desktop-startup-workspace-changed.png) · [无法打开工作区](onboarding/desktop-startup-workspace-open-failed.png) | [打开工作区超时](onboarding/mobile-startup-timeout.png) |
| PWA 浏览器提示 | [不支持离线应用模式](onboarding/desktop-offline-mode-unavailable.png) | [发现可更新版本（深色）](onboarding/mobile-update-ready.png) |

## 设置与帮助

| 场景 | 桌面 | 手机窄屏 |
| --- | --- | --- |
| 设置首屏 | [外观、字体大小与工作区](settings/desktop-appearance-and-workspace.png) | [深色外观与字体](settings/mobile-appearance-dark.png) · [设置中的安装引导](settings/mobile-install-guide.png) |
| 语言、键盘与连接 | [语言、键盘与 Relay](settings/desktop-language-keyboard-and-connection.png) · [切换到英文](settings/desktop-language-english.png) · [Relay 设置已保存](settings/desktop-relay-saved.png) | [工作区、语言与键盘](settings/mobile-workspace-language-and-keyboard.png) · [Relay 与浏览器数据](settings/mobile-relay-and-browser-data.png) |
| 浏览器数据、诊断与版本 | [浏览器数据、滚动诊断与关于](settings/desktop-data-diagnostics-and-about.png) · [恢复默认设置确认](settings/desktop-reset-defaults-confirm.png) | [滚动诊断与关于](settings/mobile-diagnostics-and-about.png) · [清除本地数据确认](settings/mobile-clear-browser-data-confirm.png) |
| 键盘快捷键 | [桌面帮助弹窗](settings/desktop-keyboard-shortcuts.png) | [窄屏帮助弹窗](settings/mobile-keyboard-shortcuts.png) |

## 会话工作区与电脑管理

| 场景 | 桌面 | 手机窄屏 |
| --- | --- | --- |
| 新会话 | [选择电脑与授权项目](devices/desktop-new-session-target.png) | — |
| 跨电脑会话导航 | — | [在线与离线会话](devices/mobile-cross-device-navigation.png) |
| 电脑管理 | — | [已配对电脑管理](devices/mobile-computer-management.png) |
| 离线阅读 | [电脑离线时阅读本地记录](devices/desktop-offline-session-reading.png) | — |

本索引只展示当前操作，不包含旧项目／实例控制台和旧版电脑切换器。

## 会话、命令与历史

| 场景 | 桌面 | 手机窄屏 |
| --- | --- | --- |
| 进入会话 | [加载骨架](session/desktop-session-loading.png) · [已连接的空时间线](session/desktop-empty-session.png) · [完整对话与右侧状态卡](session/desktop-conversation.png) | [实时会话（深色）](session/mobile-conversation-dark.png) · [会话状态抽屉](session/mobile-session-status.png) |
| 运行、排队与投递 | [切入正在运行的 Pi](session/desktop-switch-to-running-pi.png) · [流式回复](session/desktop-streaming-reply.png) · [排队消息与操作](session/desktop-queued-messages.png) · [投递未确认与发送失败](session/desktop-message-delivery-status.png) | [自动重试倒计时](session/mobile-agent-auto-retry.png) |
| 连接与历史 | [Relay 重连与草稿保留](session/desktop-relay-reconnecting.png) | [网络不可用与草稿保留](session/mobile-network-offline.png) |
| 恢复会话后的未发送草稿 | [取回后在输入框继续编辑](session/desktop-retrieved-resume-draft.png) | [显示「取回草稿」入口](session/mobile-retrieve-resume-draft.png) |
| 命令与附件 | [斜杠命令](session/desktop-slash-commands.png) · [新会话确认](session/desktop-new-session-confirmation.png) · [正在压缩上下文](session/desktop-compact-in-progress.png) | [发送前的附件预览](session/mobile-attachment-preview.png) · [附件上传中](session/mobile-attachment-upload-in-progress.png) · [离开上传确认](session/mobile-attachment-upload-leave-confirm.png) |
| 模型与思考 | — | [模型列表](session/mobile-model-picker.png) · [模型加载中](session/mobile-model-loading.png) · [模型加载失败](session/mobile-model-error.png) · [模型支持的思考级别](session/mobile-thinking-levels.png) |

## 阅读器、时间线与文件

| 场景 | 桌面 | 手机窄屏 |
| --- | --- | --- |
| 工具过程与详情 | [展开工具摘要](readers/desktop-tool-summary-expanded.png) · [按需获取详情](readers/desktop-tool-demand-details.png) · [命令与输出](readers/desktop-tool-command-and-output.png) · [代码差异](readers/desktop-tool-diff-reader.png) | [详情加载中](readers/mobile-tool-details-loading.png) · [获取详情失败](readers/mobile-tool-details-error.png) · [运行中输出预览](readers/mobile-tool-details-live-preview.png) · [搜索参数与结果](readers/mobile-tool-search-and-results.png) |
| 思考与摘要 | [上下文压缩摘要](readers/desktop-compaction-summary.png) | [思考正文](readers/mobile-thinking-reader.png) · [分支摘要](readers/mobile-branch-summary.png) |
| 文档阅读 | [Markdown、代码块与表格](readers/desktop-document-markdown.png) | [文档目录](readers/mobile-document-contents.png) |
| 发布文件 | [发布的源码](readers/desktop-published-code.png) · [离线历史中的原件不可用](readers/desktop-published-offline-original.png) | [Markdown](readers/mobile-published-markdown.png) · [纯文本](readers/mobile-published-plain-text.png) · [图片查看器](readers/mobile-published-image.png) · [文件获取中与失败](readers/mobile-published-fetch-states.png) |
| 已发送附件 | [查看图片原件](readers/desktop-sent-image-original.png) | [图片与文档附件卡](readers/mobile-sent-attachment-cards.png) |

## 重新生成

在仓库根目录运行：

```sh
pnpm --filter pwa screenshots:scenes
```

需要安装项目依赖和 Playwright Chromium（`pnpm --filter pwa exec playwright install chromium`）。要只更新一组，可直接运行 `pnpm --filter pwa exec vitest run --config vitest.scenes.config.ts settings.scene.tsx`（先保证协议包已构建）。会话工作区的四个场景单独用 `pnpm --filter pwa exec vitest run --config vitest.scenes.config.ts devices.scene.tsx` 生成。截图生成独立于常规测试，也不覆盖单独维护的 README 宣传图。
