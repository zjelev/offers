// Настройки на приложението. Редактирайте според фирмата.
window.APP_CONFIG = {
  // Адресът на Cloudflare Worker-а (без / накрая).
  // При деплой през GitHub Actions се заменя автоматично с repository variable WORKER_URL, ако е зададена.
  WORKER_URL: "__WORKER_URL__",

  // Данни на фирмата, които излизат в офертата.
  COMPANY: {
    name: "Електро Табла ЕООД",
    address: "гр. София, ул. Примерна 1",
    eik: "ЕИК 000000000",
    phone: "+359 888 000 000",
    email: "office@example.bg",
    person: "инж. Иван Иванов",
  },

  VAT_RATE: 0.2,
  CURRENCY: "€",
  DEFAULT_VALIDITY_DAYS: 30,
};
