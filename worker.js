const TELEGRAM_API = "https://api.telegram.org";
const MAX_FILE_SIZE = 50 * 1024 * 1024;
const MAX_CAPTION_LENGTH = 1024;
const ALLOWED_ASSET_HOSTS = new Set([
  "github.com",
  "release-assets.githubusercontent.com",
  "objects.githubusercontent.com",
  "githubusercontent.com",
  "raw.githubusercontent.com"
]);

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/") {
      return json({ ok: true, service: "AristaReleasePublisherBot" });
    }

    if (request.method !== "POST" || url.pathname !== "/telegram") {
      return new Response("Not Found", { status: 404 });
    }

    if (!env.BOT_TOKEN || !env.CHANNEL_ID) {
      return json({ ok: false, error: "BOT_TOKEN and CHANNEL_ID must be configured" }, 500);
    }

    const update = await request.json().catch(() => null);
    const message = update?.message;
    if (!message?.chat?.id) return json({ ok: true });

    const text = String(message.text || message.caption || "").trim();
    if (!text) {
      ctx.waitUntil(sendMessage(env, message.chat.id,
        "لینک مستقیم فایل APK از GitHub Releases را ارسال کن."));
      return json({ ok: true });
    }

    const command = text.split(/\s+/, 1)[0].split("@")[0].toLowerCase();
    if (command === "/start" || command === "/help") {
      ctx.waitUntil(sendMessage(env, message.chat.id, helpText()));
      return json({ ok: true });
    }

    if (command.startsWith("/")) {
      ctx.waitUntil(sendMessage(env, message.chat.id,
        "برای انتشار، لینک فایل APK را ارسال کن. برای راهنما /help را بفرست."));
      return json({ ok: true });
    }

    const files = parseLinks(text);
    if (!files.length) {
      ctx.waitUntil(sendMessage(env, message.chat.id,
        "لینک معتبر GitHub Release پیدا نشد. هر لینک را در یک خط بفرست. برای کپشن اختصاصی از قالب URL | caption استفاده کن."));
      return json({ ok: true });
    }

    ctx.waitUntil(publishFiles(env, message.chat.id, files));
    return json({ ok: true, accepted: files.length });
  }
};

async function publishFiles(env, replyChatId, files) {
  let sent = 0;
  const failures = [];
  const MAX_BATCH_FILES = 10;

  await sendMessage(env, replyChatId,
    "دریافت شد. انتشار " + files.length + " فایل در کانال شروع شد.");

  for (let offset = 0; offset < files.length; offset += MAX_BATCH_FILES) {
    const group = files.slice(offset, offset + MAX_BATCH_FILES);
    try {
      if (group.length === 1) {
        const file = group[0];
        const blob = await downloadGitHubAsset(file.url);
        await sendDocument(env, file, blob);
      } else {
        await sendMediaBatch(env, group);
      }
      sent += group.length;
    } catch (error) {
      const reason = safeError(error);
      for (const file of group) {
        failures.push(file.filename + ": " + reason);
      }
    }
  }

  if (sent > 0) {
    try {
      await sendFooter(env);
    } catch (error) {
      failures.push("Footer: " + safeError(error));
    }
  }

  const lines = [
    "نتیجه انتشار",
    "ارسال موفق: " + sent + " از " + files.length
  ];
  if (failures.length) {
    lines.push("خطاها:");
    lines.push(...failures.slice(0, 10));
  }
  await sendMessage(env, replyChatId, lines.join("\n"));
}

async function sendMediaBatch(env, files) {
  const boundary = "----AristaTelegram" + crypto.randomUUID().replace(/-/g, "");
  const media = files.map((file, index) => ({
    type: "document",
    media: "attach://file" + index,
    caption: (file.caption + "\\n======").slice(0, MAX_CAPTION_LENGTH),
    parse_mode: "HTML",
    disable_content_type_detection: true
  }));

  const encoder = new TextEncoder();
  async function* multipart() {
    const field = (name, value) =>
      "--" + boundary + "\\r\\n" +
      'Content-Disposition: form-data; name="' + name + '"' +
      "\\r\\n\\r\\n" + value + "\\r\\n";

    yield encoder.encode(field("chat_id", String(env.CHANNEL_ID)));
    yield encoder.encode(field("media", JSON.stringify(media)));

    for (let index = 0; index < files.length; index++) {
      const file = files[index];
      const response = await fetchGitHubAssetResponse(file.url);
      const header =
        "--" + boundary + "\\r\\n" +
        'Content-Disposition: form-data; name="file' + index +
        '"; filename="' + file.filename.replace(/["\\\\\\r\\n]/g, "_") + '"' +
        "\\r\\nContent-Type: application/vnd.android.package-archive" +
        "\\r\\n\\r\\n";
      yield encoder.encode(header);

      if (!response.body) throw new Error("GitHub returned an empty response body");
      const reader = response.body.getReader();
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          yield value;
        }
      } finally {
        reader.releaseLock();
      }
      yield encoder.encode("\\r\\n");
    }

    yield encoder.encode("--" + boundary + "--\\r\\n");
  }

  const iterator = multipart();
  const body = new ReadableStream({
    async pull(controller) {
      try {
        const part = await iterator.next();
        if (part.done) controller.close();
        else controller.enqueue(part.value);
      } catch (error) {
        controller.error(error);
      }
    },
    async cancel() {
      if (iterator.return) await iterator.return();
    }
  });

  const response = await fetch(TELEGRAM_API + "/bot" + env.BOT_TOKEN + "/sendMediaGroup", {
    method: "POST",
    headers: {
      "Content-Type": "multipart/form-data; boundary=" + boundary
    },
    body
  });

  const result = await response.json().catch(() => null);
  if (!response.ok || !result?.ok) {
    throw new Error(result?.description || "Telegram sendMediaGroup failed (HTTP " + response.status + ")");
  }
}

async function fetchGitHubAssetResponse(assetUrl) {
  const response = await fetch(assetUrl, {
    method: "GET",
    redirect: "follow",
    headers: { "Accept": "application/octet-stream" }
  });

  if (!response.ok) {
    throw new Error("GitHub download failed: HTTP " + response.status);
  }

  const finalUrl = new URL(response.url);
  if (finalUrl.protocol !== "https:" || !ALLOWED_ASSET_HOSTS.has(finalUrl.hostname)) {
    throw new Error("GitHub redirected to an untrusted host");
  }

  const declaredSize = Number(response.headers.get("content-length") || 0);
  if (declaredSize > MAX_FILE_SIZE) {
    throw new Error("File exceeds Telegram's 50 MB bot upload limit");
  }

  const contentType = response.headers.get("content-type") || "";
  if (contentType.includes("text/html")) {
    throw new Error("GitHub returned a web page instead of the APK file");
  }

  return response;
}

function parseLinks(text) {
  const files = [];
  const seen = new Set();

  for (const line of text.split(/\r?\n/)) {
    const value = line.trim();
    if (!value) continue;

    const match = value.match(/(https:\/\/[^\s<>|]+)/i);
    if (!match) continue;

    const rawUrl = match[1].replace(/[),.!?]+$/, "");
    let url;
    try {
      url = new URL(rawUrl);
    } catch {
      continue;
    }

    if (url.protocol !== "https:" ||
        url.hostname !== "github.com" ||
        !url.pathname.includes("/releases/download/")) {
      continue;
    }

    const normalized = url.toString();
    if (seen.has(normalized)) continue;
    seen.add(normalized);

    const filename = safeFilename(decodeURIComponent(url.pathname.split("/").pop() || "download.apk"));
    if (!filename.toLowerCase().endsWith(".apk")) continue;
    const customCaption = value.slice(match.index + match[0].length).replace(/^\s*\|\s*/, "").trim();

    files.push({
      url: normalized,
      filename,
      caption: (customCaption || defaultCaption(filename)).slice(0, MAX_CAPTION_LENGTH - 10)
    });
  }

  return files;
}

async function downloadGitHubAsset(assetUrl) {
  const response = await fetch(assetUrl, {
    method: "GET",
    redirect: "follow",
    headers: { "Accept": "application/octet-stream" }
  });

  if (!response.ok) {
    throw new Error("GitHub download failed: HTTP " + response.status);
  }

  const finalUrl = new URL(response.url);
  if (finalUrl.protocol !== "https:" || !ALLOWED_ASSET_HOSTS.has(finalUrl.hostname)) {
    throw new Error("GitHub redirected to an untrusted host");
  }

  const declaredSize = Number(response.headers.get("content-length") || 0);
  if (declaredSize > MAX_FILE_SIZE) {
    throw new Error("File exceeds Telegram's 50 MB bot upload limit");
  }

  const contentType = response.headers.get("content-type") || "";
  if (contentType.includes("text/html")) {
    throw new Error("GitHub returned a web page instead of the APK file");
  }

  const buffer = await response.arrayBuffer();
  if (buffer.byteLength === 0) throw new Error("Downloaded file is empty");
  if (buffer.byteLength > MAX_FILE_SIZE) {
    throw new Error("File exceeds Telegram's 50 MB bot upload limit");
  }

  return new Blob([buffer], {
    type: "application/vnd.android.package-archive"
  });
}

async function sendDocument(env, file, blob) {
  const form = new FormData();
  form.set("chat_id", String(env.CHANNEL_ID));
  form.set("caption", (file.caption + "\n======").slice(0, MAX_CAPTION_LENGTH));
  form.set("parse_mode", "HTML");
  form.set("document", blob, file.filename);

  const response = await fetch(TELEGRAM_API + "/bot" + env.BOT_TOKEN + "/sendDocument", {
    method: "POST",
    body: form
  });

  const result = await response.json();
  if (!response.ok || !result.ok) {
    throw new Error(result.description || "Telegram sendDocument failed");
  }
}

async function sendFooter(env) {
  const footer = [
    "<blockquote>@aristapanel</blockquote>",
    "======",
    '<blockquote><a href="https://github.com/aristateam/AristaVpn_Android">گیتهاب پروژه</a></blockquote>'
  ].join("\n");

  const response = await fetch(TELEGRAM_API + "/bot" + env.BOT_TOKEN + "/sendMessage", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: env.CHANNEL_ID,
      text: footer,
      parse_mode: "HTML",
      disable_web_page_preview: true
    })
  });

  const result = await response.json();
  if (!response.ok || !result.ok) {
    throw new Error(result.description || "Telegram footer send failed");
  }
}

async function sendMessage(env, chatId, text) {
  const response = await fetch(TELEGRAM_API + "/bot" + env.BOT_TOKEN + "/sendMessage", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text })
  });
  const result = await response.json();
  if (!response.ok || !result.ok) {
    throw new Error(result.description || "Telegram sendMessage failed");
  }
}

function defaultCaption(filename) {
  const version = filename.match(/(?:AristaVpn|AristaVPN)[_-]?v?(\d+(?:\.\d+){1,3}(?:[-+][A-Za-z0-9.-]+)?)/i)?.[1];
  const architectures = [
    ["ARM64-v8a", /arm64[-_]?v8a/i],
    ["armeabi-v7a", /armeabi[-_]?v7a/i],
    ["x86_64", /x86[-_]?64/i],
    ["x86", /(?:^|[-_])x86(?:[-_.]|$)/i],
    ["universal", /universal/i]
  ];
  const arch = architectures.find(([, pattern]) => pattern.test(filename))?.[0];
  return (version ? "AristaVpn " + version : "AristaVpn") + (arch ? " | " + arch : "");
}

function safeFilename(name) {
  return String(name).replace(/[\\/\r\n"]/g, "_").slice(0, 180) || "download.apk";
}

function safeError(error) {
  return String(error?.message || error || "Unknown error").slice(0, 300);
}

function helpText() {
  return [
    "ربات انتشار APK آریستا",
    "",
    "لینک فایل GitHub Release را ارسال کن تا مستقیماً در کانال منتشر شود.",
    "برای چند فایل، هر لینک را در یک خط بفرست.",
    "",
    "کپشن اختصاصی:",
    "URL | متن کپشن",
    "",
    "اگر کپشن ننویسی، کپشن از نسخه و معماری نام فایل ساخته می‌شود.",
    "پس از ارسال فایل‌ها، امضای کانال و لینک گیتهاب پروژه اضافه می‌شود.",
    "",
    "حداکثر حجم هر فایل: ۵۰ مگابایت."
  ].join("\n");
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" }
  });
}
