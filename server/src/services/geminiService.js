import { GoogleGenAI } from '@google/genai';
import { MessageLog } from '../models/MessageLog.js';
import { TaskSnapshot } from '../models/TaskSnapshot.js';
import { withRetry } from '../utils/retry.js';

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_AUDIO_BYTES = 15 * 1024 * 1024;
const MEDIA_FETCH_TIMEOUT_MS = 15_000;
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

export async function fetchMediaAsBase64(
  url,
  { expectedPrefix = 'image/', fallbackMime = 'image/jpeg', maxBytes = MAX_IMAGE_BYTES } = {}
) {
  if (!url || !String(url).startsWith('https://')) {
    throw new Error('Media URL must use https://');
  }

  return withRetry(async () => {
    const response = await fetch(url, { signal: AbortSignal.timeout(MEDIA_FETCH_TIMEOUT_MS) });
    if (!response.ok) {
      const err = new Error(`Failed to fetch media (${response.status})`);
      err.status = response.status;
      throw err;
    }

    const contentType = response.headers.get('content-type') || fallbackMime;
    const mimeType = contentType.split(';')[0].trim();
    const arrayBuffer = await response.arrayBuffer();

    if (arrayBuffer.byteLength > maxBytes) {
      throw new Error(`Media exceeds ${Math.round(maxBytes / (1024 * 1024))}MB limit`);
    }

    return {
      mimeType: mimeType.startsWith(expectedPrefix) ? mimeType : fallbackMime,
      base64: Buffer.from(arrayBuffer).toString('base64')
    };
  });
}

export function fetchImageAsBase64(url) {
  return fetchMediaAsBase64(url, {
    expectedPrefix: 'image/',
    fallbackMime: 'image/jpeg',
    maxBytes: MAX_IMAGE_BYTES
  });
}

export function fetchAudioAsBase64(url) {
  return fetchMediaAsBase64(url, {
    expectedPrefix: 'audio/',
    fallbackMime: 'audio/aac',
    maxBytes: MAX_AUDIO_BYTES
  });
}

function extractGroundingSources(response) {
  const chunks = response.candidates?.[0]?.groundingMetadata?.groundingChunks;
  if (!Array.isArray(chunks)) {
    return [];
  }

  const seen = new Set();
  const sources = [];
  for (const chunk of chunks) {
    const uri = chunk?.web?.uri;
    if (!uri || seen.has(uri)) {
      continue;
    }
    seen.add(uri);
    sources.push({
      title: chunk.web.title || uri,
      uri
    });
  }
  return sources.slice(0, 5);
}

export function formatReplyWithSources(text, sources = []) {
  if (!sources.length) {
    return text;
  }
  const lines = sources.map((s, idx) => `${idx + 1}. ${s.title}\n${s.uri}`);
  return `${text}\n\nNguồn tham khảo:\n${lines.join('\n')}`;
}

export async function generateGeminiReply({ chatId, userText, image, audio, config }) {
  const ai = getAiClient();
  const limit = config.maxHistoryMessages ?? 10;

  let historyDocs = [];
  if (limit > 0) {
    historyDocs = await MessageLog.find({ chatId })
      .sort({ createdAt: -1 })
      .limit(limit)
      .lean();
    historyDocs.reverse();
  }

  // Đọc dữ liệu task thật mới nhất từ MongoDB để ghép vào System Instruction
  const snapshot = await TaskSnapshot.findOne({ key: 'latest' }).lean();
  const taskContext = snapshot?.summaryText
    ? `\n\n[DỮ LIỆU TASK MỚI NHẤT TỪ GOOGLE SHEETS]\n${snapshot.summaryText}\n\nQUY TẮC: Chỉ dựa vào dữ liệu trên để trả lời các câu hỏi về task/deadline/tiến độ của các ban. Giữ nguyên chính xác tên ban, tên task và deadline. Nếu không tìm thấy task nào của ban đó trong danh sách trên thì nói rõ là chưa thấy trong bản cập nhật mới nhất, TUYỆT ĐỐI KHÔNG tự bịa ra task.`
    : `\n\nQUY TẮC: Hiện chưa có dữ liệu task đồng bộ từ Google Sheets. Nếu ai hỏi task cụ thể của ban nào thì báo họ kiểm tra trực tiếp file 1. TASK TRACKING hoặc chờ bản tin sáng, TUYỆT ĐỐI KHÔNG tự bịa ra task.`;

const userParts = [];
  let promptText = userText?.trim() || '';
  if (!promptText && image) {
    promptText = 'Hãy xem hình ảnh này và hỗ trợ giải đáp hoặc tóm tắt nội dung liên quan đến công việc/sự kiện TNTT27.';
  } else if (!promptText && audio) {
    promptText = 'Hãy nghe đoạn ghi âm này và trả lời ngắn gọn, rõ ràng cho thành viên BTC TNTT27.';
  }

  if (promptText) {
    userParts.push({ text: promptText });
  }
  if (image?.base64) {
    userParts.push({
      inlineData: {
        mimeType: image.mimeType || 'image/jpeg',
        data: image.base64
      }
    });
  }
  if (audio?.base64) {
    userParts.push({
      inlineData: {
        mimeType: audio.mimeType || 'audio/aac',
        data: audio.base64
      }
    });
  }

  const contents = [
    ...historyDocs.map((doc) => ({
      role: doc.role,
      parts: [{ text: doc.text }]
    })),
    {
      role: 'user',
      parts: userParts
    }
  ];

  const genConfig = {
    systemInstruction: `${config.systemInstruction || ''}${taskContext}`,
    temperature: config.temperature ?? 0.3
  };
  if (config.enableSearchGrounding !== false) {
    genConfig.tools = [{ googleSearch: {} }];
  }

  const response = await withRetry(() =>
    ai.models.generateContent({
      model: config.model || 'gemini-3.5-flash-lite',
      contents,
      config: genConfig
    })
  );

  const rawText = response.text?.trim() || 'Xin lỗi, tôi chưa thể tạo câu trả lời lúc này.';
const text = rawText
  .replace(/\*\*(.*?)\*\*/g, '$1') // bỏ **in đậm**
  .replace(/\*(.*?)\*/g, '$1')     // bỏ *in nghiêng*
  .replace(/^#+\s*/gm, '')         // bỏ ### tiêu đề
  .replace(/`([^`]*)`/g, '$1');    // bỏ `code`
  const sources = extractGroundingSources(response);
  return { text, sources };
}
