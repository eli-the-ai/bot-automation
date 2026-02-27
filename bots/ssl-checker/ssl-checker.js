#!/usr/bin/env node

/**
 * SSL Certificate Checker Bot
 *
 * Connects to each domain on port 443, reads the public TLS certificate,
 * and checks expiration, chain validity, protocol version, and hostname match.
 * Sends a Slack alert when a certificate is within the alert threshold.
 *
 * No server access required — just reads the publicly served certificate.
 */

const tls = require("tls");
const fs = require("fs");
const path = require("path");

// Load .env from project root
const ENV_PATH = path.resolve(__dirname, "../../.env");
if (fs.existsSync(ENV_PATH)) {
  for (const line of fs.readFileSync(ENV_PATH, "utf-8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq);
    const val = trimmed.slice(eq + 1);
    if (!process.env[key]) process.env[key] = val;
  }
}

const CONFIG_PATH = path.join(__dirname, "config.json");
const config = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf-8"));

// .env takes priority, then config.json
const SLACK_WEBHOOK_URL =
  process.env.SLACK_WEBHOOK_URL || config.alerts.slack.webhookUrl;

const isDryRun = process.argv.includes("--dry-run");

// ---------------------------------------------------------------------------
// TLS Certificate Check
// ---------------------------------------------------------------------------

function checkCertificate(host, port) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect(
      {
        host,
        port,
        servername: host,
        rejectUnauthorized: false, // We want to inspect even invalid certs
        timeout: 10000,
      },
      () => {
        const cert = socket.getPeerCertificate(true);
        const authorized = socket.authorized;
        const protocol = socket.getProtocol();
        const cipher = socket.getCipher();

        socket.end();

        if (!cert || !cert.valid_to) {
          reject(new Error(`No certificate returned for ${host}`));
          return;
        }

        const now = new Date();
        const validFrom = new Date(cert.valid_from);
        const validTo = new Date(cert.valid_to);
        const daysRemaining = Math.floor((validTo - now) / (1000 * 60 * 60 * 24));

        // Check hostname match
        const altNames = cert.subjectaltname
          ? cert.subjectaltname.split(", ").map((s) => s.replace("DNS:", ""))
          : [];
        const cn = cert.subject?.CN || "";
        const allNames = [cn, ...altNames];
        const hostnameMatch = allNames.some((name) => {
          if (name.startsWith("*.")) {
            const wildcard = name.slice(2);
            return host === wildcard || host.endsWith("." + wildcard);
          }
          return name.toLowerCase() === host.toLowerCase();
        });

        // Build chain info
        let chainLength = 0;
        let currentCert = cert;
        const chainIssuers = [];
        while (currentCert) {
          chainLength++;
          chainIssuers.push(currentCert.issuer?.O || currentCert.issuer?.CN || "Unknown");
          if (
            currentCert.issuerCertificate &&
            currentCert.issuerCertificate !== currentCert &&
            chainLength < 10
          ) {
            currentCert = currentCert.issuerCertificate;
          } else {
            break;
          }
        }

        resolve({
          host,
          port,
          subject: cert.subject?.CN || "",
          issuer: cert.issuer?.O || cert.issuer?.CN || "",
          validFrom: validFrom.toISOString(),
          validTo: validTo.toISOString(),
          daysRemaining,
          authorized,
          hostnameMatch,
          protocol,
          cipher: cipher ? `${cipher.name} (${cipher.version})` : "unknown",
          altNames,
          chainLength,
          chainIssuers,
          serialNumber: cert.serialNumber || "",
          fingerprint: cert.fingerprint256 || cert.fingerprint || "",
        });
      }
    );

    socket.on("error", (err) => {
      reject(new Error(`Connection to ${host}:${port} failed: ${err.message}`));
    });

    socket.on("timeout", () => {
      socket.destroy();
      reject(new Error(`Connection to ${host}:${port} timed out`));
    });
  });
}

// ---------------------------------------------------------------------------
// Alerting
// ---------------------------------------------------------------------------

async function sendSlackAlert(message) {
  if (!config.alerts.slack.enabled || !SLACK_WEBHOOK_URL) return;
  const fetch = (await import("node-fetch")).default;
  await fetch(SLACK_WEBHOOK_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text: message }),
  });
}

// ---------------------------------------------------------------------------
// History
// ---------------------------------------------------------------------------

function saveResult(host, result) {
  if (!config.history.enabled) return;

  const resultsDir = path.resolve(__dirname, config.history.resultsDir);
  const slug = host.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  const filePath = path.join(resultsDir, `ssl-${slug}.json`);

  let history = [];
  if (fs.existsSync(filePath)) {
    history = JSON.parse(fs.readFileSync(filePath, "utf-8"));
  }

  history.push({ ...result, checkedAt: new Date().toISOString() });

  if (history.length > config.history.maxEntries) {
    history = history.slice(history.length - config.history.maxEntries);
  }

  fs.writeFileSync(filePath, JSON.stringify(history, null, 2));
}

// ---------------------------------------------------------------------------
// Report Formatting
// ---------------------------------------------------------------------------

function formatReport(result) {
  const divider = "=".repeat(50);
  const lines = [];

  const { alertDays, warnDays } = config.thresholds;

  let statusIcon, statusLabel;
  if (result.error) {
    statusIcon = "x";
    statusLabel = "ERROR";
  } else if (result.daysRemaining <= alertDays) {
    statusIcon = "!!!";
    statusLabel = `CRITICAL — expires in ${result.daysRemaining} days`;
  } else if (result.daysRemaining <= warnDays) {
    statusIcon = "!";
    statusLabel = `WARNING — expires in ${result.daysRemaining} days`;
  } else {
    statusIcon = "+";
    statusLabel = `OK — ${result.daysRemaining} days remaining`;
  }

  lines.push(divider);
  lines.push(`SSL CHECK — ${result.host}`);
  lines.push(divider);

  if (result.error) {
    lines.push(`  Status:      ${statusIcon} ${statusLabel}`);
    lines.push(`  Error:       ${result.error}`);
    lines.push(divider);
    return lines.join("\n");
  }

  lines.push(`  Status:      ${statusIcon} ${statusLabel}`);
  lines.push(`  Subject:     ${result.subject}`);
  lines.push(`  Issuer:      ${result.issuer}`);
  lines.push(`  Valid From:  ${result.validFrom}`);
  lines.push(`  Valid To:    ${result.validTo}`);
  lines.push(`  Days Left:   ${result.daysRemaining}`);
  lines.push(`  Hostname OK: ${result.hostnameMatch ? "Yes" : "NO — MISMATCH"}`);
  lines.push(`  Chain Valid: ${result.authorized ? "Yes" : "NO — UNTRUSTED"}`);
  lines.push(`  Protocol:    ${result.protocol}`);
  lines.push(`  Cipher:      ${result.cipher}`);
  lines.push(`  Chain:       ${result.chainLength} certs [${result.chainIssuers.join(" > ")}]`);
  lines.push(`  Alt Names:   ${result.altNames.slice(0, 5).join(", ")}${result.altNames.length > 5 ? ` (+${result.altNames.length - 5} more)` : ""}`);
  lines.push(divider);

  return lines.join("\n");
}

function formatSlackAlert(result) {
  const lines = [];
  lines.push(`*:rotating_light: SSL Certificate Alert — ${result.host}*`);
  lines.push("");

  if (result.error) {
    lines.push(`*Status:* ERROR`);
    lines.push(`*Error:* ${result.error}`);
    return lines.join("\n");
  }

  if (result.daysRemaining <= config.thresholds.alertDays) {
    lines.push(`*Status:* CRITICAL — certificate expires in *${result.daysRemaining} days*`);
  } else {
    lines.push(`*Status:* WARNING`);
  }

  lines.push(`*Expires:* ${result.validTo}`);
  lines.push(`*Issuer:* ${result.issuer}`);
  lines.push(`*Days Remaining:* ${result.daysRemaining}`);

  if (!result.hostnameMatch) {
    lines.push(`*:warning: Hostname mismatch detected*`);
  }
  if (!result.authorized) {
    lines.push(`*:warning: Certificate chain is not trusted*`);
  }

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function run() {
  console.log(`\nSSL Certificate Checker — ${new Date().toISOString()}`);
  if (isDryRun) {
    console.log("(DRY RUN — no Slack alerts will be sent)\n");
  }

  const domains = config.domains.filter((d) => d.enabled);

  if (domains.length === 0) {
    console.log("No enabled domains in config.json. Add a domain and try again.");
    return;
  }

  for (const domain of domains) {
    let result;
    try {
      result = await checkCertificate(domain.host, domain.port);
    } catch (err) {
      result = {
        host: domain.host,
        port: domain.port,
        error: err.message,
        daysRemaining: -1,
      };
    }

    // Print report to console
    const report = formatReport(result);
    console.log(report);

    // Save to history
    saveResult(domain.host, result);

    // Send Slack alert if within alert threshold or there's an error
    const shouldAlert =
      result.error ||
      result.daysRemaining <= config.thresholds.alertDays ||
      !result.hostnameMatch ||
      !result.authorized;

    if (shouldAlert && !isDryRun) {
      try {
        await sendSlackAlert(formatSlackAlert(result));
        console.log(`  -> Slack alert sent for ${domain.host}`);
      } catch (err) {
        console.error(`  -> Failed to send Slack alert: ${err.message}`);
      }
    } else if (shouldAlert && isDryRun) {
      console.log(`  -> [DRY RUN] Would send Slack alert for ${domain.host}`);
    }
  }

  console.log("\nDone.\n");
}

run().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
