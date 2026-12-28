# 山竹智能体 Obsidian 插件

山竹智能体四个业务插件的公开发布与自动更新仓库；更新器由山竹智能体插件自动同步。

## 当前版本 5.4.27

在「设置 → 山竹插件更新」里点「检查更新」，完成手头任务后再点「立即更新」。原有付费模型和历史对话会保留。

1. 首次更新后，山竹会在后台准备免费 Agent。每台电脑只下载相应版本的 [OpenCode 2.6.7](https://github.com/anomalyco/opencode/releases/tag/v2.6.7)，约 109–126 MB。请预留约 600 MB 可用空间。已安装且校验通过的电脑会跳过下载。
2. 看到「免费 Agent 已就绪」后，打开 Agent。尚未配置模型的用户可直接发消息。已有配置的用户可在模型菜单中选择「免登录 · OpenCode」，或选择「免费 · FreeAI」完成授权。
3. 若下载中断，保持联网，山竹会自动重试。也可以点击输入框上方的提示继续。无需解压、运行脚本或手动安装。

免费模型由第三方提供，需要联网。请勿提交敏感内容。可用性及用量限制由服务方决定。支持 Apple 芯片和 Intel Mac，以及 Windows x64 和 ARM64 的 OpenCode 运行程序。[OpenCode 许可](./OpenCode-2.6.7-LICENSE.txt)

当前套件使用 [latest-v2.json](./latest-v2.json)，客户端从 Gitee 获取更新并校验 SHA-256。旧版迁移入口 `latest.json` 继续保留。

发布包不包含用户的 `data.json`、API Key、Cookie、操作日志和 Python 缓存。

---

## 深入学习与交流

如果想要深入学习、研究或者交流，可以扫描下方二维码添加我。

<img src="./contact-qr.png" alt="微信二维码" width="269" height="269">
