<div align="center">

<img src="AppScope/resources/base/media/app_icon.png" width="140" alt="NeoWarp Logo"/>

# NeoWarp for HarmonyOS

**NeoWarp 的 HarmonyOS 7 客户端 —— 基于 ArkTS + ArkWeb 的全功能离线 Scratch 编辑器**

以原生 ArkTS 外壳承接系统能力，界面 100% 复用与桌面版同源的 NeoWarp 离线 Web 站点，在手机、平板、折叠屏与 2in1 设备上完整保留 Scratch 创作、AI 辅助编程、多人协作与多设备接续体验。

![License](https://img.shields.io/badge/License-GPL--3.0-blue)
![Platform](https://img.shields.io/badge/Platform-HarmonyOS%207%20%7C%20API%2026-lightgrey)
![ArkTS](https://img.shields.io/badge/ArkTS-1.1-0a59f7)
![Based on](https://img.shields.io/badge/Based%20on-NeoWarp-ff4c4c)

</div>

---

## 项目简介

**NeoWarp for HarmonyOS** 是 [NeoWarp](https://github.com/NeoWarpEditor/NeoWarp) 的 HarmonyOS 客户端（Stage 模型 · ArkTS 1.1 · HarmonyOS 7 / API 26）。

它采用「**原生壳 + 离线 Web 站点**」架构：

- **界面层**：与桌面版同源的 NeoWarp Web 构建产物（2300+ 个文件、约 130 MB）完整内置在 `rawfile/neowarp/`，由 ArkWeb 渲染。主页、编辑器、AI 助手、SOLO、扩展编辑器、图片编辑器、协作、接续等页面与桌面版保持一致，原生侧不叠加任何自绘界面。
- **原生服务层**：桌面版由 Electron 主进程承担的职责在鸿蒙上由 ArkTS 实现——文件读写与沙箱、加密、主题、系统窗口、媒体权限、性能统计、局域网协作服务器、接续服务器、碰一碰分享、AI 配置共享等，通过 `HarmonyNative.invoke` 桥接给 Web 层。
- **系统集成层**：文件关联打开、折叠屏 / 多形态窗口、沉浸式全屏、Share Kit 碰一碰、ScanKit 扫码等 HarmonyOS 能力。

适用于：

- 在 HarmonyOS 手机 / 平板 / 2in1 上离线编写、运行 Scratch 项目的用户
- 希望用 AI 辅助编写和修改积木脚本的创作者
- 需要在鸿蒙设备与电脑 / 安卓手机之间接续项目、把作品发到手机试玩的用户
- 需要局域网多人协同创作的课堂与小团队
- 想把作品通过碰一碰 / 隔空传送分享给身边同学的鸿蒙用户

---

## 功能总览

### Scratch 编辑器（离线可用）

- 与桌面版同源的离线编辑器页面（`gui/gui.html`），保留 TurboWarp 高性能编译器、扩展生态、Addon 附加组件与深色模式
- 内置完整素材库与扩展资源：1304 个造型 / 声音 / 背景 / 角色素材文件、27 个扩展脚本及配套页面与媒体，全部由原生拦截层映射回本地 rawfile，无需联网即可加载
- 文件读写经系统文件选择器，保存采用原子写入（临时文件 + rename，避免写一半损坏项目）；最近项目记录在原生 preferences

### AI 助手（NeoWarp AI）

独立窗口与编辑器深度联动的 AI 编程助手（与桌面版同一套页面与工具链）：

- **自研积木 DSL**：AI 以 `opcode 参数` 的文本形式描述积木脚本，经编辑器 opcode schema 校验后才应用；支持新增、插入、整体替换、修改输入与下拉框、删除等增量操作
- **工程快照**：每一轮都能看到整个工程的最新状态，每块积木带可直接引用的编号
- **一键撤销 AI 修改**：按积木脚本 / 变量 / 角色属性等单元记账，撤销时只回退 AI 改过的部分
- **多模态支持**：可将舞台截图发给模型"看到"运行效果，支持图片与 `.md` / `.txt` / `.pdf` / `.csv` 附件
- **内置联网搜索**（DuckDuckGo / Wikipedia）、**从 URL 添加素材**、**待办联动**（复杂任务自动拆成步骤卡片）
- 多会话管理、思维链展示、流式输出、Token 用量与上下文构成统计、思考强度调节
- **鸿蒙适配**：模型配置保存在原生 preferences（`ai_model_configs`），AI 助手 / SOLO / 扩展编辑器 / 图片编辑器跨窗口共享；AI 请求由 ArkWeb 按需直连你配置的 API 端点

### NeoWarp SOLO

"纯 AI"工作台，与 AI 助手共用页面（以 `#nwwin=solo` 进入）：

- 直接对 `.sb3` 工程或 JavaScript 扩展下达 AI 指令，复用编辑器窗口提供 VM 与工具支持
- 提供舞台预览，工程经系统保存框落盘为 `.sb3`，有未保存修改时关闭前会提示
- 鸿蒙版由 SOLO 窗口通过跨窗口 RPC 驱动编辑器窗口完成工程加载与导出，不另起后台编辑器

### 多人局域网协作

- **原生 ArkTS 实现**：`collab/` 内手写 WebSocket 服务端与客户端，完整复刻桌面版协作协议 v3，可与 Windows 桌面版、Android 版及其他鸿蒙设备互通
- **发起 / 加入**：一端发起房间（默认端口 8080，可设置密码与访客权限），其他设备输入地址加入，或通过 `/discover` 自动扫描发现局域网房间
- **权限控制**：编辑、添加扩展、删除扩展、删除精灵分别授权，服务端按语义策略校验每次项目更新
- **实时聊天与项目实时同步**
- **连接安全**：PBKDF2-HMAC-SHA256（210000 次迭代）挑战-响应认证，认证后所有入站消息验签、出站消息签名；30 秒心跳、65 秒空闲断开；连接数 / 单 IP / 未认证配额与认证、广播限流

> 协作通信使用局域网 `ws://`，没有传输层加密。认证保证密码不出本机、抓到的握手无法重放，但录下握手的人仍可按 PBKDF2 成本离线猜测弱口令；请使用长随机密码，并仅在可信局域网内使用。

### 多设备协同

与桌面版 `handoff-server.js` 及 NeoWarp for Android 扫码客户端互通的接续能力，鸿蒙端同时支持服务器与扫码客户端两种角色：

- **作为服务器**：自动选择空闲端口开局域网 HTTP 服务并展示二维码——接收其他设备的 `.sb3` 项目 / `.js` 扩展，或提供本机项目下载
- **扫码客户端**：调用 ScanKit 扫码，向电脑 / Android / 其他鸿蒙设备上传本机文件或下载对方项目
- **安全模型**：一次性会话令牌 10 分钟过期、常数时间比较；仅接受私网来源（公网 403）；接收与下载都必须经过原生确认框，被拒绝设备 60 秒冷却；收尾强制 SHA-256 校验，不通过不落盘
- **稳传大文件**：上传 4 MB 分片、`Content-Range` 断点续传；下载支持 `Range` 续传
- **自动打开**：接收完成后文件进入沙箱 `handoff/`，经虚拟端点流式加载并自动用编辑器打开
- 界面只展示二维码、不出现 URL；编辑器「更多 → 接续」与扩展编辑器保存后都能直接发起

### 鸿蒙专属：碰一碰分享 / 隔空传送

- 基于华为 Share Kit（`harmonyShare`）：应用运行期间常驻监听「碰一碰」（`knockShare`）与「隔空传送」（`gestureShare`），无权限申请，能力探测后自动注册
- 在「碰一碰分享」面板选择最近保存的 `.sb3` / `.js` 文件，两机顶部轻碰或一抓一放即可发送给对方
- 接收端通过系统文件关联（`viewData`）拉起本应用，自动导入沙箱并用对应编辑器打开
- 与接续、协作、手机预览相互独立，不共享会话

### 手机预览

- 鸿蒙版复用原生接续的局域网 HTTP 服务：把最近保存的项目开启为「发送」会话并生成二维码，手机扫码即可查看 / 下载试玩
- 不依赖桌面版的公网信令与实时串流

### 主页（Home）

- 与桌面版同源：NeoWarp SOLO、新建项目、打开文件、图片编辑器、发起 / 加入协作、接续、碰一碰分享（仅鸿蒙显示）等快速入口
- 最近项目列表、时段问候语、「液态玻璃」视觉风格

### 扩展编辑器

- 内置 Monaco 多标签 JavaScript 编辑器与 NeoWarp 扩展模板
- AI 面板（弹窗 / 停靠）、「允许 AI 直接改代码」开关与局部替换
- **积木预览**：解析扩展 `getInfo()` 并以真实积木外观渲染，可弹出独立子窗口
- 保存时同步沙箱副本，供接续与碰一碰发送

### 图片编辑器

- 与桌面版同源的分层图像编辑器：菜单栏 + 工具选项栏 + 状态栏布局，14 种工具，图层 / 混合模式 / 调整 / 滤镜 / 选区 / 变换 / 历史记录
- 支持「导出到 Scratch 项目」（导入为造型或新角色）
- **AI 图片编辑助手**：自然语言改图，支持流式对话与工具调用，面板内可直接切换模型

### 效率工具

- **待办清单**：轻量待办事项，支持到点提醒
- **项目分析**：积木分类占比环形图、复杂度 / 代码质量 / 健康度评估，可导出为图片；编辑器将 `project.json` 分片写入原生沙箱缓存，分析窗口经虚拟端点读取，绕开跨窗口 RPC 与 2 MB 桥限制
- **任务管理器**：原生性能服务采样系统 CPU / 内存，并汇总编辑器上报的精灵统计
- **独立舞台**（分离舞台）：将舞台作为独立窗口打开，适合双屏 / 大屏演示

### 设置与个性化

- 主题：浅色 / 深色 / 跟随系统；跟随系统时监听系统深浅色变化并实时广播到所有窗口
- AI 模型配置跨窗口共享（原生 preferences）；设置页与桌面版同源，包含语言、媒体权限、性能档位、隐私、AI、工作流文档导出等选项（部分桌面专属项以系统能力为准）
- 全套「液态玻璃」UI 与桌面版保持同一套页面

### AI 模型支持

- 支持 **OpenAI / Anthropic / Ollama / 自定义** API 格式，预设并识别 DeepSeek、智谱 GLM、Kimi、Google Gemini、通义千问、华为盘古、MiniMax 等品牌
- API Key 仅保存在本机原生 preferences，AI 请求由 ArkWeb 直接发往你配置的端点，不经过第三方服务器
- AI 助手 / SOLO / 扩展编辑器 / 图片编辑器共享同一套模型配置，图片编辑器面板内可直接切换

### 兼容与生态

- 全部离线资源（2300+ 个文件、约 130 MB）内置在 HAP 中：编辑器、素材库、扩展、Addon、扩展编辑器（Monaco）、AI 助手、图片编辑器等页面离线可用
- 素材 CDN（`assets.scratch.mit.edu` / `cdn.assets.scratch.mit.edu`）与扩展域名（`extensions.turbowarp.org` / `extensions.neowarp.org`）的请求由原生拦截层映射回本地 rawfile，断网也能正常加载项目素材与扩展

---

## 文件格式与系统关联

在文件管理器中对以下文件选择「打开方式 → NeoWarp」即可拉起应用（自定义 UTD 类型 + `viewData` 技能）：

| 扩展名 | 说明 | 鸿蒙版支持 |
| --- | --- | --- |
| `.sb3` | Scratch 3 项目 | 打开 / 保存；支持系统级「打开方式」关联 |
| `.np1` | NeoWarp 项目 | 打开；支持系统级「打开方式」关联 |
| `.viewsb3` | NeoWarp 只读项目 | 以只读方式打开；支持系统级「打开方式」关联 |
| `.js` | NeoWarp 扩展 | 扩展编辑器打开、接续与碰一碰收发；支持系统级「打开方式」关联 |
| `.npnp` | NeoWarp 加密项目 | 打开（输入密码解密）/ 加密保存；支持系统级「打开方式」关联 |

---

## 架构与安全

- **虚拟域名 + 全量拦截**：所有页面以 `https://neowarp.local` 加载，子资源经 `onInterceptRequest` 映射回 `rawfile/neowarp/**`；`data:` / `blob:` 交回内核；素材与扩展域名映射到本地文件；其余外部请求（AI 端点等）按需放行真实出网
- **最小权限**：`module.json5` 仅声明 `INTERNET`、`GET_NETWORK_INFO`、`GET_WIFI_INFO`、`CAMERA`、`MICROPHONE`、`DISTRIBUTED_DATASYNC`；摄像头 / 麦克风在项目实际使用时按需申请
- **显式桥接白名单**：`ALLOWED_BRIDGE_METHODS` 列出全部可调用原生方法，显式 `switch` 分派、零反射、零 `any`；错误统一为 `BridgeEnvelope`；单次桥调用 2 MB 上限，大文件走分片与沙箱虚拟端点
- **数据本地化**：项目经系统文件选择器读写（原子写入），同时保留沙箱副本用于接续与碰一碰；素材缓存、最近项目、AI 模型配置均保存在应用沙箱与原生 preferences 中
- **本地服务安全**：协作复刻桌面版 v3 认证与签名协议；接续仅接受私网来源、令牌常数时间比较并 10 分钟过期、原生确认框双向确认、SHA-256 校验通过才落盘

---

## 设备与系统要求

- **系统**：HarmonyOS 7（API 26），`compatibleSdkVersion` / `compileSdkVersion` / `targetSdkVersion` 均为 `26.0.0`
- **设备类型**：`phone`、`tablet`、`2in1`，并适配阔折叠与三折叠的展开 / 折叠形态
- **架构差异**：
  - **2in1 PC**：设置、编辑器、AI 助手等独立功能以 OS 级子窗口呈现（系统标题栏、可拖动缩放、可最大化）
  - **手机 / 平板 / 折叠屏**：功能窗口以应用内全屏页面呈现并带返回条，返回可编辑窗口前提示未保存；隐藏系统状态栏 / 导航条实现沉浸式全屏
- 折叠切换、窗口尺寸变化只更新性能调度快照，不重建 Web 组件；进入后台时挂起渲染与轮询，内存水位回调主动收缩素材缓存

---

## 下载与安装

请前往项目的 [Releases](https://github.com/NeoWarpEditor/NeoWarp-for-HarmonyOS/releases) 页面下载 `.hap` 安装包，或按下方「从源码构建」自行编译。 HAP 需要华为开发者证书与 Profile 签名；仓库内置的签名脚本使用 HarmonyOS SDK 自带的 OpenHarmony 本地 CA，仅用于本地调试。

---

## 相关版本

- **NeoWarp（Windows / macOS / Linux）**：[NeoWarpEditor/NeoWarp](https://github.com/NeoWarpEditor/NeoWarp)
- **NeoWarp for Android**：[NeoWarpEditor/NeoWarp-for-Android](https://github.com/NeoWarpEditor/NeoWarp-for-Android)
- **NeoWarp for HarmonyOS**：[NeoWarpEditor/NeoWarp-for-HarmonyOS](https://github.com/NeoWarpEditor/NeoWarp-for-HarmonyOS)（本仓库）

---

## 从源码构建

前置：安装 DevEco Studio 与 HarmonyOS SDK API 26（Hvigor 6.26.4 / `ohpm`）。

```bash
ohpm install
hvigorw assembleHap --mode module -p product=default -p buildMode=release
```

> Windows 下请使用 `hvigorw.bat`，或直接在 DevEco Studio 中打开工程执行 **Build → Build Hap(s)**。输出位于 `entry/build/default/outputs/default/`。
> 真机安装前需在 DevEco Studio 的 Signing Configs 中配置自动签名或手动签名，然后 `hdc install <签名后的 .hap>`。

仓库附带的辅助脚本：

| 命令 | 说明 |
| --- | --- |
| `node scripts/prepare_offline.mjs --source <NeoWarp 源码目录>` | 将 NeoWarp 的 Web 构建产物（`dist-web`）组装进 `rawfile/neowarp`：注入 CSP 与 `harmony-bridge.js`、Brotli 预解压、生成 `asset-manifest.json` 与 `offline-manifest.json` |
| `node scripts/import_library.mjs` | 从本地 NeoWarp 的 `dist-library-files` 导入 Scratch 素材库并刷新校验清单 |
| `node scripts/sync_upstream_modules.mjs --ref <dist-web 参照目录>` | 将上游对 AI 助手、桌面设置、扩展编辑器的更新同步进鸿蒙版 rawfile |
| `node scripts/verify_window_bridge.mjs` | 无需真机：在 Node 中加载真实 `harmony-bridge.js`，断言独立窗口全部走原生子窗口桥、跨窗口 RPC 镜像广播 |
| `node scripts/build_hap.mjs` | 生成开发态归档（仅用于结构校验，不含 `modules.abc` / `resources.index` / 签名，不可安装） |
| `node scripts/sign_hap.mjs` | 用 HarmonyOS SDK 自带的 OpenHarmony 本地 CA 对 hvigor 产物做本地签名 |
| `node scripts/verify_final.mjs` | 对真实签名的 HAP 做条目、资源、权限等校验 |

> `prepare_offline.mjs`、`import_library.mjs`、`sync_upstream_modules.mjs`、`sign_hap.mjs`、`verify_final.mjs` 中的默认路径（如 `/workspace/NeoWarp`、`/opt/harmony/command-line-tools`）来自作者的 Linux 构建环境，在本机运行前请按实际路径调整。

---

## 项目结构

```
├── AppScope/                    # 应用级配置（bundleName: org.neowarp.harmony）与图标
├── entry/                       # entry 模块
│   ├── build-profile.json5      # API 26 / Stage 模式模块配置
│   └── src/main/
│       ├── module.json5         # 权限、文件关联（viewData）、设备类型
│       ├── ets/
│       │   ├── entryability/    # EntryAbility：Web 引擎预热、窗口 / 折叠 / 前后台 / 内存监听、文件关联拉起
│       │   ├── pages/           # Index 主窗口（纯 ArkWeb）、SubWindow 子窗口页面
│       │   ├── bridge/          # HarmonyBridge 请求拦截与 JS 桥、NativeServices 原生服务分发
│       │   ├── collab/          # 局域网协作协议 v3（服务端、客户端、加密、策略、帧解析）
│       │   ├── handoff/         # 接续协议 v1（HTTP 服务器、扫码客户端、管理器）
│       │   ├── share/           # 鸿蒙碰一碰 / 隔空传送（Share Kit）
│       │   ├── window/          # 子窗口管理器（2in1 OS 子窗口 / 平板手机页面栈）
│       │   └── common/          # 白名单常量、设备形态、性能调度、窗口总线
│       └── resources/
│           ├── rawfile/neowarp/ # 离线站点：gui、ai、image-editor、extension-editor、extensions、library…
│           └── rawfile/arkdata/ # 自定义 UTD 文件类型声明
├── scripts/                     # 离线资源组装、素材导入、上游同步、构建 / 签名 / 验证脚本
└── hvigor/                      # Hvigor 构建配置
```

---

## 已知限制

- **`.viewsb3`**：支持以只读方式打开，不支持在鸿蒙版生成只读分享文件
- **桌面专属能力**：打包器（Packager）、扩展文档、自动更新检查、Discord Rich Presence 等桌面版功能未包含在鸿蒙版中
- **手机预览**：鸿蒙版通过局域网接续服务提供二维码查看 / 下载最近保存的项目，不是桌面版的公网实时舞台串流
- **设置页**：与桌面版同源，部分桌面专属选项在鸿蒙上不生效或以系统能力为准

---

## 致谢

- [TurboWarp / desktop](https://github.com/TurboWarp/desktop) — 上游提供的基础能力
- [TurboWarp / scratch-gui](https://github.com/TurboWarp/scratch-gui) — 编辑器界面
- [TurboWarp / extensions](https://github.com/TurboWarp/extensions) — 扩展生态
- [Scratch Team](https://scratch.mit.edu) — 创造了 Scratch
- [HarmonyOS / ArkWeb / ArkUI](https://developer.huawei.com/consumer/cn/harmonyos/) — 原生运行环境与系统能力

---

## 许可证

本项目基于 **GNU General Public License v3.0** 发布，详见 [LICENSE](./LICENSE) 文件。

---

## 联系

- GitHub：[NeoWarpEditor/NeoWarp-for-HarmonyOS](https://github.com/NeoWarpEditor/NeoWarp-for-HarmonyOS)
- 桌面版：[NeoWarpEditor/NeoWarp](https://github.com/NeoWarpEditor/NeoWarp)
- 官网：[np.sy1.top](https://np.sy1.top)
- QQ 交流群：**517453896**

> 如果你发现了 Bug 或有功能建议，欢迎提交 Issue 或 Pull Request，或加入 QQ 群与作者直接交流。

## Star History

<a href="https://www.star-history.com/?repos=NeoWarpEditor%2FNeoWarp-for-HarmonyOS&type=date&legend=top-left">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=NeoWarpEditor/NeoWarp-for-HarmonyOS&type=date&theme=dark&legend=top-left" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=NeoWarpEditor/NeoWarp-for-HarmonyOS&type=date&legend=top-left" />
   <img alt="Star History Chart" src="https://api.star-history.com/chart?repos=NeoWarpEditor/NeoWarp-for-HarmonyOS&type=date&legend=top-left" />
 </picture>
</a>
