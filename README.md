# Telegram Card Cleaner — Cloudflare Workers

Автоматическое удаление команд выдачи карт из Telegram-групп через N минут.
Версия 2: JavaScript, Cloudflare Workers, D1 и Cron Triggers; без VPS и постоянно работающего ПК.

## Что делает бот

- Удаляет только текстовые сообщения `/карта` и `.карта` (регистр и пробелы по краям не важны).
- Не удаляет обычные сообщения, команды с параметрами, ответы других ботов, сообщения в личке и публикации каналов.
- Если команда была изменена на обычный текст до обработки очереди, пытается отменить удаление. Обычные сообщения, отредактированные в команду, не ставятся в очередь. При одновременном редактировании и удалении возможна гонка.
- Запоминает ID чата, сообщения и срок удаления в D1. Очередь переживает редеплой; текст сообщений не сохраняется.
- Повторяет попытки при сетевых ошибках, ограничениях Telegram и недоступности удаления.
- Cron запускается раз в минуту. При задержке 5 минут удаление обычно происходит примерно через 5–6 минут; иногда возможна большая задержка (ошибки, пропуски Cron, очередь).
- Telegram разрешает удалять сообщения только младше 48 часов, поэтому просроченные задачи убираются из очереди.
- В каждом проходе обрабатывает до 15 задач; при большом потоке очередь может расти.

## Стоимость

Выбери именно Workers Free, а не Workers Paid. По документации Cloudflare на декабрь 2026 года Free включает 100 000 запросов в сутки, 5 Cron Triggers на аккаунт; D1 включает 5 млн прочитанных и 100 тыс. записанных строк в сутки, до 5 ГБ общего хранилища. Запуск каждую минуту — 1440 плановых вызовов за сутки. Вебхук дополнительно вызывается для входящих сообщений, включая обычные сообщения группы. Для обычной беседы лимитов должно хватить; при их исчерпании обработка может остановиться до восстановления лимита. Это не гарантия бессрочной доступности тарифа или SLA.

Официальные источники:
- https://developers.cloudflare.com/workers/platform/limits/
- https://developers.cloudflare.com/d1/platform/pricing/
- https://developers.cloudflare.com/workers/configuration/cron-triggers/
- https://core.telegram.org/bots/api

## 1. Подготовка

Понадобятся:
- Node.js 22.13+ (рекомендуется актуальная LTS 22 или 24): https://nodejs.org/
- Git: https://git-scm.com/
- аккаунты GitHub и Cloudflare: https://dash.cloudflare.com/
- существующий Telegram-бот-модератор (токен от BotFather).

Если уже есть Python-версия, **останови её на ПК и в Railway**. Нельзя использовать polling и webhook одного бота одновременно. Python-очередь SQLite автоматически не переносится; дождись удаления ранее поставленных команд либо удали их вручную.

Распакуй архив, открой папку проекта в VS Code и терминал PowerShell.

Если переиспользуешь старый репозиторий: скопируй новые файлы поверх старых, не удаляя скрытую папку `.git`. Удали старые `bot.py`, `requirements.txt`, `railway.json` и `.env.example`, если они остались. Старый локальный `.env` не нужен новой версии и не должен попадать в Git.

Проверь Node и установи зависимости:

```powershell
node -v
npm -v
npm install
npm test
```

Файл package-lock.json уже включён в архив; его следует закоммитить. Для воспроизводимой установки можно использовать npm ci. Тесты работают на Node.js 22.13+ и используют встроенный SQLite и подмену Telegram API (без реального токена).

## 2. Telegram: права бота

Можно использовать тот же бот, которого создавали для Python-версии. Не используй токен отдельного бота, выдающего карты.

1. Добавь бота-очистителя в группу.
2. Назначь администратором и включи только необходимое право «Удаление сообщений».
3. Бот-администратор получает сообщения пользователей даже при включённом Privacy Mode. Убедись, что он получает и команды с точкой. Если в конкретном чате есть проблемы, проверь права и настройки через @BotFather.
4. Не нужно выдавать права на бан, приглашения или редактирование информации группы.

## 3. Авторизация Cloudflare и создание D1

Выполни:

```powershell
npx wrangler login
```

В браузере войди в аккаунт Cloudflare и разреши Wrangler доступ. Если появится предложение платного тарифа — не подключай его.

Создай базу:

```powershell
npx wrangler d1 create telegram-card-cleaner-db
```

Если Wrangler предложит автоматически записать binding, можно отказаться и настроить его вручную. Скопируй UUID базы из вывода (database_id). В `wrangler.toml` замени только нулевой UUID на реальный:

```toml
[[d1_databases]]
binding = "DB"
database_name = "telegram-card-cleaner-db"
database_id = "ТВОЙ-UUID"
migrations_dir = "migrations"
```

Имя binding должно остаться DB. UUID базы не является паролем, его допустимо хранить в приватном репозитории. При повторном деплое не создавай новую БД; используй тот же UUID.

Примени миграцию в облачную базу:

```powershell
npx wrangler d1 migrations apply telegram-card-cleaner-db --remote
```

Подтверди выполнение, если будет запрос. Это создаст таблицу и индекс для очереди.

## 4. Задержка удаления и ограничение группы

В `wrangler.toml`:

```toml
[vars]
DELETE_DELAY_MINUTES = "5"
ALLOWED_CHAT_ID = ""
```

- DELETE_DELAY_MINUTES — время в минутах (больше нуля, максимум 2820; по умолчанию 5). Можно задать дробное значение, например 0.1 для теста, но Cron по-прежнему проверяет очередь раз в минуту.
- ALLOWED_CHAT_ID — оставь пустым для работы во всех группах, куда добавлен бот. Для одной беседы укажи её числовой ID, например "-1001234567890". Реальный ID можно увидеть в логах после тестовой команды (поле chat_id).
- Изменение задержки действует на новые команды; уже поставленные задачи сохраняют старый срок.
- Изменив настройки, выполни npm run deploy.
- Не записывай токен в этот файл.

## 5. Секреты и первый деплой

Создай локальный игнорируемый файл:

```powershell
Copy-Item .dev.vars.example .dev.vars
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

Скопируй случайную строку во вторую переменную. В VS Code открой .dev.vars и заполни:

```dotenv
BOT_TOKEN=ТОКЕН_БОТА_ОТ_BOTFATHER
WEBHOOK_SECRET=СЛУЧАЙНАЯ_СТРОКА_ИЗ_КОМАНДЫ
```

WEBHOOK_SECRET — отдельный секрет, не сам токен; Telegram передаёт его в заголовке для проверки подлинности запроса. Не присылай секреты в чат и не коммить .dev.vars. Файл игнорируется правилами .gitignore.

Разверни Worker вместе с секретами:

```powershell
npx wrangler deploy --secrets-file .dev.vars
```

При первом использовании Cloudflare может предложить зарегистрировать бесплатный workers.dev поддомен. Выполни это по подсказкам Wrangler или через Workers & Pages в панели Cloudflare.

В конце Wrangler покажет URL, например:

```text
https://telegram-card-cleaner.my-subdomain.workers.dev
```

Открой свой реальный URL в браузере: должен появиться текст Card Cleaner is running. Это проверяет доступность HTTP, но не права Telegram и не работу D1.

В Worker → Settings → Variables and Secrets проверь наличие BOT_TOKEN и WEBHOOK_SECRET в типе Secret. Планировщик добавляется автоматически из wrangler.toml; при первом деплое его распространение может занять до 15 минут.

## 6. Привязка webhook к Telegram

Подставь собственный URL Worker:

```powershell
npm run webhook -- set https://telegram-card-cleaner.my-subdomain.workers.dev
```

Скрипт самостоятельно добавит /webhook и передаст секрет Telegram. Токен берётся из локального .dev.vars, не отображается в команде и не выводится в лог.

Ожидаемый результат: true.

Проверь состояние:

```powershell
npm run webhook -- info
```

В результате должны быть указаны твой URL с /webhook, allowed_updates (message, edited_message) и pending_update_count. Наличие last_error_message означает, что Telegram ранее не смог доставить обновление; проверь время ошибки и текущие логи.

Чтобы отсоединить webhook (например, перед возвратом к polling):

```powershell
npm run webhook -- delete
```

Повторно привязывать webhook после обычного обновления кода не требуется, если URL и секрет не менялись.

## 7. Проверка

Открой логирование:

```powershell
npm run logs
```

В Telegram отправь тестовые сообщения:

| Сообщение | Ожидается |
| --- | --- |
| /карта | Удалится через заданное время |
| .карта | Удалится |
| .КАРТА | Удалится |
| карта | Останется |
| выдай /карта | Останется |
| /карта тест | Останется |
| ответ бота с картой | Останется |

При получении команды появится Queued с ID чата и сообщения. После успешного удаления — done. Для временных ошибок — Retry scheduled и код ошибки. Для устаревших/запрещённых задач — expired_or_disallowed.

Если хочешь проверить любую оставшуюся очередь:

```powershell
npx wrangler d1 execute telegram-card-cleaner-db --remote --command "SELECT chat_id, message_id, due_at, attempts FROM deletion_queue ORDER BY due_at LIMIT 20"
```

После успешного теста можно закрыть терминал и выключить ПК: Worker и D1 находятся в облаке.

## 8. GitHub

### Новый репозиторий

Создай пустой приватный репозиторий telegram-card-cleaner на https://github.com/new (без автоматически добавляемых README и .gitignore).

```powershell
git init
git add .
git status
git diff --cached --name-only
git commit -m "Migrate card cleaner to Cloudflare Workers"
git branch -M main
git remote add origin https://github.com/USERNAME/telegram-card-cleaner.git
git push -u origin main
```

Замени USERNAME на свой GitHub-логин.

### Старый репозиторий

Если .git уже есть и origin настроен, не выполняй git init, branch -M или remote add повторно. Проверь git status и git remote -v, затем:

```powershell
git add -A
git diff --cached --name-only
git commit -m "Migrate card cleaner to Cloudflare Workers"
git push
```

Перед коммитом убедись, что в списке нет .dev.vars, .env, токенов, node_modules или .wrangler. `.dev.vars.example` — это пустой шаблон, его сохранять можно. Если токен когда-либо попадал в историю Git, отзови его через BotFather и задай новый в Cloudflare.

### Обновления

После изменения файлов:

```powershell
npm test
git add -A
git commit -m "Update bot"
git push
npm run deploy
```

GitHub хранит исходный код; вручную выполненная команда npm run deploy обновляет Cloudflare. Автодеплой из GitHub не настроен в этой поставке. Если позже захочешь включить его, используй Workers Builds в панели Cloudflare и подключи существующий репозиторий к существующему Worker; переменные-секреты должны остаться в Cloudflare, а база — с тем же binding/UUID. Не включай одновременно два независимых способа автоматического деплоя.

## 9. Устранение ошибок

- **Telegram getWebhookInfo: 403** — проверь, что WEBHOOK_SECRET в локальном файле совпадает с секретом Worker, повтори первый деплой с --secrets-file и регистрацию webhook.
- **503 при webhook** — проверь наличие обоих секретов и настройки D1, выполнение remote migrations, правильность DB и database_id. Telegram будет пытаться повторить доставку.
- **Нет Queued** — проверь чат, наличие статуса администратора, настройки ALLOWED_CHAT_ID, webhook info и логи. Команда со словами до/после не принимается.
- **Queued есть, но удаления нет** — подожди до 15 минут после первого деплоя, проверь расписание Cron (каждую минуту) и права удаления; Retry scheduled показывает ошибки API. Сообщения старше 48 часов не будут удалены.
- **Ошибка 429** — Telegram ограничил частоту вызовов. Бот откладывает повторную попытку не меньше указанного Telegram времени.
- **Ошибка Wrangler о D1** — проверь UUID и аккаунт, повторно примени миграции к существующей базе.
- **Смена токена или секрета** — обнови .dev.vars, выполни npx wrangler deploy --secrets-file .dev.vars и npm run webhook -- set с текущим URL.
- **Polling конфликтует с webhook** — убедись, что предыдущая Python-версия остановлена и Railway больше не запускает её.
- **Ресурсы Free** — проверь Workers & Pages → Metrics и D1 → Metrics; не включай платный план без необходимости.

## 10. Устройство проекта

- src/index.js — webhook, фильтрация, D1 и периодическое удаление.
- migrations/0001_queue.sql — структура базы.
- wrangler.toml — привязка D1, настройки, расписание.
- scripts/webhook.mjs — привязка, проверка и снятие webhook.
- test/worker.test.js — локальные автоматические тесты.
- package.json — команды проекта и Wrangler.
- .dev.vars.example — шаблон секрета.
- .gitignore — исключает секреты и временные файлы.

Документация Wrangler: https://developers.cloudflare.com/workers/wrangler/
