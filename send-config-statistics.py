const BOT_TOKEN = "8736578265:AAETjqPa1CA9SAIo9FsyIEquJUX9dznLPNM";
const CHANNEL_ID = "-1003621669635";
const LOGO_STICKER = "CAACAgQAAxkBAAFY1F5rFHmn8uzpVHBfK3zJdEEcex3SYQACgyQAAs_BqVCyTpWZL01_ID0E";

const STATS_MESSAGE_KEY = "last_stats_message_id";
const STATS_STICKER_KEY = "last_stats_sticker_id";

const PROTOCOLS = [
  "vless",
  "vmess",
  "trojan",
  "shadowsocks",
  "hysteria2",
  "hysteria",
  "other"
];

const HEALTH_FIELDS = [
  "checked",
  "healthy",
  "unstable",
  "dead",
  "unchecked"
];

async function telegram(method, payload) {
  const response = await fetch(
    `https://api.telegram.org/bot${BOT_TOKEN}/${method}`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify(payload)
    }
  );

  let data;

  try {
    data = await response.json();
  } catch {
    data = {
      ok: false,
      description: "Invalid Telegram response"
    };
  }

  return {
    httpOk: response.ok,
    ...data
  };
}

function isValidNumber(value) {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0
  );
}

function validateProtocols(protocols) {
  if (!protocols || typeof protocols !== "object") {
    return false;
  }

  for (const protocol of PROTOCOLS) {
    if (!isValidNumber(protocols[protocol])) {
      return false;
    }
  }

  return true;
}

function validateHealth(health) {
  if (!health || typeof health !== "object") {
    return false;
  }

  for (const field of HEALTH_FIELDS) {
    if (!isValidNumber(health[field])) {
      return false;
    }
  }

  return true;
}

function validateSourceStats(source) {
  if (!source || typeof source !== "object") {
    return false;
  }

  if (!isValidNumber(source.added)) {
    return false;
  }

  if (!validateProtocols(source.protocols)) {
    return false;
  }

  if (!validateHealth(source.health)) {
    return false;
  }

  const protocolTotal = PROTOCOLS.reduce(
    (total, protocol) => total + source.protocols[protocol],
    0
  );

  if (protocolTotal !== source.added) {
    return false;
  }

  const testedTotal =
    source.health.healthy +
    source.health.unstable +
    source.health.dead;

  if (source.health.checked !== testedTotal) {
    return false;
  }

  const outputTotal =
    source.health.healthy +
    source.health.unchecked;

  if (outputTotal !== source.added) {
    return false;
  }

  return true;
}

function validateStats(body) {
  if (!body || typeof body !== "object") {
    return {
      valid: false,
      reason: "Invalid request body"
    };
  }

  if (!isValidNumber(body.added)) {
    return {
      valid: false,
      reason: "Invalid total added"
    };
  }

  if (!validateSourceStats(body.telegram)) {
    return {
      valid: false,
      reason: "Invalid or inconsistent Telegram statistics"
    };
  }

  if (!validateSourceStats(body.github)) {
    return {
      valid: false,
      reason: "Invalid or inconsistent GitHub statistics"
    };
  }

  if (
    body.telegram.added +
    body.github.added !==
    body.added
  ) {
    return {
      valid: false,
      reason: "Total added does not match Telegram + GitHub"
    };
  }

  if (
    body.updated_at !== undefined &&
    typeof body.updated_at !== "string"
  ) {
    return {
      valid: false,
      reason: "Invalid updated_at"
    };
  }

  return {
    valid: true
  };
}

async function deletePreviousStats(env) {
  const previousMessageId =
    await env.STATS_KV.get(STATS_MESSAGE_KEY);

  const previousStickerId =
    await env.STATS_KV.get(STATS_STICKER_KEY);

  if (!previousMessageId && !previousStickerId) {
    console.log("[STATS] No previous messages found.");
    return true;
  }

  let messageDeleted = true;
  let stickerDeleted = true;

  if (previousMessageId) {
    console.log(
      `[STATS] Deleting previous message: ${previousMessageId}`
    );

    const result = await telegram("deleteMessage", {
      chat_id: CHANNEL_ID,
      message_id: Number(previousMessageId)
    });

    if (result.ok) {
      console.log("[STATS] Previous message deleted.");
    } else {
      console.log(
        "[STATS] Previous message could not be deleted:",
        result.description
      );

      messageDeleted = false;
    }

    await env.STATS_KV.delete(STATS_MESSAGE_KEY);
  }

  if (previousStickerId) {
    console.log(
      `[STATS] Deleting previous sticker: ${previousStickerId}`
    );

    const result = await telegram("deleteMessage", {
      chat_id: CHANNEL_ID,
      message_id: Number(previousStickerId)
    });

    if (result.ok) {
      console.log("[STATS] Previous sticker deleted.");
    } else {
      console.log(
        "[STATS] Previous sticker could not be deleted:",
        result.description
      );

      stickerDeleted = false;
    }

    await env.STATS_KV.delete(STATS_STICKER_KEY);
  }

  return messageDeleted && stickerDeleted;
}

async function saveStatsMessageId(env, messageId) {
  await env.STATS_KV.put(
    STATS_MESSAGE_KEY,
    String(messageId)
  );

  console.log(
    `[STATS] New message saved: ${messageId}`
  );
}

async function saveStatsStickerId(env, messageId) {
  await env.STATS_KV.put(
    STATS_STICKER_KEY,
    String(messageId)
  );

  console.log(
    `[STATS] New sticker saved: ${messageId}`
  );
}

function formatTehranDate(value) {
  let sourceDate;

  if (value) {
    sourceDate = new Date(
      String(value).replace(" UTC", "Z")
    );

    if (Number.isNaN(sourceDate.getTime())) {
      sourceDate = new Date();
    }
  } else {
    sourceDate = new Date();
  }

  const parts = new Intl.DateTimeFormat(
    "fa-IR-u-ca-persian",
    {
      timeZone: "Asia/Tehran",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
      hourCycle: "h23"
    }
  ).formatToParts(sourceDate);

  const data = {};

  for (const part of parts) {
    if (
      part.type !== "literal" &&
      part.type !== "era"
    ) {
      data[part.type] = part.value;
    }
  }

  const persianDigits = "۰۱۲۳۴۵۶۷۸۹";

  const toPersianDigits = (value) =>
    String(value).replace(
      /\d/g,
      digit => persianDigits[parseInt(digit, 10)]
    );

  return (
    `${toPersianDigits(data.year)}/` +
    `${toPersianDigits(data.month)}/` +
    `${toPersianDigits(data.day)} ` +
    `${toPersianDigits(data.hour)}:` +
    `${toPersianDigits(data.minute)}:` +
    `${toPersianDigits(data.second)}`
  );
}

export default {
  async fetch(request, env) {
    if (request.method !== "POST") {
      return new Response("Method Not Allowed", {
        status: 405
      });
    }

    let body;

    try {
      body = await request.json();
    } catch {
      return new Response(
        JSON.stringify({
          ok: false,
          error: "Invalid JSON"
        }),
        {
          status: 400,
          headers: {
            "Content-Type": "application/json"
          }
        }
      );
    }

    const validation = validateStats(body);

    if (!validation.valid) {
      console.error(
        "[STATS] Rejected incomplete statistics:",
        validation.reason
      );

      return new Response(
        JSON.stringify({
          ok: false,
          error: validation.reason
        }),
        {
          status: 422,
          headers: {
            "Content-Type": "application/json"
          }
        }
      );
    }

    const added = body.added;

    const telegramData = body.telegram;
    const githubData = body.github;

    const telegramProtocols = telegramData.protocols;
    const githubProtocols = githubData.protocols;

    const telegramHealth = telegramData.health;
    const githubHealth = githubData.health;

    const telegramAdded = telegramData.added;
    const githubAdded = githubData.added;

    const updatedAt = formatTehranDate(
      body.updated_at
    );

    const totalHealthy =
      telegramHealth.healthy +
      githubHealth.healthy;

    const totalUnstable =
      telegramHealth.unstable +
      githubHealth.unstable;

    const totalDead =
      telegramHealth.dead +
      githubHealth.dead;

    const totalUnchecked =
      telegramHealth.unchecked +
      githubHealth.unchecked;

    const payload = {
      chat_id: CHANNEL_ID,
      parse_mode: "HTML",
      disable_web_page_preview: true,
      text: `🚀 <b>AriataPanel Repository Updated</b>

✨ <b>بروزرسانی جدید با موفقیت انجام شد.</b>
📊 <i>آمار و وضعیت کانفیگ‌ها در ربات سابسکریپشن به‌روزرسانی شد.</i>

➕ <b>کانفیگ‌های جدید:</b> <code>${added}</code>

━━━━━━━━━━━━━━
📡 <b>Telegram</b> <code>${telegramAdded}</code>

🔷 VLESS         <code>${telegramProtocols.vless}</code>
🔶 VMess         <code>${telegramProtocols.vmess}</code>
🛡 Trojan        <code>${telegramProtocols.trojan}</code>
🔐 Shadowsocks   <code>${telegramProtocols.shadowsocks}</code>
⚡ Hysteria2     <code>${telegramProtocols.hysteria2}</code>
🌪 Hysteria      <code>${telegramProtocols.hysteria}</code>
📦 Other         <code>${telegramProtocols.other}</code>

🩺 <b>وضعیت تست Telegram</b>
✅ سالم           <code>${telegramHealth.healthy}</code>
⚠️ ناپایدار       <code>${telegramHealth.unstable}</code>
☠️ مرده           <code>${telegramHealth.dead}</code>
❔ بررسی‌نشده      <code>${telegramHealth.unchecked}</code>
🔍 تست‌شده        <code>${telegramHealth.checked}</code>

━━━━━━━━━━━━━━
🐙 <b>GitHub</b> <code>${githubAdded}</code>

🔷 VLESS         <code>${githubProtocols.vless}</code>
🔶 VMess         <code>${githubProtocols.vmess}</code>
🛡 Trojan        <code>${githubProtocols.trojan}</code>
🔐 Shadowsocks   <code>${githubProtocols.shadowsocks}</code>
⚡ Hysteria2     <code>${githubProtocols.hysteria2}</code>
🌪 Hysteria      <code>${githubProtocols.hysteria}</code>
📦 Other         <code>${githubProtocols.other}</code>

🩺 <b>وضعیت تست GitHub</b>
✅ سالم           <code>${githubHealth.healthy}</code>
⚠️ ناپایدار       <code>${githubHealth.unstable}</code>
☠️ مرده           <code>${githubHealth.dead}</code>
❔ بررسی‌نشده      <code>${githubHealth.unchecked}</code>
🔍 تست‌شده        <code>${githubHealth.checked}</code>

━━━━━━━━━━━━━━
📊 <b>مجموع وضعیت تست</b>

✅ سالم           <code>${totalHealthy}</code>
⚠️ ناپایدار       <code>${totalUnstable}</code>
☠️ مرده           <code>${totalDead}</code>
❔ بررسی‌نشده      <code>${totalUnchecked}</code>

━━━━━━━━━━━━━━

🕒 <b>آخرین بروزرسانی</b>
<code>${updatedAt}</code>

✅ تمامی Subscriptionها بروزرسانی شده و آماده استفاده هستند.

📥 <b>برای دریافت و استفاده از کانفیگ‌ها، از ربات <a href="https://t.me/AriataSub_Bot">@AriataSub_Bot</a> استفاده کنید.</b>

━━━━━━━━━━━━━━
#Arista_Panel #ss #vless #vmess #trojan #Shadowsocks #Hysteria2 #Hysteria #کانفیگ #پروکسی`
    };

    if (body.message_thread_id) {
      payload.message_thread_id =
        body.message_thread_id;
    }

    await deletePreviousStats(env);

    const stickerPayload = {
      chat_id: CHANNEL_ID,
      sticker: LOGO_STICKER
    };

    if (body.message_thread_id) {
      stickerPayload.message_thread_id =
        body.message_thread_id;
    }

    const stickerResult = await telegram(
      "sendSticker",
      stickerPayload
    );

    if (!stickerResult.ok) {
      console.error(
        "[STATS] Sticker send failed:",
        stickerResult.description
      );
    } else {
      const newStickerId =
        stickerResult.result.message_id;

      await saveStatsStickerId(
        env,
        newStickerId
      );
    }

    const result = await telegram(
      "sendMessage",
      payload
    );

    if (!result.ok) {
      console.error(
        "[STATS] Failed to send message:",
        result.description
      );

      return new Response(
        JSON.stringify(result),
        {
          status: 500,
          headers: {
            "Content-Type": "application/json"
          }
        }
      );
    }

    const newMessageId =
      result.result.message_id;

    await saveStatsMessageId(
      env,
      newMessageId
    );

    return new Response(
      JSON.stringify({
        ok: true,
        message_id: newMessageId,
        sticker_sent: stickerResult.ok
      }),
      {
        status: 200,
        headers: {
          "Content-Type": "application/json"
        }
      }
    );
  }
};
