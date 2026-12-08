# 发布到 GitHub 与 DSH 社区索引

DSH 没有官方插件市场。所谓「上架」，指进入社区索引 **awesome-dsh-plugin**——dsh-market 面板的「插件市场」和官方「发现」页读的都是它。

收录条件（自动检查）：仓库根有 `dsh.bundle`、真实可用代码、仓库创建满 1 天、加 `dsh-plugin` topic、描述属实。

## 0. 先把占位地址换掉

`package.json` 里的 `YOUR_GITHUB_USER` 必须换成你的 GitHub 用户名，否则 npm 包和仓库关联不上：

```bash
# 在仓库根执行（把 <你的用户名> 换成实际值）
node -e "
const fs=require('fs');const p=JSON.parse(fs.readFileSync('package.json','utf8'));
const u='<你的用户名>', repo='dsh-baidu-backup';
p.repository.url='git+https://github.com/'+u+'/'+repo+'.git';
p.homepage='https://github.com/'+u+'/'+repo+'#readme';
p.bugs.url='https://github.com/'+u+'/'+repo+'/issues';
fs.writeFileSync('package.json',JSON.stringify(p,null,2)+'\n');
"
git add package.json && git commit -m "chore: point repository metadata at the real repo"
```

## 1. 推到 GitHub

先在 GitHub 网页建一个 **public** 空仓库 `dsh-baidu-backup`（不要勾选 README/License），然后：

```bash
git remote add origin https://github.com/<你的用户名>/dsh-baidu-backup.git
git push -u origin main
```

推送后到仓库 **About** 里加 topic：`dsh-plugin`（点齿轮 → Topics）。

## 2. 发到 npm

```bash
npm login                                    # 浏览器登录
npm publish                                  # 包名 dsh-baidu-backup 未被占用
```

发布后核对产物（新包名有时先只留一个占位版）：

```bash
npm view dsh-baidu-backup dist-tags.latest   # 应等于 1.1.0
npm view dsh-baidu-backup dist.tarball       # 该地址应能下载
```

若镜像滞后（国内默认走 npmmirror），触发一次同步：

```bash
curl -X PUT https://registry.npmmirror.com/dsh-baidu-backup/sync
```

## 3. 提 PR 进社区索引

目标仓库：<https://github.com/awesome-dsh-plugin/awesome-dsh-plugin>

新增**一个文件**：`data/plugins/<owner>__<repo>.yml`，例如 `data/plugins/yourname__dsh-baidu-backup.yml`：

```yaml
url: https://github.com/yourname/dsh-baidu-backup
name: yourname/dsh-baidu-backup
category: tools
description:
  en: Backs up the DSH data directory and any chosen folders to Baidu Netdisk, with a settings panel, three agent tools, full/light scan modes and scheduled runs.
  zh: 把 DSH 数据目录与自选文件夹备份到百度网盘，带设置面板、三个 agent 工具、全量/轻量模式与定时备份。
icon: https://raw.githubusercontent.com/yourname/dsh-baidu-backup/main/assets/icon-180.png
```

要点：

- 文件名必须等于 `url` 推出的 slug：`owner__repo.yml`。
- `category` 只能是这些之一：`agi ui usage theme model identity session memory tools wsl browser vision voice docs skill workflow git notify dev security remote market fun`。本插件选 `tools`。
- 描述只写功能，不带营销词；**必须与代码一致**（这里写的三个工具、两种模式、定时都必须真实存在）。
- 描述里出现 `: `（冒号加空格）要加引号。
- 一个 PR 最多 3 条。
- 可选 `screenshots.json`（放在仓库根，1–8 张图，相对路径）让市场详情页展示截图。

本仓库已备好模板：[`market/awesome-dsh-plugin.yml`](../market/awesome-dsh-plugin.yml)。

## 4. 收录之后

- 合并后网站自动重建，dsh-market 面板与「发现」页即可搜到。
- 之后发新版只需 `npm publish`；条目里的版本号由索引站自动抓取，不用改。
- 条目内容（描述、分类、图标）改动需再提一次 PR。

## 常见被拒原因

- 只声明 `dsh.client`、没有 `dsh.bundle` → 装不上，直接红叉。
- 仓库创建不足 1 天。
- 没加 `dsh-plugin` topic。
- 描述夸大，与代码对不上。