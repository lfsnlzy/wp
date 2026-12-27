# R2 文件管理 + WebDAV

## 绑定与变量

| 名称 | 类型 | 必需 | 说明 |
|---|---|---|---|
| `BUCKET` | R2 存储桶绑定 | 是 | 变量名必须是 `BUCKET` |
| `PASSWORD` | 环境变量 / Secret | 是 | 管理密码；同时作为 WebDAV 用户名和密码 |
| `PUBLIC` | 环境变量 | 否 | R2 公开访问基址，如 `https://pub-xxx.r2.dev` 或自定义域名；用于“复制 R2 链接” |

`PASSWORD` 缺失时所有请求返回 404。密码建议使用可打印 ASCII，不要包含 `/ \ : ? # & %`，不要设为 `dav`（否则会和 WebDAV 路径冲突）。建议 12 位以上。

## 部署

- Workers：新建 Worker，删除默认代码，粘贴 `worker.js` 全部内容，保存并部署；在设置里绑定 `BUCKET`，添加 `PASSWORD`（和可选的 `PUBLIC`）。
- Pages：把 `_worker.js` 放到 Pages 项目根目录上传部署；同样在 Pages 设置里配置绑定和变量。

不需要 KV、D1、Durable Object，也没有构建步骤。

## 访问地址

| 地址 | 说明 |
|---|---|
| `https://域名/密码` | 管理页面，列出 R2 根目录文件 |
| `https://域名/密码?up` | 上传 API（页面内使用；`PUT`，原始文件流，`X-Filename` 为 URL 编码的文件名） |
| `https://域名/密码?del=文件名` | 删除（页面内使用；`POST`） |
| `https://域名/文件名` | 公开直链，不需要密码，不强制下载 |
| `https://域名/dav` | WebDAV 入口，账号和密码都填 `PASSWORD` |
| `https://域名/` | 404 |

## WebDAV

- 客户端地址填 `https://域名/dav`，用户名和密码都填 `PASSWORD`。
- 只支持根目录下的文件：`OPTIONS`、`PROPFIND`、`GET`、`HEAD`、`PUT`、`DELETE`、`LOCK`、`UNLOCK`。
- 不支持创建目录、复制、移动、子目录；WebDAV 路径带多级目录会返回 400。

## 注意

- 只管理 R2 根目录下的文件，不支持目录。列表单次最多 1000 个文件。
- 文件名支持中文（UTF-8）：管理页、上传、公开直链、删除、WebDAV 都会正确编码/解码。
- 文件名不能叫 `dav`，也不能等于密码；文件名不能含 `/` 或 `\`，不能是 `.`、`..`，长度不超过 1024 字节。
- 根路径、错误路径、缺失 `PASSWORD` 或 `BUCKET` 未绑定都直接返回 404，不输出错误详情。
- 公开直链是公开的；`PUBLIC` 指向的 R2 公开地址也是公开的。
- 公开直链、WebDAV 下载支持断点续传（单段 `Range`，返回 `206` 和 `Content-Range`；支持 `If-Range` 校验 ETag / 修改时间；越界返回 `416`）。
- 上传/下载流式传输；单文件大小受 Cloudflare Worker 请求体限制（免费 / Pro 100MB，Business 200MB），升级 Workers 付费不会提高。
- 密码在 URL 路径中，会进入浏览器历史和 Cloudflare 日志，请使用强密码。
