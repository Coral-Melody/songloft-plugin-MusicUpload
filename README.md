# Songloft 音乐上传插件

[![Release](https://img.shields.io/github/v/release/Coral-Melody/songloft-plugin-MusicUpload)](https://github.com/Coral-Melody/songloft-plugin-MusicUpload/releases)
[![License](https://img.shields.io/github/license/Coral-Melody/songloft-plugin-MusicUpload)](LICENSE)
[![Songloft Plugin](https://img.shields.io/badge/Songloft-plugin-3b6cf6)](https://github.com/songloft-org/songloft)

从本机选择音乐文件，上传到 Songloft 服务器的 `music://` 音乐目录，并自动扫描入库、更新目录对应的自动歌单。

## 功能

- 浏览服务器 `music://` 音乐目录，单选一个目录作为上传路径（点击目录可进入子目录）
- 从本机多选歌曲文件，或把文件夹拖进页面
- 分片上传，显示整体进度与当前文件进度
- 上传完成后自动等待文件稳定并触发扫描，仅扫描上传目录
- 上传成功后自动清空本机文件列表
- 大于 6MB 的文件自动分片，并通过系统命令合并，突破插件 `fs` 单文件 10MB 写入限制
<img width="1572" height="949" alt="image" src="https://github.com/user-attachments/assets/5fe20c01-303d-4057-a86e-f812b43be704" />

## 安装

任选其一：

1. **后台上传**：Songloft「插件管理」页选择 `dist/music-uploader.jsplugin.zip`
2. **目录放置**：把 zip 解压或把 `.jsplugin.zip` 放进服务器 `data/jsplugins/`，重启后自动扫描
3. **开发模式**：`npm run dev`（需要本地 Node.js 环境）

安装后在插件管理页启用。页面入口：

```text
/api/v1/jsplugin/music-uploader/
```

### 通过插件源订阅

在 Songloft「设置 → JS 插件管理 → 插件商店 → 管理订阅源」中添加：

```text
https://raw.githubusercontent.com/Coral-Melody/songloft-plugin-MusicUpload/main/registry.json
```

之后可在插件商店中浏览、安装和更新本插件。

## 使用

1. **选择 Songloft 上传目录**
   - 在卡片 1 逐级进入目录，勾选目标目录前的单选框
   - 点击目录名进入下一级；没有子文件夹的目录点击后不会跳转
2. **选择本机歌曲**
   - 点击「选择本机歌曲文件」多选，或直接拖拽文件夹到虚线区域
   - 在文件列表中勾选要上传的歌曲
3. **开始上传**
   - 点击「开始上传」，期间目录选择与文件勾选会被冻结
   - 上传完成后等待约 12 秒（规避扫描的 10 秒文件稳定检测），随后自动扫描入库
   - 入库后，目录对应的**自动创建歌单**会更新歌曲数量

## 权限说明

| 权限 | 用途 |
| --- | --- |
| `fs` | 在插件数据目录暂存上传分片 |
| `fs:music` | 读取/写入服务器 `music://` 音乐目录 |
| `command` | 大于 6MB 的文件分片合并（`sh cat` / `cmd copy /b`） |

> 若服务器未授予 `command` 权限，仅能上传 ≤6MB 的单分片文件。

## 目录结构

```text
.
├── plugin.json        插件清单（entryPath、权限、图标、哈希）
├── package.json       构建脚本与工具链依赖
├── tsconfig.json      TypeScript 配置
├── src/
│   └── main.ts        QuickJS 后端：目录浏览、分片接收、合并落盘
├── static/
│   ├── index.html     页面结构（3 张卡片）
│   ├── css/style.css  页面样式（浅色/深色）
│   ├── js/app.js      前端逻辑：目录单选、多选上传、进度、扫描
│   └── icon.svg       插件图标
└── dist/              构建产物（不提交仓库）
```

## 本地开发

```bash
npm install
npm run dev      # 构建 + 上传 + 热重载
npm run build    # 生成 dist/music-uploader.jsplugin.zip
```

构建流程：`esbuild` 打包 `src/main.ts` → `jsc` 编译字节码 → 静态资源内容哈希 → 写入 `entryHash`/`zipHash` → 打包 zip。

## 注意事项

- 插件 `fs` 单文件写入上限为 10MB；本插件以 6MB 分片上传，大文件通过 `command` 合并。
- 上传后扫描使用目录级定向扫描（`POST /api/v1/scan` 的 `paths` 参数）；服务器版本不支持时会退化为全库扫描。
- 只有 Songloft **自动创建**的目录歌单会随扫描更新；手工创建的歌单不会自动加入新歌。
- 上传目录不能包含 `..`；文件名会自动清理非法字符，重名自动追加序号。

## License

Apache-2.0
