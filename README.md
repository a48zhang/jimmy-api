# Jimmy OpenAI Proxy

把 `https://chatjimmy.ai/api/chat` 代理成 OpenAI 兼容接口。

支持两种部署方式：

- 本地/独立 Node 服务
- Cloudflare Worker 一键部署

## Endpoints

- `GET /health`
- `GET /v1/models`
- `POST /v1/chat/completions`

## Run

```bash
npm start
```

## Cloudflare Worker

仓库已包含 `wrangler.toml` ，可以直接导入 Cloudflare Workers，或用命令行一键部署。

可选环境变量：

- `PORT`: 服务端口，默认 `3000`
- `HOST`: 监听地址，默认 `0.0.0.0`
- `API_KEY`: 设置后要求 `Authorization: Bearer <API_KEY>`
- `DEFAULT_MODEL`: 默认模型，默认 `llama3.1-8B`
- `SUPPORTED_MODELS`: `/v1/models` 返回的模型列表，逗号分隔
- `DEFAULT_TOP_K`: 转发到上游时使用的默认 `topK`，默认 `8`
- `LOG_REQUESTS`: 是否输出请求日志，默认 `true`
- `UPSTREAM_TIMEOUT_MS`: 上游超时毫秒数，默认 `25000`
- `JIMMY_UPSTREAM_URL`: 上游地址，默认 `https://chatjimmy.ai/api/chat`

## Example

```bash
curl http://127.0.0.1:3000/v1/chat/completions \
  -X POST \
  -H 'content-type: application/json' \
  -H 'authorization: Bearer local-key' \
  --data-raw '{
    "model": "llama3.1-8B",
    "messages": [
      { "role": "user", "content": "美国有多少人？" }
    ]
  }'
```

流式输出支持 `stream: true`，并兼容 `stream_options.include_usage: true`。
