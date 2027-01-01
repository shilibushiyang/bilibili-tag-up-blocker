# B站标签与UP主屏蔽 · 去广告版

在本地隐藏哔哩哔哩（B站）中带有指定**标签**或 **UP 主**的视频，屏蔽创作激励、分区引流卡片，并内置轻量**广告拦截**（信息流 / 播放页 / 浮窗）。所有规则只保存在浏览器本机，不写 B 站黑名单、不登录、不收集也不上传任何数据。

适用于 Microsoft Edge / Chrome 等 Chromium 浏览器（Manifest V3，最低 Chromium 105）。

> 免费开源项目，**禁止倒卖或付费出售**（见 [LICENSE](LICENSE)，PolyForm Noncommercial 1.0.0）。如果你是在付费渠道买到这份代码，说明你被骗了。

## 功能

- **屏蔽标签**：输入标签回车即生效（如 `流水`），药丸样式、可二次编辑，支持 `/正则/` 模糊匹配。
- **屏蔽 UP 主**：按 UP 主名或 UID 隐藏其全部视频，忽略大小写与多余空白。
- **屏蔽分区引流卡片**：首页推荐流里封面带「课堂 / 综艺 / 直播 / 番剧 / 国创 / 电视剧 / 纪录片 / 漫画」等角标的卡片整卡隐藏。
- **屏蔽创作激励类视频**（附带「蓝色话题活动也屏蔽」子开关）：标题 / 话题命中激励关键词的推广向视频隐藏。
- **广告拦截**（去广告版专属）：自写的 `domain##selector` 外观过滤规则引擎 + 50 条内置 B 站规则，分信息流广告、播放页广告、浮窗广告三类，可分别开关；覆盖新首页信息流广告卡（按结构识别）、首页滚动大屏轮播 `.recommended-swipe`、播放页视频下方推广横幅 `.promo-banner`、播放页广告位、右下角浮窗等。
- **总开关**：弹窗右上角电源图标，一键停用并还原页面，配置保留。
- **免刷新补注入**：重载扩展后已打开的 B 站页面，点一下图标即可生效，无需刷新。

## 截图

![弹窗总览](docs/screenshot-1280x800.png)

| 首页（功能示意） | 搜索页（功能示意） | 弹窗与设置 |
| --- | --- | --- |
| ![首页功能示意](docs/screenshot-home.png) | ![搜索页功能示意](docs/screenshot-search.png) | ![设置](docs/screenshot-settings.png) |

> 首页与搜索页为抽象功能示意图（占位卡片，非 B 站真实页面截图）。

## 安装

**Microsoft Edge 加载项商店**：<https://microsoftedge.microsoft.com/addons/detail/ienimieipfcgabdeadjfpgdingafinpg>（商店当前上架 v0.4.1；v0.4.2 更新已提交审核，通过后商店会自动更新）。

**从 GitHub 安装（免商店）**

1. 打开 `edge://extensions`（Chrome 为 `chrome://extensions`），开启「开发人员模式」。
2. 点「加载解压缩的扩展」，选择 `extension-adblock/` 目录；或下载 Releases 里的 `bilibili-tag-up-blocker-adblock-vX.Y.Z.zip` 解压后加载。
3. 打开 B 站页面，点浏览器右上角插件图标打开面板。

> 仓库里的 `extension/` 是不含广告拦截的**主版本**（v0.2.4，仅保留作对照与测试基准，不再迭代）；对外发布、提交商店的是 `extension-adblock/` 去广告版。

## 使用

弹窗自上而下：吸顶栏（标题 + 右上角电源图标总开关）→ 屏蔽标签 → 屏蔽 UP 主 → 屏蔽分区引流 → 屏蔽创作激励 → 广告拦截 → 吸底栏（本页实时统计 + 立即重扫按钮 + 清空全部）。

- 添加标签：输入后点「添加」或按回车；点药丸文字可编辑，`×` 变 `✓` 后确认。
- 点「清空全部」会恢复默认配置（标签、UP、各开关与广告拦截开关一并重置）。
- 总开关关闭后弹窗置灰，已打开的页面立刻还原所有隐藏内容；再开即恢复。

## 隐私与权限

- 权限只用 `storage`（本机保存配置）、`activeTab`（点图标时获取当前标签页）、`scripting`（重载扩展后给已打开的 B 站页面补注入脚本），不申请任何站点常驻权限。
- 仅在 `www.bilibili.com`、`search.bilibili.com`、`space.bilibili.com`、`t.bilibili.com` 注入内容脚本。
- 为识别视频的标签/话题，内容脚本会携带你当前 B 站登录态请求 B 站公开接口 `api.bilibili.com/x/web-interface/view/detail/tag?bvid=…`，结果只缓存在本机存储（最多 1500 条、7 天过期）；不向任何第三方发送数据。
- 完整说明见 [隐私政策](https://shilibushiyang.github.io/bilibili-tag-up-blocker/privacy.html)（源码 `docs/privacy.html`）。

## 已知限制

- 规则依赖 B 站现行页面结构：B 站改版后可能漏拦或误拦，可在弹窗关闭对应广告分类，或提 Issue 反馈。
- 标签为精确匹配（`/正则/` 可模糊）；首页 / 搜索页只对进入视口附近的卡片按需查标签，滚动后会有短暂延迟。
- 仅做元素隐藏，不拦截网络请求；不支持远程订阅规则。
- 仅在未登录态做过完整自动化验证，登录后页面结构若不同可能需补充选择器。
- 本项目与哔哩哔哩官方无关，「B站 / 哔哩哔哩」商标归其权利人所有；请勿将本项目用于任何商业用途。

## 开发与测试

需要 Node.js 与 Chromium 内核浏览器（e2e 使用无头 Edge，默认路径 `C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`，可用环境变量 `EDGE_PATH` 指定）。

```powershell
node tests\unit-rules.test.mjs          # 主版本规则引擎单测 13/13
node tests\unit-rules-adblock.test.mjs  # 去广告版单测 18/18（含 i18n 断言）
node tests\e2e-cdp.mjs                  # 无头 Edge 端到端·主版本 60/60（需联网）
node tests\e2e-adblock-cdp.mjs          # 无头 Edge 端到端·去广告版 59/59（需联网）
```

```text
extension-adblock/       去广告版扩展源码（商店 / 发布版，v0.4.2）
extension/               主版本源码（v0.2.4，不含广告拦截，仅对照）
tests/                   单元测试与无头浏览器端到端测试
docs/                    项目主页、隐私政策、截图与开发记录
store-assets/            商店上架文案与图片素材（不入 Git）
```

## English Summary

**Bilibili Tag & UP Blocker · Ad-Free** — a free, open-source MV3 browser extension that hides Bilibili videos by tag or uploader locally and filters feed, watch-page and floating ads. No tracking, no data collection, everything stays in local browser storage. Licensed under PolyForm Noncommercial 1.0.0: personal use, modification and sharing are welcome; **selling or any commercial use is not allowed**.

## 参考与致谢

本项目全部源码为自行编写，`extension-adblock/` 与 `extension/` 中不包含下列任何项目的代码或规则库。以下公开资料与开源项目仅作为语法、思路与 B 站页面结构的参考，在此致谢：

**广告拦截（去广告版）**

- **Adblock Plus / AdGuard 外观过滤语法** —— `domain##selector`、`#@#` 例外等公开写法（[ABP 过滤语法文档](https://help.eyeo.com/adblockplus/how-to-write-filters)）；`core/adfilters.js` 为自写的轻量解析子集。
- **[AdGuard Filters Registry](https://github.com/AdguardTeam/FiltersRegistry)**（AdGuard Chinese，LGPL-3.0）、**[EasyList China](https://github.com/easylist/easylistchina)**（GPLv3 / CC BY-SA 3.0）、**[CJX's Annoyance List](https://github.com/cjx82630/cjxlist)** —— 仅交叉核对公开列表中明确、结构性的 B 站广告位类名；因许可证与误伤风险，**未拷贝任何规则列表**，内置 50 条规则由本项目在 B 站实测后自行整理。
- **[bilibili-cleaner](https://github.com/festoney8/bilibili-cleaner)**（MIT）、**[BiliBlockFusion](https://github.com/BRaysMK/BiliBlockFusion)**（Apache-2.0）、**[biliHoyoFairy](https://github.com/gendu-amd/biliHoyoFairy)**（MIT）—— 参考其识别 B 站广告位、首页大图活动轮播（`.recommended-swipe`）整块隐藏的做法。

**标签 / UP 主屏蔽（主版本）**

- **[biliHoyoFairy](https://github.com/gendu-amd/biliHoyoFairy)**（MIT）、**[bilibili-cleaner](https://github.com/festoney8/bilibili-cleaner)**（MIT）、**[BiliBlockFusion](https://github.com/BRaysMK/BiliBlockFusion)**（Apache-2.0）—— 参考其分层架构（接口查询 + DOM 兜底）、选择器登记表与模块化配置的思路。
- **[bilibili_blocked_videos_by_tags](https://github.com/tjxwork/bilibili_blocked_videos_by_tags)**、**[bilibili-search-purify](https://github.com/houliabc/bilibili-search-purify)**、**[bilibili-1-click-blocker](https://github.com/codertesla/bilibili-1-click-blocker)** 等 —— 仅作功能与交互调研参考，未复制代码。

更详细的调研与取舍记录见 [`docs/开发记录.md`](docs/开发记录.md)。

## 许可

[PolyForm Noncommercial 1.0.0](LICENSE) © 2026 shilibushiyang — 允许个人与非商业用途使用、修改、分发（须保留许可与版权声明）；禁止任何商业使用，包括收费出售、付费墙、付费代装/代改以牟利等。如需商业授权请联系作者。