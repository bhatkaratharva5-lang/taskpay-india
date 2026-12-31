export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: cors });
    }

    const json = (data, status = 200) =>
      new Response(JSON.stringify(data), {
        status,
        headers: { "Content-Type": "application/json", ...cors },
      });

    const clientIP = request.headers.get("CF-Connecting-IP") || "0.0.0.0";

    try {
      // 1. SEND EMAIL OTP
      if (url.pathname === "/api/auth/send-otp" && request.method === "POST") {
        const { email } = await request.json();
        if (!email || !email.includes("@")) {
          return json({ error: "Invalid email" }, 400);
        }

        const code = String(Math.floor(100000 + Math.random() * 900000));
        const expiresAt = Date.now() + 10 * 60 * 1000;

        await env.DB.prepare(
          "INSERT OR REPLACE INTO otps (email, code, expires_at) VALUES (?, ?, ?)"
        )
          .bind(email.toLowerCase(), code, expiresAt)
          .run();

                        if (!env.RESEND_API_KEY) {
          return json({ error: "RESEND_API_KEY secret is missing in Cloudflare" }, 500);
        }

        const emailRes = await fetch("https://api.resend.com/emails", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${env.RESEND_API_KEY}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            from: "TaskPay India <onboarding@resend.dev>",
            to: email,
            subject: "Your TaskPay India OTP Code",
            html: `<h2>Your OTP: <b>${code}</b></h2><p>Valid for 10 minutes.</p>`,
          }),
        });

        if (!emailRes.ok) {
          const errText = await emailRes.text();
          return json({ error: "Resend error: " + errText }, 500);
        }

        return json({ ok: true, message: "OTP sent" });


      // 2. VERIFY OTP & SIGN UP / SIGN IN
      if (url.pathname === "/api/auth/verify" && request.method === "POST") {
        const { email, code, password } = await request.json();
        const row = await env.DB.prepare("SELECT * FROM otps WHERE email = ?")
          .bind(email.toLowerCase())
          .first();

        if (!row || row.code !== String(code) || Date.now() > row.expires_at) {
          return json({ error: "Invalid or expired OTP" }, 400);
        }

        const hash = await sha256(password || code);
        let user = await env.DB.prepare("SELECT * FROM users WHERE email = ?")
          .bind(email.toLowerCase())
          .first();

        if (!user) {
          await env.DB.prepare(
            "INSERT INTO users (email, password_hash, ip_address, is_verified) VALUES (?, ?, ?, 1)"
          )
            .bind(email.toLowerCase(), hash, clientIP)
            .run();
          user = await env.DB.prepare("SELECT * FROM users WHERE email = ?")
            .bind(email.toLowerCase())
            .first();
        }

        await env.DB.prepare("DELETE FROM otps WHERE email = ?")
          .bind(email.toLowerCase())
          .run();

        return json({ ok: true, user });
      }

      // 3. ADMIN: CREATE TASK + AUTO SHARE LINK + AUTO CHANNEL POST
      if (url.pathname === "/api/admin/task/create" && request.method === "POST") {
        const auth = request.headers.get("Authorization");
        if (auth !== `Bearer ${env.ADMIN_SECRET}`) {
          return json({ error: "Unauthorized" }, 401);
        }

        const {
          title,
          instructions,
          target_url,
          reward = 4,
          max_slots,
          expires_in_hours = 24,
        } = await request.json();

        const id = "tsk_" + Math.random().toString(36).slice(2, 8);
        const expiresAt = Date.now() + Number(expires_in_hours) * 3600 * 1000;
        const shareLink = `${env.SITE_URL}/task?id=${id}`;

        await env.DB.prepare(
          "INSERT INTO tasks (id, title, instructions, target_url, reward, max_slots, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
        )
          .bind(id, title, instructions, target_url, reward, max_slots, expiresAt)
          .run();

        if (env.BOT_TOKEN && env.CHANNEL_ID) {
          const msgText =
            `✨ <b>New Microtask Live — TaskPay India</b>\n\n` +
            `📌 <b>${title}</b>\n` +
            `💰 Reward: <b>₹${reward}</b>\n` +
            `👥 Slots: <b>${max_slots} Left</b>\n` +
            `⏳ Valid for: <b>${expires_in_hours} hrs</b>\n\n` +
            `👉 Complete task & send SS in @TaskPayOfficialBot`;

          const tgRes = await fetch(
            `https://api.telegram.org/bot${env.BOT_TOKEN}/sendMessage`,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                chat_id: env.CHANNEL_ID,
                text: msgText,
                parse_mode: "HTML",
                reply_markup: {
                  inline_keyboard: [
                    [{ text: `🚀 Start Task (₹${reward})`, url: shareLink }],
                  ],
                },
              }),
            }
          ).then((r) => r.json());

          if (tgRes?.result?.message_id) {
            await env.DB.prepare(
              "UPDATE tasks SET tg_message_id = ? WHERE id = ?"
            )
              .bind(tgRes.result.message_id, id)
              .run();
          }
        }

        return json({ ok: true, id, shareLink });
      }

      // 4. LIST ACTIVE TASKS
      if (url.pathname === "/api/tasks" && request.method === "GET") {
        const now = Date.now();
        const { results } = await env.DB.prepare(
          "SELECT * FROM tasks WHERE status = 'ACTIVE' AND used_slots < max_slots AND expires_at > ? ORDER BY created_at DESC"
        )
          .bind(now)
          .all();

        return json({ ok: true, tasks: results || [] });
      }

      // 5. SUBMIT SCREENSHOT PROOF (DUPLICATE SS CHECK + AUTO ₹4 CREDIT)
      if (url.pathname === "/api/task/submit" && request.method === "POST") {
        const { task_id, tg_id, ss_file_unique_id, ss_file_id, ip_address } =
          await request.json();
        const now = Date.now();

        const task = await env.DB.prepare("SELECT * FROM tasks WHERE id = ?")
          .bind(task_id)
          .first();

        if (
          !task ||
          task.status !== "ACTIVE" ||
          task.used_slots >= task.max_slots ||
          now > task.expires_at
        ) {
          return json({ error: "Task expired or slots full" }, 400);
        }

        const user = await env.DB.prepare("SELECT * FROM users WHERE tg_id = ?")
          .bind(String(tg_id))
          .first();
        if (!user) {
          return json({ error: "Account not linked with Telegram" }, 404);
        }

        const dupSS = await env.DB.prepare(
          "SELECT id FROM submissions WHERE ss_file_unique_id = ?"
        )
          .bind(ss_file_unique_id)
          .first();
        if (dupSS) {
          return json({ error: "Duplicate screenshot detected" }, 409);
        }

        await env.DB.prepare(
          "INSERT INTO submissions (task_id, user_id, tg_id, ss_file_unique_id, ss_file_id, ip_address) VALUES (?, ?, ?, ?, ?, ?)"
        )
          .bind(
            task_id,
            user.id,
            String(tg_id),
            ss_file_unique_id,
            ss_file_id,
            ip_address || clientIP
          )
          .run();

        await env.DB.prepare(
          "UPDATE tasks SET used_slots = used_slots + 1 WHERE id = ?"
        )
          .bind(task_id)
          .run();

        await env.DB.prepare(
          "UPDATE users SET wallet_balance = wallet_balance + ?, total_earned = total_earned + ? WHERE id = ?"
        )
          .bind(task.reward, task.reward, user.id)
          .run();

        await env.DB.prepare(
          "INSERT INTO ledger (user_id, type, amount, ref_id) VALUES (?, 'TASK_CREDIT', ?, ?)"
        )
          .bind(user.id, task.reward, task_id)
          .run();

        return json({ ok: true, credited: task.reward });
      }

      // 6. REQUEST MANUAL PAYOUT (SENDS CARD TO ADMIN 8644980176)
      if (url.pathname === "/api/payout/request" && request.method === "POST") {
        const { tg_id, upi_id, amount } = await request.json();
        const user = await env.DB.prepare("SELECT * FROM users WHERE tg_id = ?")
          .bind(String(tg_id))
          .first();

        if (!user || amount <= 0 || user.wallet_balance < amount) {
          return json({ error: "Insufficient balance" }, 400);
        }

        const payoutId = "TP-" + Math.random().toString(36).slice(2, 8).toUpperCase();
        await env.DB.prepare(
          "INSERT INTO payouts (id, user_id, tg_id, upi_id, amount) VALUES (?, ?, ?, ?, ?)"
        )
          .bind(payoutId, user.id, String(tg_id), upi_id, amount)
          .run();

        await env.DB.prepare(
          "UPDATE users SET wallet_balance = wallet_balance - ? WHERE id = ?"
        )
          .bind(amount, user.id)
          .run();

        if (env.BOT_TOKEN && env.ADMIN_TG_ID) {
          const adminCard =
            `🔔 <b>Manual Payout Request — ${payoutId}</b>\n\n` +
            `👤 User: ${user.email} (@${user.tg_username || "N/A"})\n` +
            `🆔 TG ID: <code>${tg_id}</code>\n` +
            `💰 Amount: <b>₹${amount}</b>\n` +
            `🏦 UPI ID: <code>${upi_id}</code>\n` +
            `🌐 IP: <code>${user.ip_address}</code>\n` +
            `🛡 Risk Score: <b>${user.risk_score}/100</b>`;

          await fetch(
            `https://api.telegram.org/bot${env.BOT_TOKEN}/sendMessage`,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                chat_id: env.ADMIN_TG_ID,
                text: adminCard,
                parse_mode: "HTML",
                reply_markup: {
                  inline_keyboard: [
                    [
                      {
                        text: "✅ Accept & Paid",
                        callback_data: `pay_ok:${payoutId}`,
                      },
                      {
                        text: "❌ Decline",
                        callback_data: `pay_no:${payoutId}`,
                      },
                    ],
                  ],
                },
              }),
            }
          );
        }

        return json({ ok: true, payoutId });
      }

      return json({ ok: true, service: "TaskPay India API" });
    } catch (err) {
      return json({ error: err.message }, 500);
    }
  },
};

async function sha256(str) {
  const buf = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(str)
  );
  return [...new Uint8Array(buf)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

      // 7. TELEGRAM BOT WEBHOOK (@TaskPayOfficialBot)
      if (url.pathname === "/api/tg/webhook" && request.method === "POST") {
        const update = await request.json();

        const sendTG = (chatId, text, extra = {}) =>
          fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendMessage`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              chat_id: chatId,
              text,
              parse_mode: "HTML",
              ...extra,
            }),
          });

        // A. HANDLE ADMIN BUTTON CLICKS (ACCEPT / DECLINE PAYOUT)
        if (update.callback_query) {
          const cb = update.callback_query;
          const fromId = String(cb.from.id);
          const data = cb.data || "";

          if (fromId !== String(env.ADMIN_TG_ID)) {
            await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/answerCallbackQuery`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ callback_query_id: cb.id, text: "Admin only!", show_alert: true }),
            });
            return json({ ok: true });
          }

          const [action, payoutId] = data.split(":");
          const payout = await env.DB.prepare("SELECT * FROM payouts WHERE id = ?").bind(payoutId).first();

          if (!payout || payout.status !== "PENDING") {
            await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/answerCallbackQuery`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ callback_query_id: cb.id, text: "Already processed." }),
            });
            return json({ ok: true });
          }

          if (action === "pay_ok") {
            await env.DB.prepare("UPDATE payouts SET status = 'PAID' WHERE id = ?").bind(payoutId).run();
            await sendTG(payout.tg_id, `✅ <b>Payout Completed!</b>\n\nID: <code>${payoutId}</code>\nAmount: <b>₹${payout.amount}</b>\nUPI: <code>${payout.upi_id}</code>`);
            await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/editMessageReplyMarkup`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ chat_id: cb.message.chat.id, message_id: cb.message.message_id, reply_markup: { inline_keyboard: [[{ text: "✅ MARKED PAID", callback_data: "done" }]] } }),
            });
          } else if (action === "pay_no") {
            await env.DB.prepare("UPDATE payouts SET status = 'DECLINED' WHERE id = ?").bind(payoutId).run();
            await env.DB.prepare("UPDATE users SET wallet_balance = wallet_balance + ? WHERE id = ?").bind(payout.amount, payout.user_id).run();
            await sendTG(payout.tg_id, `❌ <b>Payout Declined & Refunded</b>\n\nID: <code>${payoutId}</code>\n₹${payout.amount} has been returned to your wallet.`);
            await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/editMessageReplyMarkup`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ chat_id: cb.message.chat.id, message_id: cb.message.message_id, reply_markup: { inline_keyboard: [[{ text: "❌ DECLINED & REFUNDED", callback_data: "done" }]] } }),
            });
          }

          return json({ ok: true });
        }

        const msg = update.message;
        if (!msg) return json({ ok: true });
        const chatId = msg.chat.id;
        const tgId = String(msg.from.id);
        const username = msg.from.username || "";
        const text = (msg.text || msg.caption || "").trim();

        // B. /start COMMAND
        if (text.startsWith("/start")) {
          await sendTG(
            chatId,
            `✨ <b>Welcome to TaskPay India Official Bot!</b>\n\n` +
            `Complete verified microtasks and earn direct UPI rewards.\n\n` +
            `<b>Commands:</b>\n` +
            `• <code>/link your@email.com</code> — Link your website account\n` +
            `• <code>/wallet</code> — Check your balance\n` +
            `• <code>/tasks</code> — View live active tasks\n` +
            `• Send screenshot with caption <code>/proof TASK_ID</code> to claim reward!`,
            {
              reply_markup: {
                inline_keyboard: [[{ text: "🌐 Open TaskPay India", url: env.SITE_URL }]],
              },
            }
          );
          return json({ ok: true });
        }

        // C. /link email@example.com
        if (text.startsWith("/link ")) {
          const email = text.replace("/link ", "").trim().toLowerCase();
          const user = await env.DB.prepare("SELECT * FROM users WHERE email = ?").bind(email).first();
          if (!user) {
            await sendTG(chatId, `❌ No account found for <b>${email}</b>. Please Sign Up on ${env.SITE_URL} first.`);
            return json({ ok: true });
          }
          await env.DB.prepare("UPDATE users SET tg_id = ?, tg_username = ? WHERE email = ?").bind(tgId, username, email).run();
          await sendTG(chatId, `✅ <b>Account Linked!</b>\n\nEmail: <code>${email}</code>\nTelegram ID: <code>${tgId}</code>\nWallet: <b>₹${user.wallet_balance || 0}</b>`);
          return json({ ok: true });
        }

        // D. /wallet
        if (text === "/wallet") {
          const user = await env.DB.prepare("SELECT * FROM users WHERE tg_id = ?").bind(tgId).first();
          if (!user) {
            await sendTG(chatId, `⚠️ Link your account first using:\n<code>/link your@email.com</code>`);
            return json({ ok: true });
          }
          await sendTG(chatId, `💰 <b>Your TaskPay Wallet</b>\n\nBalance: <b>₹${user.wallet_balance || 0}</b>\nTotal Earned: <b>₹${user.total_earned || 0}</b>\n\nWithdraw anytime at ${env.SITE_URL}`);
          return json({ ok: true });
        }

        // E. /tasks
        if (text === "/tasks") {
          const { results } = await env.DB.prepare(
            "SELECT * FROM tasks WHERE status = 'ACTIVE' AND used_slots < max_slots AND expires_at > ? ORDER BY created_at DESC LIMIT 5"
          ).bind(Date.now()).all();
          if (!results || results.length === 0) {
            await sendTG(chatId, `📭 No active tasks right now. Join <b>@TaskPayIndia</b> for instant alerts!`);
            return json({ ok: true });
          }
          const list = results.map((t) => `• <b>${t.title}</b> — ₹${t.reward}\n  ID: <code>${t.id}</code> | Slots left: ${t.max_slots - t.used_slots}`).join("\n\n");
          await sendTG(chatId, `🚀 <b>Live Active Tasks</b>\n\n${list}\n\nSend screenshot with caption <code>/proof TASK_ID</code>`);
          return json({ ok: true });
        }

        // F. SCREENSHOT PROOF SUBMISSION
        if (msg.photo && text.startsWith("/proof ")) {
          const taskId = text.replace("/proof ", "").trim();
          const photo = msg.photo[msg.photo.length - 1];
          const ssRes = await fetch(`${url.origin}/api/task/submit`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              task_id: taskId,
              tg_id: tgId,
              ss_file_unique_id: photo.file_unique_id,
              ss_file_id: photo.file_id,
              ip_address: "telegram",
            }),
          }).then((r) => r.json());

          if (ssRes.ok) {
            await sendTG(chatId, `🎉 <b>Proof Accepted!</b>\n\n<b>₹${ssRes.credited}</b> has been credited to your wallet for task <code>${taskId}</code>.`);
          } else {
            await sendTG(chatId, `⚠️ <b>Submission Failed:</b> ${ssRes.error || "Invalid task or duplicate screenshot."}`);
          }
          return json({ ok: true });
        }

        return json({ ok: true });
      }
      
