/**
 * Email Reporter — standalone utility for sending alert emails.
 * Used by bots that need email notifications.
 */

async function sendEmail({ host, port, user, pass, to, subject, body }) {
  const nodemailer = require("nodemailer");

  const transporter = nodemailer.createTransport({
    host,
    port,
    secure: port === 465,
    auth: { user, pass },
  });

  await transporter.sendMail({
    from: user,
    to,
    subject,
    text: body,
  });
}

module.exports = { sendEmail };
