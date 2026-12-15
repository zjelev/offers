# ⚡ Генератор на оферти за ел. табла (демо)

Уеб приложение, което автоматизира изготвянето на оферти за електрически табла по спецификация от клиент:

1. Потребителят влиза с парола.
2. Качва спецификацията – **Word (.docx)** или **PDF**.
3. AI (Google Gemini) прочита файла и, ако нещо липсва, **задава уточняващи въпроси** в чат.
4. Генерира **оферта** с позиции, количества и цени, която може да се редактира на място.
5. Офертата се изтегля като **Word** или **PDF**.

## Как работи

```
 Браузър (GitHub Pages)                 Cloudflare Worker                  Google Gemini
 ───────────────────────                ─────────────────                  ─────────────
 вход с парола        ── /api/login ──▶ проверява APP_PASSWORD
 качване на PDF       ── /api/upload ─▶ качва файла с GEMINI_API_KEY ───▶  Files API
 Word → текст (в браузъра)
 чат / въпроси        ── /api/chat ───▶ добавя системните указания ─────▶  generateContent
 редакция на офертата
 изтегляне Word/PDF (в браузъра)
```

- **Страницата** (`frontend/`) е статична и стои в GitHub Pages. В нея няма никакви тайни.
- **Worker-ът** (`worker/`) пази API ключа и паролата като *Cloudflare secrets* и е единственото място, което говори с Gemini.
- Word файловете се превръщат в текст в браузъра; PDF файловете се качват в Gemini (Files API пази файла 48 часа).
- Word и PDF офертите се генерират изцяло в браузъра (библиотеките са в `frontend/vendor/`).

## Структура

```
frontend/            статичната страница (GitHub Pages)
  index.html
  app.js             логика: вход, качване, чат, редактор, Word/PDF
  config.js          ⚙ данни на фирмата, ДДС, адрес на Worker-а
  styles.css
  vendor/            docx, pdfmake, mammoth (MIT / BSD)
worker/              Cloudflare Worker
  src/index.js       API: /api/login, /api/upload, /api/chat
  src/prompt.js      ⚙ указания към AI, фирмени правила, схема на офертата
  wrangler.toml      ⚙ ALLOWED_ORIGIN, GEMINI_MODEL
.github/workflows/pages.yml   автоматичен деплой на страницата
```

---

## Настройка стъпка по стъпка

### Какво ви трябва

- Акаунт в [Cloudflare](https://dash.cloudflare.com/) (безплатният план е достатъчен).
- API ключ за Gemini от [Google AI Studio](https://aistudio.google.com/apikey).
- [Node.js](https://nodejs.org/) 20 или по-нов на компютъра (за командата `wrangler`).

> 🔒 **API ключът не се пише никъде в кода и не се праща по чат/имейл.** Въвежда се само с командата `wrangler secret put` по-долу и се пази криптиран в Cloudflare.

### 1. Деплой на Worker-а

```bash
cd worker
npm install
npx wrangler login          # отваря браузър за вход в Cloudflare
```

Задайте тайните (всяка команда пита за стойността):

```bash
npx wrangler secret put GEMINI_API_KEY    # поставете ключа от Google AI Studio
npx wrangler secret put APP_PASSWORD      # паролата за вход в приложението
npx wrangler secret put TOKEN_SECRET      # (по желание) дълъг случаен низ за подписване на сесиите
```

Ако командата пита дали да създаде Worker-а – отговорете с **Y**.

Публикувайте:

```bash
npx wrangler deploy
```

Ще получите адрес от вида `https://offers-worker.<вашият-поддомейн>.workers.dev`. **Запишете го** – това е `WORKER_URL`.

Проверка: отворете адреса в браузъра – трябва да видите `{"ok":true,"service":"offers-worker"}`.

### 2. CORS – кой сайт има достъп до Worker-а

Worker-ът приема заявки само от адресите в `ALLOWED_ORIGIN` в `worker/wrangler.toml`:

```toml
ALLOWED_ORIGIN = "https://zjelev.github.io"
```

- Пише се само домейнът, **без** пътя `/offers` и **без** `/` накрая.
- Няколко адреса се разделят със запетая, напр. `"https://zjelev.github.io,http://localhost:8080"`.
- Ако използвате собствен домейн за страницата, сложете него.

След промяна: `npx wrangler deploy`.

### 3. Публикуване на страницата в GitHub Pages

1. В GitHub: **Settings → Pages → Build and deployment → Source: GitHub Actions**.
2. **Settings → Secrets and variables → Actions → Variables → New repository variable**
   - Name: `WORKER_URL`
   - Value: адресът от стъпка 1, напр. `https://offers-worker.xxxx.workers.dev`
   (Това е публичен адрес, не е тайна. Алтернативно може да го впишете директно в `frontend/config.js`.)
3. Пуснете промени в `main` или стартирайте ръчно **Actions → „Деплой на GitHub Pages“ → Run workflow**.
4. Страницата ще е на `https://zjelev.github.io/offers/`.

### 4. Данни на фирмата

Редактирайте `frontend/config.js` – име, адрес, ЕИК, телефон, имейл, лице за контакт, ДДС и валута. Те излизат в заглавната част и подписа на офертата.

### 5. Настройка на AI (по желание)

- `worker/src/prompt.js` → `COMPANY_KNOWLEDGE`: тук се описват предпочитани марки, ценоразпис, часова ставка за труд, стандартни срокове и гаранции. Колкото по-конкретно, толкова по-точни оферти. След промяна – `npx wrangler deploy`.
- `worker/wrangler.toml` → `GEMINI_MODEL`: моделът на Gemini (по подразбиране `gemini-3.8-flash`). Списък с модели: <https://ai.google.dev/gemini-api/docs/models>.

---

## Локално стартиране (за разработка)

```bash
# Worker
cd worker
cp .dev.vars.example .dev.vars    # попълнете ключа и парола
npx wrangler dev                   # http://localhost:8787

# Страница (в друг терминал)
cd frontend
# временно сложете WORKER_URL: "http://localhost:8787" в config.js
python3 -m http.server 8080        # http://localhost:8080
```

`.dev.vars` е в `.gitignore` и не се качва в GitHub.

## Смяна на паролата

```bash
cd worker
npx wrangler secret put APP_PASSWORD
```

Всички отворени сесии се прекратяват автоматично (ако не е зададен `TOKEN_SECRET`; ако е – сменете и него).

## Сигурност и ограничения

- Паролата и API ключът са само в Cloudflare. Сесията след вход е валидна 12 часа.
- При грешна парола Worker-ът изчаква 1 секунда, за да затрудни налучкването.
- Цените в офертата са **ориентировъчни**, предложени от AI. Проверявайте ги преди изпращане – или добавете ценоразпис в `prompt.js`.
- PDF до 20 MB. Поддържат се `.docx` и `.pdf` (не и стария `.doc`). Сканиран PDF се чете, но по-неточно.
- ⚠ При **безплатния план** на Gemini API Google може да използва изпратените данни за подобряване на услугите си. За реални клиентски спецификации включете платен план (billing) в Google AI Studio.
- Безплатният план на Cloudflare Workers позволява 100 000 заявки на ден – напълно достатъчно.

## Отстраняване на проблеми

| Съобщение | Причина / решение |
|---|---|
| „Няма връзка със сървъра (Worker)“ | Грешен `WORKER_URL` или адресът на страницата не е в `ALLOWED_ORIGIN`. |
| „Не е зададен адрес на Worker-а“ | Липсва variable `WORKER_URL` в GitHub (стъпка 3.2) или стойност в `config.js`. |
| „Worker-ът не е конфигуриран“ | Не са зададени `GEMINI_API_KEY` / `APP_PASSWORD` (стъпка 1). |
| „Грешка от Gemini (400): API key not valid“ | Ключът е грешен – задайте го отново с `wrangler secret put GEMINI_API_KEY`. |
| „Грешка от Gemini (404) … model“ | Моделът в `GEMINI_MODEL` не съществува или е спрян – изберете актуален. |
| „Достигнат е лимитът на заявки“ | Лимит на безплатния план на Gemini – изчакайте минута или включете billing. |

Логове на Worker-а в реално време: `cd worker && npx wrangler tail`.
