import { TaskSnapshot } from '../models/TaskSnapshot.js';
import { GoogleGenAI } from '@google/genai';
import { BotConfig } from '../models/BotConfig.js';
import { safeCompare } from '../middleware/auth.js';
import { sendZaloMessage } from '../services/zaloService.js';
import { withRetry } from '../utils/retry.js';

let aiClient = null;
function getAiClient() {
  if (!process.env.GEMINI_API_KEY) {
    throw new Error('GEMINI_API_KEY is not configured');
  }
  if (!aiClient) {
    aiClient = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
  }
  return aiClient;
}

export async function handleTaskReminder(req, res) {
  try {
    // 1. Bảo mật bằng Secret Token (tận dụng ZALO_WEBHOOK_SECRET hoặc biến mới TASK_WEBHOOK_SECRET)
    const expectedSecret = process.env.TASK_WEBHOOK_SECRET || process.env.ZALO_WEBHOOK_SECRET;
    if (expectedSecret) {
      const provided = req.headers['x-task-secret'] || req.headers['x-bot-api-secret-token'] || '';
      if (!safeCompare(String(provided), String(expectedSecret))) {
        return res.status(401).json({ ok: false, error: 'Unauthorized' });
      }
    }

    // 2. Lấy dữ liệu gửi từ Google Apps Script
    const {
      chatId,
      nowText,
      urgent12h = [],
      warning3d = [],
      newTasks = [],
      inProgress = [],
      useAi = true
    } = req.body || {};

    if (!chatId) {
      return res.status(400).json({ ok: false, error: 'Thiếu chatId' });
    }

    if (!urgent12h.length && !warning3d.length && !newTasks.length && !inProgress.length) {
      return res.json({ ok: true, skipped: true, reason: 'Không có task nào cần nhắc' });
    }

    // 3. Tạo bản nháp thô chuẩn cấu trúc
    let rawSummary = `Thời điểm: ${nowText || new Date().toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' })}\n`;
    if (urgent12h.length) rawSummary += `\n🔴 CẤP BÁCH (≤ 12H TRƯỚC DL):\n${urgent12h.join('\n')}\n`;
    if (warning3d.length) rawSummary += `\n🟡 SẮP TỚI HẠN (CÒN ~3 NGÀY):\n${warning3d.join('\n')}\n`;
    if (newTasks.length) rawSummary += `\n🟢 TASK MỚI GIAO (ASSIGNED):\n${newTasks.join('\n')}\n`;
    if (inProgress.length) rawSummary += `\n⚪ ĐANG PROCESS / FEEDBACK:\n${inProgress.join('\n')}\n`;

    // Lưu bản dữ liệu task mới nhất vào MongoDB để AI đọc khi có người hỏi trực tiếp trong group
    await TaskSnapshot.findOneAndUpdate(
      { key: 'latest' },
      { summaryText: rawSummary, updatedAt: new Date() },
      { upsert: true, new: true }
    );

    let finalMessage = `📢 [TNTT27] CẬP NHẬT TASK TRACKING\n${rawSummary}`;

    // 4. Nhờ Gemini AI viết lại lời nhắc tự nhiên & cá nhân hóa
    if (useAi && process.env.GEMINI_API_KEY) {
      const config = (await BotConfig.findOne({ key: 'default' }).lean()) || {};
      const ai = getAiClient();
      const prompt = [
        'Bạn là trợ lý quản lý tiến độ (Task Tracker) thân thiện, năng lượng và rõ ràng cho chương trình TNTT27.',
        'Dưới đây là danh sách task thô được quét từ Google Sheets.',
        'Hãy viết thành MỘT tin nhắn thông báo gửi vào group Zalo BTC với yêu cầu:',
        '- Mở đầu ngắn gọn, năng lượng phù hợp buổi sáng/tối dựa theo giờ trong dữ liệu.',
        '- Giữ nguyên CHÍNH XÁC tên ban, tên task, ngày giờ deadline và KHÔNG tự bịa thêm task.',
        '- Highlight rõ 3 nhóm ưu tiên bằng emoji: 🔴 CẤP BÁCH (≤ 12H), 🟡 SẮP TỚI HẠN (~3 NGÀY), 🟢 MỚI GIAO (ASSIGNED), và liệt kê gọn nhóm ⚪ ĐANG PROCESS / FEEDBACK.',
        '- Kết thúc bằng 1 câu khích lệ ngắn gọn, tự nhiên.',
        '- Không dùng bảng Markdown, chỉ dùng văn bản thuần + emoji để hiển thị đẹp trên Zalo.',
        '',
        'DỮ LIỆU TASK:',
        rawSummary
      ].join('\n');

      const response = await withRetry(() =>
        ai.models.generateContent({
          model: config.model || process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite',
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          config: {
            systemInstruction: config.systemInstruction || undefined,
            temperature: 0.5
          }
        })
      );

      if (response.text?.trim()) {
        finalMessage = response.text.trim();
      }
    }

    // 5. Gửi thẳng vào group Zalo (hàm sendZaloMessage tự cắt nếu > 1900 ký tự)
    await sendZaloMessage(String(chatId), finalMessage);

    return res.json({ ok: true, sent: true });
  } catch (err) {
    console.error('Task reminder error:', err);
    return res.status(500).json({ ok: false, error: err.message });
  }
}
