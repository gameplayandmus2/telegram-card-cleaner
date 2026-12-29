import asyncio
import logging
import os
import sqlite3
import time
from pathlib import Path

from aiogram import Bot, Dispatcher, F
from aiogram.exceptions import TelegramBadRequest, TelegramForbiddenError, TelegramRetryAfter
from aiogram.types import Message
from dotenv import load_dotenv

load_dotenv()
logging.basicConfig(level=logging.INFO, format='%(asctime)s %(levelname)s %(message)s')
TOKEN = os.environ['BOT_TOKEN']
DELAY = float(os.getenv('DELETE_DELAY_MINUTES', '5')) * 60
if not 0 < DELAY < 47 * 3600:
    raise ValueError('DELETE_DELAY_MINUTES must be positive and below 2820')
CHAT_ID = os.getenv('ALLOWED_CHAT_ID', '').strip()
DB_PATH = Path(os.getenv('DB_PATH', 'data/queue.db'))
DB_PATH.parent.mkdir(parents=True, exist_ok=True)
db = sqlite3.connect(DB_PATH)
db.execute('CREATE TABLE IF NOT EXISTS queue (chat_id INTEGER, message_id INTEGER, due REAL, PRIMARY KEY(chat_id, message_id))')
db.commit()
dp = Dispatcher()

@dp.message(F.text)
async def handle(message: Message):
    if message.chat.type not in ('group', 'supergroup'):
        return
    if CHAT_ID and message.chat.id != int(CHAT_ID):
        return
    if message.text.strip().casefold() not in {'/карта', '.карта'}:
        return
    db.execute('INSERT OR IGNORE INTO queue VALUES (?, ?, ?)', (message.chat.id, message.message_id, message.date.timestamp() + DELAY))
    db.commit()
    logging.info('Queued chat=%s message=%s', message.chat.id, message.message_id)

async def worker(bot: Bot):
    while True:
        rows = db.execute('SELECT chat_id, message_id FROM queue WHERE due <= ? ORDER BY due LIMIT 100', (time.time(),)).fetchall()
        for chat_id, message_id in rows:
            try:
                await bot.delete_message(chat_id, message_id)
                logging.info('Deleted chat=%s message=%s', chat_id, message_id)
            except TelegramRetryAfter as exc:
                await asyncio.sleep(exc.retry_after)
                break
            except (TelegramBadRequest, TelegramForbiddenError) as exc:
                logging.warning('Cannot delete %s/%s: %s', chat_id, message_id, exc)
            except Exception:
                logging.exception('Temporary deletion failure; will retry')
                continue
            db.execute('DELETE FROM queue WHERE chat_id=? AND message_id=?', (chat_id, message_id))
            db.commit()
        await asyncio.sleep(2)

async def main():
    bot = Bot(TOKEN)
    task = asyncio.create_task(worker(bot))
    try:
        await dp.start_polling(bot, handle_as_tasks=False, close_bot_session=False)
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        await bot.session.close()
        db.close()

if __name__ == '__main__':
    asyncio.run(main())
