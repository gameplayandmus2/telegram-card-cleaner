# Telegram Card Cleaner

Удаляет точные команды `/карта` и `.карта` в группах через заданное время. Ответы других ботов не затрагиваются.

## Локальный запуск

Python 3.11+.

```powershell
python -m venv .venv
.venv\Scripts\python -m pip install -r requirements.txt
Copy-Item .env.example .env
```

Заполните BOT_TOKEN в .env, затем запустите:

```powershell
.venv\Scripts\python bot.py
```

Создайте бота через @BotFather и добавьте его в группу администратором с правом удаления сообщений. Администратор получает сообщения пользователей даже при включенном privacy mode.

## Railway

1. Загрузите проект в GitHub, не включая .env.
2. Railway: New Project → Deploy from GitHub repo.
3. В Variables задайте BOT_TOKEN и DELETE_DELAY_MINUTES=5.
4. Для сохранения очереди добавьте Volume с mount path `/data` и задайте DB_PATH=/data/queue.db.
5. Отключите Serverless (если включен). Используйте одну реплику. Публичный домен не нужен.
6. Проверьте Deploy Logs и отправьте тестовую команду в группу.

ALLOWED_CHAT_ID — необязательный числовой ID группы. Без него бот работает во всех группах, где имеет права. ID можно увидеть в логах после тестовой команды.

Без Volume очередь может потеряться при новом деплое. Telegram ограничивает удаление сообщений возрастом 48 часов. Не запускайте локальную копию одновременно с Railway. Тарифы и наличие Volume проверяйте в Railway.
