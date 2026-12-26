# HavenMind · 心屿

## 本地启动

安装 Git、Node.js 24 和 Docker Desktop，并启动 Docker。

**1. 下载项目并生成配置**

```bash
git clone https://github.com/Leo-wzm/HavenMind.git
cd HavenMind
node scripts/env.ts
```

**2. 配置模型密钥**

打开项目根目录的 `.env.local`，在 `DEEPSEEK_API_KEY=` 后填入自己的 DeepSeek API Key。其余配置保持不变，请勿提交此文件。

**3. 构建并启动服务**

```bash
docker compose --env-file .env.local -f compose.v3.yml build init
docker compose --env-file .env.local -f compose.v3.yml up -d --wait --wait-timeout 125
```

打开 [http://127.0.0.1:18083](http://127.0.0.1:18083)，创建个人空间，在「隐私设置」中点击「同意并开启模型处理」即可开始对话。
