# Chrome Extension Scaffold

Chrome 浏览器扩展（Manifest V3）基础框架。

## 项目结构

```
chrome-extension-scaffold/
├── manifest.json                      # Chrome 扩展清单（V3）
├── README.md
├── assets/                            # 静态资源
└── src/
    ├── background/                    # Service Worker（后台逻辑）
    │   ├── service-worker.js          # 消息总线、生命周期、alarm 处理
    │   ├── scheduler.js               # 任务编排骨架（核心业务流程在此实现）
    │   └── storage.js                 # chrome.storage.local 封装
    ├── content/
    │   └── content.js                 # 注入目标页面的内容脚本
    ├── popup/
    │   ├── popup.html / popup.js      # 插件弹窗：运行/停止/查看状态
    │   └── popup.css
    ├── options/
    │   ├── options.html / options.js  # 配置页：定时开关、间隔、目标URL
    │   └── options.css
    └── shared/
        └── constants.js               # 常量、默认配置、状态枚举
```

## 架构设计

### 消息总线

所有跨进程通信通过 `chrome.runtime.sendMessage` 走 `service-worker.js` 统一分发：

| 消息类型 | 发起方 | 用途 |
|----------|--------|------|
| `GET_STATUS` | popup / options | 拉取当前配置、状态、事件 |
| `SAVE_CONFIG` | options | 保存配置并同步 alarm |
| `RUN_ONCE` | popup | 手动触发一次运行 |
| `CANCEL_RUN` | popup | 设置取消标志位 |
| `CHECK_CANCEL` | content | 轮询是否被取消 |
| `CONTENT_EVENT` | content | 上报执行步骤与状态 |

### 状态机

```
IDLE → RUNNING → SUCCESS / FAILED / CANCELLED
```

### 取消机制

通过 `chrome.storage.local` 中的 `cancelRequested` 标志位实现。`scheduler.js` 在各阶段通过 `assertNotCancelled()` 检查点响应取消。

## 快速开始

1. 打开 `chrome://extensions/`，开启「开发者模式」
2. 点击「加载已解压的扩展程序」，选择本项目根目录
3. 修改 `src/shared/constants.js` 中的 `TARGET_URL` 和 `host_permissions`
4. 在 `src/background/scheduler.js` 中实现业务流程
5. 在 `src/content/content.js` 中实现页面 DOM 交互

## 下一步开发

- [ ] 修改 `manifest.json`：扩展名称、权限、目标域名
- [ ] 实现 `scheduler.js` 中的 `runOnce()` 业务流程
- [ ] 实现 `content.js` 中的页面操作逻辑
- [ ] 根据需要添加 `downloads.js`、`uploader.js` 等后台模块
