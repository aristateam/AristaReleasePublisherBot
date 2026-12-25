const TELEGRAM_API = "https://api.telegram.org";
const GITHUB_API = "https://api.github.com";
const MAX_CAPTION_LENGTH = 1024;
const SESSION_TTL_SECONDS = 24 * 60 * 60;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/") {
      return json({ ok: true, service: "AristaReleasePublisherBot" });
    }
    if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 });

    if (url.pathname.startsWith("/internal/")) {
      if (!env.INTERNAL_SECRET || request.headers.get("X-Internal-Secret") !== env.INTERNAL_SECRET) {
        return new Response("Forbidden", { status: 403 });
      }
      return handleInternal(request, env, url.pathname);
    }

    if (url.pathname !== "/telegram") return new Response("Not Found", { status: 404 });

    if (!env.WEBHOOK_SECRET ||
        request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.WEBHOOK_SECRET) {
      return new Response("Forbidden", { status: 403 });
    }

    const update = await request.json().catch(() => null);
    const message = update?.message;
    if (!message?.from || !message.chat) return json({ ok: true });

    const adminId = String(message.from.id);
    if (!parseIds(env.ADMIN_IDS).has(adminId)) return json({ ok: true });

    const text = (message.text || message.caption || "").trim();
    if (!text) {
      await sendMessage(env, message.chat.id, "پیام متنی یا لینک دریافت نشد.");
      return json({ ok: true });
    }

    const command = text.split(/\s+/, 1)[0].split("@")[0].toLowerCase();
    const sessionKey = "release:" + adminId;
    const seenSession = await readSession(env, sessionKey);
    if (update.update_id !== undefined && seenSession?.lastUpdateId === update.update_id) {
      return json({ ok: true, duplicate: true });
    }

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
            lastUpdateId: update.update_id,
            files: [],
            cursor: 0,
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
          await sendMessage(env, message.chat.id, "فهرست موقت انتشار لغو و پاک شد.");
        } else {
          await sendMessage(env, message.chat.id, "انتشار فعالی برای لغو وجود ندارد.");
        }
      } else if (command === "/status") {
        await sendMessage(env, message.chat.id, statusText(await readSession(env, sessionKey)));
      } else if (command === "/publish") {
        const current = await readSession(env, sessionKey);
        if (!current || !current.files.length) {
          await sendMessage(env, message.chat.id, "فایلی برای انتشار ثبت نشده است. ابتدا /newrelease را بفرستید.");
        } else if (current.status === "processing") {
          await sendMessage(env, message.chat.id, "این انتشار در حال اجراست.");
        } else {
          current.status = "processing";
          current.lastUpdateId = update.update_id;
          current.startedAt = new Date().toISOString();
          current.errors = [];
          await saveSession(env, sessionKey, current);
          try {
            await dispatchPublish(env, adminId, current.operationId);
            await sendMessage(env, message.chat.id,
              "درخواست انتشار به GitHub Actions ارسال شد. تعداد فایل‌ها: " + current.files.length +
              "\nفایل‌ها در گروه‌های حداکثر ۱۰تایی منتشر می‌شوند.");
          } catch (error) {
            current.status = "failed";
            current.errors.push({ at: new Date().toISOString(), cursor: current.cursor || 0, message: safeError(error) });
            await saveSession(env, sessionKey, current);
            await sendMessage(env, message.chat.id, "شروع انتشار ناموفق بود؛ فهرست در KV حفظ شد.\n" + safeError(error));
          }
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
            current.files.push(...fresh);
            current.lastUpdateId = update.update_id;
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

async function handleInternal(request, env, path) {
  const body = await request.json().catch(() => null);
  if (!body?.adminId || !body?.operationId) return json({ ok: false, error: "Missing operation identifiers" }, 400);

  const adminId = String(body.adminId);
  const key = "release:" + adminId;
  const session = await readSession(env, key);
  if (!session || session.operationId !== body.operationId) {
    return json({ ok: false, error: "Release session not found" }, 404);
  }

  if (path === "/internal/session") {
    if (session.status !== "processing") return json({ ok: false, error: "Release is not processing" }, 409);
    return json({ ok: true, session });
  }

  if (path === "/internal/progress") {
    const cursor = Number(body.cursor);
    if (!Number.isInteger(cursor) || cursor < (session.cursor || 0) || cursor > session.files.length) {
      return json({ ok: false, error: "Invalid progress cursor" }, 400);
    }
    session.cursor = cursor;
    await saveSession(env, key, session);
    return json({ ok: true, cursor });
  }

  if (path === "/internal/complete") {
    await env.RELEASES.delete(key);
    await sendMessage(env, session.chatId, "انتشار کامل شد. " + session.files.length + " فایل با موفقیت ارسال شد؛ داده‌های موقت پاک شدند.");
    return json({ ok: true });
  }

  if (path === "/internal/fail") {
    session.status = "failed";
    session.errors = session.errors || [];
    session.errors.push({
      at: new Date().toISOString(),
      cursor: session.cursor || 0,
      message: safeError(body.error || "Publisher job failed")
    });
    await saveSession(env, key, session);
    await sendMessage(env, session.chatId,
      "انتشار متوقف شد. فایل‌های ارسال‌نشده در KV حفظ شدند.\n" +
      "ارسال‌شده: " + (session.cursor || 0) + " از " + session.files.length +
      "\nخطا: " + safeError(body.error || "Unknown error"));
    return json({ ok: true });
  }

  return new Response("Not Found", { status: 404 });
}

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
  return [
    "وضعیت: " + session.status,
    "تعداد کل: " + session.files.length,
    "ارسال‌شده: " + (session.cursor || 0),
    "باقی‌مانده: " + (session.files.length - (session.cursor || 0)),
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
        caption: caption ? caption.slice(0, MAX_CAPTION_LENGTH) : defaultCaption(filename)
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
    ["arm64-v8a", /arm64[-_]?v8a/i],
    ["armeabi-v7a", /armeabi[-_]?v7a/i],
    ["x86_64", /x86[-_]?64/i],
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

async function dispatchPublish(env, adminId, operationId) {
  if (!env.GH_DISPATCH_TOKEN || !env.GH_REPOSITORY) {
    throw new Error("GH_DISPATCH_TOKEN or GH_REPOSITORY is not configured");
  }
  const response = await fetch(GITHUB_API + "/repos/" + env.GH_REPOSITORY + "/dispatches", {
    method: "POST",
    headers: {
      "accept": "application/vnd.github+json",
      "authorization": "Bearer " + env.GH_DISPATCH_TOKEN,
      "content-type": "application/json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "AristaReleasePublisherBot"
    },
    body: JSON.stringify({
      event_type: "publish-release",
      client_payload: { admin_id: adminId, operation_id: operationId }
    })
  });
  if (response.status !== 204) {
    const detail = await response.text();
    throw new Error("GitHub dispatch failed: HTTP " + response.status + " " + detail.slice(0, 250));
  }
}

function safeError(error) {
  return String(error?.message || error || "Unknown error").slice(0, 500);
}
