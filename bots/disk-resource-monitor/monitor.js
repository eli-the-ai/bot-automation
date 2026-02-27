#!/usr/bin/env node

/**
 * Disk/Resource Monitor Bot
 *
 * Monitors website resource usage without requiring admin server access.
 * Supports three modes:
 *   1. health-endpoint — polls a read-only /api/health endpoint on your server
 *   2. external        — black-box monitoring via response time and status codes
 *   3. provider-api    — pulls metrics from your hosting provider's API
 */

const fs = require("fs");
const path = require("path");

const CONFIG_PATH = path.join(__dirname, "config.json");
const config = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf-8"));

const isDryRun = process.argv.includes("--dry-run");

// ---------------------------------------------------------------------------
// Alerting
// ---------------------------------------------------------------------------

async function sendSlackAlert(message) {
  if (!config.alerts.slack.enabled) return;
  const fetch = (await import("node-fetch")).default;
  await fetch(config.alerts.slack.webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text: message }),
  });
}

async function sendEmailAlert(subject, body) {
  if (!config.alerts.email.enabled) return;
  const nodemailer = require("nodemailer");
  const transporter = nodemailer.createTransport({
    host: config.alerts.email.smtp.host,
    port: config.alerts.email.smtp.port,
    secure: false,
    auth: {
      user: config.alerts.email.smtp.user,
      pass: config.alerts.email.smtp.pass,
    },
  });
  await transporter.sendMail({
    from: config.alerts.email.smtp.user,
    to: config.alerts.email.to,
    subject,
    text: body,
  });
}

function consoleAlert(message) {
  if (!config.alerts.console.enabled) return;
  console.log(message);
}

async function alert(subject, message) {
  consoleAlert(message);
  await sendSlackAlert(message);
  await sendEmailAlert(subject, message);
}

// ---------------------------------------------------------------------------
// History / Results
// ---------------------------------------------------------------------------

function saveResult(siteName, result) {
  if (!config.history.enabled) return;

  const resultsDir = path.resolve(__dirname, config.history.resultsDir);
  const slug = siteName.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  const filePath = path.join(resultsDir, `${slug}.json`);

  let history = [];
  if (fs.existsSync(filePath)) {
    history = JSON.parse(fs.readFileSync(filePath, "utf-8"));
  }

  history.push({ ...result, timestamp: new Date().toISOString() });

  // Trim to max entries
  if (history.length > config.history.maxEntries) {
    history = history.slice(history.length - config.history.maxEntries);
  }

  fs.writeFileSync(filePath, JSON.stringify(history, null, 2));
}

// ---------------------------------------------------------------------------
// Mode 1: Health Endpoint
// ---------------------------------------------------------------------------

async function checkHealthEndpoint(site) {
  const fetch = (await import("node-fetch")).default;
  const url = `${site.url}${site.healthEndpoint}`;
  const headers = {};
  if (site.healthApiKey) {
    headers["X-Api-Key"] = site.healthApiKey;
  }

  const start = Date.now();
  const res = await fetch(url, { headers, timeout: 10000 });
  const responseTime = Date.now() - start;

  if (!res.ok) {
    return {
      status: "error",
      message: `Health endpoint returned ${res.status}`,
      responseTime,
    };
  }

  const data = await res.json();

  const alerts = [];
  const t = config.thresholds;

  if (data.disk?.percent >= t.disk_percent) {
    alerts.push(`DISK at ${data.disk.percent}% (threshold: ${t.disk_percent}%)`);
  }
  if (data.memory?.percent >= t.memory_percent) {
    alerts.push(`MEMORY at ${data.memory.percent}% (threshold: ${t.memory_percent}%)`);
  }
  if (data.cpu_percent >= t.cpu_percent) {
    alerts.push(`CPU at ${data.cpu_percent}% (threshold: ${t.cpu_percent}%)`);
  }
  if (responseTime >= t.response_time_ms) {
    alerts.push(`RESPONSE TIME ${responseTime}ms (threshold: ${t.response_time_ms}ms)`);
  }

  return {
    status: alerts.length > 0 ? "warning" : "ok",
    alerts,
    metrics: {
      disk: data.disk || null,
      memory: data.memory || null,
      cpu_percent: data.cpu_percent ?? null,
      uptime: data.uptime || null,
      responseTime,
    },
  };
}

// ---------------------------------------------------------------------------
// Mode 2: External Black-Box Monitoring
// ---------------------------------------------------------------------------

async function checkExternal(site) {
  const fetch = (await import("node-fetch")).default;
  const endpoints = [
    site.url,
    `${site.url}/api`,
    `${site.url}/login`,
  ];

  const results = [];

  for (const url of endpoints) {
    try {
      const start = Date.now();
      const res = await fetch(url, {
        method: "GET",
        redirect: "follow",
        timeout: 10000,
      });
      const responseTime = Date.now() - start;

      results.push({
        url,
        status: res.status,
        responseTime,
        ok: res.ok,
      });
    } catch (err) {
      results.push({
        url,
        status: 0,
        responseTime: null,
        ok: false,
        error: err.message,
      });
    }
  }

  const alerts = [];
  const t = config.thresholds;

  for (const r of results) {
    if (!r.ok) {
      alerts.push(`${r.url} — DOWN (status: ${r.status}, error: ${r.error || "none"})`);
    } else if (r.responseTime >= t.response_time_ms) {
      alerts.push(`${r.url} — SLOW (${r.responseTime}ms, threshold: ${t.response_time_ms}ms)`);
    }
  }

  const avgResponseTime =
    results.filter((r) => r.responseTime !== null).reduce((sum, r) => sum + r.responseTime, 0) /
    results.filter((r) => r.responseTime !== null).length;

  return {
    status: alerts.length > 0 ? "warning" : "ok",
    alerts,
    metrics: {
      endpoints: results,
      avgResponseTime: Math.round(avgResponseTime),
    },
  };
}

// ---------------------------------------------------------------------------
// Mode 3: Provider API (AWS CloudWatch example stub)
// ---------------------------------------------------------------------------

async function checkProviderApi(site) {
  // This is a stub — replace with your provider's SDK/API calls.
  // Examples:
  //   AWS: CloudWatch.getMetricStatistics(...)
  //   DigitalOcean: /v2/monitoring/metrics/droplet/...
  //   GCP: monitoring.timeSeries.list(...)

  return {
    status: "info",
    alerts: [],
    metrics: {},
    message:
      "Provider API mode is a stub. Configure it with your hosting provider SDK. " +
      "See README for examples.",
  };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function monitorSite(site) {
  let result;

  switch (config.mode) {
    case "health-endpoint":
      result = await checkHealthEndpoint(site);
      break;
    case "external":
      result = await checkExternal(site);
      break;
    case "provider-api":
      result = await checkProviderApi(site);
      break;
    default:
      throw new Error(`Unknown mode: ${config.mode}`);
  }

  return result;
}

function formatReport(siteName, result) {
  const lines = [];
  const divider = "=".repeat(50);

  lines.push("");
  lines.push(divider);
  lines.push(`RESOURCE MONITOR — ${siteName}`);
  lines.push(`Mode: ${config.mode}`);
  lines.push(`Time: ${new Date().toISOString()}`);
  lines.push(divider);

  if (result.status === "ok") {
    lines.push("STATUS: OK — All metrics within thresholds");
  } else if (result.status === "warning") {
    lines.push("STATUS: WARNING — Thresholds exceeded:");
    for (const a of result.alerts) {
      lines.push(`  ! ${a}`);
    }
  } else if (result.status === "error") {
    lines.push(`STATUS: ERROR — ${result.message}`);
  } else {
    lines.push(`STATUS: ${result.status.toUpperCase()}`);
    if (result.message) lines.push(`  ${result.message}`);
  }

  if (result.metrics) {
    lines.push("");
    lines.push("METRICS:");
    const m = result.metrics;

    if (m.disk) {
      lines.push(`  Disk:     ${m.disk.used_gb ?? "?"}/${m.disk.total_gb ?? "?"}GB (${m.disk.percent}%)`);
    }
    if (m.memory) {
      lines.push(`  Memory:   ${m.memory.used_mb ?? "?"}/${m.memory.total_mb ?? "?"}MB (${m.memory.percent}%)`);
    }
    if (m.cpu_percent !== null && m.cpu_percent !== undefined) {
      lines.push(`  CPU:      ${m.cpu_percent}%`);
    }
    if (m.uptime) {
      lines.push(`  Uptime:   ${m.uptime}`);
    }
    if (m.responseTime !== undefined) {
      lines.push(`  Response: ${m.responseTime}ms`);
    }
    if (m.avgResponseTime !== undefined) {
      lines.push(`  Avg Response: ${m.avgResponseTime}ms`);
    }
    if (m.endpoints) {
      lines.push("  Endpoints:");
      for (const ep of m.endpoints) {
        const icon = ep.ok ? "+" : "x";
        lines.push(`    ${icon} ${ep.url} — ${ep.status} (${ep.responseTime ?? "timeout"}ms)`);
      }
    }
  }

  lines.push(divider);
  lines.push("");

  return lines.join("\n");
}

async function run() {
  console.log(`\nDisk/Resource Monitor Bot — ${new Date().toISOString()}`);
  if (isDryRun) {
    console.log("(DRY RUN — no alerts will be sent)\n");
  }

  const enabledSites = config.sites.filter((s) => s.enabled);

  if (enabledSites.length === 0) {
    console.log("No enabled sites in config.json. Add a site and try again.");
    return;
  }

  for (const site of enabledSites) {
    try {
      const result = await monitorSite(site);
      const report = formatReport(site.name, result);

      // Always print to console
      console.log(report);

      // Save to history
      saveResult(site.name, result);

      // Send alerts if thresholds breached and not a dry run
      if (!isDryRun && result.status === "warning" && result.alerts.length > 0) {
        const subject = `[ALERT] ${site.name} — Resource thresholds exceeded`;
        await alert(subject, report);
      }
    } catch (err) {
      const errorMsg = `ERROR monitoring ${site.name}: ${err.message}`;
      console.error(errorMsg);
      if (!isDryRun) {
        await alert(`[ERROR] ${site.name} — Monitor failed`, errorMsg);
      }
    }
  }
}

run().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
