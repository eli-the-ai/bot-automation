# Bot Automation

Automated website maintenance and monitoring bots that run on your local machine via cron jobs. No admin server access required.

## Bots

### Disk/Resource Monitor

Monitors server resource usage (disk, memory, CPU) and alerts when thresholds are exceeded.

**Three monitoring modes (no admin access needed):**

| Mode | What It Does | Server Requirements |
|------|-------------|-------------------|
| `health-endpoint` | Polls a read-only `/api/health` endpoint | Single endpoint deployed on server |
| `external` | Black-box monitoring via response time/status codes | None — fully external |
| `provider-api` | Pulls metrics from hosting provider APIs (AWS, DO, etc.) | API key from provider |

## Quick Start

```bash
cd bot-automation
npm install

# Edit config with your site URL and preferred mode
# vi bots/disk-resource-monitor/config.json

# Test run (no alerts sent)
npm run monitor:dry-run

# Real run
npm run monitor
```

## Configuration

Edit `bots/disk-resource-monitor/config.json`:

**Sites** — Add your websites:
```json
{
  "name": "My Website",
  "url": "https://example.com",
  "healthEndpoint": "/api/health",
  "healthApiKey": "",
  "enabled": true
}
```

**Thresholds** — When to alert:
```json
{
  "disk_percent": 85,
  "memory_percent": 90,
  "cpu_percent": 80,
  "response_time_ms": 3000
}
```

**Alerts** — Where to send notifications:
- `console` — Print to terminal (enabled by default)
- `slack` — Send to a Slack webhook
- `email` — Send via SMTP

## Health Endpoint

If using `health-endpoint` mode, deploy this endpoint on your server. Example for Express:

```javascript
app.get("/api/health", (req, res) => {
  const os = require("os");
  const { execSync } = require("child_process");

  const diskRaw = execSync("df -k / | tail -1").toString().trim().split(/\s+/);
  const diskTotal = Math.round(parseInt(diskRaw[1]) / 1024 / 1024);
  const diskUsed = Math.round(parseInt(diskRaw[2]) / 1024 / 1024);

  const totalMem = Math.round(os.totalmem() / 1024 / 1024);
  const freeMem = Math.round(os.freemem() / 1024 / 1024);
  const usedMem = totalMem - freeMem;

  const cpus = os.cpus();
  const cpuPercent = Math.round(
    cpus.reduce((acc, cpu) => {
      const total = Object.values(cpu.times).reduce((a, b) => a + b, 0);
      return acc + ((total - cpu.times.idle) / total) * 100;
    }, 0) / cpus.length
  );

  res.json({
    status: "ok",
    uptime: `${Math.floor(os.uptime() / 86400)}d ${Math.floor((os.uptime() % 86400) / 3600)}h`,
    disk: { total_gb: diskTotal, used_gb: diskUsed, percent: Math.round((diskUsed / diskTotal) * 100) },
    memory: { total_mb: totalMem, used_mb: usedMem, percent: Math.round((usedMem / totalMem) * 100) },
    cpu_percent: cpuPercent,
  });
});
```

**Secure it** by adding IP restriction or an API key check before the handler.

## Cron Setup

```bash
# Open your crontab
crontab -e

# Run every 5 minutes
*/5 * * * * cd /path/to/bot-automation && /usr/local/bin/node bots/disk-resource-monitor/monitor.js >> /tmp/monitor.log 2>&1
```

## Results

Historical metrics are saved as JSON in the `results/` folder, one file per site. These are gitignored by default to avoid committing potentially large data files.

## Adding More Bots

Drop new bot scripts into `bots/<bot-name>/`. Each bot should:
1. Have its own config or use a shared config
2. Use the shared reporters in `reporters/`
3. Save results to `results/`
