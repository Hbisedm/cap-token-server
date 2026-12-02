# cap-token-server

请求一个 HTTP 接口，返回 `cap.rainyun.cn` 的 `cap_token`。

```
GET http://127.0.0.1:8787/token
→ {"cap_token":"d70bd4ba88:9deb1e3d68c449a7:b279f7ac76a37040493cf42a12fba3","expires":1796184317765}
```

## 原理

Cap 的 format-2 挑战包含两类子挑战：

- `hashwx`：抗 GPU 的工作量证明，需要运行 Cap 自带的 WASM。
- `instrumentation`：服务端下发一段压缩/混淆的探测脚本，必须真实执行后把 `state` 和指纹数据提交回来。`state` 由 JWT 内加密的 binding 和提交的数据共同决定，无法离线伪造。

所以服务用一个真实的 Chromium（Playwright）加载官方 `cap-widget`，由它完成求解和 redeem，再把结果通过 HTTP 返回。`hashwx` 求解约 1 秒。

服务端不直接访问 Cap 的接口，而是让页面直接请求 `https://cap.rainyun.cn`，避免 CORS 和指纹偏差。页面本身通过 Playwright 路由拦截，从 `HARNESS_ORIGIN`（默认 `https://www.rainyun.com`，Cap 服务的 CORS 白名单内）提供，不产生真实网络请求。

## 运行

```bash
npm install
# 需要系统 Chrome，或者设置 BROWSER_CHANNEL=chromium 并安装 Playwright 浏览器
npm start
```

默认监听 `127.0.0.1:8787`。

## 接口

| Method | Path | 说明 |
|---|---|---|
| GET/POST | `/token`、`/get_token`、`/` | 求解并返回新 token |
| GET | `/healthz` | 健康检查 |

返回：

```json
{ "cap_token": "d70bd4ba88:...:...", "expires": 1796184317765 }
```

求解串行执行（同一时间一个浏览器页面），并发请求会排队；`expires` 为 redeem 服务端给出的过期时间（约 2 小时）。

## 配置（环境变量）

| 变量 | 默认值 | 说明 |
|---|---|---|
| `PORT` | `8787` | 监听端口 |
| `HOST` | `127.0.0.1` | 监听地址；对外提供时改成 `0.0.0.0` |
| `CAP_BASE` | `https://cap.rainyun.cn` | Cap 服务地址 |
| `SITEKEY` | `d70bd4ba88` | 站点 key |
| `HARNESS_ORIGIN` | `https://www.rainyun.com` | 页面来源，必须在 Cap 的 CORS 白名单内 |
| `USER_AGENT` | Chrome/158 Windows UA | 浏览器 UA |
| `WORKER_COUNT` | `8` | hashwx worker 数量 |
| `SOLVE_TIMEOUT_MS` | `90000` | 单次求解超时 |
| `RETRIES` | `2` | 失败重试次数 |
| `RECYCLE_EVERY` | `300` | 每 N 次求解重建页面，0 关闭 |
| `BROWSER_CHANNEL` | `chrome` | Playwright channel，可改 `chromium` |

## 部署

### Docker（推荐）

```bash
docker compose up -d --build
curl http://127.0.0.1:8787/token
```

镜像基于 `mcr.microsoft.com/playwright:v1.65.2-noble`，自带 Chromium，`BROWSER_CHANNEL=chromium` 使用镜像内浏览器。`shm_size` 已调大，避免容器内 Chrome 崩溃。

内网服务器部署：

```bash
# 本机打包（排除 node_modules）
tar czf cap-server.tgz --exclude node_modules --exclude .git -C /home/sam/code cap_server

# 传到服务器
scp cap-server.tgz user@192.168.1.10:/tmp/

# 服务器上
sudo mkdir -p /opt/cap_server
sudo tar xzf /tmp/cap-server.tgz -C /opt
cd /opt/cap_server
sudo docker compose up -d --build
sudo docker compose ps
sudo docker compose logs -f
```

只监听内网网卡（推荐）：

```bash
BIND_IP=192.168.1.10 docker compose up -d
```

从内网其他机器验证：

```bash
curl http://192.168.1.10:8787/token
```

注意 Docker 发布端口会绕过 ufw 默认规则，用 `DOCKER-USER` 链或只绑定内网 IP 来限制来源。首次构建需要拉取 Playwright 镜像（约 1.5 GB）和 npm 依赖，服务器需能访问外网。

### systemd（裸机）

服务器需安装 Node 22+ 和 Google Chrome：

```bash
# Debian/Ubuntu 示例
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo bash -
sudo apt install -y nodejs google-chrome-stable

sudo useradd -r -m -d /opt/cap_server cap
sudo cp -r . /opt/cap_server
cd /opt/cap_server && sudo npm ci --omit=dev && sudo chown -R cap:cap /opt/cap_server

sudo cp cap-token-server.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now cap-token-server
journalctl -u cap-token-server -f
```

### 对外暴露

服务本身无鉴权。对公网开放时至少加一层防护，例如 Nginx Basic Auth 或仅允许内网/VPN 访问：

```nginx
location /token {
    auth_basic "cap";
    auth_basic_user_file /etc/nginx/.htpasswd;
    proxy_pass http://127.0.0.1:8787;
}
```

## 注意

- Token 由服务端绑定 IP/行为信息（`token:<token>` 记录），下游校验时可能要求同一出口 IP。
- 如果站点开启严格的反自动化（`blockAutomatedBrowsers`），无头 Chrome 可能被拦截；此时需要非无头模式（Xvfb）或更强的浏览器指纹处理。
- Cap 的 challenge 接口有速率限制（默认 30 次 / 5 秒）；服务已串行化，不会触发。
- 每次请求都会重新求解；如果下游只消费一次 token，不要自行加缓存。