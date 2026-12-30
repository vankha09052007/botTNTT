import { Router } from 'express';
import {
  clearChatMessages,
  getChatMessages,
  getConfig,
  getWebhookStatus,
  listChats,
  registerWebhook,
  removeWebhook,
  testChat,
  updateConfig
} from '../controllers/adminController.js';
import { handleZaloWebhook } from '../controllers/webhookController.js';
import { handleTaskReminder } from '../controllers/taskReminderController.js';
import { requireAdminAuth } from '../middleware/auth.js';
import { createRateLimiter } from '../middleware/rateLimit.js';

export const apiRouter = Router();

const webhookLimiter = createRateLimiter({ windowMs: 60_000, max: 120 });
const testChatLimiter = createRateLimiter({ windowMs: 60_000, max: 20 });

apiRouter.post('/webhook/zalo', webhookLimiter, handleZaloWebhook);
apiRouter.post('/webhook/task-reminder', webhookLimiter, handleTaskReminder);

apiRouter.use(requireAdminAuth);

apiRouter.get('/config', getConfig);
apiRouter.put('/config', updateConfig);

apiRouter.get('/chats', listChats);
apiRouter.get('/chats/:chatId', getChatMessages);
apiRouter.delete('/chats/:chatId', clearChatMessages);

apiRouter.post('/test-chat', testChatLimiter, testChat);

apiRouter.get('/webhook/info', getWebhookStatus);
apiRouter.post('/webhook/set', registerWebhook);
apiRouter.post('/webhook/delete', removeWebhook);
