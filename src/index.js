const TELEGRAM_API = "https://api.telegram.org";
const GITHUB_HOSTS = new Set([
  "github.com",
  "release-assets.githubusercontent.com",
  "objects.githubusercontent.com",
  "githubusercontent.com",
  "raw.githubusercontent.com"
]);
const MAX_TELEGRAM_FILE_SIZE = 50 * 1024 * 1024;
const SESSION_TTL_SECONDS = 24 * 60 * 60;
const MAX_CAPTION_LENGTH = 1024;
const encoder = new TextEncoder();

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/") {
      return json({ ok: true, service: "AristaReleasePublisherBot" });
    }

    if (request.method !== "POST") {
      return new Response("Method Not Allowed", { status: 405 });
    }

    if (url.pathname === "/internal/process") {
      if (!env.INTERNAL_SECRET || request.headers.get("X-Internal-Secret") !== env.INTERNAL_SECRET) {
        return new Response("Forbidden", { status: 403 });
      }
      const body = await request.json().catch(() => null);
      if (!body?.adminId) return json({ ok: false, error: "Missing adminId" }, 400);
      await processNextBatch(env, ctx, String(body.adminId), body.operationId);
      return json({ ok: true });
    }

    if (url.pathname !== "/telegram") return new Response("Not Found", { status: 404 });

    const secret = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
    if (env.WEBHOOK_SECRET && secret !== env.WEBHOOK_SECRET) {
      return new Response("Forbidden", { status: 403 });
    }

    let update;
    try {
      update = await request.json();
    } catch {
      return json({ ok: false, error: "Invalid JSON" }, 400);
    }

    const message = update.message;
    if (!message?.from || !message.chat) return json({ ok: true });

    const adminId = String(message.from.id);
    const allowedAdmins = parseIds(env.ADMIN_IDS);
    if (!allowedAdmins.has(adminId)) return json({ ok: true });

    // Short-lived update de-duplication keys are scoped to this admin and cleared after completion.
    if (update.update_id !== undefined) {
      const dedupeKey = "update:" + adminId + ":" + update.update_id;
      if (await env.RELEASES.get(dedupeKey)) return json({ ok: true, duplicate: true });
      await env.RELEASES.put(dedupeKey, "1", { expirationTtl: 86400 });
    }

    const text = (message.text || message.caption || "").trim();
    if (!text) {
      await sendMessage(env, message.chat.id, "پیام متنی یا لینک دریافت نشد.");
      return json({ ok: true });
    }

    const command = text.split(/\s+/, 1)[0].split("@")[0].toLowerCase();
    const sessionKey = "release:" + adminId;

    try {
      if (command === "/start" || command === "/help") {
        await sendMessage(env, message.chat.id, helpText());
      } else if (command === "/newrelease") {
        const current = await readSession(env, sessionKey);
        if (current?.status === "processing") {
          await sendMessage(env, message.chat.id, "یک انتشار در حال اجراست. ابتدا منتظر پایان آن بمانید.");
        } else {
          const session = {
            operationId: crypto.randomUUID(),
            status: "collecting",
            files: [],
            createdAt: new Date().toISOString(),
            chatId: message.chat.id
          };
          await saveSession(env, sessionKey, session);
          await sendMessage(env, message.chat.id,
            "فهرست انتشار جدید ساخته شد. لینک فایل‌های GitHub Release را ارسال کنید؛ هر لینک در یک خط.\n" +
            "برای کپشن اختصاصی بنویسید: URL | caption\n" +
            "پس از ارسال همه لینک‌ها، دستور /publish را بفرستید.");
        }
      } else if (command === "/cancel") {
        const current = await readSession(env, sessionKey);
        if (current?.status === "processing") {
          await sendMessage(env, message.chat.id, "انتشار شروع شده و قابل لغو امن نیست. اجازه دهید عملیات به پایان برسد.");
        } else if (current) {
          await env.RELEASES.delete(sessionKey);
          await cleanupUpdateKeys(env, adminId);
          await sendMessage(env, message.chat.id, "فهرست موقت انتشار لغو و پاک شد.");
        } else {
          await sendMessage(env, message.chat.id, "انتشار فعالی برای لغو وجود ندارد.");
        }
      } else if (command === "/status") {
        const current = await readSession(env, sessionKey);
        await sendMessage(env, message.chat.id, statusText(current));
      } else if (command === "/publish") {
        const current = await readSession(env, sessionKey);
        if (!current || !current.files.length) {
          await sendMessage(env, message.chat.id, "فایلی برای انتشار ثبت نشده است. ابتدا /newrelease را بفرستید.");
        } else if (current.status === "processing") {
          await sendMessage(env, message.chat.id, "این انتشار در حال اجراست.");
        } else {
          current.status = "processing";
          current.startedAt = new Date().toISOString();
          current.cursor = 0;
          current.errors = [];
          await saveSession(env, sessionKey, current);
          await sendMessage(env, message.chat.id,
            "انتشار شروع شد. تعداد فایل‌ها: " + current.files.length +
            "\nفایل‌ها در گروه‌های حداکثر ۱۰تایی ارسال می‌شوند.");
          ctx.waitUntil(triggerProcessor(env, adminId, current.operationId));
        }
      } else if (text.startsWith("/")) {
        await sendMessage(env, message.chat.id, "دستور ناشناخته است. /help");
      } else {
        const current = await readSession(env, sessionKey);
        if (!current || current.status !== "collecting") {
          await sendMessage(env, message.chat.id, "برای دریافت لینک‌ها ابتدا /newrelease را بفرستید.");
        } else {
          const added = parseIncomingLinks(text);
          if (!added.length) {
            await sendMessage(env, message.chat.id, "لینک معتبر GitHub Release پیدا نشد.");
          } else {
            const known = new Set(current.files.map(file => file.url));
            const fresh = added.filter(file => {
              if (known.has(file.url)) return false;
              known.add(file.url);
              return true;
            });
            for (const file of fresh) current.files.push(file);
            await saveSession(env, sessionKey, current);
            await sendMessage(env, message.chat.id,
              fresh.length + " لینک جدید ثبت شد. مجموع فایل‌ها: " + current.files.length +
              (fresh.length !== added.length ? "\nلینک تکراری در همین انتشار نادیده گرفته شد." : ""));
          }
        }
      }
    } catch (error) {
      console.error("Update handling failed:", error);
      await sendMessage(env, message.chat.id, "خطا در پردازش پیام: " + safeError(error));
    }

    return json({ ok: true });
  }
};

function parseIds(value) {
  return new Set(String(value || "").split(",").map(x => x.trim()).filter(Boolean));
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" }
  });
}

function helpText() {
  return [
    "ربات انتشار فایل‌های GitHub Release",
    "",
    "/newrelease — ساخت فهرست انتشار",
    "ارسال لینک‌ها — هر لینک در یک خط",
    "URL | caption — کپشن اختصاصی برای یک فایل",
    "/publish — شروع انتشار در کانال",
    "/status — وضعیت فهرست یا انتشار",
    "/cancel — لغو فهرست قبل از انتشار",
    "/help — راهنما",
    "",
    "انتشار فقط با دستور مدیر انجام می‌شود."
  ].join("\n");
}

function statusText(session) {
  if (!session) return "انتشار فعالی وجود ندارد.";
  const done = session.files.filter(file => file.sent).length;
  return [
    "وضعیت: " + session.status,
    "تعداد کل: " + session.files.length,
    "ارسال‌شده: " + done,
    "باقی‌مانده: " + (session.files.length - done),
    session.errors?.length ? "خطاها: " + session.errors.length : ""
  ].filter(Boolean).join("\n");
}

async function readSession(env, key) {
  const raw = await env.RELEASES.get(key);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

async function saveSession(env, key, session) {
  await env.RELEASES.put(key, JSON.stringify(session), { expirationTtl: SESSION_TTL_SECONDS });
}

function parseIncomingLinks(text) {
  const output = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const separator = trimmed.indexOf(" | ");
    const rawUrl = (separator >= 0 ? trimmed.slice(0, separator) : trimmed).trim();
    const caption = separator >= 0 ? trimmed.slice(separator + 3).trim() : "";
    try {
      const url = new URL(rawUrl);
      if (url.protocol !== "https:" || url.hostname !== "github.com" ||
          !url.pathname.includes("/releases/download/")) continue;
      const filename = decodeURIComponent(url.pathname.split("/").pop() || "download.apk");
      output.push({
        url: url.toString(),
        filename: safeFilename(filename),
        caption: caption ? caption.slice(0, MAX_CAPTION_LENGTH) : defaultCaption(filename),
        sent: false
      });
    } catch {
      // Ignore non-URL lines.
    }
  }
  return output;
}

function safeFilename(name) {
  return name.replace(/[\\/\r\n"]/g, "_").slice(0, 180) || "download.apk";
}

function defaultCaption(filename) {
  const name = filename.replace(/\.apk$/i, "").replace(/[_-]+/g, " ").trim();
  const arch = [
    ["arm64 v8a", /arm64[-_]?v8a/i],
    ["armeabi v7a", /armeabi[-_]?v7a/i],
    ["x86 64", /x86[-_]?64/i],
    ["x86", /(?:^|[-_])x86(?:[-_.]|$)/i],
    ["universal", /universal/i]
  ].find(([, pattern]) => pattern.test(filename));
  return arch ? "AristaVPN — " + arch[0] : (name || "AristaVPN");
}

async function sendMessage(env, chatId, text) {
  const response = await fetch(TELEGRAM_API + "/bot" + env.BOT_TOKEN + "/sendMessage", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text })
  });
  const result = await response.json();
  if (!result.ok) throw new Error(result.description || "Telegram sendMessage failed");
  return result.result;
}

async function triggerProcessor(env, adminId, operationId) {
  const endpoint = env.WORKER_URL.replace(/\/$/, "") + "/internal/process";
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "X-Internal-Secret": env.INTERNAL_SECRET
    },
    body: JSON.stringify({ adminId, operationId })
  });
  if (!response.ok) throw new Error("Processor trigger failed: HTTP " + response.status);
}

async function processNextBatch(env, ctx, adminId, operationId) {
  const key = "release:" + adminId;
  const session = await readSession(env, key);
  if (!session || session.status !== "processing" || session.operationId !== operationId) return;

  const start = session.cursor || 0;
  const batch = session.files.slice(start, start + 10);
  if (!batch.length) {
    await sendMessage(env, session.chatId, "انتشار کامل شد. " + session.files.length + " فایل با موفقیت ارسال شد.");
    await env.RELEASES.delete(key);
    await cleanupUpdateKeys(env, adminId);
    return;
  }

  try {
    const result = batch.length === 1
      ? await telegramSendDocument(env, batch[0])
      : await telegramSendMediaGroup(env, batch);
    if (!result.ok) throw new Error(result.description || "Telegram upload failed");

    for (let i = start; i < start + batch.length; i++) session.files[i].sent = true;
    session.cursor = start + batch.length;
    await saveSession(env, key, session);

    if (session.cursor >= session.files.length) {
      await sendMessage(env, session.chatId, "انتشار کامل شد. " + session.files.length + " فایل با موفقیت ارسال شد.");
      await env.RELEASES.delete(key);
      await cleanupUpdateKeys(env, adminId);
    } else {
      await sendMessage(env, session.chatId,
        "گروه ارسال شد: " + session.cursor + " از " + session.files.length +
        ". گروه بعدی در حال پردازش است.");
      ctx.waitUntil(triggerProcessor(env, adminId, operationId));
    }
  } catch (error) {
    session.status = "failed";
    session.errors = session.errors || [];
    session.errors.push({
      at: new Date().toISOString(),
      cursor: start,
      message: safeError(error)
    });
    await saveSession(env, key, session);
    await sendMessage(env, session.chatId,
      "انتشار متوقف شد. فایل‌های ارسال‌نشده در KV حفظ شدند.\n" +
      "خطا: " + safeError(error) + "\nبرای مشاهده وضعیت /status را بفرستید.");
  }
}

async function telegramSendDocument(env, file) {
  return sendMultipart(env, "sendDocument", [
    { name: "chat_id", value: String(env.CHANNEL_ID) },
    { name: "caption", value: file.caption },
    { name: "document", file }
  ]);
}

async function telegramSendMediaGroup(env, files) {
  const media = files.map((file, index) => ({
    type: "document",
    media: "attach://file" + index,
    caption: file.caption
  }));
  const parts = [
    { name: "chat_id", value: String(env.CHANNEL_ID) },
    { name: "media", value: JSON.stringify(media) }
  ];
  files.forEach((file, index) => parts.push({ name: "file" + index, file }));
  return sendMultipart(env, "sendMediaGroup", parts);
}

// Stream multipart bodies so a group of APKs does not need to be buffered in Worker memory.
async function sendMultipart(env, method, parts) {
  const boundary = "----AristaReleasePublisher" + crypto.randomUUID().replace(/-/g, "");
  const bodyParts = [];
  for (const part of parts) {
    if (part.value !== undefined) {
      bodyParts.push({ bytes: encoder.encode(
        "--" + boundary + "\r\n" +
        'Content-Disposition: form-data; name="' + part.name + '"\r\n\r\n' +
        part.value + "\r\n"
      ) });
    } else {
      bodyParts.push({ bytes: encoder.encode(
        "--" + boundary + "\r\n" +
        'Content-Disposition: form-data; name="' + part.name + '"; filename="' + part.file.filename + '"\r\n' +
        "Content-Type: application/vnd.android.package-archive\r\n\r\n"
      ) });
      bodyParts.push({ file: part.file });
      bodyParts.push({ bytes: encoder.encode("\r\n") });
    }
  }
  bodyParts.push({ bytes: encoder.encode("--" + boundary + "--\r\n") });

  let index = 0;
  let reader = null;
  let currentFileBytes = 0;
  const stream = new ReadableStream({
    async pull(controller) {
      try {
        while (index < bodyParts.length) {
          const part = bodyParts[index];
          if (part.bytes) {
            index++;
            controller.enqueue(part.bytes);
            return;
          }
          if (!reader) {
            const response = await fetchGitHubAsset(env, part.file.url);
            if (!response.ok) throw new Error("GitHub download failed: HTTP " + response.status);
            const declared = Number(response.headers.get("content-length") || 0);
            if (declared > MAX_TELEGRAM_FILE_SIZE) throw new Error(part.file.filename + " exceeds Telegram's 50 MB file limit");
            if (!response.body) throw new Error("Empty download response: " + part.file.filename);
            reader = response.body.getReader();
            currentFileBytes = 0;
          }
          const chunk = await reader.read();
          if (!chunk.done) {
            currentFileBytes += chunk.value.byteLength;
            if (currentFileBytes > MAX_TELEGRAM_FILE_SIZE) throw new Error(part.file.filename + " exceeds Telegram's 50 MB file limit");
            controller.enqueue(chunk.value);
            return;
          }
          reader = null;
          index++;
        }
        controller.close();
      } catch (error) {
        try { await reader?.cancel(); } catch {}
        controller.error(error);
      }
    },
    async cancel() {
      try { await reader?.cancel(); } catch {}
    }
  });

  const response = await fetch(TELEGRAM_API + "/bot" + env.BOT_TOKEN + "/" + method, {
    method: "POST",
    headers: { "content-type": "multipart/form-data; boundary=" + boundary },
    body: stream
  });
  return response.json();
}

async function fetchGitHubAsset(env, assetUrl) {
  const parsed = new URL(assetUrl);
  if (parsed.protocol !== "https:" || parsed.hostname !== "github.com" ||
      !parsed.pathname.includes("/releases/download/")) {
    throw new Error("Only direct GitHub Release asset links are accepted");
  }
  const headers = { "accept": "application/octet-stream" };
  if (env.GITHUB_TOKEN) headers.authorization = "Bearer " + env.GITHUB_TOKEN;
  const response = await fetch(assetUrl, { headers, redirect: "follow" });
  const finalUrl = new URL(response.url);
  if (!GITHUB_HOSTS.has(finalUrl.hostname)) {
    await response.body?.cancel();
    throw new Error("GitHub asset redirected to an untrusted host");
  }
  return response;
}

async function cleanupUpdateKeys(env, adminId) {
  let cursor;
  do {
    const page = await env.RELEASES.list({ prefix: "update:" + adminId + ":", cursor, limit: 1000 });
    await Promise.all(page.keys.map(item => env.RELEASES.delete(item.name)));
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
}

function safeError(error) {
  return String(error?.message || error || "Unknown error").slice(0, 500);
}
