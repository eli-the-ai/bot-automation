/**
 * Slack Reporter — standalone utility for sending alerts to Slack.
 * Used by bots that need Slack notifications.
 */

async function sendSlackMessage(webhookUrl, message) {
  const fetch = (await import("node-fetch")).default;

  const res = await fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      text: message,
      unfurl_links: false,
    }),
  });

  if (!res.ok) {
    throw new Error(`Slack webhook failed: ${res.status} ${res.statusText}`);
  }
}

module.exports = { sendSlackMessage };
