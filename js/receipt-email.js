const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const nodemailer = require("nodemailer");
const receiptPdf = require("./receipt-pdf");

function configuration(root) {
  const values = {};
  const file = path.join(root, ".env");
  if (fs.existsSync(file)) {
    for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
      const match = line.match(/^\s*([A-Z][A-Z0-9_]*)\s*=\s*(.*?)\s*$/);
      if (match) values[match[1]] = match[2].replace(/^(['"])(.*)\1$/, "$2");
    }
  }
  const get = (name) => process.env[name] || values[name] || "";
  const smtpPort = Number(get("TIZA_SMTP_PORT") || 465);
  return {
    key: get("RESEND_API_KEY"),
    from: get("TIZA_RECEIPT_FROM"),
    smtp: {
      host: get("TIZA_SMTP_HOST") || "smtp.gmail.com",
      port: Number.isInteger(smtpPort) && smtpPort > 0 ? smtpPort : 465,
      user: get("TIZA_SMTP_USER").trim(),
      password: get("TIZA_SMTP_APP_PASSWORD"),
      from: get("TIZA_SMTP_FROM").trim(),
    },
  };
}

const money = (value) => "$" + (Number(value) || 0).toFixed(2) + " MXN";
function printable(value, fallback = "No disponible") {
  const text = typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]/g, " ").trim() : "";
  return text ? text.slice(0, 300) : fallback;
}

function ticket(order, customerName) {
  const lines = (order.items || []).map((item) => {
    const options = Array.isArray(item.extras) ? item.extras : [];
    const extras = options
      .map((extra) => (typeof extra === "string" ? extra : extra?.name))
      .filter(Boolean);
    const detail = `${item.qty} × ${item.name}${extras.length ? " (" + extras.join(", ") + ")" : ""}`;
    const unit = Number(item.base);
    if (!Number.isFinite(unit)) return detail;
    const total =
      (unit +
        options.reduce((sum, extra) => sum + (Number(extra?.price) || 0), 0)) *
      item.qty;
    return detail + "  " + money(total);
  });
  return [
    "¡Gracias por tu compra en Tiza Food!",
    "",
    `Ticket del pedido ${order.folio}`,
    new Date(order.ts).toLocaleString("es-MX", {
      timeZone: "America/Mexico_City",
    }),
    order.branch,
    "",
    `Cliente ${printable(customerName)}`,
    `Dirección de entrega ${printable(order.address)}`,
    ...(order.deliveryNotes
      ? [`Indicaciones ${printable(order.deliveryNotes)}`]
      : []),
    "",
    ...lines,
    "",
    `Subtotal ${money(order.subtotal)}`,
    `Envío ${money(order.fee)}`,
    ...(order.discount > 0 ? [`Descuento ${money(order.discount)}`] : []),
    `Total ${money(order.total)}`,
    ...(order.walletApplied > 0
      ? [
          `Saldo aplicado ${money(order.walletApplied)}`,
          `Resto ${money(order.amountDue)}`,
        ]
      : []),
    `Método de pago ${order.payment?.method || "Sin especificar"}`,
    "",
    "Puedes consultar el seguimiento y tu ticket en Mis pedidos.",
  ].join("\n");
}

module.exports = function receipts(
  root,
  { readDB, writeDB, fetchEmail = (...args) => fetch(...args), smtpTransport },
) {
  const config = configuration(root);
  const smtpEnabled = Boolean(config.smtp.user && config.smtp.password);
  const provider = smtpEnabled
    ? "smtp"
    : config.key && config.from
      ? "resend"
      : "";
  const enabled = Boolean(provider);
  const mailer =
    provider === "smtp"
      ? smtpTransport ||
        nodemailer.createTransport({
          host: config.smtp.host,
          port: config.smtp.port,
          secure: config.smtp.port === 465,
          auth: { user: config.smtp.user, pass: config.smtp.password },
        })
      : null;
  let running = false;

  function queue(order, email, customerName) {
    return {
      id: randomUUID(),
      state: "pending",
      to: email,
      text: ticket(order, customerName),
      pdf: true,
      attempts: 0,
      nextAt: Date.now(),
    };
  }

  function enqueue(order, user) {
    // La ruta de pedidos ya exige una sesión autenticada de cliente. No
    // condicionamos el ticket a copias históricas de los metadatos de
    // Firebase: al migrar o restaurar un perfil esos campos pueden no estar
    // presentes aunque el correo de la sesión sí sea válido.
    if (user.role !== "cliente") return;
    const email = String(user.email || "").trim();
    if (!/^\S+@\S+\.\S+$/.test(email)) {
      order.receiptJob = {
        state: "failed",
        lastError: "El pedido no tiene un correo válido para enviar el ticket.",
      };
      return;
    }
    order.receiptJob = enabled
      ? queue(order, email, user.name)
      : { state: "unconfigured" };
  }

  async function sendOne(order) {
    const beforeSend = readDB();
    const queued = beforeSend.orders.find(
      (row) => row.receiptJob?.id === order.receiptJob.id,
    );
    if (!queued || queued.cancelled || queued.status === "Cancelado") return;
    const job = queued.receiptJob;
    // Conserva el cuerpo de los correos ya intentados con la misma clave.
    const attachments = job.pdf
      ? [
          {
            filename:
              "Ticket-Tiza-Food-" +
              String(order.folio).replace(/[^\p{L}\p{N}_-]/gu, "-") +
              ".pdf",
            content_type: "application/pdf",
            content: receiptPdf(job.text).toString("base64"),
          },
        ]
      : undefined;
    let result = "pending",
      failure = "";
    const firstAttempt = job.firstAttempt || Date.now();
    if (Date.now() - firstAttempt >= 23 * 3600000) result = "failed";
    else {
      // El primer intento se guarda antes de contactar al proveedor para limitar reintentos tras un reinicio.
      if (!job.firstAttempt) {
        job.firstAttempt = firstAttempt;
        writeDB(beforeSend);
      }
      try {
        if (provider === "smtp") {
          const response = await mailer.sendMail({
            from:
              config.smtp.from || "Tiza Food <" + config.smtp.user + ">",
            to: job.to,
            subject: "Tu ticket de Tiza Food · " + order.folio,
            text: job.text,
            attachments: attachments?.map((attachment) => ({
              filename: attachment.filename,
              content: attachment.content,
              encoding: "base64",
              contentType: attachment.content_type,
            })),
          });
          if (typeof response.messageId === "string" && response.messageId)
            result = "accepted";
        }
        if (provider !== "smtp") {
          const response = await fetchEmail("https://api.resend.com/emails", {
          method: "POST",
          headers: {
            Authorization: "Bearer " + config.key,
            "Content-Type": "application/json",
            "Idempotency-Key": "tiza-ticket/" + job.id,
          },
          body: JSON.stringify({
            from: config.from,
            to: [job.to],
            subject: "Tu ticket de Tiza Food · " + order.folio,
            text: job.text,
            attachments,
          }),
          signal: AbortSignal.timeout(10000),
        });
        const responseData = await response.json().catch(() => ({}));
        if (response.ok && typeof responseData.id === "string") result = "accepted";
        else if (response.status < 500 && ![409, 429].includes(response.status)) {
          result = "failed";
          failure =
            response.status === 401
              ? "Resend rechazó la clave configurada. Reemplázala y reintenta los tickets."
              : typeof responseData.message === "string"
                ? responseData.message.slice(0, 220)
                : "Resend rechazó el envío del ticket.";
        }
        }
      } catch {
        failure = "No se pudo contactar a Resend. Se reintentará automáticamente.";
        // Se mantiene pendiente para reintentar con la misma clave.
      }
    }

    const db = readDB();
    const current = db.orders.find((row) => row.receiptJob?.id === job.id);
    if (!current) return;
    const attempts = job.attempts + 1;
    if (result === "pending" && attempts < 5) {
      current.receiptJob = {
        ...job,
        firstAttempt,
        attempts,
        nextAt: Date.now() + Math.min(15, 2 ** attempts) * 60000,
      };
    } else if (result === "accepted") current.receiptJob = { state: "accepted" };
    else
      current.receiptJob = {
        state: "failed",
        attempts,
        failedAt: Date.now(),
        lastError:
          failure ||
          "No fue posible enviar el ticket después de varios intentos.",
      };
    writeDB(db);
  }

  async function flush() {
    if (!enabled || running) return;
    running = true;
    try {
      const pending = (readDB().orders || []).filter(
        (order) =>
          !order.cancelled &&
          order.status !== "Cancelado" &&
          order.receiptJob?.state === "pending" &&
          order.receiptJob.nextAt <= Date.now(),
      );
      for (const order of pending.slice(0, 4)) await sendOne(order);
    } finally {
      running = false;
    }
  }
  function kick() {
    void flush().catch(() =>
      console.error("No se pudo procesar la cola de tickets."),
    );
  }
  function retryFailed() {
    if (!enabled)
      throw Error(
        "Configura una clave y remitente válidos de Resend antes de reintentar tickets.",
      );
    const db = readDB();
    let queued = 0;
    for (const order of db.orders || []) {
      const state = order.receiptJob?.state;
      if (
        !["failed", "unconfigured"].includes(state) ||
        order.cancelled ||
        order.status === "Cancelado" ||
        typeof order.owner !== "string" ||
        !/^\S+@\S+\.\S+$/.test(order.owner)
      )
        continue;
      const customer = (db.users || []).find(
        (user) => user.email === order.owner && user.role === "cliente",
      );
      order.receiptJob = queue(order, order.owner, customer?.name);
      queued++;
    }
    if (queued) writeDB(db);
    kick();
    return queued;
  }
  function recoverRecentMissing() {
    if (!enabled) return 0;
    const db = readDB();
    let queued = 0;
    const cutoff = Date.now() - 48 * 3600000;
    for (const order of db.orders || []) {
      if (
        order.receiptJob ||
        order.cancelled ||
        order.status === "Cancelado" ||
        !Number.isFinite(Number(order.ts)) ||
        Number(order.ts) < cutoff
      )
        continue;
      const email = String(order.owner || "").trim();
      if (!/^\S+@\S+\.\S+$/.test(email)) continue;
      order.receiptJob = queue(order, email);
      queued++;
    }
    if (queued) writeDB(db);
    return queued;
  }
  return {
    enqueue,
    flush,
    kick,
    retryFailed,
    status() {
      const jobs = (readDB().orders || []).map((order) => order.receiptJob);
      const count = (state) => jobs.filter((job) => job?.state === state).length;
      return {
        configured: enabled,
        provider:
          provider === "smtp"
            ? "Gmail SMTP"
            : provider === "resend"
              ? "Resend"
              : "No configurado",
        pending: count("pending"),
        accepted: count("accepted"),
        failed: count("failed"),
        unconfigured: count("unconfigured"),
      };
    },
    start() {
      if (enabled) {
        recoverRecentMissing();
        kick();
        setInterval(kick, 30000).unref();
      }
    },
  };
};
